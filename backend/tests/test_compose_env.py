"""compose.yaml must pass APPTREK_DOCS_PATH into the backend services.

Regression test: ``x-backend-env`` listed environment variables explicitly
and missed ``APPTREK_DOCS_PATH``, so the containers fell back to the in-code
default import roots and ``POST /api/v1/documents/import-draft`` answered
``422 invalid_source_path`` for files mounted under ``/docs``.
Pure file parsing; no Docker and no database required.
"""

from pathlib import Path

import yaml

COMPOSE_PATH = Path(__file__).resolve().parents[2] / "compose.yaml"


def _compose() -> dict:
    return yaml.safe_load(COMPOSE_PATH.read_text(encoding="utf-8"))


def test_docs_path_is_in_shared_backend_env() -> None:
    backend_env = _compose()["x-backend-env"]
    assert "APPTREK_DOCS_PATH" in backend_env


def test_backend_services_receive_docs_path_via_anchor() -> None:
    compose = _compose()
    for service in ("api", "worker", "migrate"):
        env = compose["services"][service]["environment"]
        assert "APPTREK_DOCS_PATH" in env, f"{service}: APPTREK_DOCS_PATH missing"
        assert "${APPTREK_DOCS_PATH" in env["APPTREK_DOCS_PATH"], (
            f"{service}: APPTREK_DOCS_PATH is not a pass-through of the "
            "host variable"
        )


def test_gateway_egress_proxy_is_in_shared_backend_env() -> None:
    backend_env = _compose()["x-backend-env"]
    assert "GATEWAY_EGRESS_PROXY" in backend_env


def test_backend_services_receive_gateway_egress_proxy_via_anchor() -> None:
    compose = _compose()
    for service in ("api", "worker", "migrate"):
        env = compose["services"][service]["environment"]
        assert "GATEWAY_EGRESS_PROXY" in env, (
            f"{service}: GATEWAY_EGRESS_PROXY missing"
        )
        assert "${GATEWAY_EGRESS_PROXY" in env["GATEWAY_EGRESS_PROXY"], (
            f"{service}: GATEWAY_EGRESS_PROXY is not a pass-through of the "
            "host variable"
        )
