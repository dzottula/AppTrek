"""One calculation of the answer size for every Model Gateway route (LLM-01 §3).

The module keeps three things together: protocol profiles (which wire field a
protocol takes, whether it is mandatory and its lowest allowed value), a
conservative estimate of the assembled input in the chosen protocol format, and
the resolver that turns the context window, the input and all known technical
ceilings into one answer allowance with its source.

Nothing here invents a ceiling. When the technical maximum is unknown the
resolver either lets the protocol choose the volume (only where the route
confirms that semantics and a safe upper bound for billing exists) or reports
the missing data instead of substituting a default.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from typing import Any, Iterable, Mapping, Sequence

OPENAI_COMPATIBLE = "openai_compatible"
OPENAI_RESPONSES = "openai_responses"
ANTHROPIC_MESSAGES = "anthropic_messages"
CHATGPT_PLAN = "chatgpt_plan"

# Confirmed by the transports in model_protocol.py: the OpenAI-compatible and
# Responses routes accept an absent parameter and fall back to the server's own
# ceiling; the Anthropic Messages route requires `max_tokens`.
PROTOCOL_MIN_OUTPUT = 1

DEFAULT_SAFETY_RATIO = 0.05
DEFAULT_SAFETY_TOKENS = 16

# Fixed token cost of one input image (UX-CHAT-02 C2): shared by the context
# builder and the input estimator so both price a picture identically.
VISION_IMAGE_TOKENS = 1024


@dataclass(frozen=True)
class RouteProfile:
    """One connection/route: its wire parameter and confirmed characteristics."""

    protocol: str
    parameter: str | None
    parameter_required: bool
    min_output: int = PROTOCOL_MIN_OUTPUT
    # ``False`` for routes that bound input and output independently.
    shared_window: bool = True
    # A confirmed ceiling of this route (not the model); ``None`` = unknown.
    output_limit: int | None = None
    # ``False`` when the route cannot pick a valid volume on its own.
    omit_parameter: bool = True


PROFILES: dict[str, RouteProfile] = {
    OPENAI_COMPATIBLE: RouteProfile(
        protocol=OPENAI_COMPATIBLE,
        parameter="max_tokens",
        parameter_required=False,
    ),
    OPENAI_RESPONSES: RouteProfile(
        protocol=OPENAI_RESPONSES,
        parameter="max_output_tokens",
        parameter_required=False,
    ),
    ANTHROPIC_MESSAGES: RouteProfile(
        protocol=ANTHROPIC_MESSAGES,
        parameter="max_tokens",
        parameter_required=True,
        omit_parameter=False,
    ),
    # The subscription route has no wire parameter: the guard compares the
    # reported usage with the allowance and denies an overrun.
    CHATGPT_PLAN: RouteProfile(
        protocol=CHATGPT_PLAN,
        parameter=None,
        parameter_required=False,
    ),
}


def profile_for(kind: str) -> RouteProfile:
    """The profile of a provider kind; unknown kinds are refused, not guessed."""

    try:
        return PROFILES[kind]
    except KeyError as exc:  # pragma: no cover - guarded by schema checks
        raise ValueError(f"unsupported protocol: {kind}") from exc


@dataclass(frozen=True)
class TechnicalCap:
    """One applicable upper bound with the source that stated it."""

    source: str
    value: int


@dataclass(frozen=True)
class OutputLimit:
    """The answer allowance of one concrete request and why it is that."""

    protocol: str
    parameter: str | None
    parameter_required: bool
    omit_parameter: bool
    allowed_output: int | None
    billed_upper_bound: int | None
    source: str | None
    passport_max: int | None
    technical_caps: tuple[TechnicalCap, ...]
    context_window: int | None
    input_tokens: int
    safety_tokens: int
    remainder: int | None
    independent: bool
    min_output: int
    error: str | None

    def diagnostics(self) -> dict[str, Any]:
        """Plain numbers and sources for call diagnostics (no text, LLM-01 §4)."""

        return {
            "protocol": self.protocol,
            "parameter": self.parameter,
            "passport_max": self.passport_max,
            "technical_caps": [
                {"source": cap.source, "value": cap.value} for cap in self.technical_caps
            ],
            "context_window": self.context_window,
            "input_tokens": self.input_tokens,
            "safety_tokens": self.safety_tokens,
            "remainder": self.remainder,
            "independent": self.independent,
            "allowed_output": self.allowed_output,
            "billed_upper_bound": self.billed_upper_bound,
            "source": self.source,
            "omit_parameter": self.omit_parameter,
            "min_output": self.min_output,
            "error": self.error,
        }


def caps_from(
    *,
    provider_limit: int | None,
    model_reported: int | None,
    model_manual: int | None,
    revision_limit: int | None = None,
) -> tuple[TechnicalCap, ...]:
    """Every known ceiling of the chosen pair, in a fixed source order.

    ``provider_limit`` caps the route, ``model_reported`` is the catalog's
    confirmed maximum of this exact model id, ``model_manual`` is a stated
    limit of the configuration (a genuine technical cap such as 1024 stays),
    and ``revision_limit`` is a colleague revision's own ceiling.
    """

    caps: list[TechnicalCap] = []
    if type(provider_limit) is int and provider_limit > 0:
        caps.append(TechnicalCap("provider", provider_limit))
    if type(model_reported) is int and model_reported > 0:
        caps.append(TechnicalCap("model_reported", model_reported))
    if type(model_manual) is int and model_manual > 0:
        caps.append(TechnicalCap("model_manual", model_manual))
    if type(revision_limit) is int and revision_limit > 0:
        caps.append(TechnicalCap("colleague", revision_limit))
    return tuple(caps)


def resolve_output_limit(
    profile: RouteProfile,
    *,
    input_tokens: int,
    safety_tokens: int,
    context_window: int | None,
    caps: Iterable[TechnicalCap] = (),
    route_limit: int | None = None,
) -> OutputLimit:
    """Resolve the allowance of one request (§3.4–§3.6).

    ``input_tokens`` is the estimate ``I`` of the assembled input in the
    protocol format and ``safety_tokens`` is the justified reserve ``S``. The
    minimal assembly reserve of the context builder is deliberately not
    subtracted again: it only bounds the input before this calculation.
    """

    def failed(code: str, *, remainder: int | None, passport: int | None,
               technical: tuple[TechnicalCap, ...]) -> OutputLimit:
        return OutputLimit(
            protocol=profile.protocol,
            parameter=profile.parameter,
            parameter_required=profile.parameter_required,
            omit_parameter=False,
            allowed_output=None,
            billed_upper_bound=None,
            source=None,
            passport_max=passport,
            technical_caps=technical,
            context_window=context_window,
            input_tokens=input_tokens,
            safety_tokens=safety_tokens,
            remainder=remainder,
            independent=not profile.shared_window,
            min_output=profile.min_output,
            error=code,
        )

    collected = list(caps)
    if type(route_limit) is int and route_limit > 0:
        collected.append(TechnicalCap("route", route_limit))
    if profile.output_limit is not None:
        collected.append(TechnicalCap("route", profile.output_limit))
    collected = tuple(cap for cap in collected if type(cap.value) is int and cap.value > 0)
    passport = min((cap.value for cap in collected), default=None)

    if not profile.shared_window:
        # Independent windows: the input has its own check and its size is
        # never subtracted from the output allowance.
        if context_window is not None and input_tokens + safety_tokens > context_window:
            return failed("input_does_not_fit", remainder=None, passport=passport,
                          technical=collected)
        remainder = None
        bounds: list[tuple[int, str]] = [(cap.value, cap.source) for cap in collected]
        if bounds:
            # First bound in the fixed source order wins on an equal value.
            value, source = min(bounds, key=lambda item: item[0])
            if value < profile.min_output:
                return failed("output_below_protocol_minimum", remainder=None,
                              passport=passport, technical=collected)
            return OutputLimit(
                protocol=profile.protocol,
                parameter=profile.parameter,
                parameter_required=profile.parameter_required,
                omit_parameter=profile.parameter is None,
                allowed_output=value,
                billed_upper_bound=value,
                source=source,
                passport_max=passport,
                technical_caps=collected,
                context_window=context_window,
                input_tokens=input_tokens,
                safety_tokens=safety_tokens,
                remainder=None,
                independent=True,
                min_output=profile.min_output,
                error=None,
            )
        return failed("limit_data_unavailable", remainder=None, passport=None,
                      technical=collected)

    remainder: int | None = None
    if context_window is not None:
        remainder = context_window - input_tokens - safety_tokens
        if input_tokens + safety_tokens > context_window:
            return failed("input_does_not_fit", remainder=remainder, passport=passport,
                          technical=collected)

        if remainder < profile.min_output:
            return failed("output_below_protocol_minimum", remainder=remainder,
                          passport=passport, technical=collected)

    # When the model's own output ceiling is unknown, prefer the protocol's own
    # choice (omitted parameter) with the window remainder as the billing
    # bound; never send a value that might exceed a ceiling we do not know.
    caps_known = bool(collected)
    bounds: list[tuple[int, str]] = []
    if caps_known:
        bounds = [(cap.value, cap.source) for cap in collected]
        if remainder is not None:
            bounds.append((remainder, "window_remainder"))
    elif remainder is not None:
        if profile.parameter is None or (
            profile.omit_parameter and not profile.parameter_required
        ):
            # The route picks its own valid volume; bill against the remainder.
            return OutputLimit(
                protocol=profile.protocol,
                parameter=profile.parameter,
                parameter_required=profile.parameter_required,
                omit_parameter=True,
                allowed_output=None,
                billed_upper_bound=remainder,
                source="api_default",
                passport_max=None,
                technical_caps=collected,
                context_window=context_window,
                input_tokens=input_tokens,
                safety_tokens=safety_tokens,
                remainder=remainder,
                independent=False,
                min_output=profile.min_output,
                error=None,
            )
        # A shared window alone cannot establish an independent output maximum.
        return failed("limit_data_unavailable", remainder=remainder, passport=None,
                      technical=collected)

    if not bounds:
        return failed("limit_data_unavailable", remainder=remainder, passport=passport,
                      technical=collected)

    # Technical caps go before the remainder so an equal value keeps its
    # concrete source instead of the derived one.
    value, source = min(bounds, key=lambda item: item[0])
    if value < profile.min_output:
        return failed("output_below_protocol_minimum", remainder=remainder,
                      passport=passport, technical=collected)
    return OutputLimit(
        protocol=profile.protocol,
        parameter=profile.parameter,
        parameter_required=profile.parameter_required,
        omit_parameter=profile.parameter is None,
        allowed_output=value,
        billed_upper_bound=value,
        source=source,
        passport_max=passport,
        technical_caps=collected,
        context_window=context_window,
        input_tokens=input_tokens,
        safety_tokens=safety_tokens,
        remainder=remainder,
        independent=False,
        min_output=profile.min_output,
        error=None,
    )


def _content_text_and_images(content: Any) -> tuple[str, int]:
    """``(text, image_count)`` of one message content.

    Multimodal content is a list of typed parts: only text parts and a short
    ``[image]`` marker per picture are counted, the base64 payloads never are.
    Any other shape keeps the previous behaviour (``json.dumps``).
    """

    if isinstance(content, str):
        return content, 0
    if content is None:
        return "", 0
    if isinstance(content, (list, tuple)):
        texts: list[str] = []
        images = 0
        for part in content:
            if isinstance(part, Mapping) and part.get("type") == "text" and isinstance(part.get("text"), str):
                texts.append(part["text"])
            elif isinstance(part, Mapping) and part.get("type") == "image_url":
                images += 1
                texts.append("[image]")
            else:
                texts.append(json.dumps(part, ensure_ascii=False, sort_keys=True))
        return "\n".join(texts), images
    return json.dumps(content, ensure_ascii=False, sort_keys=True), 0


def _message_text(content: Any) -> str:
    return _content_text_and_images(content)[0]


def _message_images(content: Any) -> int:
    return _content_text_and_images(content)[1]


# Per-message service framing of the wire formats (role, separators and reply
# priming). Conservative and small: the content itself is counted separately.
_MESSAGE_OVERHEAD = 4
_PRIMING_OVERHEAD = 3
_TOOL_OVERHEAD = 8
_TOOL_CALL_OVERHEAD = 4
_TOOL_RESULT_OVERHEAD = 4


def weighted_chars(text: str, divisor: int) -> int:
    """Estimate mixed scripts without pricing Cyrillic as four letters/token.

    ASCII uses the configured divisor. Budget one token per non-ASCII
    character, two for supplementary characters such as emoji.
    """
    if text.isascii():
        return len(text)
    return sum(1 if c.isascii() else divisor * (1 + (ord(c) > 65535)) for c in text)


def estimate_input_tokens(
    protocol: str,
    messages: Sequence[Mapping[str, Any]],
    tools: Sequence[Mapping[str, Any]] | None = None,
    *,
    chars_per_token: int = 4,
) -> int:
    """Conservative token estimate of the assembled request in protocol format.

    Counts system instructions, conversation, tool descriptions and tool
    results once, plus the service framing of the protocol. Never sends any
    content outside the process.
    """

    divisor = max(1, int(chars_per_token))
    chars = 0
    images = 0
    overhead = _PRIMING_OVERHEAD
    system_parts: list[str] = []
    for message in messages:
        role = message.get("role") or ""
        text, message_images = _content_text_and_images(message.get("content"))
        images += message_images
        overhead += _MESSAGE_OVERHEAD
        if role == "system":
            system_parts.append(text)
            continue
        chars += weighted_chars(text, divisor)
        if message.get("tool_calls"):
            chars += weighted_chars(json.dumps(message["tool_calls"], ensure_ascii=False, sort_keys=True), divisor)
            overhead += _TOOL_CALL_OVERHEAD * len(message["tool_calls"])
        if role == "tool":
            chars += len(str(message.get("tool_call_id") or ""))
            overhead += _TOOL_RESULT_OVERHEAD
    if system_parts:
        chars += weighted_chars("\n".join(system_parts), divisor)
    if tools:
        chars += weighted_chars(json.dumps(list(tools), ensure_ascii=False, sort_keys=True), divisor)
        overhead += _TOOL_OVERHEAD * len(tools)
    return math.ceil(chars / divisor) + overhead + VISION_IMAGE_TOKENS * images


def safety_tokens(
    input_tokens: int,
    *,
    ratio: float = DEFAULT_SAFETY_RATIO,
    extra: int = DEFAULT_SAFETY_TOKENS,
) -> int:
    """Justified reserve ``S`` above the estimate of ``I``."""

    ratio = max(0.0, float(ratio))
    extra = max(0, int(extra))
    return math.ceil(input_tokens * ratio) + extra


def compute_output_limit(
    *,
    kind: str,
    messages: Sequence[Mapping[str, Any]],
    tools: Sequence[Mapping[str, Any]] | None,
    context_window: int | None,
    caps: Iterable[TechnicalCap] = (),
    route_limit: int | None = None,
    chars_per_token: int = 4,
    safety_ratio: float = DEFAULT_SAFETY_RATIO,
    safety_extra: int = DEFAULT_SAFETY_TOKENS,
    profile: RouteProfile | None = None,
) -> OutputLimit:
    """Estimate the input and resolve the allowance of one request (§3)."""

    resolved = profile or profile_for(kind)
    input_tokens = estimate_input_tokens(
        resolved.protocol, messages, tools, chars_per_token=chars_per_token
    )
    return resolve_output_limit(
        resolved,
        input_tokens=input_tokens,
        safety_tokens=safety_tokens(input_tokens, ratio=safety_ratio, extra=safety_extra),
        context_window=context_window,
        caps=caps,
        route_limit=route_limit,
    )
