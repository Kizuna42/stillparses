---
name: verify
description: "Runs stillparses on a small project, the way a user calls it, and compares it with main. Use it before you commit a change to what the tool finds, prints or exits with. Not for changes to documentation or tests only."
---

# Use the change like a user does

Tests that pass show the forms that somebody thought of. Here you try to break what you changed. The tool runs from its source, so there is nothing to build, but it needs `npm ci`.

Start in the root of the repository. A new shell does not know `here` and `try`, so set them there again.

## 1. A project, and main next to your change

```sh
here=$PWD && try=$(mktemp -d)
git worktree add --detach "$try/main" origin/main && cp -R node_modules "$try/main/"
mkdir "$try/app" && cd "$try/app" && git init -q -b main
echo '{ "name": "app", "private": true, "type": "module" }' > package.json
cat > user.ts <<'TS'
import { z } from 'zod';
export const User = z.object({ name: z.string() });
TS
git add . && git commit -qm old
```

Zod does not have to be installed, since the tool brings a copy. For Zod 3, or for a rule that needs another package, use `npm install` there.

## 2. Try it with both

Change `user.ts` so that it shows what you changed in the tool, and leave it uncommitted. Then run the same with `main` and with your version:

```sh
for tool in "$try/main" "$here"; do node "$tool/src/cli.ts" --base main; echo "exit code $?"; done
```

Then look for what is still wrong:

- The same rule in an object, a list, a union, a record (value and key), an optional field and a `.default()`.
- A change next to it that has nothing to do with yours. It is still reported.
- No change at all: no finding, and exit code 0.
- For a stand-in, the package missing and then installed.
- The other ways to call it, if you touched them: `old.ts new.ts`, `main..HEAD`, `--zod 4`, `--forward`, `--json`, `--only`, `--ignore`, and a subdirectory.

## 3. Say what you saw

The pull request shows the schemas, the command, and what both versions print, with their exit codes. Say what you could not try. Then `git -C "$here" worktree remove --force "$try/main"`.
