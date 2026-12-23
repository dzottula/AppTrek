"""FastAPI application factory and ASGI entrypoint."""

import logging
import re
import secrets
import time
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, Response
from cryptography.fernet import InvalidToken
from app.services import chat_session, chat_oauth
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers, MutableHeaders

from app.api.v1.router import api_router
from app.config import Settings, get_settings
from app.core.errors import DomainError
from app.core.logging import configure_logging, request_id_var
from app.db import build_engine, build_sessionmaker
from app.security.passwords import build_password_hasher

logger = logging.getLogger("apptrek.api")

_INVITATION_PATH = re.compile(r"^(/api/v1/invitations/)([^/]+)(.*)$")


def _redacted_path(path: str) -> str:
    """Mask a legacy invitation token that appears in the URL path.

    Id-addressed invitations use a UUID, which is safe; anything else after
    ``/invitations/`` is treated as a bearer token and never logged.
    """

    match = _INVITATION_PATH.match(path)
    if match is None:
        return path
    segment = match.group(2)
    try:
        uuid.UUID(segment)
    except ValueError:
        return f"{match.group(1)}<redacted>{match.group(3)}"
    return path


class RequestContextMiddleware:
    """Attach a request id and emit one structured access log per request.

    Implemented as pure ASGI rather than ``BaseHTTPMiddleware`` so streaming
    responses (SSE) are not buffered or deadlocked.
    """

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        request_id = headers.get("x-request-id") or str(uuid.uuid4())
        if not re.fullmatch(r"[a-zA-Z0-9._:-]{1,64}", request_id):
            request_id = str(uuid.uuid4())
        method = scope.get("method", "")
        path = scope.get("path", "")
        token = request_id_var.set(request_id)
        started = time.perf_counter()
        status_code = 500

        async def send_with_request_id(message):
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]
                mutable = MutableHeaders(scope=message)
                mutable["X-Request-ID"] = request_id
                state = scope.get("state", {})
                trace = state.get("diagnostic")
                if trace or status_code >= 500:
                    from starlette.concurrency import run_in_threadpool
                    from app.services.diagnostics import observe
                    operation = state.get("operation", uuid.uuid4())
                    mutable["X-Operation-ID"] = str(operation)
                    mutable["Cache-Control"] = "no-store"
                    source, stage, owner, project = trace or ("system", "api", None, None)
                    code = state.get("failure")
                    def save():
                        with scope["app"].state.sessionmaker() as db:
                            observe(db, operation, source, stage,
                                    "error" if code or status_code >= 400 else "ok",
                                    owner=owner, project=project, code=code,
                                    provider=state.get("provider"), status=status_code,
                                    duration=int((time.perf_counter() - started) * 1000))
                    await run_in_threadpool(save)
            await send(message)

        try:
            await self.app(scope, receive, send_with_request_id)
        except Exception:
            duration_ms = round((time.perf_counter() - started) * 1000, 2)
            logger.exception(
                "request_failed",
                extra={
                    "event": "request_failed",
                    "method": method,
                    "path": _redacted_path(path),
                    "duration_ms": duration_ms,
                },
            )
            raise
        else:
            duration_ms = round((time.perf_counter() - started) * 1000, 2)
            logger.info(
                "request_completed",
                extra={
                    "event": "request_completed",
                    "method": method,
                    "path": _redacted_path(path),
                    "status_code": status_code,
                    "duration_ms": duration_ms,
                },
            )
        finally:
            request_id_var.reset(token)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or get_settings()
    configure_logging(settings.log_level)
    engine = build_engine(settings.database_url)
    sessionmaker_factory = build_sessionmaker(engine)
    password_hasher = build_password_hasher(
        time_cost=settings.argon2_time_cost,
        memory_cost=settings.argon2_memory_cost,
        parallelism=settings.argon2_parallelism,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        logger.info(
            "app_initialised",
            extra={"event": "app_initialised", "environment": settings.app_env},
        )
        app.state.chat_sessions = chat_session.Sessions(sessionmaker_factory)
        try:
            yield
        finally:
            engine.dispose()
            logger.info("app_shutdown", extra={"event": "app_shutdown"})

    app = FastAPI(
        title=settings.app_name,
        version=settings.app_version,
        docs_url="/api/docs",
        openapi_url="/api/openapi.json",
        lifespan=lifespan,
    )
    app.state.settings = settings
    app.state.engine = engine
    app.state.sessionmaker = sessionmaker_factory
    app.state.password_hasher = password_hasher
    app.state.dummy_password_hash = password_hasher.hash(
        secrets.token_urlsafe(16)
    )

    app.add_middleware(RequestContextMiddleware)

    @app.exception_handler(DomainError)
    async def _domain_error_handler(
        request: Request, exc: DomainError
    ) -> JSONResponse:
        request.state.failure = exc.reason_code
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "reason_code": exc.reason_code,
                "detail": exc.message,
                "reasons": exc.reasons,
            },
        )

    from fastapi.exceptions import RequestValidationError

    @app.exception_handler(RequestValidationError)
    async def safe_validation(request, exc):
        from fastapi.exception_handlers import request_validation_exception_handler
        if any(part in request.url.path for part in (
            "/model-providers", "/model-accounts/", "/chatgpt/", "/auth/", "/invitations/"
        )):
            return JSONResponse({"detail": "invalid_request"}, status_code=422)
        return await request_validation_exception_handler(request, exc)

    @app.post(chat_session.PATH, include_in_schema=False)
    async def internal_chat_session(request: Request):
        from starlette.concurrency import run_in_threadpool
        if not chat_oauth.enabled(settings) or request.headers.get("host") != "api:8000":
            return Response(status_code=404)
        size = request.headers.get("content-length", "")
        if not size.isdecimal() or len(size) > 4 or int(size) > 2048:
            return Response(status_code=400)
        try:
            reply = await run_in_threadpool(app.state.chat_sessions.answer, settings, await request.body())
        except (InvalidToken, ValueError, KeyError, TypeError):
            return Response(status_code=403)
        return Response(content=reply, headers={"Cache-Control": "no-store"})

    app.include_router(api_router)
    return app


app = create_app()
