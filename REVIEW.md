# Review instructions

## What Important means here

Failure in this repository means one of these:

1. A change that breaks old data gets no word in the report. The exit code is 0, and somebody ships it.
2. The report shows a difference that does not exist. Most of these came from a stand-in.
3. The code that is compared reaches the environment, the network or the files of the user, or a run crashes or does not end.

It is also Important if a test or a check is removed or made weaker, and the pull request does not say why. Everything else is a Nit at most. Report five of those at most.

## Evidence

- A claim about what the tool does needs a file and a line, or two versions of a schema and what should be printed for them.
- If a mistake is part of a pattern, name every place that has it.

## Always check

Each of these went wrong in two or more pull requests, and the tests do not find the next one.

- **Code that makes or tries candidates** stays within a limit on time. A loop in `src/payloads.ts` looks at the clock before each try and sets `stopped`. A loop in `src/rows.ts` looks at its `until`, and one in `src/strings.ts` runs in `finishes()`. A text that is made to be almost right for a pattern goes through `suspect()`, and `src/ask.ts` has to see it wherever it stands, also in a key. Ask for a test with a slow rule in a field and in the key of a record (#148, #179).
- **A shortcut that takes two things for the same, and the key of a cache,** hold everything that can change the result, such as the value of `.catch()` or `.default()`, refinements, stand-ins and what `--ignore` leaves out. Whatever is missing there is a difference that is lost without a word (#67, #147, #164, #167).
- **The names of stand-ins:** `labelWithin()` gives only the first one, and `standInLabel()` gives all of them as one text. Where names are recorded or reported, the code uses `labelsWithin()` or `standInLabels()`, and a test has two packages in one value (#37, #143).
- **How a stand-in is made or read:** a test for this runs with the package missing and then installed, on Zod 3 and Zod 4. With the package missing, a schema whose rule depends on it is listed under "Not checked", and there is no finding that the installed package does not give, except for the forms that are open in #170. A change that has nothing to do with the package is still reported (#115, #145, #171).
- **Finding files and settings:** code that resolves an import or reads a `tsconfig.json` on its own gives the same answer as esbuild and TypeScript, also with a symlink, an `extends` that names a package, and a plugin. Asking esbuild is better than doing it again (#129, #130, #154).

## Do not report

- What CI already checks: types, and tests that fail
- What `AGENTS.md` calls settled
- `package-lock.json`
