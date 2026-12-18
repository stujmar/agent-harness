#!/bin/sh
# Writes searxng/ca-bundle.pem from the host's trusted CA certificates, so the SearXNG
# container also trusts a TLS-inspecting proxy such as Zscaler. Machine-specific; not committed.
set -eu
out="$(cd "$(dirname "$0")/.." && pwd)/searxng/ca-bundle.pem"

case "$(uname -s)" in
  Darwin)
    security find-certificate -a -p \
      /Library/Keychains/System.keychain \
      /System/Library/Keychains/SystemRootCertificates.keychain \
      "$HOME/Library/Keychains/login.keychain-db" 2>/dev/null > "$out" || true
    ;;
  *)
    for f in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt; do
      if [ -f "$f" ]; then cp "$f" "$out"; break; fi
    done
    ;;
esac

if ! grep -q 'BEGIN CERTIFICATE' "$out" 2>/dev/null; then
  echo "make-ca-bundle: could not export any CA certificates to $out" >&2
  exit 1
fi
