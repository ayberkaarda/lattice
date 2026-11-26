"""Request and response documents of the operation API (I/O only).

The bodies are the contract models of :mod:`apps.operations.schemas`; the
wrappers below only give the unions a name in the OpenAPI document.
"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field, RootModel

from apps.operations.schemas import CanonicalOperation, OperationSubmission


class OperationSubmissionBody(RootModel[OperationSubmission]):
    """``{client_id, client_seq, kind, payload}``: one operation submitted over REST."""


class CanonicalOperationBody(RootModel[CanonicalOperation]):
    """An accepted operation with its server-generated result."""


class OperationPage(BaseModel):
    """One page of the operation log.

    ``next`` continues in the same direction (``since`` ascending, ``before``
    newest first) and is ``null`` on the last page.
    """

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    next: str | None = Field(description="URL of the next page, or null.")
    results: list[CanonicalOperation]
