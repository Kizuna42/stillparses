#!/bin/bash
# What a cloud session of Claude Code has to pass before it may stop, if it changed something here. It takes about three minutes there.
# The tests of the command line run one after another and take five minutes on their own, so they are left to CI and `npm run check`.
set -euo pipefail
cd "$(dirname "$0")/.."
# Installs when there is nothing yet, or when the lockfile is newer than what is installed.
[ node_modules/.package-lock.json -nt package-lock.json ] || npm ci
npm run typecheck
tests=()
for file in test/*.test.ts; do
  [ "$file" = test/cli.test.ts ] || tests+=("$file")
done
# This reporter names the tests that failed at the end, which is the part that the session gets to see.
node --test --test-reporter=spec "${tests[@]}"
