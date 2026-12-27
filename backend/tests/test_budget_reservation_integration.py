"""Integration tests for ТЗ-02.1 C5 — budget reservation without a long lock.

The budget reserve and settle run in short, self-committed transactions that
bracket the provider call. These tests use a real PostgreSQL (``APPTREK_IT=1``)
and an in-process ``httpx.MockTransport`` provider with an artificial delay, so
SQLite is never involved.

Covered:
1. concurrent calls of one project: the short reservation lock is released
   before the model response, so the second call fails fast with
   ``budget_exceeded`` instead of waiting on the first;
2. a provider error releases the reserve and journals the failure;
3. a success settles the actual cost, not the reserve;
4. a crash between reserve and settle keeps the reserve spent (conservative).
"""

import json
import pathlib
import threading
import time
from decimal import Decimal
from types import SimpleNamespace

import httpx
import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.core.errors import DomainError
from app.models.gateway import (
    Colleague,
    ColleagueRevision,
    ModelBudget,
    ModelConfig,
    ModelProvider,
    ModelRun,
)
from app.models.participant import Participant
from app.models.project import Project
from app.services import gateway

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

BASE_URL = "http://127.0.0.1:9999/v1"
MODEL = "test-model"
MESSAGES = [{"role": "user", "content": "hi"}]
MAX_TOKENS = 64

TRUNCATE_TABLES = (
    "idempotency_key, job, outbox_event, instance_settings, "
    "audit_event, login_attempt, login_challenge, "
    "totp_backup_code, api_token, session, invitation, "
    "membership, human_account, ai_profile, task_vote, decision, proposal, "
    "message_revision, message, discussion, "
    "task_event, review_resolution, evidence, approval, review, "
    "submission, run, assignment, spec_revision, task, project_policy, "
    "repository_metadata, model_budget, model_run, "
    "colleague_revision, colleague, model_config, "
    "model_provider, participant, project"
)


@pytest.fixture(autouse=True)
def _clean_database(postgres_url: str):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(config, "head")
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(f"TRUNCATE TABLE {TRUNCATE_TABLES} RESTART IDENTITY CASCADE")
            )
    finally:
        engine.dispose()
    yield


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-budget",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        gateway_egress_allowlist="127.0.0.1:9999",
    )


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def session_factory(engine):
    return sessionmaker(bind=engine, expire_on_commit=False)


def _seed_gateway(
    session_factory,
    *,
    cost_input: str = "0",
    cost_output: str = "0",
    limit: str = "1000000",
) -> dict:
    with session_factory() as db:
        owner = Participant(kind="human", handle="owner", display_name="Owner")
        db.add(owner)
        db.flush()
        project = Project(
            slug="proj", name="Project", owner_participant_id=owner.id
        )
        db.add(project)
        db.flush()
        provider = ModelProvider(
            name="Local",
            base_url=BASE_URL,
            max_output_tokens=1024,
            created_by=owner.id,
        )
        db.add(provider)
        db.flush()
        config = ModelConfig(
            provider_id=provider.id,
            model_id=MODEL,
            display_name="Test model",
            context_window=8192,
            cost_input_per_1k=Decimal(cost_input),
            cost_output_per_1k=Decimal(cost_output),
            currency="USD",
        )
        db.add(config)
        db.flush()
        colleague = Colleague(
            name="Alice",
            handle="alice",
            role="developer",
            status="active",
            created_by=owner.id,
        )
        db.add(colleague)
        db.flush()
        db.add(
            ColleagueRevision(
                colleague_id=colleague.id,
                revision_number=1,
                persona_text="You are Alice.",
                model_config_id=config.id,
                temperature=Decimal("0.7"),
                max_tokens=MAX_TOKENS,
                created_by=owner.id,
            )
        )
        budget = ModelBudget(
            scope="project",
            scope_id=project.id,
            period="monthly",
            limit_amount=Decimal(limit),
            spent_amount=Decimal("0"),
            currency="USD",
        )
        db.add(budget)
        db.commit()
        return {
            "project_id": project.id,
            "colleague_id": colleague.id,
            "budget_id": budget.id,
        }


