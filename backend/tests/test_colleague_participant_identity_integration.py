"""Integration tests for the colleague ↔ participant 1:1 identity (CR-08).

The lazy ``ensure_colleague_participant`` must never rebind a colleague to a
human participant or to another colleague's AI participant, must survive
truncation collisions of long handles, must be idempotent and race-safe, and
the database must enforce the 1:1 link with a partial unique index. Requires a
real PostgreSQL (``APPTREK_IT=1``); no network is used.
"""

import pathlib
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import sessionmaker

from app import worker
from app.config import Settings
from app.core.errors import DomainError
from app.main import create_app
from app.models.gateway import Colleague
from app.services import colleague_runtime

BACKEND_DIR = pathlib.Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.integration

OWNER_EMAIL = "owner@example.com"
OWNER_PASSWORD = "correct horse battery staple"
OWNER_HANDLE = "owner"

# ``("ai_" + handle)[:32]`` is identical for both handles: the first 29
# characters are shared, so the historic derivation truncates the difference.
LONG_HANDLE_A = "verylong" + "a" * 21 + "aaa"
LONG_HANDLE_B = "verylong" + "a" * 21 + "bbb"
assert ("ai_" + LONG_HANDLE_A)[:32] == ("ai_" + LONG_HANDLE_B)[:32]
assert len({LONG_HANDLE_A, LONG_HANDLE_B}) == 2


@pytest.fixture(autouse=True)
def _clean_database(postgres_url: str):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    command.upgrade(config, "head")
    engine = create_engine(postgres_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "TRUNCATE TABLE "
                    "idempotency_key, job, outbox_event, audit_event, "
                    "login_attempt, login_challenge, totp_backup_code, "
                    "api_token, session, invitation, membership, "
                    "human_account, ai_profile, task_vote, decision, proposal, "
                    "message_revision, message, discussion, instance_settings, "
                    "task_event, evidence, approval, review, submission, run, "
                    "assignment, spec_revision, task, project_policy, "
                    "repository_metadata, model_budget, model_run, "
                    "colleague_tool_call, context_manifest, task_proposal, "
                    "colleague_run, document_revision, document, "
                    "colleague_revision, colleague, model_config, "
                    "model_provider, participant, project "
                    "RESTART IDENTITY CASCADE"
                )
            )
    finally:
        engine.dispose()
    yield


@pytest.fixture
def settings(postgres_url: str) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-colleague-participant",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
        worker_poll_interval_seconds=0.05,
    )


@pytest.fixture
def app(settings: Settings):
    application = create_app(settings)
    application.state.gateway_transport = httpx.MockTransport(
        lambda request: httpx.Response(500)
    )
    return application


@pytest.fixture
def client(app):
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def engine(postgres_url: str):
    db_engine = create_engine(postgres_url)
    yield db_engine
    db_engine.dispose()


@pytest.fixture
def session_factory(engine):
    return sessionmaker(bind=engine, expire_on_commit=False)


def _seed_owner(engine) -> uuid.UUID:
    with engine.begin() as connection:
        return connection.execute(
            text(
                "INSERT INTO participant (id, handle, kind, display_name) "
                "VALUES (gen_random_uuid(), 'seed-owner', 'human', 'Owner') "
                "RETURNING id"
            )
        ).scalar_one()


def _insert_participant(
    engine, *, handle: str, kind: str = "ai", display_name: str = "Seed"
) -> uuid.UUID:
    with engine.begin() as connection:
        return connection.execute(
            text(
                "INSERT INTO participant (id, handle, kind, display_name) "
                "VALUES (gen_random_uuid(), :handle, :kind, :display_name) "
                "RETURNING id"
            ),
            {"handle": handle, "kind": kind, "display_name": display_name},
        ).scalar_one()


