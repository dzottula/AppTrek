"""Unit tests for the OpenAI Responses API text-stream parser (TZ-CHAT-01).

All inputs are synthetic SSE lines: no network, no tokens, no database.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Iterator
from typing import Any

import pytest

from app.services.chat_stream import (
    ERROR_CODES,
    MAX_EVENT_CHARS,
    MAX_STREAM_CHARS,
    StreamError,
    parse_text_stream,
)


# --- helpers ---------------------------------------------------------------


def delta_event(text: str, **extra: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "type": "response.output_text.delta",
        "item_id": "msg_1",
        "output_index": 0,
        "content_index": 0,
        "sequence_number": 2,
        "delta": text,
        "logprobs": [],
    }
    payload.update(extra)
    return payload


def message_item(*texts: str) -> dict[str, Any]:
    return {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "status": "completed",
        "content": [
            {"type": "output_text", "text": text, "annotations": [], "logprobs": []}
            for text in texts
        ],
    }


def completed_event(*texts: str, **response_fields: Any) -> dict[str, Any]:
    if "output" not in response_fields:
        response_fields["output"] = [message_item(*texts)] if texts else []
    response: dict[str, Any] = {
        "id": "resp_1",
        "object": "response",
        "status": "completed",
        "error": None,
        "incomplete_details": None,
    }
    response.update(response_fields)
    return {"type": "response.completed", "response": response}


def failed_event(error: Any = None, **response_fields: Any) -> dict[str, Any]:
    response: dict[str, Any] = {
        "id": "resp_1",
        "object": "response",
        "status": "failed",
        "error": error,
        "incomplete_details": None,
        "output": [],
    }
    response.update(response_fields)
    return {"type": "response.failed", "response": response}


def incomplete_event(
    reason: str | None = "max_output_tokens", *, error: Any = None
) -> dict[str, Any]:
    response: dict[str, Any] = {
        "id": "resp_1",
        "object": "response",
        "status": "incomplete",
        "error": error,
        "incomplete_details": {"reason": reason} if reason is not None else None,
        "output": [],
    }
    return {"type": "response.incomplete", "response": response}


def error_event(
    code: Any = "server_error",
    *,
    message: str = "provider failure detail",
    **extra: Any,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "type": "error",
        "code": code,
        "message": message,
        "param": None,
        "sequence_number": 3,
    }
    payload.update(extra)
    return payload


def event_lines(payload: dict[str, Any], *, event: str | None = None) -> list[str]:
    lines: list[str] = []
    if event is not None:
        lines.append(f"event: {event}")
    raw = json.dumps(payload, ensure_ascii=False)
    lines.extend(f"data: {part}" for part in raw.split("\n"))
    lines.append("")
    return lines


def sse_stream(*payloads: dict[str, Any]) -> list[str]:
    lines: list[str] = []
    for payload in payloads:
        event_type = payload.get("type")
        lines.extend(
            event_lines(
                payload, event=event_type if isinstance(event_type, str) else None
            )
        )
    return lines


def expect_code(
    code: str, lines: Iterable[str], *, max_chars: int = 1000
) -> StreamError:
    with pytest.raises(StreamError) as excinfo:
        parse_text_stream(lines, max_chars=max_chars)
    error = excinfo.value
    assert error.code == code
    return error


# --- happy path ------------------------------------------------------------


def test_parses_deltas_and_completed_without_duplication() -> None:
    lines = sse_stream(
        {"type": "response.created", "response": {"id": "resp_1"}},
        {"type": "response.in_progress", "response": {"id": "resp_1"}},
        delta_event("Привет, "),
        delta_event("мир!"),
        completed_event("Привет, мир!"),
    )
    assert parse_text_stream(lines, max_chars=100) == "Привет, мир!"


def test_ignores_comments_metadata_fields_and_blank_lines() -> None:
    lines = [
        ": keep-alive",
        "",
        "event: response.created",
        "id: 42",
        "retry: 1500",
        "unknown-field: ignored",
        'data: {"type": "response.created", "response": {"id": "resp_1"}}',
        "",
        "",
        ": another comment between events",
        "event: response.output_text.delta",
        "data: " + json.dumps(delta_event("ok"), ensure_ascii=False),
        "",
        "id: 43",
        "data: " + json.dumps(delta_event("!"), ensure_ascii=False),
        "",
        "data: " + json.dumps(completed_event("ok!"), ensure_ascii=False),
        "",
    ]
    assert parse_text_stream(lines, max_chars=20) == "ok!"


def test_multiple_data_lines_are_joined_with_newline() -> None:
    lines = [
        'data: {"type": "response.output_text.delta",',
        'data:  "delta": "joined"}',
        "",
        "data: " + json.dumps(completed_event("joined"), ensure_ascii=False),
        "",
    ]
    assert parse_text_stream(lines, max_chars=100) == "joined"


def test_data_field_without_space_after_colon() -> None:
    lines = [
        "data:" + json.dumps(delta_event("tight"), ensure_ascii=False),
        "",
        "data:" + json.dumps(completed_event("tight"), ensure_ascii=False),
        "",
    ]
    assert parse_text_stream(lines, max_chars=100) == "tight"


def test_bom_and_crlf_are_tolerated() -> None:
    lines = [
        "\ufeffdata: " + json.dumps(delta_event("line1\nline2"), ensure_ascii=False) + "\r",
        "\r",
        "data: " + json.dumps(completed_event("line1\nline2"), ensure_ascii=False) + "\r",
        "\r",
    ]
    assert parse_text_stream(lines, max_chars=100) == "line1\nline2"


def test_completed_only_without_deltas_returns_text() -> None:
    lines = sse_stream(completed_event("answer without deltas"))
    assert parse_text_stream(lines, max_chars=100) == "answer without deltas"


def test_empty_completed_returns_empty_text() -> None:
    assert parse_text_stream(sse_stream(completed_event()), max_chars=10) == ""
    empty_message = completed_event(output=[message_item()])
    assert parse_text_stream(sse_stream(empty_message), max_chars=10) == ""


def test_empty_delta_strings_are_allowed() -> None:
    lines = sse_stream(delta_event(""), delta_event(""), completed_event(output=[message_item()]))
    assert parse_text_stream(lines, max_chars=10) == ""


def test_done_marker_after_completed_is_accepted() -> None:
    lines = sse_stream(delta_event("done"), completed_event("done"))
    lines.extend(["data: [DONE]", ""])
    assert parse_text_stream(lines, max_chars=50) == "done"
    lines_with_spaces = sse_stream(delta_event("done"), completed_event("done"))
    lines_with_spaces.extend(["data:  [DONE]  ", ""])
    assert parse_text_stream(lines_with_spaces, max_chars=50) == "done"


def test_generator_input_is_supported() -> None:
    def gen() -> Iterator[str]:
        yield from sse_stream(delta_event("a"), delta_event("b"), completed_event("ab"))

    assert parse_text_stream(gen(), max_chars=10) == "ab"


@pytest.mark.parametrize("ensure_ascii", [False, True])
def test_unicode_text_is_preserved_exactly(ensure_ascii: bool) -> None:
    text = "Привет, 世界! 👋🏽 e\u0301 — «кавычки»"
    first, second = text[:9], text[9:]
    lines: list[str] = []
    for payload in (
        delta_event(first),
        delta_event(second),
        completed_event(text),
    ):
        lines.append("data: " + json.dumps(payload, ensure_ascii=ensure_ascii))
        lines.append("")
    assert parse_text_stream(lines, max_chars=len(text)) == text


def test_max_chars_counts_unicode_characters_not_bytes() -> None:
    text = "Ёжик 🦔"
    lines = sse_stream(delta_event(text), completed_event(text))
    assert parse_text_stream(lines, max_chars=len(text)) == text
    expect_code("limit", lines, max_chars=len(text) - 1)


def test_multiple_messages_and_parts_are_concatenated() -> None:
    output = [
        message_item("one ", "two "),
        {"id": "rs_1", "type": "reasoning", "status": "completed", "summary": []},
        message_item("three"),
    ]
    lines = sse_stream(
        delta_event("one "),
        delta_event("two "),
        delta_event("three"),
        completed_event(output=output),
    )
    assert parse_text_stream(lines, max_chars=50) == "one two three"


# --- malformed streams -----------------------------------------------------


@pytest.mark.parametrize("raw", ["{not json", '["array"]', '"string"', "42", "null"])
def test_invalid_json_or_non_object_payload_is_malformed(raw: str) -> None:
    expect_code("malformed", [f"data: {raw}", ""])


@pytest.mark.parametrize(
    "payload",
    [
        {"delta": "no type"},
        {"type": 5},
        {"type": ""},
        {"type": None},
    ],
)
def test_missing_or_invalid_event_type_is_malformed(payload: dict[str, Any]) -> None:
    expect_code("malformed", sse_stream(payload))


@pytest.mark.parametrize(
    "payload",
    [
        {"type": "response.output_text.delta"},
        {"type": "response.output_text.delta", "delta": None},
        {"type": "response.output_text.delta", "delta": 5},
        {"type": "response.output_text.delta", "delta": ["a"]},
    ],
)
def test_delta_event_with_invalid_delta_is_malformed(
    payload: dict[str, Any],
) -> None:
    expect_code("malformed", sse_stream(delta_event("ok"), payload))


@pytest.mark.parametrize(
    "event",
    [
        {"type": "response.completed"},
        {"type": "response.completed", "response": None},
        {"type": "response.completed", "response": []},
        completed_event(output=None),
        completed_event(output={}),
        completed_event(output=["message"]),
        completed_event(output=[{"type": ""}]),
        completed_event(output=[{"type": "message"}]),
        completed_event(output=[{"type": "message", "content": "text"}]),
        completed_event(output=[{"type": "message", "content": ["text"]}]),
        completed_event(output=[{"type": "message", "content": [{"text": "x"}]}]),
        completed_event(
            output=[
                {
                    "type": "message",
                    "content": [{"type": "output_text", "text": 5}],
                }
            ]
        ),
        completed_event(
            output=[
                {
                    "type": "message",
                    "content": [{"type": "output_text", "text": None}],
                }
            ]
        ),
        completed_event("ok", status=7),
        completed_event("ok", status="in_progress"),
    ],
)
def test_completed_event_with_broken_shape_is_malformed(
    event: dict[str, Any],
) -> None:
    expect_code("malformed", sse_stream(delta_event("ok"), event))


@pytest.mark.parametrize(
    "event",
    [
        {"type": "response.output_item.added"},
        {"type": "response.output_item.added", "item": []},
        {"type": "response.output_item.added", "item": {}},
        {"type": "response.output_item.added", "item": {"type": 5}},
        {"type": "response.output_item.done", "item": {"type": "message", "content": "x"}},
    ],
)
def test_output_item_event_with_broken_shape_is_malformed(
    event: dict[str, Any],
) -> None:
    expect_code("malformed", sse_stream(event))


def test_deltas_not_matching_completed_text_is_malformed() -> None:
    lines = sse_stream(
        delta_event("streamed"),
        completed_event("different"),
    )
    error = expect_code("malformed", lines)
    assert "streamed" not in str(error)
    assert "different" not in str(error)


def test_completed_without_text_after_deltas_is_malformed() -> None:
    expect_code("malformed", sse_stream(delta_event("partial"), completed_event()))


def test_blank_data_event_is_ignored() -> None:
    lines = ["data:", "", "data:   ", ""]
    lines.extend(sse_stream(delta_event("ok"), completed_event("ok")))
    assert parse_text_stream(lines, max_chars=10) == "ok"


# --- incomplete / aborted streams -----------------------------------------


def test_empty_stream_is_incomplete() -> None:
    expect_code("incomplete", [])
    expect_code("incomplete", ["", "", ": only a comment", ""])


def test_deltas_without_completed_are_incomplete() -> None:
    expect_code("incomplete", sse_stream(delta_event("partial")))


def test_eof_with_unterminated_completed_event_is_incomplete() -> None:
    lines = sse_stream(delta_event("partial"))
    raw = json.dumps(completed_event("partial"), ensure_ascii=False)
    lines.append(f"data: {raw}")
    # No trailing blank line: the buffered event is discarded per SSE rules.
    expect_code("incomplete", lines)


def test_abort_in_the_middle_of_json_is_incomplete() -> None:
    lines = [
        'data: {"type": "response.output_text.delta", "delta": "half',
    ]
    expect_code("incomplete", lines)


def test_done_marker_without_completed_is_incomplete() -> None:
    lines = sse_stream(delta_event("partial"))
    lines.extend(["data: [DONE]", ""])
    expect_code("incomplete", lines)
    expect_code("incomplete", ["data: [DONE]", ""])


def test_iterator_failure_is_incomplete_without_leaking_exception() -> None:
    def broken() -> Iterator[str]:
        yield from sse_stream(delta_event("partial"))
        raise RuntimeError("SECRET PROVIDER BODY")

    with pytest.raises(StreamError) as excinfo:
        parse_text_stream(broken(), max_chars=100)
    error = excinfo.value
    assert error.code == "incomplete"
    assert "SECRET" not in str(error)
    assert "SECRET" not in repr(error)
    assert error.__cause__ is None
    assert error.__context__ is None


def test_non_string_line_is_malformed() -> None:
    expect_code("malformed", [b'data: {"type": "response.created"}', ""])  # type: ignore[list-item]


# --- failed / incomplete / error events -----------------------------------


@pytest.mark.parametrize(
    "reason",
    ["max_output_tokens", "max_messages", "reasoning_deadline_exceeded", "steered", "unknown"],
)
def test_response_incomplete_event_is_incomplete(reason: str) -> None:
    lines = sse_stream(delta_event("partial"), incomplete_event(reason))
    error = expect_code("incomplete", lines)
    assert "partial" not in str(error)


def test_response_incomplete_content_filter_is_refused() -> None:
    lines = sse_stream(delta_event("partial"), incomplete_event("content_filter"))
    expect_code("refused", lines)


def test_response_incomplete_with_error_uses_error_classification() -> None:
    event = incomplete_event("max_output_tokens", error={"code": "insufficient_quota"})
    expect_code("quota", sse_stream(event))


def test_response_failed_is_provider_error_without_code() -> None:
    expect_code("provider_error", sse_stream(failed_event()))
    expect_code(
        "provider_error",
        sse_stream(failed_event({"code": "server_error", "message": "boom"})),
    )


@pytest.mark.parametrize(
    ("error_obj", "expected"),
    [
        ({"code": "rate_limit_exceeded"}, "rate_limited"),
        ({"code": "insufficient_quota"}, "quota"),
        ({"code": "invalid_api_key"}, "auth"),
        ({"type": "authentication_error"}, "auth"),
        ({"code": "content_policy_violation"}, "refused"),
        ({"code": "server_error"}, "provider_error"),
    ],
)
def test_response_failed_error_code_mapping(
    error_obj: dict[str, Any], expected: str
) -> None:
    lines = sse_stream(delta_event("partial"), failed_event(error_obj))
    error = expect_code(expected, lines)
    assert "partial" not in str(error)


def test_response_failed_with_nested_error_type() -> None:
    event = failed_event(
        {"type": "insufficient_quota", "message": "quota SECRET"}
    )
    error = expect_code("quota", sse_stream(event))
    assert "SECRET" not in str(error)


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        (error_event("server_error"), "provider_error"),
        (error_event("invalid_prompt"), "provider_error"),
        (error_event("rate_limit_exceeded"), "rate_limited"),
        (error_event("too_many_requests"), "rate_limited"),
        (error_event("insufficient_quota"), "quota"),
        (error_event("subscription_sharing_usage_limit_exceeded"), "quota"),
        (error_event("usage_limit_reached"), "quota"),
        (error_event("invalid_api_key"), "auth"),
        (error_event("authentication_error"), "auth"),
        (error_event("user_not_eligible"), "auth"),
        (error_event("token_expired"), "auth"),
        (error_event("content_policy_violation"), "refused"),
        (error_event("", message="empty code"), "provider_error"),
        (
            {"type": "error", "error": {"type": "invalid_request_error"}},
            "provider_error",
        ),
        (error_event("server_error", status=401), "auth"),
        (error_event("server_error", status=402), "quota"),
        (error_event("server_error", status=429), "rate_limited"),
        (error_event(429), "rate_limited"),
        (error_event(401), "auth"),
        (error_event(None, message="unknown error"), "provider_error"),
        (
            {
                "type": "error",
                "error": {"type": "rate_limit_error", "code": "rate_limit_exceeded"},
                "message": "nested error SECRET",
            },
            "rate_limited",
        ),
        (
            {
                "type": "error",
                "error": {"type": "invalid_request_error", "code": "insufficient_quota"},
            },
            "quota",
        ),
    ],
)
def test_error_event_classification(payload: dict[str, Any], expected: str) -> None:
    lines = sse_stream(delta_event("partial"), payload)
    error = expect_code(expected, lines)
    assert "partial" not in str(error)
    assert "SECRET" not in str(error)


def test_completed_event_with_failed_status_classifies_error() -> None:
    event = completed_event(status="failed", error={"code": "insufficient_quota"})
    expect_code("quota", sse_stream(delta_event("partial"), event))
    generic = completed_event(status="failed", error={"code": "server_error"})
    expect_code("provider_error", sse_stream(generic))
    cancelled = completed_event(status="cancelled")
    expect_code("incomplete", sse_stream(cancelled))
    filtered = completed_event(status="incomplete", incomplete_details={"reason": "content_filter"})
    expect_code("refused", sse_stream(filtered))
    truncated = completed_event(
        status="incomplete", incomplete_details={"reason": "max_output_tokens"}
    )
    expect_code("incomplete", sse_stream(truncated))


def test_completed_event_with_error_field_is_not_returned() -> None:
    event = completed_event("partial text", error={"code": "server_error"})
    error = expect_code("provider_error", sse_stream(delta_event("partial text"), event))
    assert "partial text" not in str(error)


def test_completed_event_without_status_is_accepted() -> None:
    event = completed_event("ok")
    del event["response"]["status"]  # type: ignore[misc]
    assert parse_text_stream(sse_stream(event), max_chars=10) == "ok"


# --- refusal ---------------------------------------------------------------


def test_refusal_delta_is_refused_and_returns_no_partial_text() -> None:
    lines = sse_stream(
        delta_event("partial "),
        {
            "type": "response.refusal.delta",
            "item_id": "msg_1",
            "output_index": 0,
            "content_index": 0,
            "delta": "I cannot help with SECRET",
            "sequence_number": 3,
        },
        completed_event("partial "),
    )
    error = expect_code("refused", lines)
    assert "partial" not in str(error)
    assert "SECRET" not in str(error)


def test_refusal_done_is_refused() -> None:
    event = {"type": "response.refusal.done", "refusal": "SECRET refusal text"}
    expect_code("refused", sse_stream(delta_event("partial"), event))


def test_content_part_refusal_event_is_refused() -> None:
    for event_type in ("response.content_part.added", "response.content_part.done"):
        event = {
            "type": event_type,
            "part": {"type": "refusal", "refusal": "SECRET refusal text"},
        }
        expect_code("refused", sse_stream(delta_event("partial"), event))


def test_message_item_with_refusal_part_in_completed_is_refused() -> None:
    output = [
        {
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "content": [{"type": "refusal", "refusal": "SECRET refusal text"}],
        }
    ]
    lines = sse_stream(delta_event("partial"), completed_event(output=output))
    expect_code("refused", lines)


def test_output_item_done_refusal_message_is_refused() -> None:
    event = {
        "type": "response.output_item.done",
        "output_index": 0,
        "item": {
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "content": [{"type": "refusal", "refusal": "SECRET"}],
        },
    }
    expect_code("refused", sse_stream(event))


# --- tool calls ------------------------------------------------------------


def test_function_call_item_added_is_tool_call() -> None:
    event = {
        "type": "response.output_item.added",
        "output_index": 0,
        "item": {"id": "fc_1", "type": "function_call", "name": "shell"},
    }
    expect_code("tool_call", sse_stream(delta_event("partial"), event))


@pytest.mark.parametrize(
    "event_type",
    [
        "response.function_call_arguments.delta",
        "response.function_call_arguments.done",
        "response.custom_tool_call_input.delta",
        "response.custom_tool_call_input.done",
        "response.mcp_call.in_progress",
        "response.code_interpreter_call.code.delta",
        "response.web_search_call.searching",
        "response.file_search_call.searching",
        "response.image_generation_call.generating",
        "response.local_shell_call.in_progress",
    ],
)
def test_tool_call_stream_events_are_tool_call(event_type: str) -> None:
    event = {"type": event_type, "delta": "SECRET tool args", "arguments": "SECRET"}
    expect_code("tool_call", sse_stream(delta_event("partial"), event))


@pytest.mark.parametrize(
    "item_type",
    [
        "function_call",
        "function_call_output",
        "custom_tool_call",
        "computer_call",
        "local_shell_call",
        "web_search_call",
        "file_search_call",
        "code_interpreter_call",
        "image_generation_call",
        "mcp_call",
        "mcp_approval_request",
        "tool_search_call",
        "unknown_future_action",
    ],
)
def test_completed_with_tool_call_item_is_tool_call(item_type: str) -> None:
    lines = sse_stream(
        delta_event("partial"),
        completed_event(
            "partial",
            output=[message_item("partial"), {"id": "x", "type": item_type}],
        ),
    )
    expect_code("tool_call", lines)


def test_reasoning_and_compaction_items_are_ignored() -> None:
    output = [
        {"id": "rs_1", "type": "reasoning", "summary": [{"type": "summary_text", "text": "think"}]},
        {"id": "cmp_1", "type": "compaction", "encrypted_content": "opaque"},
        message_item("final"),
    ]
    lines = sse_stream(
        delta_event("final"),
        completed_event(output=output),
    )
    assert parse_text_stream(lines, max_chars=20) == "final"


# --- unknown / lifecycle events -------------------------------------------


def test_unknown_and_lifecycle_events_are_ignored() -> None:
    lines: list[str] = []
    lines += sse_stream(
        {"type": "response.created", "response": {"id": "resp_1"}},
        {"type": "response.in_progress", "response": {"id": "resp_1"}},
        {"type": "response.queued", "response": {"id": "resp_1"}},
        {"type": "response.output_item.added", "item": {"type": "message", "content": []}},
        {"type": "response.content_part.added", "part": {"type": "output_text", "text": ""}},
        {
            "type": "response.reasoning_summary_text.delta",
            "delta": "hidden reasoning",
        },
        {
            "type": "response.reasoning_text.delta",
            "delta": "hidden reasoning 2",
        },
        {"type": "response.output_text.done", "text": "ignored done text"},
        {"type": "response.some_future_lifecycle_event", "value": 1},
        delta_event("visible"),
        {
            "type": "response.output_item.done",
            "item": {
                "id": "msg_1",
                "type": "message",
                "content": [
                    {"type": "output_text", "text": "visible"},
                    {"type": "some_future_part", "data": "ignored"},
                ],
            },
        },
        completed_event("visible"),
    )
    assert parse_text_stream(lines, max_chars=20) == "visible"


# --- limits ----------------------------------------------------------------


def test_max_chars_exceeded_on_deltas_is_limit() -> None:
    lines = sse_stream(delta_event("abc"), delta_event("def"), completed_event("abcdef"))
    error = expect_code("limit", lines, max_chars=5)
    assert "abc" not in str(error)
    assert "abcdef" not in repr(error)


def test_max_chars_exact_boundary_is_allowed() -> None:
    lines = sse_stream(delta_event("abc"), delta_event("de"), completed_event("abcde"))
    assert parse_text_stream(lines, max_chars=5) == "abcde"


def test_max_chars_exceeded_in_completed_only_is_limit() -> None:
    lines = sse_stream(completed_event("too long"))
    expect_code("limit", lines, max_chars=3)


def test_zero_max_chars_allows_only_empty_answer() -> None:
    empty = sse_stream(delta_event(""), completed_event(output=[message_item()]))
    assert parse_text_stream(empty, max_chars=0) == ""
    expect_code("limit", sse_stream(delta_event("a"), completed_event("a")), max_chars=0)


def test_event_size_limit() -> None:
    huge = delta_event("a" * (MAX_EVENT_CHARS + 10))
    lines = ["data: " + json.dumps(huge, ensure_ascii=False), ""]
    expect_code("limit", lines, max_chars=10_000_000)


def test_stream_size_limit_counts_all_lines() -> None:
    comment = ":" + "x" * 99_999  # 100_000 chars per line

    def flood() -> Iterator[str]:
        while True:
            yield comment

    expect_code("limit", flood(), max_chars=10_000_000)


def test_stream_size_limit_is_bounded_below_event_limit_product() -> None:
    # Two realistic sized events are far below the whole-stream cap.
    chunk = "y" * 1000
    lines = sse_stream(
        delta_event(chunk),
        delta_event(chunk),
        completed_event(chunk + chunk),
    )
    assert len("\n".join(lines)) < MAX_STREAM_CHARS
    assert parse_text_stream(lines, max_chars=5000) == chunk + chunk


# --- exception hygiene and API validation ---------------------------------


@pytest.mark.parametrize(
    ("code", "payload"),
    [
        ("malformed", {"type": "response.completed", "response": "SECRET payload"}),
        ("provider_error", error_event("server_error", message="SECRET message")),
        (
            "rate_limited",
            failed_event({"code": "rate_limit_exceeded", "message": "SECRET failure"}),
        ),
        (
            "refused",
            {"type": "response.refusal.delta", "delta": "SECRET refusal"},
        ),
        (
            "tool_call",
            {
                "type": "response.output_item.added",
                "item": {"type": "function_call", "arguments": "SECRET args"},
            },
        ),
    ],
)
def test_exceptions_never_store_event_content(
    code: str, payload: dict[str, Any]
) -> None:
    error = expect_code(code, sse_stream(delta_event("SECRET delta"), payload))
    rendered = f"{error!s} {error!r} {error.args!r} {error.code}"
    assert "SECRET" not in rendered
    assert error.__cause__ is None
    assert error.__context__ is None


def test_exception_for_malformed_json_does_not_store_payload() -> None:
    error = expect_code("malformed", ['data: {"broken": "SECRET json"', ""])
    assert "SECRET" not in f"{error!s} {error!r}"
    assert error.__cause__ is None
    assert error.__context__ is None


def test_max_chars_validation() -> None:
    with pytest.raises(ValueError):
        parse_text_stream([], max_chars=-1)
    with pytest.raises(TypeError):
        parse_text_stream([], max_chars="10")  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        parse_text_stream([], max_chars=True)


def test_error_codes_contract() -> None:
    assert set(ERROR_CODES) == {
        "malformed",
        "incomplete",
        "refused",
        "tool_call",
        "limit",
        "provider_error",
        "quota",
        "rate_limited",
        "auth",
    }
    error = StreamError("malformed")
    assert error.code == "malformed"
    assert isinstance(error, Exception)
