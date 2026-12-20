"""Integration tests for ТЗ-02.1 package C (worker/outbox/SSE reliability).

Covers the handler transaction boundary (AT-017), lease expiry and renewal
(AT-003), the outbox id/commit ordering race in SSE, and the outbox delivery
contract. Requires a real PostgreSQL (``APPTREK_IT=1``); SQLite is never used.
"""

import json
import pathlib
import threading
from datetime import timedelta

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.orm import sessionmaker

from app import worker
from app.api.v1 import events as events_api
from app.config import Settings
from app.models.pipeline import Job, OutboxEvent
from app.services import jobs, outbox
from app.services.auth import utcnow

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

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
        app_secret_key="unit-test-secret-key-for-totp",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        worker_poll_interval_seconds=0.05,
    )


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def session_factory(engine):
    return sessionmaker(bind=engine, expire_on_commit=False)


def _marker(db, tag: str) -> OutboxEvent:
    event = OutboxEvent(
        aggregate_type="marker",
        aggregate_id=tag,
        event_type="marker.written",
        payload={},
        created_at=utcnow(),
    )
    db.add(event)
    return event


def _marker_count(session_factory, tag: str) -> int:
    with session_factory() as db:
        return db.execute(
            select(func.count())
            .select_from(OutboxEvent)
            .where(OutboxEvent.aggregate_id == tag)
        ).scalar_one()


def _data_ids(frames: list[str]) -> list[int]:
    ids: list[int] = []
    for frame in frames:
        for line in frame.splitlines():
            if line.startswith("data:"):
                ids.append(json.loads(line[len("data:") :].strip())["id"])
    return ids


# --- C1: handler transaction boundary --------------------------------------


def test_handler_writes_then_raises_leaves_no_effect(
    session_factory, settings, monkeypatch
):
    def boom(_db, job, **_kwargs) -> None:
        _marker(_db, "c1-boom")
        _db.flush()
        raise RuntimeError("boom")

    monkeypatch.setitem(worker.JOB_HANDLERS, "c1-boom", boom)

    with session_factory() as db:
        job = jobs.enqueue_job(db, kind="c1-boom")
        job_id = job.id
        db.commit()

    worker.run_once(session_factory, settings=settings, worker_id="w-c1")

    assert _marker_count(session_factory, "c1-boom") == 0
    with session_factory() as db:
        row = db.get(Job, job_id)
        assert row.status == "pending"
        assert row.attempts == 1


def test_handler_commit_is_forbidden(session_factory, settings, monkeypatch):
    with session_factory() as db:
        guarded = jobs.HandlerSession(db)
        _marker(db, "c1-contract")
        guarded.flush()
        with pytest.raises(jobs.HandlerCommitError):
            guarded.commit()
        db.rollback()
    assert _marker_count(session_factory, "c1-contract") == 0

    def commits(_db, job, **_kwargs) -> None:
        _marker(_db, "c1-commit")
        _db.flush()
        _db.commit()

    monkeypatch.setitem(worker.JOB_HANDLERS, "c1-commit", commits)

    with session_factory() as db:
        job = jobs.enqueue_job(db, kind="c1-commit")
        job_id = job.id
        db.commit()

    worker.run_once(session_factory, settings=settings, worker_id="w-c1")

    assert _marker_count(session_factory, "c1-commit") == 0
    with session_factory() as db:
        row = db.get(Job, job_id)
        assert row.status == "pending"
        assert row.attempts == 1


def test_successful_handler_commits_effect_and_status(
    session_factory, settings, monkeypatch
):
    def ok(_db, job, **_kwargs) -> None:
        _marker(_db, "c1-ok")
        _db.flush()

    monkeypatch.setitem(worker.JOB_HANDLERS, "c1-ok", ok)

    with session_factory() as db:
        job = jobs.enqueue_job(db, kind="c1-ok")
        job_id = job.id
        db.commit()

    worker.run_once(session_factory, settings=settings, worker_id="w-c1")

    assert _marker_count(session_factory, "c1-ok") == 1
    with session_factory() as db:
        assert db.get(Job, job_id).status == "succeeded"


def test_stale_lease_rolls_back_handler_effects(
    session_factory, settings, monkeypatch
):
    def steals_lease(_db, job, **_kwargs) -> None:
        _marker(_db, "c1-stale")
        _db.flush()
        with session_factory() as other:
            jobs.reconcile_expired_leases(
                other, now=utcnow() + timedelta(hours=1)
            )

    monkeypatch.setitem(worker.JOB_HANDLERS, "c1-stale", steals_lease)

    with session_factory() as db:
        job = jobs.enqueue_job(db, kind="c1-stale")
        job_id = job.id
        db.commit()

    worker.run_once(session_factory, settings=settings, worker_id="w-c1")

    assert _marker_count(session_factory, "c1-stale") == 0
    with session_factory() as db:
        row = db.get(Job, job_id)
        assert row.status == "pending"
        assert row.attempts == 1