def _insert_colleague(
    engine,
    owner_id: uuid.UUID,
    *,
    handle: str,
    name: str | None = None,
    participant_id: uuid.UUID | None = None,
) -> uuid.UUID:
    with engine.begin() as connection:
        # Tests on older revisions (0018..0041) still carry the dropped
        # working role column; on head it no longer exists.
        has_role = connection.execute(
            text(
                "SELECT count(*) FROM information_schema.columns "
                "WHERE table_name = 'colleague' AND column_name = 'role'"
            )
        ).scalar()
        if has_role:
            return connection.execute(
                text(
                    "INSERT INTO colleague (id, name, handle, role, "
                    "participant_id, created_by) "
                    "VALUES (gen_random_uuid(), :name, :handle, 'developer', "
                    ":participant_id, :created_by) RETURNING id"
                ),
                {
                    "name": name or handle,
                    "handle": handle,
                    "participant_id": participant_id,
                    "created_by": owner_id,
                },
            ).scalar_one()
        return connection.execute(
            text(
                "INSERT INTO colleague (id, name, handle, "
                "participant_id, created_by) "
                "VALUES (gen_random_uuid(), :name, :handle, "
                ":participant_id, :created_by) RETURNING id"
            ),
            {
                "name": name or handle,
                "handle": handle,
                "participant_id": participant_id,
                "created_by": owner_id,
            },
        ).scalar_one()


def _participant_id_by_handle(engine, handle: str) -> uuid.UUID | None:
    with engine.begin() as connection:
        return connection.execute(
            text("SELECT id FROM participant WHERE handle = :handle"),
            {"handle": handle},
        ).scalar_one_or_none()


def _linked_participant(engine, colleague_id: uuid.UUID) -> dict | None:
    with engine.begin() as connection:
        row = connection.execute(
            text(
                "SELECT p.id, p.handle, p.kind FROM colleague c "
                "JOIN participant p ON p.id = c.participant_id "
                "WHERE c.id = :colleague"
            ),
            {"colleague": colleague_id},
        ).mappings().first()
    return dict(row) if row is not None else None


# --- Детерминизм fallback-хендлов (без БД) ----------------------------------


def test_fallback_handles_are_deterministic_valid_and_distinct():
    first = Colleague(
        id=uuid.uuid4(),
        name="Alpha",
        handle=LONG_HANDLE_A,
    )
    second = Colleague(
        id=uuid.uuid4(),
        name="Beta",
        handle=LONG_HANDLE_B,
    )
    for colleague in (first, second):
        candidates = list(colleague_runtime._handle_candidates(colleague))
        assert candidates[0] == ("ai_" + colleague.handle)[:32]
        assert len(candidates) > 1
        for handle in candidates:
            assert 3 <= len(handle) <= 32
            assert handle == handle.lower()
            assert all(
                ch in "abcdefghijklmnopqrstuvwxyz0123456789_.-" for ch in handle
            )
        assert candidates == list(
            colleague_runtime._handle_candidates(colleague)
        ), "fallback sequence must be stable"
    first_set = set(colleague_runtime._handle_candidates(first))
    second_set = set(colleague_runtime._handle_candidates(second))
    assert first_set & second_set == {("ai_" + LONG_HANDLE_A)[:32]}


# --- Усечение длинных хендлов ------------------------------------------------


def test_truncated_handles_get_distinct_ai_participants(
    engine, session_factory
):
    owner = _seed_owner(engine)
    colleague_a = _insert_colleague(engine, owner, handle=LONG_HANDLE_A)
    colleague_b = _insert_colleague(engine, owner, handle=LONG_HANDLE_B)

    with session_factory() as db:
        a = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague_a)
        )
        db.commit()
    with session_factory() as db:
        b = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague_b)
        )
        db.commit()

    assert a.id != b.id
    assert a.handle != b.handle
    assert a.kind == "ai" and b.kind == "ai"
    linked_a = _linked_participant(engine, colleague_a)
    linked_b = _linked_participant(engine, colleague_b)
    assert linked_a["id"] == a.id
    assert linked_b["id"] == b.id
    handles = {linked_a["handle"], linked_b["handle"]}
    assert len(handles) == 2
    # Один из хендлов может быть базовым, второй обязан быть fallback'ом,
    # но оба остаются валидными и каждый принадлежит ровно одному коллеге.
    with engine.begin() as connection:
        shared = connection.execute(
            text(
                "SELECT count(*) FROM colleague "
                "WHERE participant_id IS NOT NULL "
                "GROUP BY participant_id HAVING count(*) > 1"
            )
        ).scalar()
    assert not shared


