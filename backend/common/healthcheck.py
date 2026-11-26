"""Container health probe: ``python -m common.healthcheck``.

The probe connects to the local server but sends a ``Host`` header taken from
``LATTICE_ALLOWED_HOSTS``, so it passes Django's host validation without
adding loopback addresses to the allowed hosts of a production deployment.
It uses only the standard library and never imports Django, keeping it cheap.
Exit status 0 means healthy, 1 means unhealthy.
"""

from __future__ import annotations

import http.client
import os
import sys
import urllib.error
import urllib.request

PROBE_URL = "http://127.0.0.1:8000/healthz"
PROBE_TIMEOUT_SECONDS = 2.0
FALLBACK_HOST = "localhost"


def probe_host(allowed_hosts: str) -> str:
    """Pick the Host header for the probe from a comma-separated allowed-hosts list.

    The first concrete entry wins. A leading-dot entry (``.example.com``) also
    matches the bare domain, so the dot is dropped. A lone ``*`` allows any
    host, in which case ``localhost`` is used.
    """
    for entry in (item.strip() for item in allowed_hosts.split(",")):
        if entry and entry != "*":
            return entry.lstrip(".")
    return FALLBACK_HOST


def main(url: str = PROBE_URL) -> int:
    """Request ``url`` with the configured Host header and report the outcome."""
    host = probe_host(os.environ.get("LATTICE_ALLOWED_HOSTS", ""))
    request = urllib.request.Request(url, headers={"Host": host}, method="GET")  # noqa: S310  (fixed http URL)
    try:
        with urllib.request.urlopen(request, timeout=PROBE_TIMEOUT_SECONDS) as response:  # noqa: S310
            healthy = response.status == http.client.OK
    except urllib.error.HTTPError as error:
        error.close()
        healthy = False
    except OSError, http.client.HTTPException:
        healthy = False
    return 0 if healthy else 1


if __name__ == "__main__":  # pragma: no cover - exercised by the image HEALTHCHECK
    sys.exit(main())
