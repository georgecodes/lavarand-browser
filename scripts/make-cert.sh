#!/usr/bin/env bash
# Create a self-signed cert for LAN testing on a phone.
# Usage: scripts/make-cert.sh [LAN_IP ...]
# Trust certs/cert.pem on the phone (or accept the warning) and browse to https://<LAN_IP>:8443/
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p certs
san="DNS:localhost,IP:127.0.0.1"
if [ "$#" -eq 0 ]; then
  # Best effort: pick up every non-loopback IPv4 on this box.
  for ip in $(hostname -I 2>/dev/null || ipconfig getifaddr en0 2>/dev/null || true); do san="$san,IP:$ip"; done
else
  for ip in "$@"; do san="$san,IP:$ip"; done
fi
openssl req -x509 -nodes -days 365 \
  -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -keyout certs/key.pem -out certs/cert.pem \
  -subj "/CN=lavarand-browser dev" \
  -addext "subjectAltName=$san" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=serverAuth"
echo "Wrote certs/cert.pem and certs/key.pem (SAN: $san)"
