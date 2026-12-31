#!/bin/bash
# What a cloud session of Claude Code has to pass before it may stop, if it changed something here. It takes two to three minutes there.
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
log=$(mktemp)
node --test --test-reporter=spec "${tests[@]}" | tee "$log" && exit
# The session gets to see only the end, so the tests that failed are listed there.
echo 'Failed:'
awk '/^test at / { place = $3; getline; print place, $0 }' "$log"
exit 1