# --- Human никогда не присоединяется ----------------------------------------


def test_human_with_ai_prefixed_handle_is_never_adopted(engine, session_factory):
    owner = _seed_owner(engine)
    human = _insert_participant(
        engine, handle="ai_bob", kind="human", display_name="Sneaky Human"
    )
    colleague = _insert_colleague(engine, owner, handle="bob")

    with session_factory() as db:
        participant = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague)
        )
        db.commit()

    assert participant.id != human
    assert participant.kind == "ai"
    assert participant.handle != "ai_bob"
    assert 3 <= len(participant.handle) <= 32
    assert _linked_participant(engine, colleague)["id"] == participant.id
    # Human не тронут и ни с кем не связан.
    with engine.begin() as connection:
        kind, still_free = connection.execute(
            text(
                "SELECT kind, NOT EXISTS ("
                "  SELECT 1 FROM colleague c "
                "  WHERE c.participant_id = participant.id"
                ") FROM participant WHERE id = :id"
            ),
            {"id": human},
        ).one()
    assert kind == "human" and still_free


def test_orphan_ai_participant_is_never_adopted(engine, session_factory):
    """Сиротский AI-участник с производным хендлом НЕ принимается чужим
    коллегой: это молча присвоило бы чужую личность (UUID, история, членства).

    Коллега получает НОВУЮ личность на следующем свободном детерминированном
    хендле, сирота остаётся нетронутым и несвязанным; повторный вызов
    возвращает ту же новую личность (стабильность ADR-050).
    """

    owner = _seed_owner(engine)
    colleague = _insert_colleague(engine, owner, handle="bob")
    orphan = _insert_participant(engine, handle="ai_bob", kind="ai")

    with session_factory() as db:
        first = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague)
        )
        db.commit()

    assert first.id != orphan
    assert first.kind == "ai"
    assert first.handle != "ai_bob"
    assert 3 <= len(first.handle) <= 32
    assert _linked_participant(engine, colleague)["id"] == first.id
    # Сирота не тронут: тот же хендл и ни с одной коллегой не связан.
    with engine.begin() as connection:
        orphan_handle, still_free = connection.execute(
            text(
                "SELECT p.handle, NOT EXISTS ("
                "  SELECT 1 FROM colleague c "
                "  WHERE c.participant_id = p.id"
                ") FROM participant p WHERE p.id = :id"
            ),
            {"id": orphan},
        ).one()
    assert orphan_handle == "ai_bob" and still_free

    with session_factory() as db:
        second = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague)
        )
    assert second.id == first.id


def test_archived_orphan_ai_participant_is_never_adopted(
    engine, session_factory
):
    """Архивный сиротский AI-участник так же недостижим: «архивность» не даёт
    права присваивать его личность другому коллеге."""

    owner = _seed_owner(engine)
    colleague = _insert_colleague(engine, owner, handle="bob")
    orphan = _insert_participant(engine, handle="ai_bob", kind="ai")
    with engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE participant SET archived_at = now() WHERE id = :id"
            ),
            {"id": orphan},
        )

    with session_factory() as db:
        participant = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague)
        )
        db.commit()

    assert participant.id != orphan
    assert participant.kind == "ai"
    assert participant.handle != "ai_bob"
    assert 3 <= len(participant.handle) <= 32
    assert _linked_participant(engine, colleague)["id"] == participant.id
    # Архивный сирота не привязан ни к кому.
    with engine.begin() as connection:
        still_free = connection.execute(
            text(
                "SELECT NOT EXISTS ("
                "  SELECT 1 FROM colleague c "
                "  WHERE c.participant_id = p.id"
                ") FROM participant p WHERE p.id = :id"
            ),
            {"id": orphan},
        ).scalar()
    assert still_free


