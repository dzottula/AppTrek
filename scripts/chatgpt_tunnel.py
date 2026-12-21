"""Open the installed AppTrek UI over a loopback-only SSH tunnel."""
import argparse
import json
import re
import subprocess
import time
import urllib.request
import webbrowser


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="Existing verified SSH host alias")
    parser.add_argument("--port", type=int, default=18088)
    parser.add_argument("--remote-port", type=int, default=80)
    parser.add_argument("--check", action="store_true", help="Check routing without opening a browser")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", args.host):
        parser.error("Use a configured SSH host alias")
    if not (1024 <= args.port <= 65535 and 1 <= args.remote_port <= 65535):
        parser.error("Invalid port")
    origin = f"http://127.0.0.1:{args.port}"
    command = ["ssh", "-N", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
               "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=8",
               "-L", f"127.0.0.1:{args.port}:127.0.0.1:{args.remote_port}", args.host]
    with subprocess.Popen(command, stdin=subprocess.DEVNULL) as tunnel:
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            for _ in range(32):
                time.sleep(.35)
                if tunnel.poll() is not None:
                    raise SystemExit("SSH exited. Check the trusted host, key and local port.")
                try:
                    with opener.open(origin + "/api/v1/ready", timeout=2) as response:
                        if json.load(response).get("status") != "ready":
                            continue
                    with opener.open(origin + "/chatgpt-callback.html", timeout=2) as response:
                        if response.geturl() != origin + "/chatgpt-callback.html" or b"apptrek-chatgpt" not in response.read(32768):
                            raise SystemExit("Missing AppTrek callback page. Check the frontend and nginx.")
                    if tunnel.poll() is None:
                        break
                except (OSError, ValueError):
                    continue
            else:
                raise SystemExit("Could not verify the AppTrek API and callback on this port.")
            url = origin + "/settings?section=models"
            print(url)
            if not args.check:
                webbrowser.open(url)
                input("Keep this window open. Press Enter to close the tunnel. ")
        finally:
            if tunnel.poll() is None:
                tunnel.terminate()


if __name__ == "__main__":
    main()
