"""Windows AppTrek reader. Install together with colleague_bridge.py outside the repo."""
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile
import time
import urllib.request
import webbrowser


HERE = Path(__file__).resolve().parent
PROJECT = os.environ.get("APPTREK_PROJECT_ID", "00000000-0000-0000-0000-000000000000")
SSH_HOST = os.environ.get("APPTREK_SSH_HOST", "apptrek-host")
SECRET = HERE / "coordination.dpapi"
DELEGATION = HERE / "lead.dpapi"
SSH = [str(Path(os.environ["SystemRoot"]) / "System32/OpenSSH/ssh.exe"),
       "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=6",
       "-o", "ClearAllForwardings=yes"]


class Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]


def dpapi(raw, protect):
    buf = ctypes.create_string_buffer(raw)
    src = Blob(len(raw), ctypes.addressof(buf))
    out = Blob()
    crypt = ctypes.windll.crypt32
    operation = crypt.CryptProtectData if protect else crypt.CryptUnprotectData
    if not operation(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(out)):
        raise OSError("Windows DPAPI")
    try:
        return ctypes.string_at(out.data, out.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(out.data))


def query(route, token, body=None, key=None):
    if not re.fullmatch(r"coordination\?after=[0-9]{1,10}|lead(?:\?task_id=[0-9a-f-]{36})?|lead/commands", route):
        raise ValueError("route")
    if not re.fullmatch(rb"ap_[A-Za-z0-9_-]{43}", token):
        raise ValueError("token")
    # Read the header from stdin, never from argv. Let curl finish the HTTP exchange
    # on loopback even after our SSH client's stdin has closed.
    if route == "lead/commands":
        if (not key or not re.fullmatch("lead-[0-9a-f-]{36}", key)
                or not body or body["project_id"] != PROJECT):
            raise ValueError("command")
        # curl reads ONLY fixed option names from stdin. JSON quoting escapes embedded
        # quotes, backslashes and newlines. Never interpolate task text into shell syntax.
        config = ("header = \"Authorization: Bearer " + token.decode("ascii") + "\"\n"
                  "header = \"Idempotency-Key: " + key + "\"\n"
                  "header = \"Content-Type: application/json\"\n"
                  "data-raw = " + json.dumps(json.dumps(body, ensure_ascii=True)) + "\n")
        payload = config.encode("ascii")
        options = "--config -"
    else:
        payload = b"Authorization: Bearer " + token + b"\n"
        options = "--header @-"
    command = ("/usr/bin/curl -q --noproxy '*' -sS --max-time 10 --max-filesize 1048576 "
               f"{options} --write-out '\\n%{{http_code}}' "
               f"'http://127.0.0.1:8000/api/v1/harness/{route}'")
    response = subprocess.run([*SSH, "-T", SSH_HOST, command],
                              input=payload,
                              capture_output=True, timeout=20, check=True,
                              creationflags=subprocess.CREATE_NO_WINDOW)
    body, _, code = response.stdout.rpartition(b"\n")
    if code != b"200":
        raise PermissionError(int(code))
    page = json.loads(body)
    if page["project_id"] != PROJECT:
        raise PermissionError("project")
    return page


def read(route):
    return query(route, dpapi(SECRET.read_bytes(), False))


def manage(route, body=None, key=None):
    return query(route, dpapi(DELEGATION.read_bytes(), False), body, key)


def save_token(token, lead=False):
    page = query("lead" if lead else "coordination?after=0", token)
    if lead and (page.get("handle") != "codex" or not page.get("actor_id")):
        raise PermissionError("project")
    protected = dpapi(token, True)
    if dpapi(protected, False) != token:
        raise OSError("DPAPI")
    with tempfile.NamedTemporaryFile(dir=HERE, delete=False) as f:
        f.write(protected)
    os.replace(f.name, DELEGATION if lead else SECRET)
    return page["actor_id"] if lead else len(page["tasks"])


