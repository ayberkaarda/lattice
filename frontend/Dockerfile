# syntax=docker/dockerfile:1

# Lattice edge image: the production Angular build served by nginx, which also
# proxies /api, /ws, /healthz and /readyz to the backend on one origin.
#
# Build context is frontend/. The nginx configuration lives outside it and comes
# in as the named context "edge-config" (deploy/nginx):
#   docker build --build-context edge-config=deploy/nginx --target edge frontend
#
# Targets:
#   edge             production image: no shell tooling beyond the base image
#   edge-selfsigned  same image plus a self-signed certificate generated at
#                    start; for the test stack only

ARG NODE_IMAGE=node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
ARG NGINX_IMAGE=nginx:1.30.8-alpine@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3

# ---------------------------------------------------------------- build
FROM ${NODE_IMAGE} AS build

WORKDIR /app

# Dependencies first, so source changes do not invalidate this layer. Plain
# "npm ci" honours the install-script policy in .npmrc and package.json.
COPY package.json package-lock.json .npmrc ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY . .
RUN npm run build

# Drop the one inline script of the build output (CSP: no inline scripts).
COPY --from=edge-config harden-index.mjs /tmp/harden-index.mjs
RUN node /tmp/harden-index.mjs dist/lattice/browser/index.html

# ---------------------------------------------------------------- edge
FROM ${NGINX_IMAGE} AS edge

ENV BACKEND_UPSTREAM=backend:8000 \
    TLS_CERT_FILE=/run/edge-tls/tls.crt \
    TLS_KEY_FILE=/run/edge-tls/tls.key

# Certificates are mounted or generated at run time; nothing secret is baked in.
# The entrypoint renders templates into conf.d, which the unprivileged user owns.
RUN rm -f /etc/nginx/conf.d/default.conf \
    && chown nginx:nginx /etc/nginx/conf.d
COPY --from=edge-config nginx.conf /etc/nginx/nginx.conf
COPY --from=edge-config snippets /etc/nginx/snippets
COPY --from=edge-config templates /etc/nginx/templates
COPY --from=build /app/dist/lattice/browser /usr/share/nginx/html

USER nginx:nginx

EXPOSE 8080 8443

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
    CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/edge-healthz"]

# ---------------------------------------------------------------- edge-selfsigned
FROM edge AS edge-selfsigned

USER root
RUN apk add --no-cache openssl
COPY --from=edge-config --chmod=755 self-signed-cert.sh /docker-entrypoint.d/05-self-signed-cert.sh
USER nginx:nginx