def test_two_colleagues_never_share_an_orphan(engine, session_factory):
    """Два коллеги с пересечением производного хендла никогда не делят
    сиротский AI-участник: каждый получает собственную новую личность, и
    сирота остаётся без владельца."""

    owner = _seed_owner(engine)
    colleague_a = _insert_colleague(engine, owner, handle="shared")
    colleague_b = _insert_colleague(engine, owner, handle="shared-2")
    orphan = _insert_participant(engine, handle="ai_shared", kind="ai")

    with session_factory() as db:
        first = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague_a)
        )
        db.commit()
    # Базовый хендл «ai_shared» занят сиротой, поэтому «shared» уходит на
    # следующий детерминированный кандидат.
    assert first.id != orphan
    assert first.kind == "ai"
    assert first.handle != "ai_shared"
    assert _linked_participant(engine, colleague_a)["id"] == first.id

    with session_factory() as db:
        second = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague_b)
        )
        db.commit()
    assert second.id != orphan
    assert second.id != first.id
    assert _linked_participant(engine, colleague_b)["id"] == second.id

    # Сирота по-прежнему без владельца.
    with engine.begin() as connection:
        still_free = connection.execute(
            text(
                "SELECT NOT EXISTS ("
                "  SELECT 1 FROM colleague c "
                "  WHERE c.participant_id = p.id"
                ") FROM participant p WHERE p.id = :id"
            ),
            {"id": orphan},
        ).scalar()
        shared_count = connection.execute(
            text(
                "SELECT count(*) FROM ("
                "  SELECT participant_id FROM colleague "
                "  WHERE participant_id IS NOT NULL "
                "  GROUP BY participant_id HAVING count(*) > 1"
                ") AS duplicated"
            )
        ).scalar()
    assert still_free
    assert shared_count == 0


# --- Идемпотентность --------------------------------------------------------


def test_repeated_call_returns_the_same_participant(engine, session_factory):
    owner = _seed_owner(engine)
    colleague_id = _insert_colleague(engine, owner, handle="bob")

    with session_factory() as db:
        first = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague_id)
        )
        second = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague_id)
        )
        db.commit()
    assert first.id == second.id

    with session_factory() as db:
        third = colleague_runtime.ensure_colleague_participant(
            db, db.get(Colleague, colleague_id)
        )
    assert third.id == first.id

    with engine.begin() as connection:
        count = connection.execute(
            text(
                "SELECT count(*) FROM participant WHERE handle LIKE 'ai_%'"
            )
        ).scalar()
    assert count == 1


# --- Явные конфликты связи ---------------------------------------------------


def test_existing_link_to_human_participant_is_a_domain_error(
    engine, session_factory
):
    owner = _seed_owner(engine)
    human = _insert_participant(engine, handle="sneaky", kind="human")
    colleague_id = _insert_colleague(
        engine, owner, handle="bob", participant_id=human
    )

    with session_factory() as db:
        with pytest.raises(DomainError) as excinfo:
            colleague_runtime.ensure_colleague_participant(
                db, db.get(Colleague, colleague_id)
            )
    assert excinfo.value.reason_code == "colleague_participant_not_ai"
    # Связь не подменена молча.
    assert _linked_participant(engine, colleague_id)["id"] == human


def test_existing_link_to_foreign_ai_participant_is_a_domain_error(
    engine, session_factory
):
    """Защита сервиса для legacy-окна: до миграции 0019 связь «чужой AI»
    могла существовать в данных, и сервис обязан её явно отвергать.

    На актуальной схеме такой связи не может быть вовсе: уникальный индекс
    ``uq_colleague_participant`` блокирует её на уровне БД (см.
    ``test_unique_index_blocks_two_colleagues_on_one_participant``), поэтому
    воспроизводим состояние на схеме 0018 и возвращаемся на head в конце.
    """

    _downgrade_to_0018(engine)
    try:
        owner = _seed_owner(engine)
        colleague_a = _insert_colleague(engine, owner, handle="alice")
        colleague_b = _insert_colleague(engine, owner, handle="brian")

        with session_factory() as db:
            participant = colleague_runtime.ensure_colleague_participant(
                db, db.get(Colleague, colleague_a)
            )
            db.commit()

        with engine.begin() as connection:
            connection.execute(
                text(
                    "UPDATE colleague SET participant_id = :participant "
                    "WHERE id = :colleague"
                ),
                {"participant": participant.id, "colleague": colleague_b},
            )

        with session_factory() as db:
            with pytest.raises(DomainError) as excinfo:
                colleague_runtime.ensure_colleague_participant(
                    db, db.get(Colleague, colleague_b)
                )
        assert excinfo.value.reason_code == "colleague_participant_taken"
        with engine.begin() as connection:
            linked = connection.execute(
                text(
                    "SELECT participant_id FROM colleague WHERE id = :colleague"
                ),
                {"colleague": colleague_b},
            ).scalar()
        assert linked == participant.id
    finally:
        # Вернуть схему на head, чтобы автосвётка других тестов не сломалась.
        with engine.begin() as connection:
            connection.execute(text("UPDATE colleague SET participant_id = NULL"))
        command.upgrade(_alembic_config(), "head")


