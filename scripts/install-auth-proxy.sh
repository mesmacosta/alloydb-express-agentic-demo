#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BIN_DIR="$REPO_ROOT/bin"
PROXY_BIN="$BIN_DIR/alloydb-auth-proxy"
VERSION="${ALLOYDB_AUTH_PROXY_VERSION:-v1.18.0}"

if [[ ! "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "SECURITY ERROR: Invalid ALLOYDB_AUTH_PROXY_VERSION '$VERSION'. Expected vX.Y.Z." >&2
  exit 1
fi

UNAME_S="$(uname -s)"
case "$UNAME_S" in
  Darwin) OS="darwin" ;;
  Linux) OS="linux" ;;
  *)
    echo "Unsupported OS: $UNAME_S" >&2
    exit 1
    ;;
esac

UNAME_M="$(uname -m)"
case "$UNAME_M" in
  x86_64|amd64) ARCH="amd64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *)
    echo "Unsupported architecture: $UNAME_M" >&2
    exit 1
    ;;
esac

ASSET="alloydb-auth-proxy.${OS}.${ARCH}"
EXPECTED_SHA256=""

if [[ "$VERSION" == "v1.18.0" ]]; then
  case "$ASSET" in
    alloydb-auth-proxy.darwin.amd64)
      EXPECTED_SHA256="9d5583d32c7cceba9da36c9df4a7339268183076352aa52e6c87d6b18422c5af"
      ;;
    alloydb-auth-proxy.darwin.arm64)
      EXPECTED_SHA256="fb5f4f946c36baa936c154647358fcbf4a4be4d918c3ab1912a31f19e8df6be2"
      ;;
    alloydb-auth-proxy.linux.amd64)
      EXPECTED_SHA256="2c6f0e36d41929f28c6fda7a78ae3b2ee98b490598b03c0a0bbf7b0ea03bcf75"
      ;;
    alloydb-auth-proxy.linux.arm64)
      EXPECTED_SHA256="eaec142da7592086c09e4c4e775bef137af878386d03c283fc9bb536c1f01ff6"
      ;;
  esac
else
  EXPECTED_SHA256="${ALLOYDB_AUTH_PROXY_SHA256:-}"
  if [[ ! "$EXPECTED_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
    echo "SECURITY ERROR: Refusing unverified download for $ASSET ($VERSION)." >&2
    echo "Supply the expected 64-char hex SHA-256 via ALLOYDB_AUTH_PROXY_SHA256, or use pinned v1.18.0." >&2
    exit 1
  fi
fi

URL="https://storage.googleapis.com/alloydb-auth-proxy/${VERSION}/${ASSET}"

mkdir -p "$BIN_DIR"
TMP_BIN="$(mktemp "$BIN_DIR/.alloydb-auth-proxy.XXXXXX")"
cleanup() {
  rm -f "${TMP_BIN:-}"
}
trap cleanup EXIT

echo "Downloading ${ASSET} ${VERSION}..."
curl -fsSL -o "$TMP_BIN" "$URL"

if command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA256="$(shasum -a 256 "$TMP_BIN" | awk '{print $1}')"
elif command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA256="$(sha256sum "$TMP_BIN" | awk '{print $1}')"
else
  echo "SECURITY ERROR: Neither shasum nor sha256sum found to verify download integrity." >&2
  exit 1
fi

if [[ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]]; then
  echo "SECURITY ERROR: SHA-256 checksum mismatch for ${ASSET} (${VERSION})!" >&2
  echo "  Expected: $EXPECTED_SHA256" >&2
  echo "  Actual:   $ACTUAL_SHA256" >&2
  exit 1
fi

chmod 0755 "$TMP_BIN"
mv "$TMP_BIN" "$PROXY_BIN"
TMP_BIN=""

echo "Verified SHA-256 (${EXPECTED_SHA256}) and installed at $PROXY_BIN"
"$PROXY_BIN" --version