def _reserve_for(settings: Settings, *, cost_input: str, cost_output: str) -> Decimal:
    prompt_text = json.dumps(MESSAGES, ensure_ascii=False, sort_keys=True)
    return gateway._reserve_amount(
        prompt_text=prompt_text,
        config=SimpleNamespace(
            cost_input_per_1k=Decimal(cost_input),
            cost_output_per_1k=Decimal(cost_output),
        ),
        max_tokens=MAX_TOKENS,
        # "hi": one content token, four framing, three priming;
        # default margin is ceil(8 * .05) + 16. Exactly one call fits.
        estimated_input=8 + 17,
        settings=settings,
    )


def _actual_cost(cost_input: str, cost_output: str) -> Decimal:
    return (Decimal(11) / 1000 * Decimal(cost_input)) + (
        Decimal(5) / 1000 * Decimal(cost_output)
    )


def _spent(session_factory, budget_id) -> Decimal:
    with session_factory() as db:
        return db.get(ModelBudget, budget_id).spent_amount


def _complete(session_factory, settings, seed, transport):
    with session_factory() as db:
        return gateway.complete(
            db,
            settings=settings,
            actor_id=None,
            colleague_id=seed["colleague_id"],
            project_id=seed["project_id"],
            purpose="chat",
            messages=MESSAGES,
            transport=transport,
        )


class _BlockingProvider:
    """Provider that signals entry then waits, simulating a slow model."""

    def __init__(self) -> None:
        self.entered = threading.Event()
        self.release = threading.Event()
        self.calls = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.calls += 1
        self.entered.set()
        self.release.wait(10)
        return httpx.Response(
            200,
            json={
                "model": MODEL,
                "choices": [
                    {"message": {"role": "assistant", "content": "hello!"}}
                ],
                "usage": {"prompt_tokens": 11, "completion_tokens": 5},
            },
        )


def test_concurrent_calls_do_not_hold_budget_lock_during_provider(
    session_factory, settings
):
    reserve = _reserve_for(settings, cost_input="1.0", cost_output="1.0")
    seed = _seed_gateway(
        session_factory, cost_input="1.0", cost_output="1.0", limit=str(reserve)
    )
    provider = _BlockingProvider()
    transport = httpx.MockTransport(provider.handler)

    results: dict[str, tuple[str, object]] = {}

    def run(name: str) -> None:
        try:
            result = _complete(session_factory, settings, seed, transport)
            results[name] = ("ok", result["run"].cost_amount)
        except DomainError as exc:
            results[name] = ("err", exc.reason_code)

    first = threading.Thread(target=run, args=("first",), daemon=True)
    first.start()
    assert provider.entered.wait(10), "first call never reached the provider"

    # While the provider is still running, the budget row must be free: a
    # SELECT ... FOR UPDATE NOWAIT succeeds only if no reservation lock is held.
    with session_factory() as probe:
        probe.execute(
            select(ModelBudget)
            .where(ModelBudget.id == seed["budget_id"])
            .with_for_update(nowait=True)
        ).scalar_one()
        probe.rollback()

    started = time.perf_counter()
    second = threading.Thread(target=run, args=("second",), daemon=True)
    second.start()
    second.join(5)
    elapsed = time.perf_counter() - started
    blocked = second.is_alive()

    provider.release.set()
    first.join(10)
    second.join(10)

    assert not blocked, "second call blocked on the provider call"
    assert elapsed < 3, f"second call waited {elapsed:.2f}s on the first call"
    assert results["second"] == ("err", "budget_exceeded")
    assert not first.is_alive()

    assert results["first"][0] == "ok"
    assert provider.calls == 1
    expected = _actual_cost("1.0", "1.0")
    assert _spent(session_factory, seed["budget_id"]) == expected


