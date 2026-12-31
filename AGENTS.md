# stillparses

Everything that it prints was seen by running both validators, and every number in the README comes from a script in `bench/`. Keep both true.

## Scope

The set of features is complete. What still gets changed: a wrong finding, a difference that is lost without a word, a run that crashes or never ends, a report that shows more than it should, and a new version of Zod or esbuild.

These are settled:

- Renamed schemas are listed and not matched. `.vue`, `.svelte` and `.astro` files are not read. A list of what was not seen beats a guess.
- Versions come from what is installed and not from the lockfile.
- The search in one schema stops after eight seconds, so a very large one can have a few findings more or less on another machine. Compare it alone with `--only` before you call that a regression.
- Packages that load wasm, or a file next to them with `createRequire`, are listed as not loaded. css-tree and nock are two of them.
- There is no `--strict`, no GitHub Action and no changelog.

## Traps

- A stand-in takes the place of a package that is not loaded. When its value decides about a rule, that rule is left out and listed. It never leads to a finding.
- The child process loads code that other people wrote, so it gets no environment, no network and no files of the user.
- Only CI runs on Windows, where paths look different.
- The numbers of the very first run on `bench/unseen.txt` and `bench/unseen-2.txt` are history and stay as they are. A later run goes into the table.
- The bench runs the code of twenty other projects, so it runs on GitHub and not on your machine. Start `bench.yml` by hand.
- A cloud session may not be able to read the log of a job. The tests that failed in CI, and the table of each bench job, are also in `gh api repos/Kizuna42/stillparses/check-runs/<job id>/annotations`.
- The ruleset on `main` asks for the four CI jobs by name. If one is renamed, nothing can be merged until the owner changes the ruleset.
- In a cloud session of Claude Code, Node 24 is in `/opt/node24/bin`. Before a session that changed something may stop, `scripts/check.sh` has to pass.

## A change

1. Write a test that is red without it.
2. If it changes what the tool finds, prints or exits with, use it like a user does. `.claude/skills/verify/SKILL.md` says how. Then run `npm run check` once at the end. It takes about five minutes.
3. Open a pull request with one topic. Its title becomes the commit on `main`, so it says in one sentence what is different for a user. It is ready when CI is green on all four machines, a review that has started is done, and every comment has a fix or an answer. `REVIEW.md` says what a review looks for.

People install what is on `main`, so a merge is a release. Merges, tags, GitHub releases and npm are up to the owner.

Write plain English. A commit that was made with Claude ends with `Co-Authored-By: Claude <noreply@anthropic.com>`. A finding is a change and not a bug. Other tools are described by what they do.
