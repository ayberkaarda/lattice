# ADR 0002: Serve Django through ASGI on Uvicorn

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

The product plans real-time collaboration over WebSockets next to a conventional REST API. Django's ASGI handler buffers a whole request body before a view runs, so a body-size limit has to sit in front of it. Background work, such as sending email, must not run in the request path.

## Decision

Run the backend as a Django ASGI application (`config.asgi:application`) served by Uvicorn with proxy headers enabled. Wrap it in a small ASGI middleware (`common/asgi.py`) that refuses request bodies over 256 KiB with a 413 Problem Details response before Django reads them. Views stay synchronous DRF views. Email and periodic cleanup run in Celery workers with Redis as broker, started from the same image as separate `worker` and `beat` services.

## Consequences

- One process model serves HTTP today and can serve WebSockets later without changing the server.
- The body limit applies to every route, including ones added later.
- The client address depends on Uvicorn's proxy-header handling, so deployments must put the app behind a proxy they control.
- The stack has more moving parts: a broker, a worker, and a scheduler must run besides the API.