# --- C2: lease expiry and renewal ------------------------------------------


def test_completion_after_lease_expiry_is_stale(session_factory):
    moment = utcnow()
    with session_factory() as db:
        job = jobs.enqueue_job(db, kind="c2-expiry", now=moment)
        job_id = job.id
        db.commit()

    with session_factory() as db:
        claimed = jobs.claim_job(
            db, worker_id="w-c2", lease_ttl_seconds=60, now=moment
        )
        assert claimed is not None
        epoch = claimed.lease_epoch

    with session_factory() as db:
        with pytest.raises(Exception) as excinfo:
            jobs.succeed_job(
                db,
                job_id=job_id,
                worker_id="w-c2",
                lease_epoch=epoch,
                now=moment + timedelta(seconds=120),
            )
        db.rollback()
        assert getattr(excinfo.value, "status_code", None) == 409
        assert getattr(excinfo.value, "reason_code", None) == "stale_lease"

    with session_factory() as db:
        assert db.get(Job, job_id).status == "running"


def test_renew_lease_extends_and_job_can_complete(session_factory):
    moment = utcnow()
    with session_factory() as db:
        job = jobs.enqueue_job(db, kind="c2-renew", now=moment)
        job_id = job.id
        db.commit()

    with session_factory() as db:
        claimed = jobs.claim_job(
            db, worker_id="w-c2", lease_ttl_seconds=60, now=moment
        )
        assert claimed is not None
        epoch = claimed.lease_epoch

    with session_factory() as db:
        renewed = jobs.renew_lease(
            db,
            job_id=job_id,
            worker_id="w-c2",
            lease_epoch=epoch,
            extend_seconds=120,
            now=moment + timedelta(seconds=50),
        )
        assert renewed.lease_expires_at == moment + timedelta(seconds=170)
        db.commit()

    with session_factory() as db:
        assert db.get(Job, job_id).lease_expires_at == (
            moment + timedelta(seconds=170)
        )

    with session_factory() as db:
        completed = jobs.succeed_job(
            db,
            job_id=job_id,
            worker_id="w-c2",
            lease_epoch=epoch,
            now=moment + timedelta(seconds=100),
        )
        assert completed.status == "succeeded"


# --- C3: outbox id / commit ordering race in SSE ---------------------------


def test_sse_grace_delivers_late_lower_id_once(session_factory):
    now = utcnow()
    with session_factory() as first:
        late = outbox.record_event(
            first,
            aggregate_type="race",
            aggregate_id="late",
            event_type="race.late",
            now=now,
        )
        late_id = late.id
        with session_factory() as second:
            early = outbox.record_event(
                second,
                aggregate_type="race",
                aggregate_id="early",
                event_type="race.early",
                now=now,
            )
            early_id = early.id
            second.commit()
        assert early_id > late_id

        seen: dict[int, object] = {}
        frames, last = events_api._fetch_frames(
            session_factory,
            project_ids=set(),
            include_instance=True,
            last_id=late_id - 1,
            grace_seconds=5,
            seen=seen,
        )
        assert _data_ids(frames) == [early_id]

        first.commit()
        frames, last = events_api._fetch_frames(
            session_factory,
            project_ids=set(),
            include_instance=True,
            last_id=last,
            grace_seconds=5,
            seen=seen,
        )
        assert _data_ids(frames) == [late_id]

        frames, last = events_api._fetch_frames(
            session_factory,
            project_ids=set(),
            include_instance=True,
            last_id=last,
            grace_seconds=5,
            seen=seen,
        )
        assert frames == []


def test_sse_seed_prevents_duplicates_on_reconnect(session_factory):
    with session_factory() as db:
        first = outbox.record_event(
            db, aggregate_type="resume", aggregate_id="a", event_type="resume.a"
        )
        second = outbox.record_event(
            db, aggregate_type="resume", aggregate_id="b", event_type="resume.b"
        )
        first_id, second_id = first.id, second.id
        db.commit()

    seen = events_api._seed_seen(
        session_factory,
        project_ids=set(),
        include_instance=True,
        upto_id=second_id,
        grace_seconds=5,
    )
    assert set(seen) == {first_id, second_id}

    frames, last = events_api._fetch_frames(
        session_factory,
        project_ids=set(),
        include_instance=True,
        last_id=second_id,
        grace_seconds=5,
        seen=seen,
    )
    assert frames == []
    assert last == second_id


