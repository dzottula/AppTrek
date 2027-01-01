"""Wire formats at the Model Gateway boundary."""
import json
import re


_DATA_URL = re.compile(r"^data:([A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$")


def _data_url_parts(url):
    """``(mime, base64 payload)`` of an image data URL, best effort."""
    match = _DATA_URL.match(str(url or ""))
    if match is None:
        return "application/octet-stream", ""
    return match.group(1), match.group(2)


def _content_parts(content, responses):
    """Translate one message content for the responses/messages protocols.

    A string content passes through untouched; a multimodal list becomes the
    protocol's own part shapes: ``input_text``/``input_image`` for Responses,
    ``text``/``image`` blocks with a base64 source for Anthropic.
    """
    if not isinstance(content, list):
        return content
    parts = []
    for part in content:
        if not isinstance(part, dict):
            parts.append(part)
            continue
        kind = part.get("type")
        if kind == "text" and isinstance(part.get("text"), str):
            parts.append(dict(type="input_text" if responses else "text", text=part["text"]))
        elif kind == "image_url":
            url = part.get("image_url")
            if isinstance(url, dict):
                url = url.get("url")
            if responses:
                parts.append(dict(type="input_image", image_url=url))
            else:
                mime, data = _data_url_parts(url)
                parts.append(dict(type="image", source=dict(
                    type="base64", media_type=mime, data=data)))
        else:
            parts.append(part)
    return parts


def encode(kind, payload):
    if kind == "openai_compatible":
        return "/chat/completions", payload
    responses = kind == "openai_responses"
    if not responses and kind != "anthropic_messages":
        raise ValueError("unsupported protocol")
    body = {"model": payload["model"]}
    messages, system = [], []
    for message in payload["messages"]:
        role = message["role"]
        content = message.get("content") or ""
        if role == "system":
            system.append(content)
        elif role == "tool":
            if responses:
                messages.append(dict(type="function_call_output", call_id=message["tool_call_id"], output=content))
            else:
                messages.append(dict(role="user", content=[dict(type="tool_result",
                    tool_use_id=message["tool_call_id"], content=content)]))
        elif message.get("tool_calls"):
            blocks = []
            if content:
                if responses:
                    messages.append(dict(role=role, content=content))
                else:
                    blocks.append(dict(type="text", text=content))
            for call in message["tool_calls"]:
                fn = call["function"]
                if responses:
                    messages.append(dict(type="function_call", call_id=call["id"], **fn))
                else:
                    blocks.append(dict(type="tool_use", id=call["id"], name=fn["name"],
                                       input=json.loads(fn["arguments"])))
            if blocks:
                messages.append(dict(role=role, content=blocks))
        else:
            messages.append(dict(role=role, content=_content_parts(content, responses)))
    if system:
        body["instructions" if responses else "system"] = "\n".join(system)
    limit = payload.get("max_tokens")
    if responses:
        body.update(store=False, input=messages)
        if limit is not None:
            body["max_output_tokens"] = limit
    else:
        body["messages"] = messages
        if limit is not None:
            body["max_tokens"] = limit
        elif kind == "anthropic_messages":
            # Messages API requires the field (LLM-01 §3.5); never send a
            # fabricated value here.
            raise ValueError("max_tokens is required for anthropic_messages")
    for tool in payload.get("tools", []):
        fn = tool["function"]
        wire = dict(type="function", **fn) if responses else dict(
            name=fn["name"], description=fn.get("description", ""), input_schema=fn["parameters"])
        body.setdefault("tools", []).append(wire)
    return ("/responses" if responses else "/messages"), body


def _answer_parts(responses, body):
    """``(text, tool_calls)`` of a completed ``responses``/``messages`` body."""
    text, calls = [], []
    for block in body["output" if responses else "content"]:
        if responses and block["type"] == "message":
            text.extend(p["text"] for p in block["content"] if p["type"] == "output_text")
        elif not responses and block["type"] == "text":
            text.append(block["text"])
        elif block["type"] == ("function_call" if responses else "tool_use"):
            args = block["arguments"] if responses else json.dumps(block["input"])
            calls.append(dict(type="function", id=block["call_id" if responses else "id"],
                              function=dict(name=block["name"], arguments=args)))
    return "".join(text), calls


def decode(kind, response):
    try:
        body = response.json()
        if kind == "openai_compatible":
            message = body["choices"][0]["message"]
            return body if isinstance(message, dict) else None
        responses = kind == "openai_responses"
        if responses and body.get("status") != "completed":
            return None
        text, calls = _answer_parts(responses, body)
        usage = body.get("usage") or {}
        prompt = usage.get("input_tokens")
        if not responses and prompt is not None:
            prompt += usage.get("cache_read_input_tokens", 0) + usage.get("cache_creation_input_tokens", 0)
        return dict(model=body.get("model"), choices=[dict(message=dict(content=text, tool_calls=calls))],
                    usage=dict(prompt_tokens=prompt, completion_tokens=usage.get("output_tokens")))
    except (ValueError, KeyError, TypeError, IndexError, AttributeError):
        return None


def read_answer(kind, body):
    """``(text, finish)`` of one answer body, or ``None`` when it cannot be read.

    ``finish`` is the provider's own stop reason (``stop``, ``length``,
    ``max_tokens``, ``max_output_tokens``...) or ``None`` when none was
    reported. A Responses answer that did not complete is read with no text;
    its reason is returned in place of a stop reason.
    """
    try:
        if kind == "openai_compatible":
            choice = body["choices"][0]
            content = choice["message"].get("content")
            if content is not None and not isinstance(content, str):
                return None
            return content or "", choice.get("finish_reason")
        responses = kind == "openai_responses"
        if responses:
            if body.get("status") != "completed":
                details = body.get("incomplete_details") or {}
                return "", details.get("reason") or body.get("status")
            finish = "stop"
        else:
            finish = body.get("stop_reason")
        return _answer_parts(responses, body)[0], finish
    except (KeyError, TypeError, IndexError, AttributeError):
        return None
