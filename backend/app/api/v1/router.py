"""Aggregate router for API v1."""

from fastapi import APIRouter

from app.api.v1 import (
    admin,
    auth,
    colleague_runtime,
    discussions,
    documents,
    events,
    gateway,
    harness,
    ideas,
    instance,
    invitations,
    jobs,
    logs,
    management,
    management_chat,
    participants,
    projects,
    repository,
    secretary_chat,
    strategy_chat,
    system,
    task_structure,
    tasks,
    tokens,
    votes,
)

api_router = APIRouter(prefix="/api/v1")
api_router.include_router(logs.router, tags=["logs"])
api_router.include_router(system.router, tags=["system"])
api_router.include_router(auth.router, tags=["auth"])
api_router.include_router(participants.router, tags=["participants"])
api_router.include_router(projects.router, tags=["projects"])
api_router.include_router(management.router, tags=["projects"])
api_router.include_router(management_chat.router, tags=["projects"])
api_router.include_router(strategy_chat.router, tags=["projects"])
api_router.include_router(secretary_chat.router, tags=["secretary-chat"])
api_router.include_router(tasks.router, tags=["tasks"])
api_router.include_router(ideas.router, tags=["ideas"])
api_router.include_router(task_structure.router, tags=["tasks"])
api_router.include_router(discussions.router, tags=["discussions"])
api_router.include_router(votes.router, tags=["votes"])
api_router.include_router(events.router, tags=["events"])
api_router.include_router(jobs.router, tags=["jobs"])
api_router.include_router(admin.router, tags=["admin"])
api_router.include_router(instance.router, tags=["instance"])
api_router.include_router(tokens.router, tags=["tokens"])
api_router.include_router(invitations.router, tags=["invitations"])
api_router.include_router(gateway.router, tags=["gateway"])
api_router.include_router(documents.router, tags=["documents"])
api_router.include_router(repository.router, tags=["repository"])
api_router.include_router(harness.router, tags=["harness"])
api_router.include_router(
    colleague_runtime.router, tags=["colleague-runtime"]
)
