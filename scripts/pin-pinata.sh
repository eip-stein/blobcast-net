#!/usr/bin/env bash
# Pin the watcher build to Pinata for durable, publicly-reachable IPFS hosting.
#
# Needs PINATA_JWT (create at app.pinata.cloud -> API Keys; the free tier is
# plenty). Reads it from the environment or from .env. Uploads dist/ as a
# directory with cidVersion 1 — same DAG settings as kubo, so the CID should
# match the one from deploy-ipfs.sh; the script warns if it doesn't.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${PINATA_JWT:-}" ] && [ -f .env ]; then
  PINATA_JWT=$(grep -m1 '^PINATA_JWT=' .env | cut -d= -f2- || true)
fi
if [ -z "${PINATA_JWT:-}" ]; then
  echo "PINATA_JWT is not set (env or .env). Get one at app.pinata.cloud -> API Keys." >&2
  exit 1
fi

[ -d dist ] || npm run build >/dev/null

FORM_ARGS=()
while IFS= read -r f; do
  FORM_ARGS+=(-F "file=@$f;filename=$f")
done < <(find dist -type f)

echo "uploading $(find dist -type f | wc -l | tr -d ' ') files to Pinata..."
RESPONSE=$(curl -sf -X POST "https://api.pinata.cloud/pinning/pinFileToIPFS" \
  -H "Authorization: Bearer $PINATA_JWT" \
  -F 'pinataOptions={"cidVersion":1}' \
  -F 'pinataMetadata={"name":"blobcast-watcher"}' \
  "${FORM_ARGS[@]}")

CID=$(printf '%s' "$RESPONSE" | sed -n 's/.*"IpfsHash" *: *"\([^"]*\)".*/\1/p')
if [ -z "$CID" ]; then
  echo "upload failed; response:" >&2
  printf '%s\n' "$RESPONSE" >&2
  exit 1
fi

echo "pinned: $CID"
if command -v ipfs >/dev/null 2>&1; then
  LOCAL_CID=$(ipfs add -r -Q --cid-version 1 --only-hash dist 2>/dev/null || true)
  if [ -n "$LOCAL_CID" ] && [ "$LOCAL_CID" != "$CID" ]; then
    echo "WARNING: Pinata CID differs from local kubo CID ($LOCAL_CID) — chunking mismatch;"
    echo "         use the Pinata CID above for Set Website."
  fi
fi

echo
echo "gateways:"
echo "  https://gateway.pinata.cloud/ipfs/$CID/"
echo "  https://ipfs.io/ipfs/$CID/"
echo "  https://$CID.ipfs.dweb.link/"
echo
echo "then: gwei.domains -> your name -> Set Website -> paste the CID"
