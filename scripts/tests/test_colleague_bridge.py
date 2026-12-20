"""Tests for the external Linux process boundary. No provider or host credentials."""
from datetime import datetime, timedelta, timezone
import json
import http.server
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import uuid

bridge = runpy.run_path(str(Path(__file__).resolve().parents[1] / "colleague_bridge.py"))


def uid():
    return str(uuid.uuid4())


class BridgeTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.store = bridge["Journal"](self.root / "state")
        if hasattr(self.store, "lock"):
            self.addCleanup(self.store.lock.close)
        self.cfg = dict(project=uid(), assignment=uid(), spec=uid(), version=1,
                        participant=uid(), enabled=True, base_sha="a" * 40, fingerprint="b" * 64,
                        repo="synthetic", profile="test-dsh-mock", bin=str(self.root))
        self.task = dict(id=uid(), number=1, version=1, title="untrusted", state="idea",
                         changes_id=None, blocker_id=None, approved_review_id=None,
                         assignee_participant_id=None, submission_id=None)
        self.row = dict(task=dict(self.task, state="in_progress", archived=False,
                                  risk="low", formality="l1"),
                        id=self.cfg["assignment"], project_id=self.cfg["project"],
                        participant_id=self.cfg["participant"], token_bound_to_assignment=True,
                        spec_revision=dict(id=self.cfg["spec"], body="task", criteria=[]),
                        repository_snapshot=dict(base_sha="a" * 40, fingerprint="b" * 64),
                        context_documents=[], blockers=[], status="open", version=1,
                        role="assignee", limits={"effective_autonomy": "a1"})

    def api(self, route, body=None, key=None):
        if route.startswith("coordination"):
            return dict(project_id=self.cfg["project"], tasks=[self.task.copy()], next=None)
        if body:
            self.assertEqual(body["version"], self.row["version"])
            self.assertTrue(key)
            self.row.update(version=body["version"] + 1, claim_spec_revision_id=self.cfg["spec"],
                            lease_expires_at=(datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                            status="claimed")
        return {"assignment": self.row.copy()}

    def command(self, name, script):
        p = self.root / name
        p.write_text("#!/usr/bin/env python3\n" + script)
        p.chmod(0o700)
        return str(p)

    def test_mcp_stdio_loopback(self):
        project = self.cfg["project"]
        task = self.task
        requests = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                requests.append((self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"project_id": project, "tasks": [task], "next": None}).encode())

        with http.server.HTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            config = self.root / "lead.json"
            config.write_text(json.dumps(dict(project=project, origin="http://127.0.0.1:%s" % server.server_port)))
            call = {"method": "tools/call", "params": {"name": "apptrek_project_brief"}}
            messages = [
                dict(call, id=1),
                dict(id=2, method="initialize", params={"protocolVersion": "2025-11-25"}),
                dict(method="notifications/initialized"),
                dict(id=3, method="tools/list"),
                dict(call, id=4, params={**call["params"], "arguments": {"project": uid()}}),
                dict(call, id=5), dict(id=6, method="tools/call", params={"name": "submit"}),
            ]
            wire = b"".join(bridge["encode"](dict(m, jsonrpc="2.0")) + b"\n" for m in messages)
            try:
                child = subprocess.run(
                    [sys.executable, "-I", bridge["__file__"], "mcp", str(config)],
                    env=dict(os.environ, APPTREK_COORDINATION_TOKEN="ap_test_only"),
                    input=wire, capture_output=True, timeout=10, check=True)
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(requests, [("/api/v1/harness/coordination?after=0", "Bearer ap_test_only")])
        self.assertNotIn(b"ap_test_only", child.stdout + child.stderr)
        replies = {r["id"]: r for r in map(json.loads, child.stdout.splitlines())}
        self.assertEqual([k for k in replies if "error" in replies[k]], [1, 4, 6])
        self.assertEqual(len(replies[3]["result"]["tools"]), 1)
        summary = json.loads(replies[5]["result"]["content"][0]["text"])
        self.assertEqual(summary["tasks"][0]["attention"], [["lead", "plan_task"]])

    def test_idle_unchanged_and_routing(self):
        wake = bridge["wake"]
        for _ in range(2):
            wake(self.api, self.cfg, self.store)
        self.assertEqual(len(list(self.store.path.glob("*.json"))), 1)
        routes = bridge["routes"]
        self.task.update(state="in_review", submission_id=uid())
        self.assertEqual(routes(self.task)[0][0], "reviewer")
        self.task.update(approved_review_id=uid())
        self.assertEqual(routes(self.task)[0][0], "owner")
        self.task.update(changes_id=uid())
        self.assertEqual(routes(self.task)[0][0], "coder")
        self.task.update(blocker_id=uid())
        self.assertEqual([r for r, _ in routes(self.task)], ["lead", "owner"])
        self.assertEqual(routes(dict(self.task, state="done", blocker_id=None, changes_id=None)), [])

    def test_context_and_limits(self):
        for changed in [dict(token_bound_to_assignment=False), dict(project_id=uid()),
                        dict(limits={"effective_autonomy": "a0"}), dict(blockers=[{}]),
                        dict(repository_snapshot=None), dict(spec_revision=None),
                        dict(context_documents=[{"latest_revision": {"content": "x", "sha256": "bad"}}]),
                        dict(task=dict(self.row["task"], risk="high"))]:
            with self.assertRaises(ValueError):
                bridge["context"](dict(self.row, **changed), self.cfg)
        with self.assertRaises(ValueError):
            bridge["check_launcher"](dict(self.cfg, profile="model"))
        with self.assertRaises(ValueError):
            bridge["API"]("http://insecure.example", "ap_test")

    def test_synthetic_result_requires_baseline_and_retest(self):
        cfg = dict(self.cfg, profile="test-synthetic-mock")
        result = dict(status="completed", profile=cfg["profile"], attempt_id="trial",
                      base_sha=cfg["base_sha"], patch_bytes=191, patch_sha256="b" * 64,
                      test_result=dict(passed=True, baseline_exit_code=1, post_exit_code=0))
        parse = bridge["patch_result"]
        self.assertTrue(parse(result, cfg, "trial")["launcher_test_passed"])
        for change in (dict(needs_reconciliation=True), dict(status="interrupted"),
                       dict(test_result={}), dict(test_result=dict(result["test_result"], post_exit_code=1)),
                       dict(test_result=dict(result["test_result"], baseline_exit_code=0))):
            with self.assertRaises(ValueError):
                parse(dict(result, **change), cfg, "trial")

    def test_interrupted_attempt_never_relaunched(self):
        def runner(cfg, attempt, data, heartbeat):
            self.row["version"] += 1
            heartbeat()
        with self.assertRaisesRegex(ValueError, "lost_lease"):
            bridge["execute"](self.api, self.cfg, self.store, runner)
        state = bridge["execute"](self.api, self.cfg, self.store, self.fail)
        self.assertEqual(state["status"], "needs_reconciliation")

    def test_delivery_checks_freshness_and_no_retry_on_uncertain_result(self):
        self.cfg["handlers"] = {"lead": str(self.root / "no-handler")}
        def stale(route):
            page = self.api(route)
            self.task["state"] = "done"
            return page
        bridge["wake"](stale, self.cfg, self.store)
        event = next(self.store.path.glob("*.json"))
        self.assertEqual(json.loads(event.read_bytes())["status"], "pending")
        self.task["state"] = "idea"
        bridge["wake"](self.api, self.cfg, self.store)
        self.assertEqual(json.loads(event.read_bytes())["status"], "unconfirmed")
        with patch.object(subprocess, "run") as process:
            bridge["wake"](self.api, self.cfg, self.store)
            process.assert_not_called()

    @unittest.skipUnless(os.name == "posix", "external harness (Linux) interface")
    def test_real_child_and_delivery(self):
        marker = self.root / "handler"
        handler = self.command("handler-test", f"""
import json, os, sys
event = json.load(sys.stdin)
assert 'APPTREK_HARNESS_TOKEN' not in os.environ
assert 'title' not in event
with open({str(marker)!r}, 'a') as f:
    f.write(event['role'])
""")
        self.cfg.update(handlers={"lead": handler})
        self.command("harness-cancel", "raise SystemExit(1)")
        self.command("harness-one-shot", """
import json, os, sys
args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
assert 'APPTREK_HARNESS_TOKEN' not in os.environ
assert json.load(sys.stdin)['spec']['body'] == 'task'
print(json.dumps(dict(profile=args['--profile'], base_sha=args['--base-sha'],
    attempt_id=args['--attempt-id'], patch_sha256='a'*64, status='completed',
    patch_bytes=12, test_result={'passed': True})))
""")
        with patch.dict(os.environ, APPTREK_HARNESS_TOKEN="ap_for_test"):
            for _ in range(2):
                bridge["wake"](self.api, self.cfg, self.store)
            self.assertEqual(marker.read_text(), "lead")
            bridge["check_launcher"](self.cfg)
            result = bridge["execute"](self.api, self.cfg, self.store)
        self.assertEqual(result["status"], "patch_ready")
        self.assertTrue(result["launcher_test_passed"])

    @unittest.skipUnless(os.name == "posix", "external harness (Linux) interface")
    def test_cancellation_command_on_stop(self):
        marker = self.root / "cancelled"
        self.command("harness-one-shot", "import time; time.sleep(40)")
        self.command("harness-cancel", f"import sys; open({str(marker)!r}, 'w').write(sys.argv[2])")
        def stop():
            raise PermissionError("stopped")
        with self.assertRaises(PermissionError):
            bridge["launch"](self.cfg, "attempt", b"test", stop)
        self.assertEqual(marker.read_text(), "attempt")


if __name__ == "__main__":
    unittest.main()
