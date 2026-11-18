#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1

cat scripts/msg/banner.txt

if ! command -v node >/dev/null 2>&1; then
  cat scripts/msg/no-node.txt
  exit 1
fi

export SHIYE_SOURCE_LAUNCH=1
node scripts/needs-build.mjs
case $? in
  0) npm start ;;
  2) cat scripts/msg/first-run.txt; npm run go ;;
  *) cat scripts/msg/rebuild.txt; npm run go ;;
esac
