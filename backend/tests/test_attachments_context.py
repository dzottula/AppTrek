"""Attachments in the model context (UX-CHAT-02 C2): text quoting, vision
input, explicit refusal without vision, protocol encoding and estimates.

Integration scenarios run on PostgreSQL (``APPTREK_IT=1``) with the scripted
gateway from the colleague runtime module; the encode/estimate/fingerprint
checks at the bottom are pure unit tests and need no database.
"""

import base64
import hashlib
import json
import uuid

import pytest
from sqlalchemy import select

from app.config import Settings
from app.models.colleague_runtime import ColleagueRun
from app.models.collab import Discussion, Message
from app.models.gateway import Colleague
from app.models.project import Project
from app.services import attachments as attachments_service
from app.services import context as context_service
from app.services import management_chat as chat_service
from app.services.gateway import _digest_data_urls, active_revision, prompt_fingerprint
from app.services.model_protocol import encode
from app.services.output_limits import VISION_IMAGE_TOKENS, estimate_input_tokens
from test_attachments import (
    JPEG,
    PNG,
    headers,
    management_note,
    relogin_owner,
    staged_png,
    staged_text,
    strategy_send,
)
from test_colleague_runtime_integration import (
    _clean_database, _create_colleague, _create_config, _create_provider,
    _create_project, _run_worker, app, client, csrf_and_owner, engine, gateway,
    session_factory,
)
from test_dog01_colleague_lifecycle_integration import _add_member
from test_strategy_chat_integration import _project_with_roles

pytestmark = pytest.mark.integration


@pytest.fixture
def settings(postgres_url: str, tmp_path) -> Settings:
    return Settings(
        database_url=postgres_url,
        app_secret_key="unit-test-secret-key-for-attachments-context",
        session_cookie_secure=False,
        trust_forwarded_for=True,
        argon2_time_cost=2,
        argon2_memory_cost=16384,
        argon2_parallelism=2,
        gateway_egress_allowlist="127.0.0.1:9999",
        attachments_dir=str(tmp_path),
    )


def set_capabilities(client, csrf, config_id, capabilities):
    response = client.patch(f"/api/v1/model-configs/{config_id}",
                            headers=headers(csrf), json={"capabilities": capabilities})
    assert response.status_code == 200, response.text


def staged_named_text(client, csrf, pid, name, data):
    response = client.post(f"/api/v1/projects/{pid}/attachments",
                           headers=headers(csrf),
                           files={"file": (name, data, "text/plain")})
    assert response.status_code == 201, response.text
    return response.json()


def last_user_content(gateway):
    return gateway.calls[-1]["messages"][1]["content"]


