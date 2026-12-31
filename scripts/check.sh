#!/bin/bash
# What a cloud session of Claude Code has to pass before it may stop, if it changed something here.
# The tests of the command line run one after another and take four minutes, so they are left to CI and `npm run check`.
set -euo pipefail
cd "$(dirname "$0")/.."
# Installs when there is nothing yet, or when the lockfile is newer than what is installed.
[ node_modules/.package-lock.json -nt package-lock.json ] || npm ci
npm run typecheck
tests=()
for file in test/*.test.ts; do
  [ "$file" = test/cli.test.ts ] || tests+=("$file")
done
node --test "${tests[@]}"
