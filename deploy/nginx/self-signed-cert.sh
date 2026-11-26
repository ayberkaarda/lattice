#!/bin/sh
# Test stack only: creates a short-lived self-signed certificate at container
# start so that the edge can serve HTTPS (the __Host- refresh cookie and the
# production backend settings both require it). It is copied into the
# "edge-selfsigned" image target and never into the production "edge" target.
set -eu

cert="${TLS_CERT_FILE:?TLS_CERT_FILE is not set}"
key="${TLS_KEY_FILE:?TLS_KEY_FILE is not set}"

if [ -s "$cert" ] && [ -s "$key" ]; then
    exit 0
fi

mkdir -p "$(dirname "$cert")" "$(dirname "$key")"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -days 2 -subj "/CN=localhost" \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
    -keyout "$key" -out "$cert" 2>/dev/null
echo "self-signed-cert.sh: generated a 2-day certificate for localhost"