def test_text_attachment_reaches_context_with_truncation(
    client, csrf_and_owner, settings, gateway, session_factory
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    channel, pid = setup["channel"], setup["project"]["id"]
    long_text = b"A" * 20000
    attachment = staged_named_text(client, csrf, pid, "big.txt", long_text)
    sent = strategy_send(client, channel, csrf,
                         body="Summarise the report.", attachment_ids=[attachment["id"]])
    assert sent.status_code == 201, sent.text
    gateway.queue = [{"content": "Summary ready."}]
    _run_worker(session_factory, settings, gateway)
    content = last_user_content(gateway)
    assert isinstance(content, str)
    assert "Summarise the report." in content
    assert (
        f"[вложение: big.txt, text/plain, 20000 байт]\n{'A' * 16000}\n"
        "[…текст вложения обрезан: показаны первые 16000 из 20000 символов]"
    ) in content
    assert "A" * 16001 not in content


def test_image_with_vision_sends_multimodal_user_content(
    client, csrf_and_owner, settings, gateway, session_factory
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    channel, pid = setup["channel"], setup["project"]["id"]
    set_capabilities(client, csrf, setup["config"]["id"], {"vision": True})
    image = staged_png(client, csrf, pid)
    sent = strategy_send(client, channel, csrf,
                         body="What is on the screenshot?", attachment_ids=[image["id"]])
    assert sent.status_code == 201, sent.text
    gateway.queue = [{"content": "A tiny red pixel."}]
    _run_worker(session_factory, settings, gateway)
    content = last_user_content(gateway)
    assert isinstance(content, list)
    assert content[0]["type"] == "text"
    assert "What is on the screenshot?" in content[0]["text"]
    assert len(content) == 2
    assert content[1]["type"] == "image_url"
    url = content[1]["image_url"]["url"]
    assert url.startswith("data:image/png;base64,")
    assert base64.b64decode(url.split(",", 1)[1]) == PNG
    view = client.get(channel).json()
    assert view["turns"][0]["status"] == "completed"


def test_image_without_vision_refused_before_message(
    client, csrf_and_owner, settings, gateway, session_factory
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    channel, pid = setup["channel"], setup["project"]["id"]
    set_capabilities(client, csrf, setup["config"]["id"], {})
    image = staged_png(client, csrf, pid)
    calls = len(gateway.calls)
    sent = strategy_send(client, channel, csrf,
                         body="Look at the diagram.", attachment_ids=[image["id"]])
    assert sent.status_code == 422, sent.text
    assert sent.json()["reason_code"] == "vision_unsupported"
    view = client.get(channel).json()
    assert view["messages"] == [] and view["turns"] == []
    assert len(gateway.calls) == calls
    with session_factory() as db:
        staged = db.get(attachments_service.Attachment, uuid.UUID(image["id"]))
        db.expunge(staged)
    assert staged.message_id is None


def test_management_vision_rules_per_intent(client, csrf_and_owner, settings, gateway,
                                            session_factory):
    csrf, owner = csrf_and_owner
    project = _create_project(client, csrf)
    pid, path = project["id"], "/api/v1/projects/" + project["id"]
    provider = _create_provider(client, csrf)
    config = _create_config(client, csrf, provider["id"])
    manager = _create_colleague(client, csrf, config["id"], handle="mlead")
    assert _add_member(client, csrf, project_id=pid,
                       participant_id=manager["participant_id"]).status_code == 201
    state = client.get(path + "/management/state").json()
    result = client.put(path + "/lead", headers=headers(csrf), json={
        "previous": owner, "candidate": manager["participant_id"], "version": 1,
    })
    assert result.status_code == 200, result.text
    set_capabilities(client, csrf, config["id"], {})
    url = path + "/management/channel"

    refused = management_note(client, url, csrf, body="Check the schedule.",
                              attachment_ids=[staged_png(client, csrf, pid)["id"]],
                              intent="request_reply")
    assert refused.status_code == 422 and refused.json()["reason_code"] == "vision_unsupported"
    assert client.get(url).json()["messages"] == []

    noted = management_note(client, url, csrf, body="Keep the screenshot for the record.",
                            attachment_ids=[staged_png(client, csrf, pid)["id"]],
                            intent="note")
    assert noted.status_code == 201, noted.text
    assert len(gateway.calls) == 0

    set_capabilities(client, csrf, config["id"], {"vision": True})
    asked = management_note(client, url, csrf, body="Analyse the screenshot.",
                            attachment_ids=[staged_png(client, csrf, pid)["id"]],
                            intent="request_reply")
    assert asked.status_code == 201, asked.text
    gateway.queue = [{"content": "It shows a single pixel."}]
    _run_worker(session_factory, settings, gateway)
    content = last_user_content(gateway)
    assert isinstance(content, list)
    assert any(part.get("type") == "image_url" for part in content)
    view = client.get(url).json()
    assert view["turn"]["status"] == "completed"
    bodies = [message["body"] for message in view["messages"]]
    assert "It shows a single pixel." in bodies


def test_build_context_blocks_run_without_vision(
    client, csrf_and_owner, settings, gateway, session_factory
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    channel, pid = setup["channel"], setup["project"]["id"]
    set_capabilities(client, csrf, setup["config"]["id"], {})
    image = staged_png(client, csrf, pid)
    # Send in bypass of the API endpoint: append and bind through the services.
    with session_factory() as db:
        project = db.get(Project, uuid.UUID(pid))
        thread = chat_service.open_channel(db, project, uuid.UUID(owner),
                                           kind=chat_service.STRATEGY_KIND)
        message = chat_service.append(db, thread, uuid.UUID(owner), "Look at the picture.")
        attachments_service.bind(db, project_id=uuid.UUID(pid), message=message,
                                 attachment_ids=[uuid.UUID(image["id"])])
        run = chat_service.schedule_strategy(db, project, thread, message, settings, "lead")
        db.commit()
        run_id = run.id
    gateway.queue = [{"content": "ignored"}]
    _run_worker(session_factory, settings, gateway)
    view = client.get(channel).json()
    assert [item["body"] for item in view["messages"]] == ["Look at the picture."]
    assert view["turns"][0]["status"] == "blocked"
    assert view["turns"][0]["reason"] == "vision_unsupported"
    with session_factory() as db:
        stored = db.get(ColleagueRun, run_id)
        db.expunge(stored)
    assert stored.status == "blocked" and stored.error_code == "vision_unsupported"

    # Direct build_context call raises the same explicit domain refusal.
    with session_factory() as db:
        run = db.get(ColleagueRun, run_id)
        colleague = db.get(Colleague, run.colleague_id)
        revision = active_revision(db, colleague.id)
        discussion = db.get(Discussion, run.discussion_id)
        trigger = db.get(Message, run.trigger_message_id)
        with pytest.raises(Exception) as exc_info:
            context_service.build_context(
                db, run=run, colleague=colleague, revision=revision, discussion=discussion,
                trigger_message=trigger, settings=settings, now=run.created_at,
                step=1, persist=False,
            )
        assert getattr(exc_info.value, "reason_code", None) == "vision_unsupported"


def test_history_images_stay_out_of_payload_text_stays_in(
    client, csrf_and_owner, settings, gateway, session_factory
):
    csrf, owner = csrf_and_owner
    setup = _project_with_roles(client, csrf, owner)
    channel, pid = setup["channel"], setup["project"]["id"]
    set_capabilities(client, csrf, setup["config"]["id"], {"vision": True})
    image = staged_png(client, csrf, pid)
    report = staged_text(client, csrf, pid)
    first = strategy_send(client, channel, csrf, body="First question with files.",
                          attachment_ids=[image["id"], report["id"]])
    assert first.status_code == 201, first.text
    gateway.queue = [{"content": "Noted the files."}]
    _run_worker(session_factory, settings, gateway)
    second = strategy_send(client, channel, csrf, body="Second question without files.")
    assert second.status_code == 201, second.text
    gateway.queue = [{"content": "Second answer."}]
    _run_worker(session_factory, settings, gateway)
    content = last_user_content(gateway)
    assert isinstance(content, str)
    assert "data:image/png;base64" not in content
    assert "[вложение: report one.txt, text/plain, 11 байт]" in content
    assert "report body" in content


def test_encode_multimodal_and_string_paths_unchanged():
    parts = [
        {"type": "text", "text": "Describe"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}},
    ]
    system_user = [
        {"role": "system", "content": "rule"},
        {"role": "user", "content": parts},
    ]
    path, wire = encode("openai_responses", dict(model="m", messages=system_user))
    assert path == "/responses"
    assert wire["instructions"] == "rule"
    assert wire["input"] == [{"role": "user", "content": [
        {"type": "input_text", "text": "Describe"},
        {"type": "input_image", "image_url": "data:image/png;base64,QUJD"},
    ]}]
    path, wire = encode("anthropic_messages",
                        dict(model="m", max_tokens=9, messages=system_user))
    assert path == "/messages"
    assert wire["system"] == "rule"
    assert wire["messages"] == [{"role": "user", "content": [
        {"type": "text", "text": "Describe"},
        {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                     "data": "QUJD"}},
    ]}]
    multimodal = dict(model="m", messages=system_user)
    path, wire = encode("openai_compatible", multimodal)
    assert path == "/chat/completions" and wire is multimodal
    assert wire["messages"][1]["content"] is parts

    plain = [
        {"role": "system", "content": "rule"},
        {"role": "user", "content": "ping"},
    ]
    _, wire = encode("openai_compatible", dict(model="m", max_tokens=5, messages=plain))
    assert wire == dict(model="m", max_tokens=5, messages=plain)
    _, wire = encode("openai_responses", dict(model="m", messages=plain))
    assert wire == {"model": "m", "instructions": "rule", "store": False,
                    "input": [{"role": "user", "content": "ping"}]}
    _, wire = encode("anthropic_messages",
                     dict(model="m", max_tokens=7, messages=plain))
    assert wire == {"model": "m", "system": "rule",
                    "messages": [{"role": "user", "content": "ping"}], "max_tokens": 7}


def test_estimate_counts_markers_and_fixed_image_tokens():
    def image_message(size):
        payload = base64.b64encode(b"\x89PNG" + b"\x00" * size).decode()
        return [{"role": "user", "content": [
            {"type": "text", "text": "Describe"},
            {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{payload}"}},
        ]}]

    small = estimate_input_tokens("openai_compatible", image_message(1000), None)
    big = estimate_input_tokens("openai_compatible", image_message(900000), None)
    assert small == big
    equivalent = estimate_input_tokens(
        "openai_compatible", [{"role": "user", "content": "Describe\n[image]"}], None
    )
    assert big == equivalent + VISION_IMAGE_TOKENS
    text_only = estimate_input_tokens(
        "openai_compatible", [{"role": "user", "content": "Describe"}], None
    )
    assert text_only < big


def test_prompt_fingerprint_normalizes_images_keeps_plain_strings():
    legacy = [{"role": "user", "content": "hello"}]
    expected = hashlib.sha256(
        json.dumps(legacy, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    assert prompt_fingerprint(legacy) == expected

    def image_message(size, seed):
        payload = base64.b64encode(seed + b"\x00" * size).decode()
        return [{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{payload}"}},
        ]}]

    small, big, different = image_message(10, b"A"), image_message(100000, b"A"), image_message(10, b"B")
    fp_small, fp_big, fp_diff = (
        prompt_fingerprint(small), prompt_fingerprint(big), prompt_fingerprint(different)
    )
    # Different payloads stay distinguishable and the value is stable.
    assert fp_small != fp_diff and fp_big != fp_diff
    assert prompt_fingerprint(small) == fp_small
    raw = hashlib.sha256(
        json.dumps(small, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    assert fp_small != raw
    # Normalized data URLs carry only the payload digest: their length (and
    # therefore the fingerprint input) never grows with the image size.
    prefix = "data:image/png;base64,sha256:"
    norm_small = _digest_data_urls(small)[0]["content"][0]["image_url"]["url"]
    norm_big = _digest_data_urls(big)[0]["content"][0]["image_url"]["url"]
    assert len(norm_small) == len(norm_big) == len(prefix) + 64
    assert norm_small == prefix + hashlib.sha256(b"A" + b"\x00" * 10).hexdigest()
    assert norm_big == prefix + hashlib.sha256(b"A" + b"\x00" * 100000).hexdigest()
    assert all(len(fp) == 64 for fp in (fp_small, fp_big, fp_diff))


def raw_fingerprint(messages):
    return hashlib.sha256(
        json.dumps(messages, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()


def test_prompt_fingerprint_plain_text_with_data_url_stays_raw():
    # CR-04: a message text that literally contains a data URL is never
    # decoded; the fingerprint equals the raw serialization.
    messages = [
        {"role": "system", "content": "rule mentioning data:image/png;base64,CCCC"},
        {"role": "user", "content": "See data:image/png;base64,AAAA and "
                                    "data:image/jpeg;base64,BBBB inline."},
    ]
    assert prompt_fingerprint(messages) == raw_fingerprint(messages)


def test_prompt_fingerprint_text_parts_and_tool_messages_stay_raw():
    messages = [
        {"role": "user", "content": [
            {"type": "text", "text": "Inline data:image/png;base64,AAAA in a part."},
        ]},
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "t1", "type": "function",
             "function": {"name": "f", "arguments": '{"u":"data:image/png;base64,AAAA"}'}},
        ]},
        {"role": "tool", "tool_call_id": "t1", "content": "data:image/png;base64,AAAA"},
    ]
    assert prompt_fingerprint(messages) == raw_fingerprint(messages)


def test_prompt_fingerprint_digests_only_structured_image_parts():
    def image_messages(payload):
        return [{"role": "user", "content": [
            {"type": "text", "text": "Describe data:image/png;base64,AAAA"},
            {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{payload}"}},
        ]}]

    png = base64.b64encode(PNG).decode()
    jpeg = base64.b64encode(JPEG).decode()
    first, second, other = image_messages(png), image_messages(png), image_messages(jpeg)
    fp_first, fp_other = prompt_fingerprint(first), prompt_fingerprint(other)
    assert fp_first != raw_fingerprint(first)
    assert fp_first == prompt_fingerprint(second)
    assert fp_first != fp_other
    assert fp_first != prompt_fingerprint([{"role": "user", "content": "Describe"}])


def test_prompt_fingerprint_survives_invalid_base64():
    messages = [{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,!!!not-base64!!"}},
    ]}]
    fingerprint = prompt_fingerprint(messages)
    assert len(fingerprint) == 64
    assert fingerprint == prompt_fingerprint(messages)
    assert fingerprint != raw_fingerprint(messages)


def test_prompt_fingerprint_image_difference_is_detected():
    def messages_with(seed):
        payload = base64.b64encode(seed + b"\x00" * 32).decode()
        return [
            {"role": "user", "content": "Look."},
            {"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{payload}"}},
            ]},
        ]

    assert prompt_fingerprint(messages_with(b"A")) != prompt_fingerprint(messages_with(b"B"))
    assert prompt_fingerprint(messages_with(b"A")) == prompt_fingerprint(messages_with(b"A"))