def test_unique_index_blocks_two_colleagues_on_one_participant(engine):
    owner = _seed_owner(engine)
    ai = _insert_participant(engine, handle="ai_shared", kind="ai")
    _insert_colleague(engine, owner, handle="alice", participant_id=ai)
    with engine.begin() as connection:
        with pytest.raises(DBAPIError):
            connection.execute(
                text(
                    "INSERT INTO colleague (id, name, handle, "
                    "participant_id, created_by) VALUES (gen_random_uuid(), "
                    "'Brian', 'brian', :participant, :created_by)"
                ),
                {"participant": ai, "created_by": owner},
            )


# --- Параллельное создание ---------------------------------------------------


def test_parallel_creation_of_colliding_colleagues(engine, session_factory):
    owner = _seed_owner(engine)
    colleague_a = _insert_colleague(engine, owner, handle=LONG_HANDLE_A)
    colleague_b = _insert_colleague(engine, owner, handle=LONG_HANDLE_B)
    barrier = threading.Barrier(2)

    def ensure(handle_id: uuid.UUID) -> tuple[uuid.UUID, str]:
        with session_factory() as db:
            colleague = db.get(Colleague, handle_id)
            barrier.wait()
            participant = colleague_runtime.ensure_colleague_participant(
                db, colleague
            )
            db.commit()
            return participant.id, participant.handle

    with ThreadPoolExecutor(max_workers=2) as executor:
        first, second = list(executor.map(ensure, [colleague_a, colleague_b]))

    assert first[0] != second[0]
    assert first[1] != second[1]
    assert _linked_participant(engine, colleague_a)["id"] == first[0]
    assert _linked_participant(engine, colleague_b)["id"] == second[0]
    with engine.begin() as connection:
        participants = connection.execute(
            text(
                "SELECT count(*) FROM participant p WHERE p.kind = 'ai' "
                "AND EXISTS (SELECT 1 FROM colleague c "
                "WHERE c.participant_id = p.id)"
            )
        ).scalar()
    assert participants == 2


# --- execute_run парковит выполнение при конфликте идентичности --------------