def token_dialog(lead=False):
    import tkinter as tk
    from tkinter import ttk
    from concurrent.futures import ThreadPoolExecutor

    root = tk.Tk()
    root.title("AppTrek · Руководитель проекта" if lead else "AppTrek · Сводка проекта")
    box = ttk.Frame(root, padding=22)
    box.pack(fill="both", expand=True)
    ttk.Label(box, text="Токен руководителя проекта", font=("Segoe UI", 14, "bold")).pack(anchor="w")
    ttk.Label(box, text=("Вставьте новый токен «Codex · Руководитель проекта»."
                         if lead else "Вставьте токен доступа к сводке проекта.")).pack(pady=8)
    row = ttk.Frame(box)
    row.pack(fill="x")
    value = tk.StringVar()
    field = ttk.Entry(row, textvariable=value, show="*", width=50, font=("Consolas", 11))
    field.pack(side="left", fill="x", expand=True)
    status = ttk.Label(box)
    status.pack(anchor="w", pady=12)
    pool = ThreadPoolExecutor(max_workers=1)

    def update(*_):
        text = value.get().strip()
        valid = bool(re.fullmatch(r"ap_[A-Za-z0-9_-]{43}", text))
        note = "Формат верный" if valid else "Нужен токен ap_…"
        status.configure(text=f"{len(text)} из 46 символов · {note}")
        submit.configure(state="normal" if valid else "disabled")

    def paste(event=None):
        try:
            value.set(root.clipboard_get().strip())
        except tk.TclError:
            status.configure(text="Нет текста. Скопируйте токен в AppTrek.")
        return "break"

    def finish(job):
        if not job.done():
            root.after(100, finish, job)
            return
        root.protocol("WM_DELETE_WINDOW", root.destroy)
        try:
            count = job.result()
        except Exception as exc:
            field.configure(state="normal")
            insert.configure(state="normal")
            update()
            if isinstance(exc, PermissionError) and exc.args[0] in (401, 403, 409, "project"):
                message = f"API {exc.args[0]} · Проверьте проект, срок и тип токена."
            elif isinstance(exc, subprocess.CalledProcessError):
                message = f"Ошибка SSH или curl · код {exc.returncode}"
            elif isinstance(exc, subprocess.TimeoutExpired):
                message = "Истекло время ожидания SSH."
            elif isinstance(exc, ValueError):
                message = "Некорректный ответ API."
            elif isinstance(exc, OSError):
                message = f"Ошибка Windows · код {getattr(exc, 'winerror', None) or exc.errno}"
            else:
                message = f"Ошибка проверки · {type(exc).__name__}"
            status.configure(text=message)
            return
        value.set("")
        status.configure(text=(f"Руководитель @codex подключён · {count}" if lead
                               else f"Доступ подтверждён. Токен сохранён. Карточек на странице: {count}"))
        submit.configure(text="Готово", state="normal", command=root.destroy)
        root.bind("<Return>", lambda _: root.destroy())

    def confirm():
        if submit.instate(["disabled"]):
            return
        for widget in (field, insert, submit):
            widget.configure(state="disabled")
        status.configure(text="Проверяю доступ через SSH…")
        root.protocol("WM_DELETE_WINDOW", lambda: None)
        root.after(100, finish, pool.submit(save_token, value.get().strip().encode("ascii"), lead))

    insert = ttk.Button(row, text="Вставить", command=paste)
    insert.pack(side="left", padx=(8, 0))
    submit = ttk.Button(box, text="Проверить и сохранить", command=confirm)
    submit.pack(anchor="e")
    field.bind("<<Paste>>", lambda e: paste(e) if not field.instate(["disabled"]) else "break")
    root.bind("<Return>", lambda _: confirm())
    value.trace_add("write", update)
    update()
    field.focus_set()
    root.attributes("-topmost", True)
    root.after(1200, lambda: root.attributes("-topmost", False))
    root.mainloop()
    pool.shutdown()


def setup(lead=False):
    if not sys.stdin.isatty():
        raise ValueError("interactive console required")
    origin = "http://127.0.0.1:18088"
    # Forward only the local browser session. MCP uses a separate direct SSH channel.
    proc = subprocess.Popen([*SSH[:-2], "-o", "ExitOnForwardFailure=yes", "-N",
                             "-L", "127.0.0.1:18088:127.0.0.1:80", SSH_HOST],
                            stdin=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        for _ in range(35):
            time.sleep(0.35)
            if proc.poll() is not None:
                raise OSError("tunnel")
            try:
                with opener.open(origin + "/api/v1/version", timeout=2) as r:
                    if json.load(r)["name"] == "AppTrek API" and proc.poll() is None:
                        break
            except OSError:
                continue
        else:
            raise OSError("AppTrek unavailable")
        url = origin + "/projects/" + PROJECT + "/settings"
        print("Войдите как владелец в браузере. Откройте настройки проекта.")
        print(url)
        print("Интеграции → Доступ для исполнителей → Выпустить токен.")
        print("Выберите только «Codex · Руководитель проекта»." if lead else
              "Оставьте все назначения проекта. Выберите ТОЛЬКО сводку проекта.")
        print("Вставьте токен в открывшееся окно подключения.")
        webbrowser.open(url)
        token_dialog(lead)
        input("Выйдите из AppTrek в браузере и нажмите Enter для закрытия туннеля.")
    finally:
        if proc.poll() is None:
            proc.terminate()
        proc.wait(timeout=5)


def main():
    if sys.argv[1:] == ["delegate"]:
        return setup(True)
    if sys.argv[1:] == ["lead-token"]:
        return token_dialog(True)
    if sys.argv[1:] == ["token"]:
        return token_dialog()
    if sys.argv[1:] == ["setup"]:
        return setup()
    if sys.argv[1:] == ["check"]:
        test = b"ap_" + b"x" * 43
        assert dpapi(dpapi(test, True), False) == test
        try:
            query("coordination?after=0", test)
        except PermissionError as err:
            if err.args[0] == 401:
                print("DPAPI OK, SSH OK, invalid token rejected")
                return
        raise RuntimeError("access check failed")
    if sys.argv[1:] != ["mcp"]:
        raise ValueError("expected setup, check or mcp")
    bridge = runpy.run_path(str(HERE / "colleague_bridge.py"))
    return bridge["serve_lead"](read, PROJECT, sys.stdin.buffer, sys.stdout.buffer,
                                manage if DELEGATION.is_file() else None)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print("AppTrek connection error:", type(exc).__name__, file=sys.stderr)
        sys.exit(1)
