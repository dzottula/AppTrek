"""Domain exceptions rendered as structured JSON by the API layer."""

from typing import Any


class DomainError(Exception):
    """A business-rule rejection with a stable machine-readable reason code."""

    def __init__(
        self,
        *,
        status_code: int,
        reason_code: str,
        message: str,
        reasons: list[dict[str, Any]] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.reason_code = reason_code
        self.message = message
        self.reasons = reasons or []
