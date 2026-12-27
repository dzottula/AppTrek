"""Answer-size calculation, LLM-01 §6 numeric scenarios (pure, no database)."""

import pytest

from app.services.output_limits import (
    ANTHROPIC_MESSAGES,
    CHATGPT_PLAN,
    OPENAI_COMPATIBLE,
    OPENAI_RESPONSES,
    PROFILES,
    RouteProfile,
    TechnicalCap,
    caps_from,
    compute_output_limit,
    estimate_input_tokens,
    profile_for,
    resolve_output_limit,
    safety_tokens,
)


def _messages(chars: int) -> list[dict]:
    return [{"role": "user", "content": "x" * chars}]


def test_known_model_max_is_granted_in_full() -> None:
    result = resolve_output_limit(
        profile_for(OPENAI_COMPATIBLE),
        input_tokens=50000,
        safety_tokens=0,
        context_window=128000,
        caps=caps_from(provider_limit=None, model_reported=32000, model_manual=None),
    )
    assert result.error is None
    assert result.allowed_output == 32000
    assert result.source == "model_reported"
    assert result.remainder == 78000
    assert result.omit_parameter is False
    assert result.billed_upper_bound == 32000


def test_input_takes_priority_and_limit_equals_the_remainder() -> None:
    result = resolve_output_limit(
        profile_for(OPENAI_COMPATIBLE),
        input_tokens=110000,
        safety_tokens=256,
        context_window=128000,
        caps=caps_from(provider_limit=None, model_reported=32000, model_manual=None),
    )
    assert result.error is None
    assert result.remainder == 128000 - 110000 - 256 == 17744
    assert result.allowed_output == 17744
    assert result.source == "window_remainder"


def test_route_ceiling_wins_over_model_ceiling_with_source() -> None:
    result = resolve_output_limit(
        profile_for(OPENAI_COMPATIBLE),
        input_tokens=1000,
        safety_tokens=0,
        context_window=128000,
        caps=caps_from(provider_limit=16000, model_reported=32000, model_manual=None),
    )
    assert result.allowed_output == 16000
    assert result.source == "provider"
    assert result.passport_max == 16000
    assert [(cap.source, cap.value) for cap in result.technical_caps] == [
        ("provider", 16000),
        ("model_reported", 32000),
    ]


def test_output_equal_to_window_keeps_room_for_the_input() -> None:
    result = resolve_output_limit(
        profile_for(OPENAI_COMPATIBLE),
        input_tokens=100,
        safety_tokens=0,
        context_window=128000,
        caps=caps_from(provider_limit=128000, model_reported=None, model_manual=None),
    )
    assert result.error is None
    assert result.remainder == 127900
    assert result.allowed_output == 127900
    assert result.source == "window_remainder"


def test_independent_windows_do_not_subtract_the_input_from_output() -> None:
    profile = RouteProfile(
        protocol=OPENAI_COMPATIBLE,
        parameter="max_tokens",
        parameter_required=False,
        shared_window=False,
        output_limit=8000,
    )
    result = resolve_output_limit(
        profile,
        input_tokens=63000,
        safety_tokens=0,
        context_window=64000,
        caps=(),
    )
    assert result.error is None
    assert result.independent is True
    assert result.allowed_output == 8000
    assert result.source == "route"
    too_big = resolve_output_limit(
        profile,
        input_tokens=65000,
        safety_tokens=0,
        context_window=64000,
        caps=(),
    )
    assert too_big.error == "input_does_not_fit"
    assert too_big.allowed_output is None


def test_protocol_minimum_boundary() -> None:
    profile = profile_for(OPENAI_COMPATIBLE)
    caps = caps_from(provider_limit=500, model_reported=None, model_manual=None)
    at_minimum = resolve_output_limit(
        profile, input_tokens=99, safety_tokens=0, context_window=100, caps=caps
    )
    assert at_minimum.error is None
    assert at_minimum.allowed_output == 1
    assert at_minimum.source == "window_remainder"
    zero = resolve_output_limit(
        profile, input_tokens=100, safety_tokens=0, context_window=100, caps=caps
    )
    assert zero.error == "output_below_protocol_minimum"
    negative = resolve_output_limit(
        profile, input_tokens=110, safety_tokens=0, context_window=100, caps=caps
    )
    assert negative.error == "input_does_not_fit"


@pytest.mark.parametrize("kind", [OPENAI_COMPATIBLE, OPENAI_RESPONSES, CHATGPT_PLAN])
def test_unknown_maximum_is_left_to_the_protocol_with_a_billing_bound(kind: str) -> None:
    profile = profile_for(kind)
    result = resolve_output_limit(
        profile, input_tokens=1000, safety_tokens=0, context_window=128000, caps=()
    )
    assert result.error is None
    assert result.allowed_output is None
    assert result.omit_parameter is True
    assert result.source == "api_default"
    full = resolve_output_limit(profile, input_tokens=100, safety_tokens=0, context_window=100)
    assert full.error == "output_below_protocol_minimum"
    assert result.billed_upper_bound == 127000
    # Never an invented 1024, 8192 or a window fraction.
    assert result.allowed_output not in (1024, 8192)


