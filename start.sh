#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-8788}"
PY="/Users/lou/.local/share/micromamba/envs/tl-tools/bin/python3"
if [[ ! -x "$PY" ]]; then
  PY="$(command -v python3)"
fi

if [[ "${1:-}" == "--https" ]]; then
  OPENSSL="/Users/lou/.local/share/micromamba/envs/tl-tools/bin/openssl"
  if [[ ! -x "$OPENSSL" ]]; then
    OPENSSL="$(command -v openssl)"
  fi
  CERT_DIR="${ROOT_DIR}/.local-certs"
  mkdir -p "$CERT_DIR"
  if [[ ! -f "${CERT_DIR}/cert.pem" || ! -f "${CERT_DIR}/key.pem" ]]; then
    echo "Generating local self-signed HTTPS cert for iPhone LAN camera testing..."
    "$OPENSSL" req -x509 -newkey rsa:2048 -nodes \
      -keyout "${CERT_DIR}/key.pem" \
      -out "${CERT_DIR}/cert.pem" \
      -days 365 \
      -subj "/CN=terry-scanner.local"
  fi
  LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo '127.0.0.1')"
  echo "Starting HTTPS server on https://${LAN_IP}:${PORT}/"
  echo "(iPhone Safari first visit: tap Show Details -> Visit Website to trust local cert)"
  exec "$PY" - <<PY
import http.server, ssl, os
os.chdir("${ROOT_DIR}")
handler = http.server.SimpleHTTPRequestHandler
httpd = http.server.ThreadingHTTPServer(("0.0.0.0", ${PORT}), handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(certfile="${CERT_DIR}/cert.pem", keyfile="${CERT_DIR}/key.pem")
httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
httpd.serve_forever()
PY
else
  echo "Starting HTTP server at http://127.0.0.1:${PORT}/"
  echo "Self-tests: http://127.0.0.1:${PORT}/tests/selftest.html"
  exec "$PY" -m http.server "${PORT}" --bind 127.0.0.1 --directory "${ROOT_DIR}"
fi
