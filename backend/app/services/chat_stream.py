"""Streaming parser for OpenAI Responses API text chat (TZ-CHAT-01).

The module is deliberately independent of HTTP, OAuth, storage and routing:
it accepts decoded server-sent-event lines (``httpx.Response.iter_lines()``,
without line endings) and returns only the final text of a successfully
completed response.

Protocol summary (OpenAI Responses API streaming events):

* Lines are grouped into events by blank lines. ``data`` fields may repeat and
  are joined with ``\\n``; lines starting with ``:`` are comments; other fields
  (``event``, ``id``, ``retry``) are ignored because the event kind is taken
  from the ``type`` member of the JSON payload.
* ``response.output_text.delta`` events accumulate the streamed text.
* ``response.completed`` is the only success terminal. Its output text is
  compared with the accumulated deltas and is never appended to them: the
  completed text is returned when there were no deltas or when both match.
* ``response.failed``, ``response.incomplete``, ``error``, refusal and
  tool-call events, ``[DONE]`` without a completed response, and an early end
  of input never return partial text; they raise :class:`StreamError`.
* Unknown event types are ignored: the protocol adds lifecycle events that
  carry no answer text.

Failure codes (``StreamError.code``): ``malformed``, ``incomplete``,
``refused``, ``tool_call``, ``limit``, ``provider_error``, ``quota``,
``rate_limited``, ``auth``.

Limits: output text is bounded by ``max_chars``; a single SSE event may carry
at most :data:`MAX_EVENT_CHARS` data characters and the whole stream at most
:data:`MAX_STREAM_CHARS` characters (including comments and blank lines).

No event payload, provider error message or model text is stored in an
exception (including ``__cause__``/``__context__``) or written to logs.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping
from typing import Any, NoReturn

__all__ = [
    "ERROR_CODES",
    "MAX_EVENT_CHARS",
    "MAX_STREAM_CHARS",
    "StreamError",
    "parse_text_stream",
]

#: Maximum number of characters in the accumulated output text.
#: (``max_chars`` is supplied by the caller for every call.)

#: Maximum number of ``data`` characters buffered for one SSE event. The
#: completed event repeats the whole answer, so this cap is larger than a
#: typical ``max_chars`` budget.
MAX_EVENT_CHARS = 1_000_000

#: Maximum number of characters read from the whole stream, including
#: comments, field names, separators and blank lines.
MAX_STREAM_CHARS = 4_000_000

#: Stable machine-readable failure codes carried by :class:`StreamError`.
ERROR_CODES = (
    "malformed",
    "incomplete",
    "refused",
    "tool_call",
    "limit",
    "provider_error",
    "quota",
    "rate_limited",
    "auth",
)

_MESSAGES: dict[str, str] = {
    "malformed": "malformed stream payload",
    "incomplete": "stream ended before the response completed",
    "refused": "model refused to answer",
    "tool_call": "response contains a tool call",
    "limit": "stream limit exceeded",
    "provider_error": "provider reported an error",
    "quota": "provider quota exhausted",
    "rate_limited": "provider rate limit exceeded",
    "auth": "provider authentication failed",
}

_DONE_MARKER = "[DONE]"

_INVALID_JSON = object()

# Error tokens are matched case-insensitively against ``code`` / ``type``
# values; provider messages are never parsed or copied anywhere.
_REFUSED_TOKENS = frozenset(
    {
        "bio_policy",
        "content_filter",
        "content_policy_violation",
        "image_content_policy_violation",
        "misalignment_policy_violation",
        "moderation_blocked",
        "refusal",
        "safety_violation",
    }
)
_AUTH_TOKENS = frozenset(
    {
        "access_denied",
        "account_deactivated",
        "authentication_error",
        "forbidden",
        "insufficient_permissions",
        "invalid_api_key",
        "invalid_grant",
        "invalid_user",
        "permission_denied",
        "permission_error",
        "refresh_token_invalidated",
        "refresh_token_reused",
        "token_expired",
        "unauthenticated",
        "unauthorized",
        "user_not_eligible",
    }
)
_QUOTA_TOKENS = frozenset(
    {
        "billing_hard_limit",
        "billing_hard_limit_reached",
        "billing_not_active",
        "credit_balance_too_low",
        "insufficient_quota",
        "plan_limit_exceeded",
        "quota_exceeded",
        "subscription_sharing_usage_limit_exceeded",
        "subscription_usage_limit_exceeded",
        "usage_limit_reached",
    }
)
_RATE_LIMIT_TOKENS = frozenset(
    {
        "concurrency_limit_reached",
        "rate_limit",
        "rate_limit_error",
        "rate_limit_exceeded",
        "rate_limited",
        "requests_limit_reached",
        "tokens_limit_reached",
        "too_many_requests",
    }
)

#: Output item types that are not callable actions and carry no user answer.
_PASSIVE_ITEM_TYPES = frozenset({"reasoning", "compaction"})

#: Event-type prefixes that belong to tool calls (arguments / progress).
_TOOL_CALL_EVENT_PREFIXES = (
    "response.function_call_arguments.",
    "response.custom_tool_call_input.",
    "response.mcp_call.",
    "response.code_interpreter_call.",
    "response.file_search_call.",
    "response.web_search_call.",
    "response.image_generation_call.",
    "response.local_shell_call.",
    "response.shell_call.",
    "response.apply_patch_call.",
)


class StreamError(Exception):
    """A stream-level failure with a stable machine-readable ``code``.

    The message is a fixed string from this module; provider payloads, error
    texts and model output are never stored on the exception.
    """

    def __init__(self, code: str, message: str | None = None) -> None:
        self.code = code
        super().__init__(message if message is not None else code)


def _fail(code: str) -> NoReturn:
    raise StreamError(code, _MESSAGES.get(code, code))


def _inspect_error(
    source: Any,
    tokens: set[str],
    statuses: set[int],
    depth: int,
) -> None:
    if not isinstance(source, Mapping) or depth > 2:
        return
    for key in ("code", "type"):
        value = source.get(key)
        if isinstance(value, str):
            tokens.add(value.strip().lower())
        elif isinstance(value, int) and not isinstance(value, bool):
            statuses.add(value)
    status = source.get("status")
    if isinstance(status, int) and not isinstance(status, bool):
        statuses.add(status)
    nested = source.get("error")
    if isinstance(nested, Mapping):
        _inspect_error(nested, tokens, statuses, depth + 1)


def _classify_error(source: Any) -> str:
    tokens: set[str] = set()
    statuses: set[int] = set()
    _inspect_error(source, tokens, statuses, 0)
    if tokens & _REFUSED_TOKENS:
        return "refused"
    if statuses & {401, 403} or tokens & _AUTH_TOKENS:
        return "auth"
    if 402 in statuses or tokens & _QUOTA_TOKENS:
        return "quota"
    if 429 in statuses or tokens & _RATE_LIMIT_TOKENS:
        return "rate_limited"
    return "provider_error"


class _ResponseAccumulator:
    """State of one streamed response: deltas, limits and terminal handling."""

    __slots__ = ("_max_chars", "_delta_parts", "_delta_length")

    def __init__(self, max_chars: int) -> None:
        self._max_chars = max_chars
        self._delta_parts: list[str] = []
        self._delta_length = 0

    # --- event dispatch ---------------------------------------------------

    def handle(self, payload: dict[str, Any]) -> str | None:
        event_type = payload.get("type")
        if not isinstance(event_type, str) or not event_type:
            _fail("malformed")

        if event_type == "response.output_text.delta":
            self._add_delta(payload)
            return None
        if event_type == "response.completed":
            return self._handle_completed(payload)
        if event_type == "response.failed":
            self._handle_failed(payload)
        if event_type == "response.incomplete":
            self._handle_incomplete(payload)
        if event_type == "error":
            _fail(_classify_error(payload))
        if event_type in ("response.refusal.delta", "response.refusal.done"):
            _fail("refused")
        if event_type.startswith(_TOOL_CALL_EVENT_PREFIXES):
            _fail("tool_call")
        if event_type in ("response.output_item.added", "response.output_item.done"):
            self._check_output_item(payload)
            return None
        if event_type in ("response.content_part.added", "response.content_part.done"):
            part = payload.get("part")
            if isinstance(part, Mapping) and part.get("type") == "refusal":
                _fail("refused")
            return None
        # Unknown / lifecycle events carry no answer text: ignore them.
        return None

    # --- deltas -----------------------------------------------------------

    def _add_delta(self, payload: Mapping[str, Any]) -> None:
        delta = payload.get("delta")
        if not isinstance(delta, str):
            _fail("malformed")
        new_length = self._delta_length + len(delta)
        if new_length > self._max_chars:
            _fail("limit")
        if delta:
            self._delta_parts.append(delta)
            self._delta_length = new_length

    # --- terminal events --------------------------------------------------

    def _handle_completed(self, payload: Mapping[str, Any]) -> str:
        response = payload.get("response")
        if not isinstance(response, Mapping):
            _fail("malformed")

        status = response.get("status")
        if status is not None:
            if not isinstance(status, str):
                _fail("malformed")
            if status == "failed":
                _fail(_classify_error(response.get("error")))
            if status == "incomplete":
                self._fail_incomplete_response(response)
            if status == "cancelled":
                _fail("incomplete")
            if status != "completed":
                _fail("malformed")

        error = response.get("error")
        if error is not None:
            _fail(_classify_error(error))

        output = response.get("output")
        if not isinstance(output, list):
            _fail("malformed")

        text_parts: list[str] = []
        refusal = False
        tool_call = False
        for item in output:
            if not isinstance(item, Mapping):
                _fail("malformed")
            item_type = item.get("type")
            if not isinstance(item_type, str) or not item_type:
                _fail("malformed")
            if item_type == "message":
                content = item.get("content")
                if not isinstance(content, list):
                    _fail("malformed")
                for part in content:
                    if not isinstance(part, Mapping):
                        _fail("malformed")
                    part_type = part.get("type")
                    if not isinstance(part_type, str) or not part_type:
                        _fail("malformed")
                    if part_type == "output_text":
                        text = part.get("text")
                        if not isinstance(text, str):
                            _fail("malformed")
                        text_parts.append(text)
                    elif part_type == "refusal":
                        refusal = True
                    # Unknown part types are ignored (protocol grows).
            elif item_type in _PASSIVE_ITEM_TYPES:
                continue
            else:
                # Fail closed: an output item that is neither a message nor a
                # passive reasoning/compaction record is an action/tool call.
                tool_call = True

        if refusal:
            _fail("refused")
        if tool_call:
            _fail("tool_call")

        final_text = "".join(text_parts)
        streamed_text = "".join(self._delta_parts)
        if streamed_text and streamed_text != final_text:
            _fail("malformed")
        if len(final_text) > self._max_chars:
            _fail("limit")
        return final_text

    def _handle_failed(self, payload: Mapping[str, Any]) -> NoReturn:
        response = payload.get("response")
        if isinstance(response, Mapping) and response.get("error") is not None:
            _fail(_classify_error(response.get("error")))
        if payload.get("error") is not None:
            _fail(_classify_error(payload.get("error")))
        _fail("provider_error")

    def _handle_incomplete(self, payload: Mapping[str, Any]) -> NoReturn:
        response = payload.get("response")
        if not isinstance(response, Mapping):
            _fail("malformed")
        self._fail_incomplete_response(response)

    def _fail_incomplete_response(self, response: Mapping[str, Any]) -> NoReturn:
        error = response.get("error")
        if error is not None:
            _fail(_classify_error(error))
        details = response.get("incomplete_details")
        reason = details.get("reason") if isinstance(details, Mapping) else None
        if isinstance(reason, str) and reason.strip().lower() == "content_filter":
            _fail("refused")
        _fail("incomplete")

    # --- item events ------------------------------------------------------

    def _check_output_item(self, payload: Mapping[str, Any]) -> None:
        item = payload.get("item")
        if not isinstance(item, Mapping):
            _fail("malformed")
        item_type = item.get("type")
        if not isinstance(item_type, str) or not item_type:
            _fail("malformed")
        if item_type == "message":
            content = item.get("content")
            if content is not None and not isinstance(content, list):
                _fail("malformed")
            if isinstance(content, list):
                for part in content:
                    if isinstance(part, Mapping) and part.get("type") == "refusal":
                        _fail("refused")
            return
        if item_type in _PASSIVE_ITEM_TYPES:
            return
        _fail("tool_call")


def parse_text_stream(lines: Iterable[str], *, max_chars: int, metrics=None) -> str:
    """Parse an OpenAI Responses API SSE stream into the final answer text.

    ``lines`` is an iterable of decoded SSE lines without line endings (as
    produced by ``httpx.Response.iter_lines()``). Only the text of a response
    that ended with ``response.completed`` is returned; every other outcome
    raises :class:`StreamError` with a stable ``code`` and no partial text.

    ``max_chars`` bounds the returned text length in characters. The stream is
    additionally bounded by :data:`MAX_EVENT_CHARS` per event and
    :data:`MAX_STREAM_CHARS` overall (both raise ``StreamError("limit")``).
    """
    if not isinstance(max_chars, int) or isinstance(max_chars, bool):
        raise TypeError("max_chars must be an integer")
    if max_chars < 0:
        raise ValueError("max_chars must be non-negative")

    accumulator = _ResponseAccumulator(max_chars)
    iterator = iter(lines)
    stream_chars = 0
    data_parts: list[str] = []
    data_chars = 0
    first_line = True

    while True:
        finished = False
        iterator_failed = False
        try:
            raw_line = next(iterator)
        except StopIteration:
            finished = True
        except Exception:
            # Network/transport failure while reading is an aborted stream.
            # The original exception is deliberately dropped (no content in
            # the raised error).
            iterator_failed = True
        if finished:
            break
        if iterator_failed:
            _fail("incomplete")

        if not isinstance(raw_line, str):
            _fail("malformed")

        stream_chars += len(raw_line) + 1
        if stream_chars > MAX_STREAM_CHARS:
            _fail("limit")

        line = raw_line[:-1] if raw_line.endswith("\r") else raw_line
        if first_line:
            first_line = False
            if line.startswith("\ufeff"):
                line = line[1:]

        if line == "":
            # Blank line dispatches the event (per SSE spec, also at EOF any
            # buffered event is discarded).
            if not data_parts:
                continue
            data = "\n".join(data_parts)
            data_parts.clear()
            data_chars = 0
            if not data.strip():
                continue
            if data.strip() == _DONE_MARKER:
                _fail("incomplete")
            try:
                payload = json.loads(data)
            except (ValueError, RecursionError):
                payload = _INVALID_JSON
            if payload is _INVALID_JSON:
                _fail("malformed")
            if not isinstance(payload, dict):
                _fail("malformed")
            if metrics is not None and payload.get("type") in ("response.incomplete", "response.completed"):
                response = payload.get("response")
                details = response.get("incomplete_details") if isinstance(response, dict) else None
                if isinstance(details, dict) and details.get("reason") in ("max_output_tokens", "max_tokens"):
                    metrics["output_limited"] = True
            result = accumulator.handle(payload)
            if metrics is not None and payload.get("type") == "response.output_text.delta":
                import time
                metrics.setdefault("first", time.perf_counter())
            if result is not None:
                if metrics is not None:
                    response = payload.get("response") or {}
                    usage = response.get("usage")
                    if isinstance(usage, dict):
                        for name in ("input_tokens", "output_tokens"):
                            count = usage.get(name)
                            if type(count) is int and 0 <= count < 2**31:
                                metrics[name] = count
                    model = response.get("model")
                    if isinstance(model, str) and 0 < len(model) <= 255:
                        metrics["model"] = model
                return result
            continue

        if line.startswith(":"):
            continue

        field, separator, value = line.partition(":")
        if separator and value.startswith(" "):
            value = value[1:]
        if field != "data":
            continue

        data_chars += len(value) + 1
        if data_chars > MAX_EVENT_CHARS:
            _fail("limit")
        data_parts.append(value)

    # End of input: buffered partial event is discarded and a response
    # without a terminal ``response.completed`` is never considered complete.
    _fail("incomplete")