def test_mandatory_field_needs_confirmed_output_range() -> None:
    profile = profile_for(ANTHROPIC_MESSAGES)
    assert profile.parameter == "max_tokens" and profile.parameter_required
    result = resolve_output_limit(
        profile, input_tokens=1000, safety_tokens=0, context_window=200000, caps=()
    )
    assert result.error == "limit_data_unavailable"
    assert result.parameter_required
    assert result.allowed_output is None
    known = resolve_output_limit(profile, input_tokens=1000, safety_tokens=0,
                                 context_window=200000, route_limit=32768)
    assert known.allowed_output == known.billed_upper_bound == 32768


@pytest.mark.parametrize("kind", sorted(PROFILES))
def test_missing_window_and_ceiling_is_reported_not_guessed(kind: str) -> None:
    result = resolve_output_limit(
        profile_for(kind), input_tokens=10, safety_tokens=0, context_window=None, caps=()
    )
    assert result.error == "limit_data_unavailable"
    assert result.allowed_output is None
    assert result.billed_upper_bound is None


@pytest.mark.parametrize("kind,field,required", [
    (OPENAI_COMPATIBLE, "max_tokens", False),
    (OPENAI_RESPONSES, "max_output_tokens", False),
    (ANTHROPIC_MESSAGES, "max_tokens", True),
    (CHATGPT_PLAN, None, False),
])
def test_protocol_profiles_name_the_wire_field(kind: str, field, required: bool) -> None:
    profile = profile_for(kind)
    assert profile.parameter == field
    assert profile.parameter_required is required


def test_bad_metadata_is_ignored_not_trusted() -> None:
    caps = caps_from(provider_limit=0, model_reported=-5, model_manual="8192")  # type: ignore[arg-type]
    assert caps == ()
    result = resolve_output_limit(
        profile_for(OPENAI_COMPATIBLE),
        input_tokens=100,
        safety_tokens=0,
        context_window=1000,
        caps=caps,
    )
    assert result.error is None
    assert result.passport_max is None
    assert result.allowed_output is None
    assert result.billed_upper_bound == 900


def test_real_ceiling_and_manual_ceiling_are_kept_apart_by_source() -> None:
    caps = caps_from(provider_limit=None, model_reported=1024, model_manual=1024)
    result = resolve_output_limit(
        profile_for(OPENAI_COMPATIBLE),
        input_tokens=100,
        safety_tokens=0,
        context_window=100000,
        caps=caps,
    )
    assert result.allowed_output == 1024
    assert result.source == "model_reported"
    assert {(cap.source, cap.value) for cap in result.technical_caps} == {
        ("model_reported", 1024),
        ("model_manual", 1024),
    }


def test_estimate_counts_every_input_exactly_once() -> None:
    messages = [
        {"role": "system", "content": "rules" * 100},
        {"role": "user", "content": "я" * 4000},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "read", "arguments": "{}"}},
        ]},
        {"role": "tool", "tool_call_id": "c1", "content": "ok" * 100},
    ]
    tools = [{"type": "function", "function": {"name": "read", "parameters": {"type": "object"}}}]
    plain = estimate_input_tokens(OPENAI_COMPATIBLE, messages, None, chars_per_token=4)
    with_tools = estimate_input_tokens(OPENAI_COMPATIBLE, messages, tools, chars_per_token=4)
    assert with_tools > plain
    # Russian text counted by characters, not words or bytes guessed elsewhere.
    more = estimate_input_tokens(
        OPENAI_COMPATIBLE,
        [{"role": "user", "content": "я" * 8000}],
        None,
        chars_per_token=4,
    )
    less = estimate_input_tokens(
        OPENAI_COMPATIBLE,
        [{"role": "user", "content": "я" * 4000}],
        None,
        chars_per_token=4,
    )
    assert more - less == 4000
    assert less > 4000  # framing included


def test_compute_output_limit_applies_estimate_and_safety() -> None:
    result = compute_output_limit(
        kind=OPENAI_COMPATIBLE,
        messages=_messages(4000 * 100),
        tools=None,
        context_window=128000,
        caps=caps_from(provider_limit=None, model_reported=None, model_manual=None),
        safety_ratio=0.05,
        safety_extra=16,
    )
    assert result.error is None
    assert result.input_tokens >= 100000
    assert result.safety_tokens == safety_tokens(result.input_tokens, ratio=0.05, extra=16)
    assert result.remainder == 128000 - result.input_tokens - result.safety_tokens
    assert result.billed_upper_bound == result.remainder
    # An explicit next step is recomputed from its own input, not carried over.
    longer = compute_output_limit(
        kind=OPENAI_COMPATIBLE,
        messages=_messages(4000 * 110),
        tools=None,
        context_window=128000,
        caps=caps_from(provider_limit=None, model_reported=32000, model_manual=None),
        safety_ratio=0.05,
        safety_extra=16,
    )
    assert longer.error is None
    assert longer.allowed_output == 128000 - longer.input_tokens - longer.safety_tokens
    assert longer.input_tokens + longer.safety_tokens + longer.allowed_output == 128000


def test_route_profile_with_known_ceiling_bounds_the_answer() -> None:
    profile = RouteProfile(
        protocol=OPENAI_COMPATIBLE, parameter="max_tokens", parameter_required=False,
        output_limit=16000,
    )
    result = resolve_output_limit(
        profile, input_tokens=1000, safety_tokens=0, context_window=128000, caps=()
    )
    assert result.allowed_output == 16000
    assert result.source == "route"
