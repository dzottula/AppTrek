"""Wire formats at the Model Gateway boundary."""
import json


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
            messages.append(dict(role=role, content=content))
    if system:
        body["instructions" if responses else "system"] = "\n".join(system)
    if responses:
        body.update(store=False, input=messages, max_output_tokens=payload["max_tokens"])
    else:
        body.update(messages=messages, max_tokens=payload["max_tokens"])
    for tool in payload.get("tools", []):
        fn = tool["function"]
        wire = dict(type="function", **fn) if responses else dict(
            name=fn["name"], description=fn.get("description", ""), input_schema=fn["parameters"])
        body.setdefault("tools", []).append(wire)
    return ("/responses" if responses else "/messages"), body


def decode(kind, response):
    try:
        body = response.json()
        if kind == "openai_compatible":
            message = body["choices"][0]["message"]
            return body if isinstance(message, dict) else None
        responses = kind == "openai_responses"
        if responses and body.get("status") != "completed":
            return None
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
        usage = body.get("usage") or {}
        prompt = usage.get("input_tokens")
        if not responses and prompt is not None:
            prompt += usage.get("cache_read_input_tokens", 0) + usage.get("cache_creation_input_tokens", 0)
        return dict(model=body.get("model"), choices=[dict(message=dict(content="".join(text), tool_calls=calls))],
                    usage=dict(prompt_tokens=prompt, completion_tokens=usage.get("output_tokens")))
    except (ValueError, KeyError, TypeError, IndexError, AttributeError):
        return None