def test_execute_run_blocks_on_identity_conflict(
    client: TestClient, engine, session_factory, settings
):
    response = client.post(
        "/api/v1/auth/bootstrap",
        json={
            "handle": OWNER_HANDLE,
            "display_name": "Owner",
            "email": OWNER_EMAIL,
            "password": OWNER_PASSWORD,
        },
    )
    assert response.status_code == 201, response.text
    login = client.post(
        "/api/v1/auth/login",
        json={"email": OWNER_EMAIL, "password": OWNER_PASSWORD},
    )
    assert login.status_code == 200, login.text
    csrf = login.json()["csrf_token"]

    project = client.post(
        "/api/v1/projects",
        json={"slug": "alpha", "name": "Alpha"},
        headers={"X-CSRF-Token": csrf},
    ).json()["project"]
    discussion = client.post(
        f"/api/v1/projects/{project['id']}/discussions",
        json={"title": "Design"},
        headers={"X-CSRF-Token": csrf},
    ).json()["discussion"]

    owner_id = uuid.UUID(response.json()["participant"]["id"])
    human = _insert_participant(
        engine, handle="ai_intruder", kind="human", display_name="Intruder"
    )
    colleague = _insert_colleague(
        engine,
        owner_id,
        handle="corrupt",
        participant_id=human,
    )

    version = client.get(
        f"/api/v1/discussions/{discussion['id']}"
    ).json()["discussion"]["version"]
    message = client.post(
        f"/api/v1/discussions/{discussion['id']}/messages",
        json={"expected_version": version, "body": "@corrupt ответь"},
        headers={"X-CSRF-Token": csrf},
    )
    assert message.status_code == 201, message.text

    with engine.begin() as connection:
        run_id = connection.execute(
            text("SELECT id FROM colleague_run LIMIT 1")
        ).scalar_one()

    worker.run_once(
        session_factory, settings=settings, worker_id="worker-test"
    )

    with engine.begin() as connection:
        status, error_code = connection.execute(
            text(
                "SELECT status, error_code FROM colleague_run WHERE id = :id"
            ),
            {"id": run_id},
        ).one()
    assert status == "blocked"
    assert error_code == "colleague_participant_not_ai"
    # Связь не подменена: коллега по-прежнему указывает на human.
    assert _linked_participant(engine, colleague)["id"] == human
    with engine.begin() as connection:
        deny = connection.execute(
            text(
                "SELECT count(*) FROM audit_event WHERE action = 'colleague.run' "
                "AND result = 'deny' AND reason = 'colleague_participant_not_ai'"
            )
        ).scalar()
    assert deny == 1


# --- Миграция 0019: конфликтные данные ---------------------------------------


def _alembic_config() -> Config:
    return Config(str(BACKEND_DIR / "alembic.ini"))


def _index_exists(engine, name: str) -> bool:
    with engine.begin() as connection:
        return connection.execute(
            text("SELECT count(*) FROM pg_indexes WHERE indexname = :name"),
            {"name": name},
        ).scalar() > 0


def _downgrade_to_0018(engine) -> None:
    command.downgrade(_alembic_config(), "0018_one_system_secretary")
    assert not _index_exists(engine, "uq_colleague_participant")


def test_migration_rejects_duplicate_participant_links(engine):
    _downgrade_to_0018(engine)
    owner = _seed_owner(engine)
    ai = _insert_participant(engine, handle="ai_shared", kind="ai")
    _insert_colleague(engine, owner, handle="alice", participant_id=ai)
    _insert_colleague(engine, owner, handle="brian", participant_id=ai)

    with pytest.raises(RuntimeError, match="participant_id"):
        command.upgrade(_alembic_config(), "head")

    # Данные не изменены и индекс не создан: решение за оператором.
    with engine.begin() as connection:
        count = connection.execute(
            text(
                "SELECT count(*) FROM colleague "
                "WHERE participant_id = :participant"
            ),
            {"participant": ai},
        ).scalar()
    assert count == 2
    assert not _index_exists(engine, "uq_colleague_participant")

    # После ручного разрешения конфликта миграция проходит.
    with engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE colleague SET participant_id = NULL "
                "WHERE handle = 'brian'"
            )
        )
    command.upgrade(_alembic_config(), "head")
    assert _index_exists(engine, "uq_colleague_participant")


def test_migration_rejects_link_to_non_ai_participant(engine):
    _downgrade_to_0018(engine)
    owner = _seed_owner(engine)
    human = _insert_participant(engine, handle="ai_impersonator", kind="human")
    colleague = _insert_colleague(engine, owner, handle="alice", participant_id=human)

    with pytest.raises(RuntimeError, match="non-AI"):
        command.upgrade(_alembic_config(), "head")

    with engine.begin() as connection:
        kind = connection.execute(
            text(
                "SELECT p.kind FROM colleague c "
                "JOIN participant p ON p.id = c.participant_id "
                "WHERE c.id = :colleague"
            ),
            {"colleague": colleague},
        ).scalar()
    assert kind == "human"
    assert not _index_exists(engine, "uq_colleague_participant")

    with engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE colleague SET participant_id = NULL "
                "WHERE id = :colleague"
            ),
            {"colleague": colleague},
        )
    command.upgrade(_alembic_config(), "head")
    assert _index_exists(engine, "uq_colleague_participant")
