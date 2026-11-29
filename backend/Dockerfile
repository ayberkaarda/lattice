# syntax=docker/dockerfile:1

# Lattice backend image: Django on uvicorn (ASGI), dependencies from uv.lock.
# Build context is backend/. Runtime configuration comes only from LATTICE_*
# environment variables; nothing secret is baked into the image.

ARG PYTHON_IMAGE=python:3.14.10-slim@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.13.9@sha256:d3b601f0c7b118bc1753febf7c41cc80981df678445e0254284eecf84db79a7d

FROM ${UV_IMAGE} AS uv

# ---------------------------------------------------------------- build
FROM ${PYTHON_IMAGE} AS build

COPY --from=uv /uv /usr/local/bin/uv

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PYTHON=/usr/local/bin/python3.14 \
    UV_PROJECT_ENVIRONMENT=/opt/venv

WORKDIR /app

# Dependencies first, so source changes do not invalidate this layer.
RUN --mount=type=cache,target=/root/.cache/uv \
    --mount=type=bind,source=uv.lock,target=uv.lock \
    --mount=type=bind,source=pyproject.toml,target=pyproject.toml \
    uv sync --frozen --no-dev --no-install-project

# ---------------------------------------------------------------- runtime
FROM ${PYTHON_IMAGE} AS runtime

ENV PATH=/opt/venv/bin:$PATH \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DJANGO_SETTINGS_MODULE=config.settings.prod

RUN groupadd --system --gid 10001 lattice \
    && useradd --system --uid 10001 --gid lattice --no-create-home --home-dir /nonexistent \
       --shell /usr/sbin/nologin lattice

COPY --from=build /opt/venv /opt/venv

WORKDIR /app
COPY --chown=root:root manage.py ./
COPY --chown=root:root config ./config
COPY --chown=root:root common ./common
COPY --chown=root:root apps ./apps

USER lattice:lattice

EXPOSE 8000

# Sends a Host header from LATTICE_ALLOWED_HOSTS; see common/healthcheck.py.
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
    CMD ["python", "-m", "common.healthcheck"]

# WebSocket frames are capped at 64 kB (specification 2.3). Query strings
# (realtime tickets) are redacted from uvicorn's logs by the Django logging
# configuration (config/log_redaction.py).
CMD ["uvicorn", "config.asgi:application", \
     "--host", "0.0.0.0", "--port", "8000", \
     "--lifespan", "off", "--no-server-header", "--proxy-headers", \
     "--ws-max-size", "65536"]