def test_sse_grace_zero_keeps_previous_behaviour(session_factory):
    now = utcnow()
    with session_factory() as first:
        late = outbox.record_event(
            first,
            aggregate_type="race",
            aggregate_id="late",
            event_type="race.late",
            now=now,
        )
        late_id = late.id
        with session_factory() as second:
            early = outbox.record_event(
                second,
                aggregate_type="race",
                aggregate_id="early",
                event_type="race.early",
                now=now,
            )
            early_id = early.id
            second.commit()

        seen: dict[int, object] = {}
        frames, last = events_api._fetch_frames(
            session_factory,
            project_ids=set(),
            include_instance=True,
            last_id=late_id - 1,
            grace_seconds=0,
            seen=seen,
        )
        assert _data_ids(frames) == [early_id]

        first.commit()
        frames, last = events_api._fetch_frames(
            session_factory,
            project_ids=set(),
            include_instance=True,
            last_id=last,
            grace_seconds=0,
            seen=seen,
        )
        assert frames == []


def test_sse_forward_not_starved_by_recent_burst(session_factory):
    now = utcnow()
    with session_factory() as db:
        burst = [
            outbox.record_event(
                db,
                aggregate_type="burst",
                aggregate_id=str(index),
                event_type="burst.event",
                now=now,
            )
            for index in range(201)
        ]
        burst_ids = [event.id for event in burst]
        db.commit()

    with session_factory() as db:
        fresh = outbox.record_event(
            db,
            aggregate_type="burst",
            aggregate_id="fresh",
            event_type="burst.fresh",
            now=now,
        )
        fresh_id = fresh.id
        db.commit()

    # Every burst event was already delivered and is still inside the grace
    # window; the forward page must still return the new higher id.
    seen = events_api._seed_seen(
        session_factory,
        project_ids=set(),
        include_instance=True,
        upto_id=max(burst_ids),
        grace_seconds=5,
    )
    frames, last = events_api._fetch_frames(
        session_factory,
        project_ids=set(),
        include_instance=True,
        last_id=max(burst_ids),
        grace_seconds=5,
        seen=seen,
    )
    assert _data_ids(frames) == [fresh_id]
    assert last == fresh_id


# --- C4: outbox delivery contract ------------------------------------------


def test_outbox_batch_publish_does_not_block_new_inserts(session_factory):
    with session_factory() as db:
        first = outbox.record_event(
            db, aggregate_type="batch", aggregate_id="first", event_type="batch.first"
        )
        first_id = first.id
        db.commit()

    started = threading.Event()
    release = threading.Event()
    publish_errors: list[BaseException] = []

    def slow_subscriber(_event) -> None:
        started.set()
        release.wait(5)

    def publish() -> None:
        try:
            with session_factory() as db:
                outbox.dispatch_pending(db, subscribers=[slow_subscriber])
        except BaseException as exc:  # noqa: BLE001 - surfaced by the test
            publish_errors.append(exc)

    publish_thread = threading.Thread(target=publish, daemon=True)
    publish_thread.start()
    assert started.wait(5), "publish did not start"

    inserted: list[str] = []

    def insert() -> None:
        with session_factory() as db:
            outbox.record_event(
                db,
                aggregate_type="batch",
                aggregate_id="second",
                event_type="batch.second",
            )
            db.commit()
        inserted.append("ok")

    insert_thread = threading.Thread(target=insert, daemon=True)
    insert_thread.start()
    insert_thread.join(3)
    blocked = insert_thread.is_alive()

    release.set()
    publish_thread.join(5)
    insert_thread.join(3)

    assert not blocked, "a new outbox insert was blocked by a running publisher"
    assert not publish_errors, publish_errors
    assert inserted == ["ok"]
    with session_factory() as db:
        assert db.get(OutboxEvent, first_id).published_at is not None


def test_outbox_does_not_republish_and_keeps_id_order(session_factory):
    with session_factory() as db:
        first = outbox.record_event(
            db, aggregate_type="order", aggregate_id="1", event_type="order.1"
        )
        first_id = first.id
        db.commit()

    seen: list[int] = []
    with session_factory() as db:
        assert outbox.dispatch_pending(
            db, subscribers=[lambda event: seen.append(event.id)]
        ) == 1
    with session_factory() as db:
        second = outbox.record_event(
            db, aggregate_type="order", aggregate_id="2", event_type="order.2"
        )
        second_id = second.id
        db.commit()
    assert second_id > first_id
    with session_factory() as db:
        assert outbox.dispatch_pending(
            db, subscribers=[lambda event: seen.append(event.id)]
        ) == 1
    assert seen == [first_id, second_id]