def test_provider_error_releases_reserve_and_records_failure(
    session_factory, settings
):
    seed = _seed_gateway(session_factory, cost_input="1.0", cost_output="1.0")
    before = _spent(session_factory, seed["budget_id"])

    def broken(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, json={"error": {"message": "boom"}})

    with pytest.raises(DomainError) as excinfo:
        _complete(
            session_factory, settings, seed, httpx.MockTransport(broken)
        )
    assert excinfo.value.reason_code == "model_unavailable"

    assert _spent(session_factory, seed["budget_id"]) == before
    with session_factory() as db:
        run = db.execute(select(ModelRun)).scalar_one()
        assert run.status == "error"
        assert run.error_code == "http_500"
        assert run.cost_amount is None


def test_success_settles_actual_cost_not_reserve(session_factory, settings):
    reserve = _reserve_for(settings, cost_input="0.001", cost_output="0.002")
    seed = _seed_gateway(
        session_factory, cost_input="0.001", cost_output="0.002"
    )

    def ok(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "model": MODEL,
                "choices": [
                    {"message": {"role": "assistant", "content": "hello!"}}
                ],
                "usage": {"prompt_tokens": 11, "completion_tokens": 5},
            },
        )

    result = _complete(session_factory, settings, seed, httpx.MockTransport(ok))
    actual = _actual_cost("0.001", "0.002")
    assert actual != reserve
    assert result["run"].cost_amount == actual
    assert _spent(session_factory, seed["budget_id"]) == actual


def test_crash_between_reserve_and_settle_keeps_reserve_spent(
    session_factory, settings
):
    reserve = _reserve_for(settings, cost_input="1.0", cost_output="1.0")
    seed = _seed_gateway(
        session_factory, cost_input="1.0", cost_output="1.0", limit=str(reserve)
    )

    with session_factory() as db:
        allowed, reservation = gateway._reserve_budget(
            db, project_id=seed["project_id"], reserve=reserve
        )
    assert allowed is True
    assert reservation.amount == reserve
    # The reserve was committed and never reconciled: the money stays spent.
    assert _spent(session_factory, seed["budget_id"]) == reserve
    with session_factory() as db:
        assert db.execute(select(func.count()).select_from(ModelRun)).scalar_one() == 0

    # The next limit check counts the orphaned reserve and refuses to spend more;
    # spend never goes negative even though no charge was ever settled.
    with pytest.raises(DomainError) as excinfo:
        _complete(
            session_factory,
            settings,
            seed,
            httpx.MockTransport(
                lambda request: httpx.Response(
                    200,
                    json={
                        "model": MODEL,
                        "choices": [
                            {"message": {"role": "assistant", "content": "x"}}
                        ],
                        "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                    },
                )
            ),
        )
    assert excinfo.value.reason_code == "budget_exceeded"
    spent = _spent(session_factory, seed["budget_id"])
    assert spent == reserve
    assert spent >= Decimal("0")


def test_two_readers_compete_for_last_reserve(session_factory, settings, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    reserve = _reserve_for(settings, cost_input="1.0", cost_output="1.0")
    seed = _seed_gateway(
        session_factory, cost_input="1.0", cost_output="1.0", limit=str(reserve)
    )
    both_read = threading.Barrier(2, timeout=15)
    find = gateway._find_budgets

    def simultaneous_read(*args, **kwargs):
        rows = find(*args, **kwargs)
        both_read.wait()
        return rows

    monkeypatch.setattr(gateway, "_find_budgets", simultaneous_read)

    def attempt():
        with session_factory() as db:
            return gateway._reserve_budget(
                db, project_id=seed["project_id"], reserve=reserve
            )[0]

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(attempt) for _ in range(2)]
        assert sorted(f.result(timeout=25) for f in futures) == [False, True]
    assert _spent(session_factory, seed["budget_id"]) == reserve
