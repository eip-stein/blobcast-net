#!/usr/bin/env bash
# Build the watcher and publish it to IPFS, following the GNS hosting guide
# (https://gwei.domains/guide/): pin the site, then point your .gwei name's
# contenthash at the CID via the gwei.domains dapp ("Set Website").
#
# Pinning: prefers BuidlGuidl's free pinning service (bgipfs, the guide's
# recommendation) when installed; falls back to the local kubo node (`ipfs`),
# which requires your daemon to stay online for others to fetch the site.
set -euo pipefail
cd "$(dirname "$0")/.."

npm run build >/dev/null
echo "built dist/"

if command -v bgipfs >/dev/null 2>&1; then
  bgipfs upload ./dist
  echo
  echo "(CID printed above — pinned via BuidlGuidl)"
elif npx --no-install bgipfs --version >/dev/null 2>&1; then
  npx --no-install bgipfs upload ./dist
else
  CID=$(ipfs add -r -Q --cid-version 1 dist)
  echo "CID: $CID   (added to LOCAL kubo — keep 'ipfs daemon' running, or"
  echo "               install bgipfs / use Pinata for durable pinning)"
  echo
  echo "local gateway:  http://127.0.0.1:8080/ipfs/$CID/"
  echo "public gateway: https://ipfs.io/ipfs/$CID/"
fi

echo
echo "then: gwei.domains → connect wallet → your name → Set Website → paste CID"
echo "site: https://<yourname>.gwei.domains"
