import httpx
import pytest
from app.services.model_protocol import encode, decode


@pytest.mark.parametrize("kind,path", [("openai_responses", "/responses"), ("anthropic_messages", "/messages")])
def test_wire_formats(kind, path):
    payload = dict(model="example", max_tokens=128, messages=[
        dict(role="system", content="rule"), dict(role="user", content="ping")],
        tools=[dict(type="function", function=dict(name="read", parameters={"type":"object"}))])
    endpoint, wire = encode(kind, payload)
    assert endpoint == path
    responses = kind == "openai_responses"
    assert wire["instructions" if responses else "system"] == "rule"
    assert wire["tools"][0]["name"] == "read"
    if responses:
        assert wire["store"] is False
        result = dict(status="completed", output=[
            dict(type="message", content=[dict(type="output_text", text="answer")]),
            dict(type="function_call", call_id="abc", name="read", arguments="{}")])
    else:
        result = dict(content=[dict(type="text", text="answer"),
                               dict(type="tool_use", id="abc", name="read", input={})])
    result.update(model="real", usage={"input_tokens":12, "output_tokens":5})
    decoded = decode(kind, httpx.Response(200, json=result))
    assert decoded["model"] == "real"
    assert decoded["usage"] == dict(prompt_tokens=12, completion_tokens=5)
    msg = decoded["choices"][0]["message"]
    assert msg["content"] == "answer"
    assert msg["tool_calls"][0]["function"]["arguments"] == "{}"
    payload["messages"].extend([dict(role="assistant", **msg), dict(role="tool", tool_call_id="abc", content="ok")])
    _, wire = encode(kind, payload)
    if responses:
        assert wire["input"][-1]["call_id"] == "abc"
    else:
        assert wire["messages"][-1]["content"][0]["tool_use_id"] == "abc"
    assert decode(kind, httpx.Response(200, json={})) is None


@pytest.mark.parametrize("kind,field", [("openai_compatible", "max_tokens"), ("openai_responses", "max_output_tokens")])
def test_omitted_limit_is_not_sent(kind, field):
    """LLM-01 §3.6: an unknown maximum may be left to the route's own choice."""
    payload = dict(model="example", messages=[dict(role="user", content="ping")])
    _, wire = encode(kind, payload)
    assert field not in wire


def test_anthropic_requires_an_explicit_limit():
    """LLM-01 §3.5: the mandatory field is never filled with a fabricated value."""
    payload = dict(model="example", messages=[dict(role="user", content="ping")])
    with pytest.raises(ValueError):
        encode("anthropic_messages", payload)
    _, wire = encode("anthropic_messages", dict(payload, max_tokens=7))
    assert wire["max_tokens"] == 7
