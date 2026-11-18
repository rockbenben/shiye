#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1
cat scripts/msg/stop-banner.txt
if command -v node >/dev/null 2>&1; then
  node scripts/stop-service.mjs
else
  cat scripts/msg/no-node.txt
fi
