# stillparses

Does yesterday's payload still parse?

`stillparses` compares two versions of the [Zod](https://zod.dev) schemas in a project, such as a pull request and `main`. It prints the smallest payloads that the old version accepts and that the new one rejects or reads differently.

It is meant for schemas that check data older than the code: rows in the database, queued jobs, webhooks that are sent again, browser tabs that have been open since Monday. That data was valid for the last release, and TypeScript cannot see it.

```
$ stillparses 92953e1e..51587319 --only upsertApiKey
Accepted before, rejected now

  upsertApiKeySchema  apps/api/src/schemas/api-keys.ts:4
    {"name":"a","scopes":["chat.read"]}
    scopes[]: Invalid option: expected one of "bank-accounts.read"|"bank-accounts.write"|"customers.read"|"customers.write"|…
    also "chat.write", "insights.read"
    api-keys.ts did not change, but apps/api/src/utils/scopes.ts did
```

This is [midday](https://github.com/midday-ai/midday) between March and June 2026. The file with the schema is the same in both commits. Three strings were removed from a list in another file, and the diff of that file does not say which payloads depend on it. The change may well have been intended.

## Try it

In a repository that uses Zod 3 or 4, with Node.js 22.18 or later:

```sh
npx --allow-git=root github:Kizuna42/stillparses --base main
```

On this page, `stillparses` is short for `npx --allow-git=root github:Kizuna42/stillparses`. It is not on the npm registry yet. npm 12 needs `--allow-git` to install from GitHub, and older versions do not mind it.

| Command | Compares |
| --- | --- |
| `stillparses --base main` | your working tree with the commit where it branched off `main` |
| `stillparses v1.2.0..v1.3.0` | two commits |
| `stillparses ai@5.0.86 ai@5.0.93` | two published versions of a package |
| `stillparses old.ts new.ts` | two files, or two directories |
| `stillparses --zod 4` | the same code on the Zod that it uses now and on the latest Zod 4 |
| `stillparses --zod 3.25.76..4` | the same code on two versions of Zod |

There is nothing to configure. In a subdirectory, only the schemas in there are compared. `--help` has all options.

The exit code is 0 if nothing was found, and 1 if old data is no longer read the same way. It is 2 if something that changed could not be checked, for example a file that does not load in one of the versions, or a rule that needs a statement which fails in only one of them, and if there was something to compare but nothing was compared. Other things that could not be checked are listed at the end, such as a file of a published package that does not load, or a statement that fails in both versions, but they do not change the exit code.

### In pull requests

On GitHub Actions:

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- uses: actions/setup-node@v7
  with:
    node-version: 24
- run: npm ci
- run: npx --yes --allow-git=root github:Kizuna42/stillparses --base "origin/$GITHUB_BASE_REF"
```

This takes the latest version each time. To stay on one, add `#` and a commit to `github:Kizuna42/stillparses`. It also runs without `npm ci`, but then on its own copy of Zod instead of yours, and without the rules that need another package.

A change that is intended fails as well. `--ignore 'upsertApiKeySchema:scopes[]'` accepts it. Once it is merged, both versions have it, and the option can go. `--ignore src/legacy.ts` leaves out a whole file, for example one that does not load. A new required field that is accepted this way can hide other changes to the same object, such as another default, since the new version then rejects all old data for it. The report ends with a list of such objects.

<details>
<summary>The output of <code>--json</code></summary>

```jsonc
{
  "version": "0.1.0",
  "zod": { "older": [{ "version": "4.6.7", "installed": false }], "newer": [{ "version": "4.6.7", "installed": false }] },
  "compared": 1,
  "notCompared": 0, // schemas that were found, but for which there is a reason in "notChecked"
  "payloads": 74,
  "ignored": 0, // findings that --ignore left out
  "findings": [
    {
      "kind": "rejected", // or "changed", or with --forward "accepted"
      "schema": "upsertApiKeySchema",
      "file": "apps/api/src/schemas/api-keys.ts",
      "line": 4,
      "path": "scopes[]",
      "reason": "Invalid option: expected one of …",
      "values": ["\"chat.read\"", "\"chat.write\"", "\"insights.read\""],
      "payload": { "name": "a", "scopes": ["chat.read"] }, // missing if JSON cannot hold it, as with a date
      "code": "{\"name\":\"a\",\"scopes\":[\"chat.read\"]}", // the same as JavaScript
      "through": ["apps/api/src/utils/scopes.ts"], // what changed, if the file of the schema did not
      "missing": [] // packages in the rules of the schema that were not loaded
    }
  ],
  "notChecked": [
    "The upgrade of Zod from ^4.3.5 to ^4.3.6, as both versions ran on 4.6.7. To compare them: --zod 4.3.5..4.3.6",
    "Zod is not installed here, so this ran on the copy that comes with stillparses, version 4.6.7"
  ]
}
```

</details>

## What it reports

- **Accepted before, rejected now.**
- **Accepted before and now, with a different result.** A field that is dropped, another default, a string that is trimmed.
- **Rejected before, accepted now.** Old data is not affected, but a server that still runs the old version is. A single line tells how many schemas do this. `--forward` shows them, and then they count for the exit code, too.

A new optional field is not reported, since old data does not have it.

Whether a finding is a bug depends on the data that exists. stillparses cannot know whether a client still sends `chat.read`.

## Moving to Zod 4

`--zod 4` leaves your code as it is and changes only the version of Zod. This is [Dub](https://github.com/dubinc/dub.link) in January 2026, one commit before it moved to Zod 4:

```
$ stillparses --zod 4 --only domains.ts#updateDomainBodySchema
Accepted before and now, with a different result

  updateDomainBodySchema  apps/web/lib/zod/schemas/domains.ts:170
    {}
    archived: was missing, is now false
    leaving out rules that use file-type
```

Nothing was installed for this, hence the last line. The schema is `createDomainBodySchema.partial()`. In Zod 4, a default also fills in a key that is missing from a partial object. The route behind it writes the result to the database, so a request that changes something else about an archived domain now unarchives it as well ([reported](https://github.com/dubinc/dub.link/issues/4808)). The types are the same, so `tsc` has nothing to say about it.

If the upgrade is already in your working tree, name both versions, as in `--zod 3.25.76..4`.

## How it works

1. It looks for modules with schemas. With `--base` or two commits, only those matter that changed, that import something that did, or whose imports lead to another file because of a `tsconfig.json` or a `package.json`. Tests and examples are left out unless you add `--tests`.
2. esbuild compiles both versions, together with the Zod that is installed. In place of the other packages there are stand-ins: objects that can be called and read in any way, and that do nothing. So no server starts, and nothing connects to a database. Only packages that a schema depends on are loaded for real, if they are installed.
3. Child processes load the modules and collect the schemas, exported or not. `validator('json', z.object({ … }))` in the middle of a route counts as well.
4. Schemas are paired by file and name. Files that were renamed are followed. A schema that went from one file to another counts as the same one if no other that came or went has its name, and if its source is the same or at least a third of all the fields in either version are in both. The fields are those of the object, of the items of a list, or of all options of a union. For `z.enum()`, the choices count instead. If neither version has fields or choices, as with `z.string()`, the name is enough.
5. The definitions of both versions tell which payloads are worth a try: the smallest and the fullest that the old version accepts, and then one change after another. A field is missing or null, every choice is taken, limits are tried from both sides. If a function sees a list, the list is also tried with items that all differ. For a `refine`, the constants in its code are used, so one that compares with 30 gets 29, 30 and 31. So are those on the lines that changed, in case the limit is in another function.
6. Both versions parse each payload, with a clock that stands at the start of today and random numbers that repeat. While the modules load, the clock stands a minute earlier and the random numbers are others, so a default that is taken once, as in `.default(Date.now())`, is not the same as one that is taken each time. If a module takes other random numbers than before, for example because of a new import, the modules are loaded again, each with numbers of its own. If a result that had changed is then the same in both versions, but another one each time, it is not shown. That is left out if it would take more than twenty seconds. When the versions disagree, fields and items are left out of the payload and values made simpler, for as long as the versions still disagree. This stops after three seconds for a schema, so in a very large one a payload may keep more than it needs.

## What it cannot see

This is a search and not a proof. "No difference found" means that none of the payloads showed one. If a rule only breaks when several fields have particular values at once, stillparses will often miss it.

- A schema that a function makes from its arguments, such as `(max) => z.string().max(max)`, is listed but not checked.
- A schema that begins with a function of another module, as in `nonEmpty().max(9)`, is only found in a variable, and only if that module is part of the project. In a route or a function it is not listed either. The same goes for one that begins with a schema of a package and depends on the function around it, as in `(max) => Email.max(max)`, and for a variable that only calls a method on one that texts, promises or servers have as well: `.trim()`, `.toLowerCase()`, `.toUpperCase()`, `.startsWith()`, `.endsWith()`, `.includes()`, `.normalize()`, `.with()`, `.register()`, `.meta()`, or `.catch()` with a function.
- A schema that is made with a `z` that a function gets as an argument, as in `(z) => z.string()` or `import('zod').then(({ z }) => …)`, is not listed either. With `const { z } = await import('zod')` in the function it is listed, but not checked.
- Schemas are paired by name. One that is renamed counts as removed. So does one that moves to another file and has mostly other fields there, and one in a route whose path changes, since its name is `post("/users").validator("json")`.
- A module matters if it uses Zod or derives something from a schema that it imports, as in `User.extend({ … })`. One that only passes a schema to a function, as in `paginated(User)`, is not looked at, and neither is one that only calls `.catch()` on what a function returns, or `.includes()` with a variable.
- A module that only gives an imported schema another name, as in `export const Member = User`, is not looked at. Neither is a name in `export { User as Member } from './user'`, in any module.
- For some rules it finds no value that passes, for example if there is a checksum, or if a package wants an instance of its own class. The schema is listed then, and `--payloads file.jsonl` can add real payloads, one per line. The output may show values from them.
- If a package is not installed, or does not load without a native addon, files or the network, the rules that use it are left out, as in `.max(limits.wide ? 100 : 50)`, and so are schemas that come from it, such as those of `drizzle-zod`. The same goes for rules that read a file, start a program or use the network. Nobody can tell what such a rule lets through. Another change to the same value is shown, and the finding says which package is missing. It is not shown if such a rule is gone or can be checked now, if a function that needs the package makes the value first, as in `.transform(clean)`, or if a `.catch()` takes the place of what is rejected. A module that reads a file while it loads, and that goes on without, is compared with what it has then.
- What a package decides while a module loads is noticed in most places, as in `if (!flags.wide) most = 9`, also inside of a function. Some ways are not followed, such as an error that the `.catch()` of a promise takes care of, or a setter that changes a variable. Then the schema is compared as if the package had no say in it.
- If both versions make a value with random numbers, as in `.default(() => 'usr_' + crypto.randomUUID())`, another prefix or another length is not shown. It could be chance.
- A default that is taken once instead of each time goes unnoticed if it comes out the same. That is so for `.default(new Date().toISOString().slice(0, 10))`, as the day is the same, and it can be so for a random choice between a few values.
- If a module takes one more random number before the one for a default, as in a line above `.default(crypto.randomUUID())`, the default is shown as changed. After a new import that takes one, so is a rule that was made with a random number, as in `z.literal(crypto.randomUUID())`, and a random choice between a few values.
- Generated code that git ignores, such as a Prisma client, is taken from the working tree for both versions. A change in it goes unnoticed.
- Schemas in `.vue`, `.svelte` and `.astro` files are not read, and neither are those of other libraries than Zod 3 and 4. That includes a Zod under another name, such as `next/dist/compiled/zod`.
- A submodule is a repository of its own. If it changed, it is listed but not looked at.
- Of the values that changed in the files that a module imports, at most 100 are tried, and of a list that a rule uses, the first 50 items. The schemas are listed if a value was left out that only one version has.

Every run ends with a list of what was not checked.

**It runs your code.** The modules that it looks at are executed, in both versions. They run without environment variables, network or access to your files, so that a script that is loaded by accident does no damage. A file that is imported is compiled in, wherever it is. This is no protection against code that is written to do harm. Only use it on repositories that you trust.

## Other tools

If you already have JSON Schemas, look at [jsoncompat](https://github.com/ostrowr/jsoncompat) first. It can tell that two versions are compatible, which stillparses never can. A JSON Schema does not contain everything that a Zod schema does, though. Here are twelve small changes, picked by hand, in both. For jsoncompat 0.6.0 the schemas went through `z.toJSONSchema()`, as [`bench/cases.ts`](bench/cases.ts) has it.

| Change | jsoncompat | stillparses |
| --- | --- | --- |
| An optional field is added | compatible | nothing |
| A required field is added | incompatible `{"a":"GA87Z"}` | rejected `{"a":"a"}` |
| A choice is removed | incompatible `{"role":"editor"}` | rejected `{"role":"editor"}` |
| `.max(80)` is added | unknown | rejected `{"name":"a".repeat(81)}` |
| null is no longer allowed | incompatible `{"note":null}` | rejected `{"note":null}` |
| `z.string()` becomes `z.email()` | incompatible `{"to":"GA87Z"}` | rejected `{"to":"a"}` |
| `z.object()` becomes `z.strictObject()` | unknown | rejected `{"a":"a","undeclaredKey":1}` |
| A field is removed | compatible | changed `{"a":"a","b":"a"}`<br>b: is now dropped |
| A default changes | compatible | changed `{}`<br>limit: 20 is now 50 |
| `.trim().min(1)` replaces `.min(1)` | compatible | rejected `{"title":" "}`<br>changed `{"title":" a "}`<br>title: " a " is now "a" |
| A `refine` is added | compatible | rejected `{"minutes":1}` |
| A `transform` changes | compatible | changed `{"tags":","}`<br>tags: ["",""] is now [","] |

"unknown" means that jsoncompat can neither rule out a problem nor give an example.

- [zod-compare](https://github.com/lawvs/zod-compare) compares the definitions of two Zod schemas and tells whether they are the same or compatible.
- [contracts](https://github.com/HoshinoTatsuya/contracts) keeps snapshots of the schemas that you declare as contracts between repositories.
- [schemawitness](https://github.com/dcz66614/schemawitness) also runs two versions on the same payloads, for JSON Schema.
- [trpc-diff](https://github.com/mattiacerutti/trpc-diff) turns tRPC routers into OpenAPI to compare them. [zodkit](https://github.com/JSONbored/zodkit), now archived, compared the source of Zod 3 schemas.
- Notion [compares the TypeScript types](https://www.notion.com/blog/how-notion-catches-breaking-schema-changes) of its schemas.
- [ai-fuzz-corpus](https://github.com/sambitmallick/ai-fuzz-corpus) and [zod-upgrade-gotchas](https://github.com/FightJs/zod-upgrade-gotchas) are about moving to Zod 4.

## Does it read real code?

These are two sets of ten public repositories. Each set was picked before stillparses had run on any repository in it. Each repository was compared with itself about three months earlier (two for cal.diy), and nothing was installed.

The first run on a set is the fair one, as whatever went wrong was fixed afterwards:

- Of the first ten, two did not finish. The other eight compared about 95% of the schemas. Infisical has a script that asks a question again and again until it gets an answer, and mastra a loop that reads from Redis until something arrives. Neither ends when a stand-in answers.
- All of the second ten finished, and 4,057 of 5,014 schemas (80.9%) were compared. Next.js comes with a copy of Zod under a name of its own, which stillparses does not take for Zod. Without Next.js it was 90.2%.

This is the current version on all twenty:

| Set | Modules | Did not load | Schemas | Compared | With all rules | Payloads | Seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| First ten | 9,527 | 0 | 22,027 | 20,847 (94.6%) | 19,331 (87.7%) | 3,211,634 | 866 |
| Second ten | 2,338 | 4 | 4,965 | 4,075 (82%) | 3,922 (78.9%) | 1,048,100 | 439 |

<details>
<summary>The twenty repositories</summary>

| Repository | Modules | Did not load | Schemas | Compared | With all rules | Payloads | Seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| calcom/cal.diy | 545 | 0 | 807 | 778 (96.4%) | 721 (89.3%) | 18,835 | 24 |
| documenso/documenso | 590 | 0 | 1,047 | 965 (92.1%) | 707 (67.5%) | 74,342 | 31 |
| Infisical/infisical | 2,056 | 0 | 6,176 | 5,789 (93.7%) | 4,656 (75.3%) | 991,460 | 199 |
| novuhq/novu | 741 | 0 | 1,255 | 1,193 (95%) | 1,191 (94.9%) | 727,729 | 113 |
| lobehub/lobehub | 731 | 0 | 1,649 | 1,572 (95.3%) | 1,565 (94.9%) | 240,599 | 103 |
| baptisteArno/typebot.io | 329 | 0 | 870 | 825 (94.8%) | 783 (90%) | 138,648 | 59 |
| n8n-io/n8n | 1,337 | 0 | 2,557 | 2,370 (92.6%) | 2,360 (92.2%) | 420,616 | 148 |
| cline/cline | 71 | 0 | 276 | 270 (97.8%) | 270 (97.8%) | 41,084 | 18 |
| vercel/ai | 515 | 0 | 853 | 781 (91.5%) | 781 (91.5%) | 60,866 | 24 |
| mastra-ai/mastra | 2,612 | 0 | 6,537 | 6,304 (96.4%) | 6,297 (96.3%) | 497,455 | 148 |
| vercel/next.js | 60 | 4 | 517 | 0 (0%) | 0 (0%) | 0 | 72 |
| withastro/astro | 48 | 0 | 65 | 44 (67.6%) | 41 (63%) | 13,047 | 7 |
| google-gemini/gemini-cli | 47 | 0 | 127 | 100 (78.7%) | 100 (78.7%) | 31,152 | 12 |
| LibreChat-AI/LibreChat | 273 | 0 | 425 | 341 (80.2%) | 331 (77.8%) | 329,393 | 85 |
| promptfoo/promptfoo | 133 | 0 | 539 | 531 (98.5%) | 531 (98.5%) | 123,116 | 32 |
| better-auth/better-auth | 145 | 0 | 593 | 557 (93.9%) | 547 (92.2%) | 37,344 | 14 |
| continuedev/continue | 55 | 0 | 163 | 155 (95%) | 155 (95%) | 1,334 | 6 |
| hoppscotch/hoppscotch | 120 | 0 | 256 | 248 (96.8%) | 192 (75%) | 17,320 | 12 |
| twentyhq/twenty | 773 | 0 | 510 | 420 (82.3%) | 351 (68.8%) | 214,616 | 82 |
| CherryHQ/cherry-studio | 684 | 0 | 1,770 | 1,679 (94.8%) | 1,674 (94.5%) | 280,778 | 116 |

</details>

"Compared" means that both versions of a schema ran on the same payloads, or that they are defined the same way. "With all rules" leaves out those where a rule needs a package that is not installed. Most of the schemas that could not be compared sit inside a function and depend on its arguments.

Of the 24,922 schemas that were compared, 1,701 no longer read old data the same way. Most of these changes were probably intended. They were not checked one by one.

This took 22 minutes on a GitHub runner with 4 CPUs and 16 GB of memory. [`bench/unseen.txt`](bench/unseen.txt) and [`bench/unseen-2.txt`](bench/unseen-2.txt) have the commits, and `node bench/lab.ts clones bench/unseen.txt` repeats it.

## Development

```sh
npm ci
npm run check          # types and tests
node src/cli.ts --help # no build needed
```

`src/check.ts` is the place to start: it goes from two versions of a project to a report. The code was written with [Claude Code](https://claude.com/claude-code).

## License

[MIT](LICENSE)
