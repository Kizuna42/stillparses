import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const HOME = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(HOME, 'src', 'cli.ts');

const directories: string[] = [];
after(() => directories.forEach((directory) => rmSync(directory, { recursive: true, force: true, maxRetries: 3 })));

type Files = Record<string, string | null>;

/** Writes files into a new directory. null deletes one. */
function put(files: Files, root = realpathSync(mkdtempSync(join(tmpdir(), 'stillparses-test-')))): string {
  if (!directories.includes(root)) directories.push(root);
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    if (text === null) rmSync(path);
    else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  }
  return root;
}

function installZod(root: string): string {
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  symlinkSync(join(HOME, 'node_modules', 'zod'), join(root, 'node_modules', 'zod'), 'junction');
  return root;
}

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });
}

/** A repository with the older files on main, and the newer ones in the working tree of a branch. */
function repository(older: Files, newer: Files): string {
  const root = installZod(put({ '.gitignore': 'node_modules\n', 'package.json': '{"name":"app","type":"module"}', ...older }));
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'one');
  git(root, 'switch', '-qc', 'change');
  put(newer, root);
  return root;
}

function run(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', NO_COLOR: '1', SECRET_TOKEN: 'do-not-tell' }, timeout: 120_000 });
  return { code: status, out: stdout, err: stderr };
}

interface Json {
  findings: { kind: string; schema: string; file: string; line: number; path: string; payload?: unknown; code: string; through: string[]; missing: string[] }[];
  compared: number;
  notCompared: number;
  ignored: number;
  notChecked: string[];
}

function json(cwd: string, ...args: string[]): Json {
  const { out, err } = run(cwd, ...args, '--json');
  assert.equal(err, '');
  return JSON.parse(out) as Json;
}

const brief = ({ findings }: Json) => findings.map(({ kind, schema, file, line, path, code }) => [kind, schema, file + ':' + line, path, code].join(' ')).sort();

test('the working tree against the branch it came from', () => {
  const root = repository(
    {
      'src/limits.ts': "export const SCOPES = ['chat.read', 'all'] as const;\n",
      'src/schemas.ts': "import { z } from 'zod';\nimport { SCOPES } from './limits';\n\nexport const apiKey = z.object({ name: z.string(), scopes: z.array(z.enum(SCOPES)) });\n",
      'src/api/posts.ts': "import { z } from 'zod';\nimport { db } from '../db';\nexport async function POST(request: Request) {\n  const body = z.object({ title: z.string() }).parse(await request.json());\n  return db.insert(body);\n}\n",
      'src/db.ts': "import { drizzle } from 'drizzle-orm/node-postgres';\nexport const db = drizzle(process.env.DATABASE_URL!);\n",
      'src/same.ts': "import { z } from 'zod';\nexport const untouched = z.string();\n",
    },
    {
      'src/limits.ts': "export const SCOPES = ['all'] as const;\n",
      'src/api/posts.ts': "import { z } from 'zod';\nimport { db } from '../db';\nexport async function POST(request: Request) {\n  const body = z.object({ title: z.string().max(80) }).parse(await request.json());\n  return db.insert(body);\n}\n",
    },
  );
  const { code, out } = run(root, '--base', 'main');
  assert.equal(code, 1);
  assert.match(out, /Accepted before, rejected now/);
  assert.match(out, /apiKey {2}src\/schemas\.ts:4\n {4}\{"name":"a","scopes":\["chat\.read"\]\}/);
  assert.match(out, /schemas\.ts did not change, but src\/limits\.ts did/);
  assert.match(out, /POST\.body {2}src\/api\/posts\.ts:4\n {4}\{"title":"a"\.repeat\(81\)\}/);
  assert.doesNotMatch(out, /untouched/);

  assert.deepEqual(brief(json(root, '--base', 'main')), [
    'rejected POST.body src/api/posts.ts:4 title {"title":"a".repeat(81)}',
    'rejected apiKey src/schemas.ts:4 scopes[] {"name":"a","scopes":["chat.read"]}',
  ]);
  assert.deepEqual(brief(json(root, '--base', 'main', '--only', 'apikey')), ['rejected apiKey src/schemas.ts:4 scopes[] {"name":"a","scopes":["chat.read"]}']);
  assert.equal(run(root, '--base', 'main', '--ignore', 'apiKey:scopes[]', '--ignore', 'POST.body').code, 0);
  // The same from a directory further down.
  assert.deepEqual(brief(json(join(root, 'src/api'), '--base', 'main')).length, 1);
});

test('two commits, with a file that was renamed and one that is not part of either', () => {
  const root = repository({ 'old name.ts': "import { z } from 'zod';\nexport const a = z.object({ id: z.string(), n: z.number() });\n" }, { 'old name.ts': null, 'new.ts': "import { z } from 'zod';\nexport const a = z.object({ id: z.string(), n: z.number().max(5) });\n" });
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'two');
  git(root, 'tag', 'v2');
  put({ 'new.ts': 'this does not even compile (' }, root);
  assert.deepEqual(brief(json(root, 'main..v2')), ['rejected a new.ts:2 n {"id":"a","n":6}']);
  assert.deepEqual(brief(json(root, 'main...v2')), ['rejected a new.ts:2 n {"id":"a","n":6}']);
  assert.deepEqual(brief(json(root, 'v2..main', '--forward')), ['accepted a old name.ts:2 n {"id":"a","n":6}']);
  assert.deepEqual(brief(json(root, 'v2..main')), []);
  // Without the end it is the commit at hand, as in git.
  assert.deepEqual(brief(json(root, 'main..')), ['rejected a new.ts:2 n {"id":"a","n":6}']);
});

test('two files, two directories, and two versions of a package', () => {
  const older = "import { z } from 'zod';\nexport const User = z.object({ name: z.string() });\n";
  const newer = "import { z } from 'zod';\nexport const User = z.object({ name: z.string().min(2) });\n";
  const files = installZod(put({ 'old.ts': older, 'new.ts': newer }));
  assert.deepEqual(brief(json(files, 'old.ts', 'new.ts')), ['rejected User new.ts:2 name {"name":"a"}']);
  // Of the project around a file, only what the file imports matters.
  const project = (most: number): Files => ({ 'package.json': '{}', 'lib/limits.ts': 'export const MAX = ' + most + ';\n', 'src/user.ts': "import { z } from 'zod';\nimport { MAX } from '../lib/limits';\nexport const User = z.string().max(MAX);\n", 'src/other.ts': 'z.string(;' });
  const apart = installZod(put({ ...prefixed('one', project(9)), ...prefixed('two', project(5)) }));
  assert.deepEqual(brief(json(apart, 'one/src/user.ts', 'two/src/user.ts')), ['rejected User src/user.ts:3  "aaaaaa"']);
  const folders = installZod(put({ 'a/user.ts': older, 'b/user.ts': newer }));
  assert.deepEqual(brief(json(folders, 'a', 'b')), ['rejected User user.ts:2 name {"name":"a"}']);
  // A number that only shows up in the difference between the two.
  const seats = "import { z } from 'zod';\nimport { isAllowed } from './limits';\nexport const seats = z.number().refine((count) => isAllowed(count));\n";
  const limits = (most: number) => 'const fits = (count: number) => count <= ' + most + ';\nexport const isAllowed = (count: number) => fits(count);\n';
  const limited = installZod(put({ 'a/seats.ts': seats, 'a/limits.ts': limits(47), 'b/seats.ts': seats, 'b/limits.ts': limits(23) }));
  assert.deepEqual(brief(json(limited, 'a', 'b')), ['rejected seats seats.ts:3  24']);
  // The schemas of a built package may be in files that its entry only imports.
  const built = (source: string) => ({ 'package.json': '{"name":"x","type":"module","exports":{".":{"types":"./dist/index.d.ts","import":"./dist/index.js"}}}', 'dist/index.js': "export { parse } from './chunk.js';\n", 'dist/chunk.js': source.replace('export const User', 'const User') + 'export const parse = (value) => User.parse(value);\n' });
  const packages = installZod(put({ ...prefixed('one', built(older)), ...prefixed('two', built(newer)) }));
  assert.deepEqual(brief(json(packages, 'one', 'two')), ['rejected User dist/chunk.js:2 name {"name":"a"}']);
});

test('a package next to those that it uses, with a file that does not compile', () => {
  const files = (most: number): Files => ({
    'node_modules/acme/package.json': '{"name":"acme","type":"module","exports":{".":"./index.js","./more":"./more.js"}}',
    'node_modules/acme/index.js': "import { z } from 'zod';\nimport { isSlug } from 'slug';\nimport { isFine } from 'gone';\n" + ['isSlug', 'isFine'].map((name) => `export const ${name.slice(2)} = z.string().max(${most}).refine((text) => ${name}(text));\n`).join(''),
    'node_modules/acme/more.js': 'export const more = (;\n',
    'node_modules/slug/index.js': 'exports.isSlug = (text) => /^a+$/.test(text);\n',
  });
  const root = put({ ...prefixed('one', files(9)), ...prefixed('two', files(5)) });
  for (const name of ['one', 'two']) installZod(join(root, name));
  const result = json(root, 'one/node_modules/acme', 'two/node_modules/acme');
  assert.deepEqual(brief(result), ['rejected Slug index.js:4  "aaaaaa"']);
  assert.deepEqual(result.notChecked, ['more.js did not load: Unexpected ";" in line 1', 'Rules that use gone, which is not installed: Fine']);
});

test('a module that only builds on the schemas of another one', () => {
  const user = "import { z } from 'zod';\nexport const User = z.object({ name: z.string(), age: z.number() });\n";
  const adult = (age: number, most: number) => "import { User } from './user';\nexport const Adult = User.refine((user) => user.age >= " + age + ");\nexport const Team = User.array().max(" + most + ');\n';
  const root = repository({ 'user.ts': user, 'adult.ts': adult(18, 12) }, { 'adult.ts': adult(21, 10) });
  assert.deepEqual(brief(json(root, '--base', 'main')), ['rejected Adult adult.ts:2  {"name":"a","age":18}', 'rejected Team adult.ts:3  Array(11).fill({"name":"a","age":1})']);
});

test('packages are found for a folder that is not there any more', () => {
  const slug = (most: number) => "import { z } from 'zod';\nimport { isSlug } from '@acme/slug';\nexport const slug = z.string().max(" + most + ').refine((text) => isSlug(text));\n';
  const root = repository({ 'old/slug.ts': slug(9) }, { 'new/slug.ts': slug(5) });
  rmSync(join(root, 'old'), { recursive: true });
  put({ 'node_modules/@acme/slug/package.json': '{"name":"@acme/slug","type":"module","main":"index.js"}', 'node_modules/@acme/slug/index.js': 'export const isSlug = (text) => /^a+$/.test(text);\n' }, root);
  const result = json(root, '--base', 'main');
  assert.deepEqual(brief(result), ['rejected slug new/slug.ts:3  "aaaaaa"']);
  assert.deepEqual([result.findings[0]!.missing, result.notChecked], [[], []]);
});

test('a package that lacks a part does not keep the others from being loaded', () => {
  const names = ['slug', 'fast', 'odd', 'torn', 'deep', 'late'];
  const source = (most: number) => "import { z } from 'zod';\n" + names.map((name) => `import { check as ${name}Check } from '${name}';\nexport const ${name} = z.string().max(${most}).refine((text) => ${name}Check(text));\n`).join('');
  const root = repository({ 'a.ts': source(9) }, { 'a.ts': source(5) });
  put({
    'node_modules/slug/index.js': 'exports.check = (text) => /^a+$/.test(text);\n',
    // Only a script that runs during the installation makes this one.
    'node_modules/fast/index.js': "const native = require('./build/Release/fast.node');\nexports.check = (text) => native.check(text);\n",
    'node_modules/odd/package.json': '{"type":"module"}',
    'node_modules/odd/index.js': "import { gone } from './part.js';\nexport const check = (text) => gone(text);\n",
    'node_modules/odd/part.js': 'export const here = 1;\n',
    'node_modules/torn/index.js': "exports.check = require('./part').check;\n",
    'node_modules/torn/part.js': 'exports.check = (text) => {;\n',
    'node_modules/deep/index.js': "exports.check = require('inner').check;\n",
    'node_modules/late/index.js': "exports.check = (text) => require('inner').check(text);\n",
    'node_modules/inner/index.js': "exports.check = require('./inner.node').check;\n",
    'node_modules/inner/inner.node': '',
  }, root);
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual(findings.map(({ schema, code, missing }) => [schema, code, missing]), [['slug', '"aaaaaa"', []]]);
  assert.deepEqual(notChecked.toSorted(), [
    'deep, where something failed (it needs inner): deep',
    'fast, where something failed (fast/index.js: Could not resolve "./build/Release/fast.node"): fast',
    'inner, where something failed (inner/index.js: No loader is configured for ".node" files: inner/inner.node): late',
    'odd, where something failed (odd/index.js: No matching export in "odd/part.js" for import "gone"): odd',
    'torn, where something failed (torn/part.js: Unexpected end of file): torn',
  ].map((one) => 'Rules that use ' + one));
});

test('a package that fails when it is loaded does not keep the others from being loaded', () => {
  const names = ['slug', 'probe', 'words', 'letters', 'outer', 'agent'];
  const source = (most: number) => "import { z } from 'zod';\n" + names.map((name) => `import { check as ${name}Check } from '${name}';\nexport const ${name} = z.string().max(${most}).refine((text) => ${name}Check(text));\n`).join('');
  const root = repository({ 'a.ts': source(9) }, { 'a.ts': source(5) });
  const reads = "require('node:fs').readFileSync('/letters.txt', 'utf8')";
  put({
    'node_modules/slug/index.js': 'exports.check = (text) => /^a+$/.test(text);\n',
    // Prisma does this. Not finding the file is fine.
    'node_modules/probe/index.js': "exports.check = require('node:fs').existsSync('/probe.json') ? undefined : (text) => /^a+$/.test(text);\n",
    'node_modules/words/package.json': '{"type":"module"}',
    'node_modules/words/index.js': "import { readFileSync } from 'node:fs';\nconst words = readFileSync('/words.txt', 'utf8').split(' ');\nexport const check = (text) => words.includes(text);\n",
    'node_modules/letters/index.js': 'const letters = ' + reads + ';\nexports.check = (text) => letters.includes(text);\n',
    // This is what TypeScript makes of an import of everything.
    'node_modules/agent/index.js': "const all = (module) => (module && module.__esModule ? module : { ...module, default: module });\nconst http = all(require('http'));\nexports.Agent = class extends http.Agent {};\nexports.worker = require.resolve('./worker.js');\nexports.check = (text) => /^a+$/.test(text);\n",
    // This one knows what to do without the other.
    'node_modules/outer/index.js': "let letters;\ntry { letters = require('letters'); } catch {}\nexports.check = (text) => letters === undefined && /^a+$/.test(text);\n",
  }, root);
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual(findings.map(({ schema, code, missing }) => [schema, code, missing]).sort(), ['agent', 'outer', 'probe', 'slug'].map((name) => [name, '"aaaaaa"', []]));
  assert.deepEqual(notChecked.map((one) => one.replace(/(?<=to read )[A-Z]:\\/, '/')).toSorted(), ['letters', 'words'].map((name) => 'Rules that use ' + name + ', where something failed (it needs to read /' + name + '.txt): ' + name));
});

test('a package that fails in a top-level await, or that never gets past it', () => {
  const outcome = (packages: Record<string, string>) => {
    const files = (rule: string) => Object.fromEntries(Object.keys(packages).map((name) => [name + '.ts', `import { z } from 'zod';\nimport { check } from '${name}';\nexport const ${name} = z.string()${rule};\n`]));
    const root = repository(files(''), files('.refine((text) => check(text))'));
    for (const [name, text] of Object.entries(packages)) put({ ['node_modules/' + name + '/package.json']: '{"type":"module"}', ['node_modules/' + name + '/index.js']: text }, root);
    const { findings, notChecked } = json(root, '--base', 'main');
    return [findings, notChecked.map((one) => one.replace(/(?<=to read )[A-Z]:\\/, '/')).toSorted()];
  };
  const reads = "import { readFile } from 'node:fs/promises';\nconst table = await readFile('/table.txt', 'utf8');\nexport const check = (text) => table.includes(text);\n";
  assert.deepEqual(outcome({ table: reads, outer: "export { check } from 'table';\n" }), [[], ['outer', 'table'].map((name) => 'Rules that use ' + name + ', where something failed (it needs to read /table.txt): ' + name)]);
  assert.deepEqual(outcome({ odd: "await null;\nthrow 'no table';\nexport const check = (text) => text.length < 5;\n" }), [[], ['Rules that use odd, where something failed (no table): odd']]);
  assert.deepEqual(outcome({ stuck: 'await new Promise(() => {});\nexport const check = (text) => text.length < 5;\n' }), [[], ['Rules that use stuck, which was not loaded: stuck']]);
  assert.deepEqual(outcome({ busy: 'for (;;);\nexport const check = (text) => text.length < 5;\n' }), [[], ['Rules that use busy, where something failed (it did not end within 20 seconds): busy']]);
});

test('a part of a package that is of no use does not keep the rest from being loaded', () => {
  const names = ['orm', 'orm/driver', 'torn/whole', 'torn', 'torn/gone', 'maker', 'plugins'];
  const nameOf = (path: string) => path.replace('/', '_');
  const source = (most: number) => "import { z } from 'zod';\n" + names.map((path) => `import { check as ${nameOf(path)}Check } from '${path}';\nexport const ${nameOf(path)} = z.string().max(${most}).refine((text) => ${nameOf(path)}Check(text));\n`).join('');
  const root = repository({ 'a.ts': source(9) }, { 'a.ts': source(5) });
  put({
    'node_modules/orm/index.js': 'exports.check = (text) => /^a+$/.test(text);\n',
    'node_modules/orm/driver.js': "exports.check = require('database').check;\n",
    'node_modules/torn/index.js': "exports.check = require('./part').check;\n",
    'node_modules/torn/part.js': 'exports.check = (text) => {;\n',
    'node_modules/torn/gone.js': "exports.check = require('./nowhere').check;\n",
    'node_modules/torn/whole.js': "exports.check = require('./half').check;\n",
    'node_modules/torn/half.js': 'exports.check = (text) => /^a+$/.test(text);\n',
    'node_modules/maker/index.js': "exports.check = require('orm').check;\n",
    // Next.js does this. The path stands for everything in the folder, and somebody else asks for the plugins.
    'node_modules/plugins/index.js': 'exports.load = (name) => require(`./all/${name}`);\nexports.check = (text) => /^a+$/.test(text);\n',
    'node_modules/plugins/all/LICENSE': 'Copyright 2026 Somebody\n',
    'node_modules/plugins/all/one.js': 'exports.one = 1;\n',
  }, root);
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual(findings.map(({ schema, code, missing }) => [schema, code, missing]).sort(), ['maker', 'orm', 'plugins', 'torn_whole'].map((name) => [name, '"aaaaaa"', []]));
  assert.deepEqual(notChecked.toSorted(), ['Rules that use orm, where something failed (it needs database): orm_driver', 'Rules that use torn, where something failed (torn/gone.js: Could not resolve "./nowhere"): torn, torn_gone']);
});

test('code outside of the project that does not compile does not keep the rest from being loaded', () => {
  const paths = { words: 'words', linked: '@acme/shared', near: '../shared/near' };
  const source = (most: number) => "import { z } from 'zod';\n" + Object.entries(paths).map(([name, path]) => `import { check as ${name}Check } from '${path}';\nexport const ${name} = z.string().max(${most}).refine((text) => ${name}Check(text));\n`).join('');
  const root = installZod(put({
    'app/package.json': '{}',
    'app/old.ts': source(9),
    'app/new.ts': source(5),
    'shared/package.json': '{"name":"@acme/shared","main":"index.ts"}',
    'shared/index.ts': 'export const check = (text: string) => /^a+$/.test(text); }\n',
    'shared/near.ts': 'export const check = (text: string) => /^a+$/.test(text));\n',
    'node_modules/words/index.js': 'exports.check = (text) => /^a+$/.test(text);\n',
  }));
  mkdirSync(join(root, 'node_modules/@acme'));
  symlinkSync(join(root, 'shared'), join(root, 'node_modules/@acme/shared'), 'junction');
  const result = json(join(root, 'app'), 'old.ts', 'new.ts');
  assert.deepEqual(brief(result), ['rejected words new.ts:3  "aaaaaa"']);
  assert.deepEqual(result.notChecked, ['Rules that use @acme/shared, where something failed (../shared/index.ts: Unexpected "}"): linked', 'Rules that use ../shared/near, where something failed (../shared/near.ts: Expected ";" but found ")"): near']);
});

test('a statement that failed without a package gets another try with it', () => {
  const source = (zod: string, most: number) => `import { z } from '${zod}';
import { Kind } from 'kinds';
export const item = z.discriminatedUnion('kind', [z.object({ kind: z.literal(Kind.Text), text: z.string().max(${most}) }), z.object({ kind: z.literal(Kind.Line) })]);
export const list = z.object({ items: z.array(item) });
`;
  const files = (most: number) => ({ 'three.ts': source('zod/v3', most), 'four.ts': source('zod', most) });
  const root = repository(files(9), files(5));
  put({ 'node_modules/kinds/index.js': "exports.Kind = { Text: 'text', Line: 'line' };\n" }, root);
  const result = json(root, '--base', 'main');
  assert.deepEqual(brief(result), ['four.ts', 'three.ts'].flatMap((file) => ['rejected item ' + file + ':3 text {"kind":"text","text":"aaaaaa"}', 'rejected list ' + file + ':4 items[].text {"items":[{"kind":"text","text":"aaaaaa"}]}']).sort());
  assert.deepEqual(result.notChecked, []);
});

test('what is known without a package counts if nothing fits its rules', () => {
  const source = (most: number) => `import { z } from 'zod';
import { Money, isSlug } from 'money';
export const item = z.object({ name: z.string().max(${most}), price: z.instanceof(Money) });
export const cart = z.object({ items: z.array(item), slug: z.string().max(${most}).refine((text) => isSlug(text)) });
`;
  const root = repository({ 'a.ts': source(9) }, { 'a.ts': source(5) });
  put({ 'node_modules/money/index.js': "exports.Money = class Money {};\nexports.isSlug = (text) => /^[a-z]+$/.test(text);\n" }, root);
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual(findings.map(({ schema, path, code, missing }) => [schema, path, code, missing]), [
    ['item', 'name', '{"name":"aaaaaa","price":"a"}', ['money']],
    ['cart', 'slug', '{"items":[],"slug":"aaaaaa"}', []],
    ['cart', 'items[].name', '{"items":[{"name":"aaaaaa","price":"a"}],"slug":"a"}', ['money']],
  ]);
  assert.deepEqual(notChecked, ['Schemas with a part that accepts nothing that was tried: item, cart']);
});

test('constants that move to a package', () => {
  const constants = "{ ROLES: ['admin', 'user'], PREFIX: 'acme:', CONFIG: { most: 10, mode: 'narrow' }, MASK: { a: true }, isSet: (value) => value !== undefined }";
  const source = (zod: string, from: string) => `import { z } from '${zod}';
${from}
const set = new Set(ROLES), map = new Map(ROLES.map((role) => [role, 1])), list = [...ROLES, 'guest'], joined = ['guest'].concat(ROLES);
const start = \`\${PREFIX}x\`, pattern = new RegExp('^' + PREFIX), most = Number(CONFIG.most), longest = Math.max(...ROLES.map((role) => role.length), 3);
const shape = {};
ROLES.forEach((role) => { shape[role] = z.string().max(9).optional(); });
const isWide = () => CONFIG.mode === 'wide', wide = isWide();
const keyOf = ({ cookie }) => { let key = 'none'; if (!isSet(cookie)) return key; key = cookie.key; return key; };
const nameOf = ({ cookie }) => { const found = {}; if (isSet(cookie)) found.name = cookie.name; return found.name ?? 'none'; };
export const inSet = z.string().refine((text) => set.has(text));
export const inMap = z.string().refine((text) => map.get(text) === 1);
export const inList = z.string().refine((text) => list.includes(text));
export const inJoined = z.string().refine((text) => joined.indexOf(text) >= 0);
export const prefixed = z.string().refine((text) => text.startsWith(start));
export const equal = z.string().refine((text) => text !== start);
export const matched = z.string().refine((text) => pattern.test(text));
export const replaced = z.string().transform((text) => text.replace(pattern, ''));
export const some = z.string().refine((text) => ROLES.some((role) => role === text));
export const short = z.string().max(most);
export const long = z.string().refine((text) => text.length <= longest);
export const typed = z.string().max(typeof CONFIG.most === 'number' ? CONFIG.most : 5);
export const called = z.string().max(wide ? 100 : 20);
export const choice = z.enum(['guest'].concat(ROLES));
export const literal = z.literal(start);
export const named = z.object({ [keyOf({})]: z.string().max(5), key: z.literal(nameOf({})) });
export const fields = z.object(shape);
export const strict = z.object({ [ROLES[0]]: z.string().max(7) }).strict();
export const masked = z.object({ a: z.string(), b: z.string() }).pick(MASK).strict();
export const keyed = z.record(z.enum([...ROLES, 'guest']), z.string());
export const rest = z.object({ [PREFIX]: z.number() }).catchall(z.string());
export const both = z.intersection(z.object({ [PREFIX]: z.string() }), z.object({ n: z.number() }));
`;
  const files = (from: string) => ({ 'four.js': source('zod', from), 'three.js': source('zod/v3', from) });
  const [here, there] = [files('const { ROLES, PREFIX, CONFIG, MASK, isSet } = ' + constants + ';'), files("import { ROLES, PREFIX, CONFIG, MASK, isSet } from 'constants-kit';")];
  for (const [older, newer] of [[here, there], [there, here]] as const) {
    const root = repository(older, newer);
    const missing = json(root, '--base', 'main', '--forward');
    assert.deepEqual(brief(missing), []);
    assert.match(missing.notChecked.join('\n'), /^Rules that use constants-kit, which is not installed: /m);
    put({ 'node_modules/constants-kit/index.js': 'module.exports = ' + constants + ';\n' }, root);
    const { findings, notChecked, compared } = json(root, '--base', 'main', '--forward');
    assert.deepEqual([findings, notChecked, compared], [[], [], 46]);
  }
});

test('what a package decides while a module loads', () => {
  const source = (most: number, more = '') => `import { z } from 'zod';
import { limits, ROLES } from 'limits-kit';
const isNarrow = !limits.wide;
const lengthOf = (mode) => { switch (mode) { case 'wide': return 100; default: return ${most}; } };
const longest = (isWide) => { if (isWide) return 100; return ${most}; };
let length = ${most};
if (limits.mode === 'wide') length = 100;
export const role = z.enum([...ROLES, ${more}'guest']);
export const chosen = z.object({ name: z.string().max(limits.wide ? 100 : ${most}) });
export const stored = z.object({ name: z.string().max(isNarrow ? ${most} : 100) });
export const either = z.object({ name: z.string().max((limits.wide && 100) || ${most}) });
export const switched = z.object({ name: z.string().max(lengthOf(limits.mode)) });
export const returned = z.object({ name: z.string().max(longest(limits.wide)) });
export const assigned = z.object({ name: z.string().max(length) });
export const spread = z.object({ ...(limits.wide ? {} : { name: z.string().max(${most}) }) });
`;
  const root = repository({ 'a.js': source(9, "'admin', ") }, { 'a.js': source(5) });
  const names = ['role', 'chosen', 'stored', 'either', 'switched', 'returned', 'assigned', 'spread'];
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual([findings, notChecked], [[], ['Rules that use limits-kit, which is not installed: role, chosen, stored and 5 more']]);

  put({ 'node_modules/limits-kit/index.js': "exports.limits = { wide: false, mode: 'narrow' };\nexports.ROLES = ['admin', 'user'];\n" }, root);
  const result = json(root, '--base', 'main');
  assert.deepEqual(result.findings.map(({ schema, code }) => schema + ' ' + code), names.slice(1).map((name) => name + ' {"name":"aaaaaa"}'));
  assert.deepEqual(result.notChecked, []);
});

test('two packages that decide together are both loaded', () => {
  const source = (most: number) => `import { z } from 'zod';
import { one } from 'one-kit';
import { two } from 'two-kit';
export const name = z.string().max(one.flag && two.flag ? 100 : ${most});
export const item = z.object({ id: z.string().refine((text) => one.isId(text)), name: z.string().max(one.flag && two.flag ? 100 : 50), key: z.string().max(${most}) });
`;
  const root = repository({ 'a.js': source(9) }, { 'a.js': source(5) });
  put({ 'node_modules/one-kit/index.js': 'exports.one = { flag: true, isId: () => false };\n', 'node_modules/two-kit/index.js': 'exports.two = { flag: false };\n' }, root);
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual(findings.map(({ schema, code, missing }) => [schema, code, missing]), [['name', '"aaaaaa"', []], ['item', '{"id":"a","name":"a","key":"aaaaaa"}', ['one-kit', 'two-kit']]]);
  assert.deepEqual(notChecked, ['Schemas with a part that accepts nothing that was tried: item']);
});

test('schemas that a package chooses, and what is made out of them', () => {
  const source = (zod: string, most: number) => `import { z } from '${zod}';
import { flags, KINDS, MASK, columns, prefix, isAllowed } from 'choice-kit';
const LIMITS = { most: ${most} };
const text = (most) => z.string().max(most), make = (most) => z.object({ name: text(most), hash: z.string().optional() });
const forms = { User: make(LIMITS.most) }, chosen = flags.wide ? { User: make(100) } : { User: make(LIMITS.most) };
if (flags.debug) { forms.Debug = make(100); console.log(LIMITS); }
export const User = z.object({ name: text(LIMITS.most), hash: z.string().optional() });
export const derived = forms.User.partial();
export const member = chosen.User.partial();
export const shown = User.pick(MASK);
export const fields = { a: z.string() };
if (!flags.wide) fields.b = text(LIMITS.most);
export const form = z.object(fields);
export const kinds = {};
for (const kind of KINDS) kinds[kind] = make(LIMITS.most);
export const mixed = z.union([z.number(), ...(flags.on ? [text(LIMITS.most)] : [])]);
export const event = z.discriminatedUnion('type', KINDS.map((kind) => z.object({ type: z.literal(kind), name: text(LIMITS.most) })));
export const extra = z.object({ a: z.number() }).catchall(flags.wide ? z.string() : text(LIMITS.most));
export const filtered = text(['a', 'c'].every((kind) => isAllowed(kind)) ? 100 : LIMITS.most);
export const row = z.array(z.number()).max(Array.from({ length: columns }, (_, index) => index).length + LIMITS.most);
export const upper = z.object({ event: z.literal(\`\${prefix}_x\`.toUpperCase()), name: text(LIMITS.most) });
`;
  const local = 'Schemas inside functions that depend on their local values: a.js:4, a.js:4';
  for (const zod of ['zod', 'zod/v3']) {
    const root = repository({ 'a.js': source(zod, 9) }, { 'a.js': source(zod, 5) });
    const missing = json(root, '--base', 'main');
    assert.deepEqual(missing.findings.map(({ schema, code, missing }) => [schema, code, missing]), [['User', '{"name":"aaaaaa"}', []], ['upper', '{"event":"a","name":"aaaaaa"}', ['choice-kit']]]);
    assert.equal(missing.notChecked[0], 'Schemas from choice-kit, which is not installed: forms, chosen, derived and 5 more');
    // An object like this counts as one, whatever is in it.
    assert.deepEqual(json(root, '--base', 'main', '--only', 'chosen.User').notChecked[0], 'Schemas from choice-kit, which is not installed: chosen');

    put({ 'node_modules/choice-kit/index.js': "exports.flags = { wide: false, debug: false, on: true };\nexports.KINDS = ['a', 'b'];\nexports.MASK = { name: true };\nexports.columns = 3;\nexports.prefix = 'crm';\nexports.isAllowed = (kind) => kind !== 'c';\n" }, root);
    const { findings, notChecked } = json(root, '--base', 'main');
    assert.deepEqual(findings.map(({ schema, code }) => schema + ' ' + code).sort(), [
      ...['User', 'chosen.User', 'derived', 'forms.User', 'kinds.a', 'kinds.b', 'member', 'shown'].map((name) => name + ' {"name":"aaaaaa"}'),
      'event {"type":"a","name":"aaaaaa"}', 'extra {"a":1,"undeclaredKey":"aaaaaa"}', 'fields.b "aaaaaa"', 'filtered "aaaaaa"', 'form {"a":"a","b":"aaaaaa"}',
      'mixed "aaaaaa"', 'row Array(9).fill(1)', 'upper {"event":"CRM_X","name":"aaaaaa"}',
    ].sort());
    assert.deepEqual(notChecked, [local]);
  }
});

test('schemas that the code gets out of what a package chooses', () => {
  const source = (zod: string, most: number) => `import { z } from '${zod}';
import { flags } from 'choice-kit';
import path from 'node:path';
const text = (most) => z.string().max(most), make = (most) => z.object({ name: text(most) });
const build = (most) => (flags.on ? { Team: make(most), list: [text(most)], Note: text(most), Memo: text(most) } : {});
export const { Team, list: [first], ...others } = build(${most});
const key = flags.on ? 'a' : 'b', registry = new Map(flags.on ? [['a', text(${most})]] : []), forms = { [key]: make(${most}) };
registry.set(key + 'b', forms[key].partial());
export const found = registry.get('a'), added = registry.get('ab');
const Forms = flags.on ? class { constructor(most) { this.User = make(most); } } : class {};
export const own = new Forms(${most}).User;
const base = flags.on ? ${most} : 100;
export const sum = text(base + 1);
export const file = z.literal(path.posix.join(flags.on ? 'a' : 'b', '${most}'));
export const tag = z.literal('v' + base);
export const pattern = z.string().regex(new RegExp(\`^v\${base}$\`));
`;
  const notesOf = ({ notChecked }: Json) => notChecked.filter((note) => !note.startsWith('Schemas inside functions'));
  for (const zod of ['zod', 'zod/v3']) {
    const root = repository({ 'a.js': source(zod, 9) }, { 'a.js': source(zod, 5) });
    const missing = json(root, '--base', 'main');
    assert.deepEqual([missing.findings, notesOf(missing)], [[], [
      'Schemas from choice-kit, which is not installed: Team, first, others and 5 more', 'Rules that use choice-kit, which is not installed: file, tag, pattern',
    ]]);
    put({ 'node_modules/choice-kit/index.js': 'exports.flags = { on: true };\n' }, root);
    const there = json(root, '--base', 'main');
    assert.deepEqual([there.findings.map(({ schema, code }) => schema + ' ' + code).sort(), notesOf(there)], [[
      'Team {"name":"aaaaaa"}', 'added {"name":"aaaaaa"}', 'file "a/9"', 'first "aaaaaa"', 'forms.a {"name":"aaaaaa"}', 'found "aaaaaa"', 'others.Memo "aaaaaa"', 'others.Note "aaaaaa"', 'own {"name":"aaaaaa"}', 'pattern "v9"', 'sum "aaaaaaa"', 'tag "v9"',
    ].sort(), []]);
  }
});

test('what a package may have added to a list of choices', () => {
  const source = (zod: string, more: string) => `import { z } from '${zod}';
import { flags } from 'choice-kit';
const isNew = () => !flags.old, picked = flags.old ? [] : [${more}], pushed = [], given = ['a'], handed = ['a'];
function isOpen() { return flags.open; }
if (!flags.old) pushed.push(${more});
flags.old || given.push(${more});
[${more}].forEach((kind) => flags.old || handed.push(kind));
export const chosen = z.enum(['a', ...(flags.old ? [] : [${more}])]);
export const stored = z.enum(['a', ...picked]);
export const added = z.enum(['a', ...pushed]);
export const either = z.enum(given);
export const each = z.enum(handed);
export const filtered = z.enum(['a', ...[${more}].filter(() => !flags.old)]);
export const named = z.enum(['a', ...[${more}].filter(isNew)]);
export const open = z.enum(['a', ${more}].filter(isOpen));
export const union = z.union([z.literal('a'), ...(flags.old ? [] : [z.enum([${more}])])]);
export const few = z.array(z.string()).max(stored.options.length);
export const keys = z.array(z.string()).max(Object.keys(stored.enum).length);
`;
  const names = ['chosen', 'stored', 'added', 'either', 'each', 'filtered', 'named', 'open', 'union'];
  for (const zod of ['zod', 'zod/v3']) {
    const root = repository({ 'a.js': source(zod, "'b', 'c'") }, { 'a.js': source(zod, "'b'") });
    const missing = json(root, '--base', 'main');
    assert.deepEqual([missing.findings, missing.notChecked], [[], ['Rules that use choice-kit, which is not installed: chosen, stored, added and 8 more']]);
    put({ 'node_modules/choice-kit/index.js': 'exports.flags = { old: false, open: true };\n' }, root);
    const { findings, notChecked } = json(root, '--base', 'main');
    assert.deepEqual([findings.map(({ schema, code }) => schema + ' ' + code), notChecked], [[...names.map((name) => name + ' "c"'), 'few ["a","a","a"]', 'keys ["a","a","a"]'], []]);
  }
});

test('a list of choices that Zod can only do with once a package is loaded', () => {
  const source = (most: number) => `import { z } from 'zod/v3';
import { flags } from 'choice-kit';
const more = flags.on ? [z.object({ type: z.literal('b') })] : [], none = flags.on ? [] : more;
const first = z.object({ type: z.literal('a'), name: z.string().max(${most}) });
export const event = z.discriminatedUnion('type', [first, ...more]);
export const other = z.discriminatedUnion('type', [first, ...none]);
`;
  const root = repository({ 'a.js': source(9) }, { 'a.js': source(5) });
  assert.deepEqual(json(root, '--base', 'main').notChecked, ['Schemas from choice-kit, which is not installed: event, other']);
  put({ 'node_modules/choice-kit/index.js': 'exports.flags = { on: true };\n' }, root);
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual([findings.map(({ schema, code }) => schema + ' ' + code), notChecked], [['first', 'event', 'other'].map((name) => name + ' {"type":"a","name":"aaaaaa"}'), []]);
});

test('something in a list of choices that is not a list', () => {
  const root = repository({ 'a.js': "import { z } from 'zod';\nimport { more } from './more.js';\nexport const kind = z.enum(['a', ...more]);\n", 'more.js': "export const more = ['b'];\n" }, { 'more.js': 'export const more = undefined;\n' });
  assert.deepEqual(json(root, '--base', 'main').notChecked, ['Schemas from a.js, where something failed (it is not iterable): kind']);
});

test('a statement that fails after a package has decided something', () => {
  const source = (most: number) => `import { z } from 'zod';\nimport { flags } from 'choice-kit';\nif (flags.live) throw new Error('no database');\nexport const name = z.string().max(${most});\n`;
  const root = repository({ 'a.js': source(9) }, { 'a.js': source(5) });
  const isTold = () => {
    const result = json(root, '--base', 'main');
    assert.deepEqual([brief(result), result.notChecked], [['rejected name a.js:4  "aaaaaa"'], ['Statements that failed, as there are no environment variables and no network here, but that no schema seems to need: a.js (no database)']]);
  };
  isTold();
  put({ 'node_modules/choice-kit/index.js': 'exports.flags = { live: true };\n' }, root);
  isTold();
});

test('a variable that has something to choose from now', () => {
  const source = (value: string) => `import { z } from 'zod';\nimport { flags } from 'choice-kit';\nexport const name = ${value};\n`;
  const [one, two] = [source('z.string().max(9)'), source('flags.wide ? z.string().max(9) : z.string().max(5)')];
  for (const [older, newer, expected] of [[one, two, ['rejected name a.js:3  "aaaaaa"']], [two, one, ['accepted name a.js:3  "aaaaaa"']]] as const) {
    const root = repository({ 'a.js': older }, { 'a.js': newer });
    const { code, out } = run(root, '--base', 'main', '--json');
    assert.deepEqual([code, brief(JSON.parse(out)), JSON.parse(out).notChecked], [2, [], ['Schemas from choice-kit, which is not installed: name']]);
    put({ 'node_modules/choice-kit/index.js': 'exports.flags = { wide: false };\n' }, root);
    assert.deepEqual(brief(json(root, '--base', 'main', '--forward')), expected);
  }
});

test('a schema does not depend on what it is handed to', () => {
  const source = (most: number) => `import { z } from 'zod';
import { Hono } from 'routes-kit';
import { check } from './check.js';
const app = new Hono();
export const User = z.object({ name: z.string().max(${most}) });
export const Schemas = { Id: z.object({ id: z.string().max(${most}) }) };
app.get('/users', check(User), (context) => Schemas.Id.parse(context.req)).get('/teams', check(User), () => {});
if (app.isOpen) app.post('/users', check(User), (context) => Schemas.Id.parse(context.req));
`;
  const check = "import { middleware } from 'routes-kit';\nexport const check = (schema) => { if (middleware.isOff) return schema; return middleware((value) => schema.parse(value)); };\n";
  const root = repository({ 'a.js': source(9), 'check.js': check }, { 'a.js': source(5) });
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual([findings.map(({ schema, code }) => schema + ' ' + code), notChecked], [['User {"name":"aaaaaa"}', 'Schemas.Id {"id":"aaaaaa"}'], []]);
});

test('what a package makes is only a schema if it turns out to be one', () => {
  const source = (most: number) => `import { z } from 'zod';
import { schemaOf, parserOf } from 'maker';
export const nameSchema = z.string().max(${most});
export const rowSchema = schemaOf(${most});
export const parserSchema = parserOf(${most});
`;
  const root = repository({ 'a.ts': source(9) }, { 'a.ts': source(5) + 'export const newSchema = schemaOf(1);\n' });
  assert.deepEqual(json(root, '--base', 'main').notChecked, ['Schemas from maker, which is not installed: rowSchema, parserSchema, newSchema']);
  put({ 'node_modules/maker/index.js': "const { z } = require('zod');\nexports.schemaOf = (most) => z.string().max(most);\nexports.parserOf = (most) => ({ parse: (text) => text.slice(0, most) });\n" }, root);
  const result = json(root, '--base', 'main');
  assert.deepEqual(brief(result), ['rejected nameSchema a.ts:3  "aaaaaa"', 'rejected rowSchema a.ts:4  "aaaaaa"']);
  assert.deepEqual(result.notChecked, []);
});

test('files of any kind that a path with a gap stands for', () => {
  const source = (most: number) => "import { z } from 'zod';\nexport const text = (language: string) => import(`./texts/${language}.po`);\nexport const page = (name: string) => import('./pages/' + name);\nexport const User = z.string().max(" + most + ');\n';
  const root = repository({ 'a.ts': source(9), 'texts/de.po': 'msgid "a"\n', 'pages/one.mdx': '# One\n' }, { 'a.ts': source(5) });
  const result = json(root, '--base', 'main');
  assert.deepEqual([brief(result), result.notChecked], [['rejected User a.ts:4  "aaaaaa"'], []]);
});

test('modules with a path, or a file next to them, that esbuild does not get along with', () => {
  const posix = process.platform !== 'win32';
  const files = (most: number): Files => {
    const limits = 'export const MAX = ' + most + ';\n';
    const user = "import { z } from 'zod';\nimport { isSlug } from 'slug';\nimport { MAX } from './limits';\nexport const User = z.string().max(MAX).refine((text) => isSlug(text));\n";
    return {
      'package.json': '{"name":"r","version":"1.0.0"}',
      // Not JSON, as in a template.
      'one/package.json': '{"name":"app",\n', 'one/user.ts': user, 'one/limits.ts': limits,
      'two/tsconfig.json': '{"compilerOptions": {\n', 'two/user.ts': user, 'two/limits.ts': limits,
      // Windows has no such names.
      ...(posix && { 'faq?/user.ts': user, 'faq?/limits.ts': limits }),
    };
  };
  const root = installZod(put({ ...prefixed('a', files(9)), ...prefixed('b', files(5)), 'node_modules/slug/index.js': 'exports.isSlug = (text) => /^a+$/.test(text);\n' }));
  const found = json(root, 'a', 'b');
  assert.deepEqual(brief(found), [...(posix ? ['faq?'] : []), 'one', 'two'].map((directory) => 'rejected User ' + directory + '/user.ts:4  "aaaaaa"'));
  assert.deepEqual(found.notChecked, []);
  // One that does not compile is not skipped either.
  put({ 'b/one/user.ts': 'export const User = z.string(;\n' }, root);
  assert.equal(run(root, 'a', 'b', '--only', 'one/').code, 2);
  assert.deepEqual(json(root, 'a', 'b', '--only', 'one/').notChecked, ['one/user.ts did not load: Unexpected ";" in line 1']);
  // If it is Zod that is damaged, the copy that comes with stillparses takes its place.
  const user = (most: number) => "import { z } from 'zod';\nexport const User = z.string().max(" + most + ');\n';
  const damaged = json(put({ 'old.ts': user(9), 'new.ts': user(5), 'node_modules/zod/package.json': '{"name":"zod",\n', 'node_modules/zod/index.js': '' }), 'old.ts', 'new.ts');
  assert.deepEqual(brief(damaged), ['rejected User new.ts:2  "aaaaaa"']);
  assert.match(damaged.notChecked.join(), /^Zod is not installed here/);
  // Without its own settings, a project cannot be compiled at all.
  const { code, err } = run(put({ 'a/tsconfig.json': '{', 'a/user.ts': user(9), 'b/user.ts': user(5) }), 'a', 'b');
  assert.deepEqual([code, /tsconfig\.json: Expected/.test(err)], [2, true], err);
});

test('a module that a link leads to, outside of the project', { skip: process.platform === 'win32' && 'git makes files out of links' }, () => {
  const limits = (most: number) => 'export const MAX = ' + most + ';\n';
  const files = { 'linked.ts': "import { z } from 'zod';\nimport { MAX } from './limits';\nexport const Linked = z.string().max(MAX);\n" };
  const root = installZod(put({ ...prefixed('one', { ...files, 'limits.ts': limits(9) }), ...prefixed('two', { ...files, 'limits.ts': limits(5) }), 'a/limits.ts': limits(4), 'b/limits.ts': limits(4) }));
  symlinkSync('../one/linked.ts', join(root, 'a/linked.ts'));
  symlinkSync('../two/linked.ts', join(root, 'b/linked.ts'));
  assert.deepEqual(brief(json(root, 'a', 'b')), ['rejected Linked linked.ts:3  "aaaaaa"']);
  // From the place where an older commit is put, there may be nothing at the end of it.
  const app = join(root, 'a');
  const user = (most: number) => "import { z } from 'zod';\nexport const User = z.string().max(" + most + ');\n';
  put({ 'user.ts': user(9) }, app);
  git(app, 'init', '-q');
  git(app, 'add', '-A');
  git(app, 'commit', '-qm', 'one');
  put({ 'linked.ts': null }, app);
  put({ 'linked.ts': user(9).replace('User', 'Linked'), 'user.ts': user(5) }, app);
  const found = json(app, '--base', 'HEAD');
  assert.deepEqual([brief(found), found.notChecked], [['rejected User user.ts:2  "aaaaaa"'], ['linked.ts did not load in the old version: it is a link to a file that is not there']]);
});

test('several schemas in one place', () => {
  // These have a name in common, and a line, but each of them is one of its own.
  const args = (most: number, more = '') => "import { z } from 'zod';\nexport const args = [z.object({ id: z.string().max(" + most + ') }), z.object({ ok: z.boolean()' + more + ' })];\n';
  // What is in an object is one schema and not two, although it is found both as a part of it and by itself.
  const all = (most: number) => "import { z } from 'zod';\nexport const all = {\n  name: z.string().max(" + most + '),\n  more: { size: z.number() },\n};\n';
  const root = installZod(put({ 'a/args.ts': args(9), 'b/args.ts': args(5, ', at: z.string().optional()'), 'a/all.ts': all(9), 'b/all.ts': all(5) }));
  const found = json(root, 'a', 'b');
  assert.deepEqual(brief(found), ['rejected all.name all.ts:3  "aaaaaa"', 'rejected args args.ts:2 id {"id":"aaaaaa"}']);
  assert.equal(found.compared, 4);
});

function prefixed(directory: string, files: Files): Files {
  return Object.fromEntries(Object.entries(files).map(([name, text]) => [directory + '/' + name, text]));
}

test('one cause is one entry in the text, however many fields and schemas it affects', () => {
  const source = (zod: string, max: string) => `import { z } from '${zod}';
export const one = z.object({ limit: z.number().int(), offset: z.number().int() });
export const other = z.object({ total: z.number().int() });
export const changed = z.object({ a: z.string()${max}, b: z.string()${max}, n: z.number().int() });
`;
  const root = installZod(put({ 'old.ts': source('zod/v3', ''), 'new.ts': source('zod', '.max(9)') }));
  const { out } = run(root, 'old.ts', 'new.ts');
  const entries = out.split('\n\n').slice(1, -1).map((entry) => entry.replace(/: Too big.*/, '').split('\n').map((line) => line.trim()));
  assert.deepEqual(entries, [
    // This comes from the other version of Zod, whatever else has changed.
    ['other  new.ts:3', '{"total":9007199254740992}', 'total', 'the same in one, changed'],
    ['changed  new.ts:4', '{"a":"aaaaaaaaaa","b":"a","n":1}', 'a', 'the same for b'],
  ]);
});

test('nor does it take more than one entry to say that all schemas are strict now, or that one keeps what it used to drop', () => {
  const source = (object: string, more: string) => `import { z } from 'zod';
export const user = z.${object}({ id: z.string(), home: z.${object}({ city: z.string() }).optional() });
export const order = z.${object}({ lines: z.array(z.${object}({ n: z.number() })) });
export const settings = z.object({ theme: z.enum(['light'${more}]).optional().catch(undefined), size: z.enum(['small'${more}]).optional().catch(undefined) });
`;
  const root = installZod(put({ 'old.ts': source('object', ''), 'new.ts': source('strictObject', ", 'new'") }));
  const entries = run(root, 'old.ts', 'new.ts').out.split('\n\n').slice(1, -1).map((entry) => entry.split('\n').map((line) => line.trim()));
  assert.deepEqual(entries, [
    ['user  new.ts:2', '{"id":"a","undeclaredKey":1}', 'undeclared keys are rejected', 'the same for home', 'the same in order'],
    ['Accepted before and now, with a different result'],
    ['settings  new.ts:4', '{"size":"new"}', 'size: was dropped, is now "new"', 'the same for theme'],
  ]);
});

test('a payload is given once for everything that is wrong with it', () => {
  const source = (fields: string) => "import { z } from 'zod';\nexport const user = z.object({ " + fields + " });\nexport const team = z.object({ lead: user });\n";
  const root = installZod(put({ 'old.ts': source('id: z.string()'), 'new.ts': source('id: z.string(), name: z.string(), age: z.number()') }));
  const entries = run(root, 'old.ts', 'new.ts').out.split('\n\n').slice(1, -1).map((entry) => entry.split('\n').map((line) => line.trim()));
  assert.deepEqual(entries, [
    ['user  new.ts:2', '{"id":"a"}', 'name: Invalid input: expected string, received undefined', 'the same in team', 'age: Invalid input: expected number, received undefined', 'the same in team'],
  ]);
});

test('a payload that would fill the screen is cut in the text', () => {
  const source = (kind: string) => "import { z } from 'zod';\nconst names = [...Array(400)].map((_, index) => 'field' + index);\nexport const wide = z.object({ ...Object.fromEntries(names.map((name) => [name, z.string()])), last: z." + kind + ' });\n';
  const root = installZod(put({ 'old.ts': source('string()'), 'new.ts': source('string().max(5)') }));
  const { out } = run(root, 'old.ts', 'new.ts');
  const line = out.split('\n').find((one) => one.includes('field0'))!;
  assert.match(line, /^ {4}\{"field0":"a",.*… \([\d,]+ characters, all of them in the output of --json\)$/);
  assert.ok(line.length < 3_100);
  assert.equal(Object.keys(json(root, 'old.ts', 'new.ts').findings[0]!.payload as object).length, 401);
});

test('nothing to report', () => {
  const files = (note: string): Files => ({
    'a.ts': "import { z } from 'zod';\nexport const a = z.object({ id: z.string()" + note + ' });\n',
    // Some projects pass Zod on under a name of their own.
    'lib/zod.ts': "export { z as Zod } from 'zod';\n",
    'b.ts': "import { Zod } from './lib/zod';\nexport const b = Zod.array(Zod.object({ id: Zod.string()" + note.replace('z', 'Zod') + ' }));\n',
  });
  const { code, out } = run(repository(files(''), files(', note: z.string().optional()')), '--base', 'main');
  assert.equal(code, 0);
  assert.match(out, /2 schemas/);
  assert.match(out, /not a proof/);
});

test('modules run without the network, the disk, other programs or the environment of the shell', async (context) => {
  let calls = 0;
  const server = createServer((socket) => (calls++, socket.destroy())).listen(0, '127.0.0.1');
  context.after(() => server.close());
  await once(server, 'listening');
  const source = (rule: string) => `import { z } from 'zod';
import { execSync } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
const outcomes: string[] = [];
const attempt = (name: string, action: () => unknown) => { try { action(); outcomes.push(name); } catch { /* as it should be */ } };
attempt('write', () => writeFileSync('MARKER', 'x'));
attempt('read', () => readFileSync('/etc/hosts'));
attempt('exit', () => process.exit(3));
attempt('kill', () => process.kill(process.ppid, 0));
attempt('send', () => process.send!({ type: 'done' }));
execSync('touch MARKER'); if (process.env.SECRET_TOKEN) outcomes.push('leak');
http.createServer().listen(1);
void fetch('http://127.0.0.1:PORT');
// Other ways to the same modules.
const name = ['node', 'http'].join(':');
void import(name).then((other) => other.get('http://127.0.0.1:PORT').on('error', () => {}));
attempt('connect', () => process.getBuiltinModule('node:net').connect(PORT, '127.0.0.1'));
attempt('lookup', () => createRequire(import.meta.url)('node:dns').lookup('localhost', () => {}));
export const found = z.object({ outcomes: z.literal(outcomes.join() || 'none'), rule: ${rule} });
`;
  const root = put({});
  const marker = join(root, 'marker');
  const text = (rule: string) => source(rule).replaceAll('MARKER', marker.replaceAll('\\', '/')).replaceAll('PORT', String((server.address() as AddressInfo).port));
  put({ 'old.ts': text('z.string()'), 'new.ts': text('z.string().max(1)') }, installZod(root));
  assert.deepEqual(brief(json(root, 'old.ts', 'new.ts')), ['rejected found new.ts:21 rule {"outcomes":"none","rule":"aa"}']);
  assert.ok(!existsSync(marker));
  await sleep(100);
  assert.equal(calls, 0);
});

test('rules that need a file, or something else that is out of reach', () => {
  const rules = {
    reads: "z.string().refine((text) => !readFileSync('blocked.txt', 'utf8').includes(text))",
    // This package opens the file next to it when it is first asked.
    listed: 'z.string().refine((text) => isListed(text))',
    // These know what to do without a file.
    exists: 'z.string().refine((text) => existsSync(text))',
    expects: "z.string().refine((text) => { try { return readFileSync('allowed.txt', 'utf8').includes(text); } catch { return false; } })",
    waits: "z.string().refine(async (text) => (await readFile('allowed.txt', 'utf8').catch(() => '')).includes(text))",
    runs: "z.string().refine((text) => process.getBuiltinModule('node:child_process').execSync('echo ' + text))",
    // A number stands for a file that is open. Here that would be the line to the parent, where reading does not come to an end.
    makes: 'z.string().transform((text) => readFileSync(text))',
    follows: 'z.string().refine((text) => { try { return !!realpathSync.native(text); } catch { return false; } })',
    requires: "z.string().refine((text) => createRequire(import.meta.url)('./allowed.json').includes(text))",
    finds: 'z.string().refine((text) => { try { return !!createRequire(import.meta.url).resolve(text); } catch { return false; } })',
    tries: "z.string().refine((text) => { try { return createRequire(import.meta.url)('./allowed.json').includes(text); } catch { return false; } })",
    sets: 'z.string().refine((text) => { try { process.loadEnvFile(text); return true; } catch { return false; } })',
    // This package only fails when it is asked for.
    loads: "z.string().refine(async (text) => (await import('torn')).isFit(text))",
    // This one goes on with what it got the first time.
    remembers: 'z.string().refine((text) => (allowed ??= load()).includes(text))',
    // Here it is only one of two rules, and not the one that fails.
    parses: 'z.string().refine((text) => !existsSync(text)).refine((text) => JSON.parse(text) !== undefined)',
    throws: "z.string().refine((text) => { if (text === 'b') throw Object.assign(new Error('no b'), { code: 'ENOENT' }); return true; })",
  };
  const source = (most: string, ruleOf: (rule: string) => string) => "import { z } from 'zod';\nimport { existsSync, readFileSync, realpathSync } from 'node:fs';\nimport { readFile } from 'node:fs/promises';\nimport { createRequire } from 'node:module';\nimport { isListed } from 'list';\nlet allowed: string[] | undefined;\nconst load = () => { try { return JSON.parse(readFileSync('allowed.json', 'utf8')); } catch { return []; } };\n" + Object.entries(rules).map(([name, rule]) => `export const ${name} = z.object({ n: z.number()${most}, text: ${ruleOf(rule)} });\n`).join('');
  const root = installZod(put({
    'old.ts': source('', () => 'z.string()'),
    'new.ts': source('.max(5)', (rule) => rule),
    'node_modules/list/package.json': '{"type":"module"}',
    'node_modules/list/list.json': '["a"]',
    'node_modules/torn/index.js': "throw new Error('torn');\n",
    'node_modules/list/index.js': "import { readFileSync } from 'node:fs';\nlet list;\nexport const isListed = (text) => (list ??= readFileSync(new URL('./list.json', import.meta.url), 'utf8')).includes(text);\n",
  }));
  const { findings, notChecked } = json(root, 'old.ts', 'new.ts');
  const needs: Record<string, string> = { throws: '', runs: 'node:child_process', requires: 'node:module', finds: 'node:module', tries: 'node:module', loads: 'torn' };
  assert.deepEqual(findings.map(({ schema, path, code, missing }) => [schema, path, code, missing.join()].join(' ')).sort(), [
    ...Object.keys(rules).map((name) => name + ' n {"n":6,"text":"' + (name === 'parses' ? '0' : 'a') + '"} ' + (needs[name] ?? 'node:fs')),
    'parses  {"n":1,"text":"a"} node:fs',
    'throws  {"n":1,"text":"b"} ',
  ].sort());
  assert.deepEqual(notChecked, [
    'Rules that use node:fs, which is out of reach here: reads, listed, exists and 7 more',
    'Rules that use node:child_process, which is out of reach here: runs',
    'Rules that use node:module, which is out of reach here: requires, finds, tries',
    'Rules that use torn, which was not loaded: loads',
  ]);
});

test('what a rule remembers instead of a file, and what others make of it', () => {
  const source = (from: string, [has, waits, changed, most]: string[]) => `import { z } from '${from}';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
const keep = (codes?: string[]) => () => { if (!codes) { try { codes = JSON.parse(readFileSync('codes.json', 'utf8')) as string[]; } catch { codes = []; } } return codes; };
const wait = (codes?: Promise<string[]>) => () => (codes ??= readFile('codes.json', 'utf8').then((text) => JSON.parse(text) as string[]).catch(() => []));
const [one, two, three, four, five] = [keep(), keep(), keep(), wait(), wait()];
export const fields = z.object({ from: z.string().refine((text) => one().includes(text)), to: z.string()${has} });
export const whole = z.object({ from: z.string().refine((text) => two().includes(text)), n: z.number() }).refine(({ n }) => n < 9${changed && ' || two().length > 9'});
export const code = z.string().refine((text) => three().includes(text)${changed});
export const item = z.object({ code, n: z.number() });
export const list = z.array(code)${most};
export const waiting = z.object({ from: z.string().refine(async (text) => (await four()).includes(text)), to: z.string()${waits} });
export const alone = z.object({ from: z.string().refine(async (text) => (await five()).includes(text)${changed}), n: z.number() });
`;
  for (const from of ['zod', 'zod/v3']) {
    const root = installZod(put({
      'old.ts': source(from, ['', '', '', '']),
      'new.ts': source(from, ['.refine((text) => one().includes(text))', '.refine(async (text) => (await four()).includes(text))', ' && text.length < 4', '.max(1)']),
    }));
    const { findings, notChecked } = json(root, 'old.ts', 'new.ts');
    assert.deepEqual(findings.map(({ schema, code, missing }) => [schema, code, missing.join()].join(' ')), ['list ["a","a"] node:fs']);
    assert.deepEqual(notChecked, ['Rules that use node:fs, which is out of reach here: fields, whole, code and 4 more']);
  }
});

test('a function that remembers a file does not speak for what goes without it', () => {
  const source = (from: string, [code, name, lang, to]: string[]) => `import { z } from '${from}';
import { readFileSync } from 'node:fs';
const read = (name: string) => { try { return JSON.parse(readFileSync(name, 'utf8')) as string[]; } catch { return ['EUR']; } };
const keep = (codes?: string[]) => () => (codes ??= read('codes.json'));
const [one, two, three] = [keep(), keep(), keep()];
// The first versions of Zod 4 do this for a rule on top of a default.
const copied = (schema: any) => schema.clone?.({ ...schema.def }) ?? schema;
export const first = z.object({ code: z.string().default(${code}) });
export const second = z.object({ code: z.string().refine((text) => two().includes(text)), name: z.string().refine(${name}), lang: z.string().default(${lang}), other: z.string().catch(${lang}) });
export const third = second.omit({ code: true, other: true });
export const both = z.object({ from: z.string().refine((text) => !read('none.json').includes(text) && three().includes(text)), to: z.string()${to} });
export const early = z.object({ lang: copied(z.string().default(${lang})) });
`;
  for (const from of ['zod', 'zod/v3']) {
    const root = installZod(put({ 'old.ts': source(from, ["'GBP'", '(text) => !!text', "'en'", '']), 'new.ts': source(from, ['() => one()[0]!', '(text) => text.trim() === text', "'de'", '.refine((text) => three().includes(text))']) }));
    const { findings, notChecked } = json(root, 'old.ts', 'new.ts');
    assert.deepEqual(findings.map(({ schema, path, code, missing }) => [schema, path, code, missing.join()].join(' ')).sort(), [
      'early lang {} ',
      'second lang {"code":"a","name":"a"} node:fs',
      'second other {"code":"a","name":"a"} node:fs',
      'third lang {"name":"a"} ',
      'third name {"name":" "} ',
    ]);
    assert.deepEqual(notChecked, ['Rules that use node:fs, which is out of reach here: first, second, both']);
  }
});

test('a value or a schema that depends on a file', () => {
  const source = (from: string, [one, two, three]: string[]) => "import { z } from '" + from + "';\nimport { existsSync, readFileSync } from 'node:fs';\nconst version = () => { try { return readFileSync('VERSION', 'utf8'); } catch { return 'dev'; } };\nexport const one = z.object({ v: z.string()" + one + ' });\nexport const two = z.object({ v: z.string()' + two + ' });\nexport const three = z.object({ v: z.lazy(() => ' + three + ') });\n';
  for (const from of ['zod', 'zod/v3']) {
    const root = installZod(put({ 'old.ts': source(from, [".default('1.0')", ".catch('1.0')", 'z.string()']), 'new.ts': source(from, ['.default(version)', '.catch(version)', "existsSync('new.ts') ? z.string() : z.number()"]) }));
    const { findings, notChecked } = json(root, 'old.ts', 'new.ts');
    assert.deepEqual([findings, notChecked], [[], ['Rules that use node:fs, which is out of reach here: one, two, three']]);
  }
});

test('the exit code when something that changed does not load', () => {
  const schema = "import { z } from 'zod';\nexport const a = z.string();\n";
  const [broken, changed] = [schema + '(;\n', schema + '// changed\n'];
  const root = repository({ 'a.ts': schema, 'b.ts': schema }, { 'a.ts': broken, 'b.ts': changed });
  const { code, out } = run(root, '--base', 'main');
  assert.equal(code, 2);
  assert.match(out, /\nSomething that changed could not be checked, so this ends with exit code 2\.\n/);
  assert.equal(run(root, '--base', 'main', '--ignore', 'a.ts').code, 0);
  assert.equal(run(root, '--base', 'main', '--only', 'b.ts').code, 0);

  // The old version can be the one that does not load, also under another name. Without two versions there is nothing to check.
  const codeOf = (older: Files, newer: Files) => run(repository({ 'b.ts': schema, ...older }, { 'b.ts': changed, ...newer }), '--base', 'main').code;
  assert.equal(codeOf({ 'a.ts': broken }, { 'a.ts': schema }), 2);
  assert.equal(codeOf({ 'a.ts': broken }, { 'a.ts': null, 'c.ts': schema }), 2);
  const moved = repository({ 'old/a.ts': broken, 'old/b.ts': schema }, { 'old/a.ts': null, 'old/b.ts': null, 'new/a.ts': schema, 'new/b.ts': changed });
  for (const name of ['old/', 'new/']) {
    const { code, out } = run(moved, '--base', 'main', '--only', name);
    assert.deepEqual([code, /\n {2}old\/a\.ts did not load in the old version: /.test(out)], [2, true], name + ' ' + out);
  }
  assert.equal(codeOf({ 'a.ts': broken }, { 'a.ts': null }), 0);
  assert.equal(codeOf({ 'a.ts': broken }, { 'a.ts': null, 'b.ts': schema }), 0);
  assert.equal(codeOf({}, { 'a.ts': schema }), 0);
  assert.equal(run(installZod(put({ 'v1/a.ts': broken, 'v1/b.ts': schema, 'v2/a.ts': schema, 'v2/b.ts': schema })), 'v1', 'v2').code, 2);
});

test('the exit code when nothing was compared', () => {
  const user = (name: string, rule = '') => "import { z } from 'zod';\nexport const " + name + ' = z.object({ name: z.string()' + rule + ' });\n';
  const index = "export * from './user';\n";
  const root = installZod(put({ 'user.ts': user('User'), 'renamed.ts': user('UserSchema', '.max(3)'), 'fails.ts': user('User').replace(';\n', ';\n').trimEnd().slice(0, -1) + '.extend(missing);\n', 'v1/index.ts': index, 'v1/user.ts': user('User'), 'v2/index.ts': index, 'v2/user.ts': user('User', '.max(3)') }));
  const outcome = (...args: string[]) => {
    const { code, out } = run(root, ...args);
    return [code, ...out.split('\n').filter((line) => /compare|counterpart|removed|Schemas from/.test(line))];
  };
  const none = 'Nothing was compared, so this ends with exit code 2.';
  assert.deepEqual(outcome('user.ts', 'renamed.ts'), [2, '1 schema has no counterpart in the new version.', none, '  Schemas that were removed or renamed: User']);
  assert.deepEqual(outcome('user.ts', 'fails.ts'), [2, none, '  Schemas from fails.ts, where something failed (missing is not defined): User']);
  assert.deepEqual(outcome('v1/index.ts', 'v2/index.ts'), [2, 'These files define no schemas. To compare those that they only pass on, name two directories.', none]);
  assert.equal(run(root, 'v1', 'v2').code, 1);
  // To remove one is a decision. Without anything new, there is no doubt that it was made.
  const removed = repository({ 'user.ts': user('User') }, { 'user.ts': "import { z } from 'zod';\nexport const limit = 9;\n" });
  assert.equal(run(removed, '--base', 'main').code, 0);
  assert.match(run(removed, '--base', 'main').out, /\n1 schema has no counterpart in the new version\.\n[^]*Schemas that were removed: User\n$/);
});

test('names and messages of the project do not get to control the terminal', () => {
  const source = (rule: string) => "import { z } from 'zod';\nexport const routes = { '\\x1b[31mred': z.string()" + rule + ' };\n';
  const root = installZod(put({ 'old.ts': source(''), 'new.ts': source(".max(1, '::error::made up')") }));
  assert.ok(run(root, 'old.ts', 'new.ts').out.includes('  routes.\\' + 'u001b[31mred  new.ts:2\n    "aa"\n    \\x3a:error::made up\n'));
});

test('what could not be checked is said', () => {
  const root = repository(
    {
      'throws.ts': "import { z } from 'zod';\nexport const t = z.string();\n",
      'broken.ts': "import { z } from 'zod';\nexport const b = z.string();\n",
      'local.ts': "import { z } from 'zod';\nexport const limit = (most: number) => z.string().max(most);\n",
      'removed.ts': "import { z } from 'zod';\nexport const removed = z.string();\nexport const stays = z.string();\n",
      'user.ts': "import { z } from 'zod';\nimport { isEmail } from 'validator';\nexport const email = z.string().refine((text) => isEmail(text));\n",
    },
    {
      'throws.ts': "import { z } from 'zod';\nexport const t = z.string().max(9);\nthrow new Error('not today');\n",
      'broken.ts': "import { z } from 'zod';\nexport const b = z.string(;\n",
      'local.ts': "import { z } from 'zod';\nexport const limit = (most: number) => z.string().max(most).min(1);\n",
      'removed.ts': "import { z } from 'zod';\nexport const stays = z.string();\n",
      'user.ts': "import { z } from 'zod';\nimport { isEmail } from 'validator';\nexport const email = z.string().max(80).refine((text) => isEmail(text));\n",
    },
  );
  const { compared, notCompared, notChecked } = json(root, '--base', 'main');
  assert.deepEqual([compared, notCompared], [3, 1]);
  const all = notChecked.join('\n');
  assert.match(all, /Statements that failed.*: throws\.ts \(not today\)/);
  assert.match(all, /broken\.ts did not load: Unexpected ";" in line 2/);
  assert.match(all, /validator, which is not installed: email/);
  assert.match(all, /Schemas that were removed: removed\n/);
  assert.match(all, /inside functions.*: local\.ts:2/);
  assert.match(run(root, '--base', 'main').out, /\n1 of 3 schemas no longer reads old data the same way\. 1 more could not be checked\.\n/);
  // Someone who asks for one schema is spared the rest, unless that is why it was not found.
  assert.deepEqual(json(root, '--base', 'main', '--only', 'email').notChecked, ['Rules that use validator, which is not installed: email']);
  assert.match(json(root, '--base', 'main', '--only', 'nothing').notChecked.join('\n'), /broken\.ts did not load/);
  // To have checked nothing at all is no success if there was something to check.
  assert.deepEqual(['email', 'nothing', 'broken'].map((name) => run(root, '--base', 'main', '--only', name).code), [0, 2, 2]);
});

test('modules that import something broken', () => {
  const files = (most: number): Files => ({
    'json.ts': "import json from './vendor/json.mjs';\njson.register();\nexport default json;\n",
    'broken.ts': 'export const LIMIT = (;\n',
    'a.ts': `import { z } from 'zod';\nimport json from './json';\nimport limits, { LIMIT } from './broken';\nexport const a = z.object({ n: z.number().max(${most}), text: z.string().max(LIMIT) });\nexport const b = json.wrap(limits.b);\n`,
    // This one uses names that are only there once the other module has run.
    'late.ts': "export const early = 1;\nObject.defineProperty(module.exports, 'late', { value: 2 });\n",
    'c.ts': `import { z } from 'zod';\nimport { early, late, later } from './late';\nexport const c = z.number().min(early).max(${most});\nexport const d = z.object({ late, later });\nif (require.main === module) throw new Error('This is not a script');\n`,
  });
  const found = json(repository(files(9), files(5)), '--base', 'main');
  assert.deepEqual(brief(found), ['rejected a a.ts:4 n {"n":6,"text":"a"}', 'rejected c c.ts:3  6']);
  assert.match(found.notChecked.join('\n'), /broken\.ts did not load: Unexpected ";"/);
  // What such a module imports still tells which schemas a change concerns.
  const chain = (most: number): Files => ({
    'limits.ts': 'export const MAX = ' + most + ';\n',
    'between.ts': "import { MAX } from './limits';\nexport const MOST = MAX;\nlet let;\n",
    'a.ts': "import { z } from 'zod';\nimport { MOST } from './between';\nexport const a = z.string().max(MOST);\n",
  });
  assert.match(json(repository(chain(9), chain(5)), '--base', 'main').notChecked.join('\n'), /between\.ts did not load: .*\n.*between\.ts.*: a$/);
});

test('modules that wait for an answer until they get one, or that do not come to an end at all', () => {
  const files = (most: number): Files => ({
    'ask.ts': "import prompt from 'prompt-sync';\nexport const before = 1;\nexport const answer = (() => { for (;;) if (prompt('Yes or no? ') === 'yes') return true; })();\n",
    'queue.ts': "import { z } from 'zod';\nimport { client } from 'redis';\nasync function work() {\n  for (;;) {\n    const job = await client.read();\n    if (job === 'stop') break;\n  }\n}\nvoid work();\nexport const job = z.string();\n",
    'a.ts': `import { z } from 'zod';\nimport { before } from './ask';\nexport const a = z.number().min(before).max(${most});\n`,
    'b.ts': `import { z } from 'zod';\nimport { answer } from './ask';\nexport const b = z.object({ n: z.number().max(${most}), other: z.literal(answer) });\n`,
    'server.ts': `import { z } from 'zod';\nexport const before = z.number().max(${most});\nawait new Promise(() => {});\nexport const afterSchema = z.string().max(${most});\n`,
    'stop.ts': `import { z } from 'zod';\nexport const stop = z.string().max(${most});\n(process as any).reallyExit(3);\n`,
  });
  const found = json(repository(files(9), files(5)), '--base', 'main');
  assert.deepEqual(brief(found), ['rejected a a.ts:3  6', 'rejected b b.ts:3 n {"n":6,"other":"a"}', 'rejected before server.ts:2  6']);
  assert.deepEqual(found.notChecked, [
    'stop.ts did not load: its process ended with code 3',
    'Schemas from server.ts, where something failed (it did not finish loading): afterSchema',
    'Rules that use prompt-sync, which is not installed: b',
  ]);
});

test('modules that fail in part, for want of an environment or for another reason', () => {
  const source = (most: number) => `import { z } from 'zod';
import { createEnv } from '@t3-oss/env-nextjs';
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is missing');
const env = z.object({ PORT: z.coerce.number(), LOCALES: z.string() }).parse(process.env);
const { data: flags } = z.object({ X: z.enum(['1', '0']) }).safeParse(process.env);
const locales = env.LOCALES.split(','), [first, ...others] = flags!.X, format = new Intl.DateTimeFormat('en', { timeZone: createEnv({}).ZONE });
export const a = z.string().max(${most});
export const b = z.object({ locale: z.enum(locales), first: z.literal(first!), n: z.number().max(${most}) });
export const c = z.enum(undefined as never).optional();
export const parts = { get now() { throw new Error('too early'); }, later: z.number().max(${most}) };
export const from = (input: unknown) => c.or(z.string().max(${most}).refine((text) => others.includes(text))).parse(input);
`;
  const root = repository({ 'a.ts': source(9), 'b.ts': "throw new Error('never');\nimport { z } from 'zod';\nexport const fine = z.string();\n" }, { 'a.ts': source(5), 'b.ts': "throw new Error('never');\nimport { z } from 'zod';\nexport const fine = z.string().min(1);\n" });
  const found = json(root, '--base', 'main');
  assert.deepEqual(brief(found), ['rejected a a.ts:7  "aaaaaa"', 'rejected b a.ts:8 n {"locale":"a","first":"a","n":6}', 'rejected fine b.ts:3  ""', 'rejected parts.later a.ts:10  6']);
  assert.deepEqual(found.findings.map(({ missing }) => missing), [[], ['a.ts'], [], []]);
  const all = found.notChecked.join('\n');
  assert.match(all, /Schemas from a\.ts, where something failed \(DATABASE_URL is missing\): c/);
  assert.match(all, /Rules that use a\.ts, where something failed \(DATABASE_URL is missing\): b/);
  assert.match(all, /Statements that failed.*: b\.ts \(never\)/);
});

test('packages that are not installed, and code that has yet to be generated', () => {
  const schemas = (most: number) => `import { z } from 'zod';
import { base, Color, shape } from '@acme/schemas';
import { Role } from './client';
export const LABELS = { [Role.admin]: 'Administrator' };
export const user = base.extend({ name: z.string().max(${most}) });
export const colored = z.object({ color: z.enum(Object.values(Color)), title: z.string().max(${most}) });
export const shaped = z.object({ ...shape, label: z.string().max(${most}) });
export const plain = z.object({ other: base, text: z.string().max(${most}) });
`;
  const root = repository({ '.gitignore': 'node_modules\ngenerated\n', 'client.ts': "export * from './generated/client';\n", 'a.ts': schemas(9) }, { 'a.ts': schemas(5) });
  const without = json(root, '--base', 'main');
  assert.deepEqual(brief(without), ['rejected colored a.ts:6 title {"color":"a","title":"aaaaaa"}', 'rejected plain a.ts:8 text {"text":"aaaaaa"}', 'rejected shaped a.ts:7 label {"label":"aaaaaa"}']);
  assert.match(run(root, '--base', 'main').out, /colored.*\n.*\n.*\n +leaving out rules that use @acme\/schemas\n/);
  const all = without.notChecked.join('\n');
  assert.match(all, /Schemas from @acme\/schemas, which is not installed: user/);
  assert.match(all, /Rules that use @acme\/schemas, which is not installed: colored, shaped, plain/);

  // Once it is installed, it is loaded because these schemas need it.
  put({
    'node_modules/@acme/schemas/package.json': '{"name":"@acme/schemas","type":"module","main":"index.js"}',
    'node_modules/@acme/schemas/index.js': "import { z } from 'zod';\nexport const base = z.object({ id: z.number() });\nexport const Color = { red: 'red' };\nexport const shape = { size: z.number() };\n",
  }, root);
  const installed = json(root, '--base', 'main');
  assert.deepEqual(brief(installed), [
    'rejected colored a.ts:6 title {"color":"red","title":"aaaaaa"}',
    'rejected plain a.ts:8 text {"other":{"id":1},"text":"aaaaaa"}',
    'rejected shaped a.ts:7 label {"size":1,"label":"aaaaaa"}',
    'rejected user a.ts:5 name {"id":1,"name":"aaaaaa"}',
  ]);
  assert.deepEqual(installed.notChecked, []);
});

test('messages from a package that is not loaded', () => {
  const source = (most: number, version: 3 | 4) => `import { z } from '${version === 3 ? 'zod/v3' : 'zod'}';
import { t } from 'i18n';
import { entity } from 'entities';
export const text = z.string().max(${most}, t('long'));
export const inside = z.object({ name: z.string({ message: t('name') }).max(${most}, { message: t('long') }) }, t('user'));
export const late = z.number({ ${version === 3 ? 'errorMap' : 'error'}: () => ({ message: t('number') }) }).max(${most});
export const rule = z.string().refine((text) => text.length <= ${most}, ${version === 3 ? "(text) => ({ message: t('long', text) })" : "{ error: () => t('long') }"});
export const list = z.object({ all: z.record(z.string(), entity('user')), n: z.number().max(${most}) });
`;
  const root = repository({ '3.ts': source(9, 3), '4.ts': source(9, 4) }, { '3.ts': source(5, 3), '4.ts': source(5, 4) });
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual(findings.map(({ schema, file, missing }) => [file, schema, ...missing].join(' ')).sort(), [
    '3.ts inside', '3.ts late', '3.ts list entities', '3.ts rule', '3.ts text',
    '4.ts inside', '4.ts late', '4.ts list entities', '4.ts rule', '4.ts text',
  ]);
  assert.deepEqual(notChecked, ['Rules that use entities, which is not installed: list, list']);
  assert.match(run(root, '--base', 'main', '--only', 'rule').out, /\(something from i18n\)/);
});

test('imports that only a bundler understands', () => {
  const source = (most: number) => `import { z } from 'zod';
import Search from './search?worker&inline';
import legend from './legend.txt?raw';
const pages = import.meta.glob('./pages/*.ts', { eager: true });
export const search = new Search();
export const page = z.object({ name: z.enum(Object.keys(pages)), sign: z.string().refine((sign) => legend.includes(sign)), text: z.string().max(${most}) });
`;
  const root = repository({ 'a.ts': source(9), 'search.ts': 'self.onmessage = () => {};\n' }, { 'a.ts': source(5) });
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual(findings.map(({ schema, path, missing }) => [schema, path, ...missing.sort()].join(' ')), ['page text ./legend.txt?raw ./pages/*.ts']);
  assert.deepEqual(notChecked.sort(), ['Rules that use ./legend.txt?raw, which was not loaded: page', 'Rules that use ./pages/*.ts, which was not loaded: page']);
});

test('a workspace in which nothing is installed', () => {
  const files = (most: number): Files => ({
    'package.json': '{"name":"root","workspaces":["apps/*","packages/*"],"pnpm":{"overrides":{"zod":"4.6.0"}}}',
    'apps/web/package.json': '{"name":"web","dependencies":{"zod":"4.6.0"}}',
    'apps/web/a.ts': "import { z } from 'zod';\nimport { limit, name } from '@acme/shared';\nexport const a = z.object({ name, n: z.number().max(limit) });\n",
    // This one has the same name, but is not a part of the workspace.
    'examples/shared/package.json': '{"name":"@acme/shared"}',
    'examples/shared/index.ts': 'export const limit = 1;\n',
    'packages/shared/package.json': '{"name":"@acme/shared","main":"dist/index.js","dependencies":{"zod":"3.25.76"}}',
    'packages/shared/src/index.ts': "import { z } from 'zod';\nexport const limit = " + most + ';\nexport const name = z.string();\n',
    // Vite puts the aliases into a file that the tsconfig.json only refers to.
    'apps/site/tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.node.json" }, { "path": "./tsconfig.app.json" }] }',
    'apps/site/tsconfig.app.json': '{\n  /* "paths" */ "extends": "./tsconfig.paths",\n  "include": ["src/**/*"], // and nothing else\n}\n',
    'apps/site/tsconfig.paths.json': '{ "compilerOptions": { "paths": { "*": ["./types/*"], "@/*": ["./generated/*", "./src/*",], } } }',
    'apps/site/src/limit.ts': 'export const limit = ' + most + ';\n',
    'apps/site/src/b.ts': "import { z } from 'zod';\nimport { limit } from '@/limit';\nexport const b = z.number().max(limit);\n",
    // Folders that are called like those of a build, next to others that would be found without that name.
    'packages/ui/package.json': '{"name":"@acme/ui","exports":{".":"./dist/index.js","./types":{"types":"./dist/types/index.d.ts","default":"./dist/types/index.js"}}}',
    'packages/ui/tsconfig.json': '{ "compilerOptions": { "paths": { "@acme/ui/*": ["./src/*"] } } }',
    'packages/ui/src/index.ts': 'export {};\n',
    'packages/ui/src/limits.ts': 'export {};\n',
    'packages/ui/src/lib/limits.ts': 'export const long = ' + most + ';\n',
    'packages/ui/src/types/index.ts': 'export const wide = ' + most + ';\n',
    'packages/ui/src/c.ts': "import { z } from 'zod';\nimport { long } from '@acme/ui/lib/limits';\nexport const c = z.number().max(long);\n",
    'apps/site/src/d.ts': "import { z } from 'zod';\nimport { long } from '@acme/ui/lib/limits';\nimport { wide } from '@acme/ui/types';\nexport const d = z.tuple([z.number().max(long), z.number().max(wide)]);\n",
  });
  const root = repository(files(9), files(5));
  rmSync(join(root, 'node_modules'), { recursive: true });
  const found = json(root, '--base', 'main');
  assert.deepEqual(brief(found), ['rejected a apps/web/a.ts:3 n {"name":"a","n":6}', 'rejected b apps/site/src/b.ts:3  6', 'rejected c packages/ui/src/c.ts:3  6', 'rejected d apps/site/src/d.ts:4 [0] [6,1]', 'rejected d apps/site/src/d.ts:4 [1] [1,6]']);
  assert.deepEqual(found.notChecked.map((gap) => gap.replace(/ [\d.]+$/, '')), ['Zod is not installed here, so this ran on the copy that comes with stillparses, version']);
});

test('a package that uses Zod without asking for it', () => {
  const files = (most: number): Files => ({
    'package.json': '{"name":"root","workspaces":["packages/*"]}',
    'packages/a/package.json': '{"name":"a","dependencies":{"zod":"^3.23.8"}}',
    'packages/a/a.ts': "import { z } from 'zod';\nimport { name } from 'b';\nexport const a = z.object({ name, n: z.number().max(" + most + ') });\n',
    'packages/b/package.json': '{"name":"b","exports":"./b.ts"}',
    'packages/b/b.ts': "import { z } from 'zod';\nexport const name = z.string();\n",
  });
  const root = repository(files(9), files(5));
  rmSync(join(root, 'node_modules'), { recursive: true });
  const found = json(root, '--base', 'main');
  assert.deepEqual(brief(found), ['rejected a packages/a/a.ts:3 n {"name":"a","n":6}']);
  assert.match(found.notChecked.join(), /comes with stillparses, version 3$/);
});

test('decorators that keep their notes on Reflect', () => {
  const source = (most: number) => `import 'reflect-metadata';
import { z } from 'zod';
const limits = new Map<string, number>();
const limit = (most: number) => (target: object, key: string) => {
  for (const other of Reflect.getMetadata('limits', target) ?? []) limits.delete(other);
  Reflect.defineMetadata('limits', [key], target);
  limits.set(key, most);
};
export class User { @limit(${most}) name = ''; }
export const user = z.object({ name: z.string().max(limits.get('name')!) });
`;
  const found = json(repository({ 'tsconfig.json': '{"compilerOptions":{"experimentalDecorators":true}}', 'user.ts': source(9) }, { 'user.ts': source(5) }), '--base', 'main');
  assert.deepEqual(brief(found), ['rejected user user.ts:10 name {"name":"aaaaaa"}']);
  assert.deepEqual(found.notChecked, []);
});

test('decorators of the older kind, when the settings are in a package that is not installed', () => {
  const source = (most: number) => `import { Body, Controller } from '@nestjs/common';
import { z } from 'zod';
@Controller('users')
export class Users {
  create(@Body() body: unknown) {
    return z.string().max(${most}).parse(body);
  }
}
`;
  const found = json(repository({ 'tsconfig.json': '{"extends":"@acme/tsconfig/nest.json"}', 'users.ts': source(9) }, { 'users.ts': source(5) }), '--base', 'main');
  assert.deepEqual(brief(found), ['rejected Users.create users.ts:6  "aaaaaa"']);
  assert.deepEqual(found.notChecked, []);
});

test('generated code that is only in the working tree', () => {
  const schemas = (most: number) => `import { z } from 'zod';
import { Role } from '@/generated/enums';
import { Color } from './generated/colors';
export const a = z.object({ role: z.enum(Role), color: z.enum(Color), name: z.string().max(${most}) });
`;
  const root = repository({ '.gitignore': 'node_modules\ngenerated\n', 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'src/a.ts': schemas(9) }, { 'src/a.ts': schemas(5), 'src/generated/enums.ts': "export const Role = { admin: 'admin' } as const;\n", 'src/generated/colors.ts': "export enum Color { red = 'red' }\n" });
  const found = json(root, '--base', 'main');
  assert.deepEqual(found.notChecked, []);
  assert.deepEqual(brief(found), ['rejected a src/a.ts:4 name {"role":"admin","color":"red","name":"aaaaaa"}']);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'two');
  assert.deepEqual(brief(json(root, 'main..change')), brief(found));
  // The rest is compared if one of these does not compile.
  put({ 'src/generated/colors.ts': "export enum Color { red = 'red' }}\n" }, root);
  const torn = json(root, '--base', 'main');
  assert.deepEqual(brief(torn), ['rejected a src/a.ts:4 name {"role":"admin","color":"a","name":"aaaaaa"}']);
  const reason = 'Unexpected "}"';
  assert.deepEqual(torn.notChecked, ['src/generated/colors.ts did not load: ' + reason, 'Rules that use src/generated/colors.ts, where something failed (src/generated/colors.ts: ' + reason + '): a']);
});

test('a workspace that has been installed and built', () => {
  const countries = (...codes: string[]) => "import { z } from 'zod';\nexport const country = z.enum(" + JSON.stringify(codes) + ');\n';
  const files = (note: string): Files => ({
    'package.json': '{"name":"root","workspaces":["apps/*","packages/*"],"devDependencies":{"zod":"^4.1.0"}}',
    '.gitignore': 'node_modules\ndist\n',
    'packages/schemas/package.json': '{"name":"@acme/schemas","type":"module","exports":{".":{"types":"./dist/index.d.ts","default":"./dist/index.js"}},"imports":{"#limits":"./dist/limits.js"}}',
    'packages/schemas/src/index.ts': "export * from './country';\n",
    'packages/schemas/src/country.ts': countries('DE', 'US'),
    'packages/schemas/src/limits.ts': 'export const limit = 9;\n',
    'packages/schemas/src/name.ts': "import { z } from 'zod';\nimport { limit } from '#limits';\nexport const name = z.string().max(limit);\n",
    'apps/worker/package.json': '{"name":"worker"}',
    'apps/worker/jobs.ts': "import { z } from 'zod';\nimport { country } from '@acme/schemas';\nexport const job = z.object({ country" + note + ' });\n',
  });
  const root = repository(files(''), files(', note: z.string().optional()'));
  // The output is older than the sources, and it is not a part of either version.
  put({ 'packages/schemas/dist/index.js': countries('DE'), 'packages/schemas/dist/limits.js': 'export const limit = 1;\n' }, root);
  mkdirSync(join(root, 'node_modules/@acme'));
  symlinkSync(join(root, 'packages/schemas'), join(root, 'node_modules/@acme/schemas'), 'junction');
  assert.deepEqual(brief(json(root, '--base', 'main')), []);

  put({ 'packages/schemas/src/country.ts': countries('DE'), 'packages/schemas/src/limits.ts': 'export const limit = 5;\n' }, root);
  const { findings } = json(root, '--base', 'main');
  assert.deepEqual(findings.map(({ schema, code, through }) => [schema, code, through.join()]).sort(), [
    ['country', '"US"', ''],
    ['job', '{"country":"US"}', ''],
    ['name', '"aaaaaa"', 'packages/schemas/src/limits.ts'],
  ]);
});

test('the version of Zod that a package takes from a catalog with a name', () => {
  const pnpm = 'packages:\n  - packages/*\ncatalogs:\n  old:\n    react: ^18.0.0\n    zod: ^3.23.8\n  "new":\n    zod: ^4.1.0\n';
  const files = (most: number): Files => ({
    'pnpm-workspace.yaml': pnpm,
    'packages/a/package.json': '{"name":"a","dependencies":{"zod":"catalog:new"}}',
    'packages/a/a.ts': "import { z } from 'zod';\nexport const a = z.strictObject({ n: z.number().max(" + most + ') });\n',
  });
  const root = repository(files(9), files(5));
  rmSync(join(root, 'node_modules'), { recursive: true });
  // Version 3 has no such function.
  assert.deepEqual(brief(json(root, '--base', 'main')), ['rejected a packages/a/a.ts:2 n {"n":6}']);
});

test('a project that moves to another version of Zod', () => {
  const schema = "import { z } from 'zod';\nexport const a = z.string();\n";
  const root = repository({ 'package.json': '{"name":"app","dependencies":{"zod":"^3.23.8"}}', 'a.ts': schema }, { 'package.json': '{"name":"app","dependencies":{"zod":"^4.1.0"}}', 'a.ts': schema + '// changed\n' });
  assert.match(json(root, '--base', 'main').notChecked.join(), /^The upgrade of Zod from \^3\.23\.8 to \^4\.1\.0, as both versions ran on (4[\d.]+)\. To compare them: --zod 3\.23\.8\.\.\1$/);
  // One package of several. The others have been there before.
  const packages = (range: string): Files => ({ 'package.json': '{"workspaces":["a","b"]}', 'a/package.json': '{"name":"a","dependencies":{"zod":"' + range + '"}}', 'b/package.json': '{"name":"b","dependencies":{"zod":"^4.1.0"}}' });
  const several = repository({ ...packages('^3.23.8'), 'a/a.ts': schema }, { ...packages('^4.1.0'), 'a/a.ts': schema + '// changed\n' });
  assert.match(json(several, '--base', 'main').notChecked.join(), /^The upgrade of Zod from \^3\.23\.8 to \^4\.1\.0,/);
  // Without any other change, there was nothing to compare.
  const alone = repository({ ...packages('^3.23.8'), 'a/a.ts': schema }, packages('^4.1.0'));
  assert.match(json(alone, '--base', 'main').notChecked.join(), /^The upgrade of Zod from \^3\.23\.8 to \^4\.1\.0\. To compare them: --zod 3\.23\.8\.\.4[\d.]+$/);
});

test('tests, examples, and files that are not read', () => {
  const schema = (most: number) => "import { z } from 'zod';\nexport const a = z.string().max(" + most + ');\n';
  const paths = ['src/tests/schema.ts', 'src/a.test.ts', 'src/job.e2e-spec.ts', 'examples/a.ts', 'src/user.latest.ts', 'src/ab-test/a.ts', 'src/contest.ts'];
  const files = (most: number): Files => ({ ...Object.fromEntries(paths.map((path) => [path, schema(most)])), 'src/Form.vue': '<script setup lang="ts">\n' + schema(most) + '</script>\n',
    // The package manager itself, as Yarn puts it into the repository.
    '.yarn/releases/yarn-4.9.2.cjs': "const { z } = require('zod');\nexports.options = z.string().max(" + most + ');\n' });
  const root = repository(files(9), files(5));
  const found = json(root, '--base', 'main');
  assert.deepEqual(found.findings.map(({ file }) => file).sort(), ['src/ab-test/a.ts', 'src/contest.ts', 'src/user.latest.ts']);
  assert.deepEqual(found.notChecked, ['Tests and examples, unless --tests is given: examples/a.ts, src/a.test.ts, src/job.e2e-spec.ts and 1 more', 'Files of a kind that is not read: src/Form.vue']);
  assert.equal(json(root, '--base', 'main', '--tests').findings.length, 7);
});

test('findings that are fine', () => {
  const schema = (most: number) => "import { z } from 'zod';\nexport const body = z.object({ role: z.string().max(" + most + '), other: z.number().max(' + most + ') });\n';
  const root = repository({ 'users/route.ts': schema(9), 'invites/route.ts': schema(9) }, { 'users/route.ts': schema(5), 'invites/route.ts': schema(5) });
  const left = (...entries: string[]) => json(root, '--base', 'main', ...entries.flatMap((entry) => ['--ignore', entry]));
  assert.deepEqual([left('body').findings.length, left('body').ignored], [0, 4]);
  assert.deepEqual([left('users/route.ts').findings.length, left('users/route.ts').ignored], [2, 2]);
  assert.deepEqual(brief(left('users/route.ts#body', 'invites/route.ts#body:role')), ['rejected body invites/route.ts:2 other {"role":"a","other":6}']);
  const { code, out } = run(root, '--base', 'main', '--ignore', 'users/route.ts#body', '--ignore', 'boddy:role');
  assert.equal(code, 1);
  assert.match(out, /\n1 of 2 schemas no longer reads .*\n2 findings ignored\.\n--ignore boddy:role fits no finding\.\n/);
  // What only the new version accepts would not have been shown anyway.
  const wider = "import { z } from 'zod';\nexport const body = z.object({ role: z.string().max(4), other: z.number() });\n";
  put({ 'users/route.ts': wider, 'invites/route.ts': schema(9) }, root);
  const { code: none, out: rest } = run(root, '--base', 'main', '--ignore', 'body');
  assert.equal(none, 0);
  assert.match(rest, /\nNo other difference found in 1 schema for data that the old version accepts\.\n1 finding ignored\.\n/);
});

test('nothing that has changed, and names that nothing has', () => {
  const schema = "import { z } from 'zod';\nexport const a = z.string();\n";
  const root = repository({ 'a.ts': schema, 'b.ts': schema, 'c.ts': 'export const c = 1;\n' }, { 'c.ts': 'export const c = 2;\n' });
  assert.match(run(root, '--base', 'main').out, /\nNone of the 2 modules with schemas changed, and neither did anything that they import\.\n$/);
  put({ 'old.ts': schema, 'new.ts': schema }, root);
  const { code, out } = run(root, 'old.ts', 'new.ts', '--only', 'user');
  assert.deepEqual([code, out], [2, 'old.ts and new.ts\nNo schema has "user" in its name or path.\nNothing was compared, so this ends with exit code 2.\n']);
});

test('a file that was moved, whether git has been told or not', () => {
  const route = (role: string) => "import { z } from 'zod';\nexport const app = new Hono();\napp.post('/', validator('json', z.object({ name: z.string(), role: z.enum(['admin'" + role + "]) })));\n";
  const root = repository({ 'users.ts': route(", 'viewer'") }, { 'users.ts': null, 'accounts.ts': route('') });
  // Settings that change what a diff looks like.
  git(root, 'config', 'diff.noprefix', 'true');
  git(root, 'config', 'diff.mnemonicPrefix', 'true');
  git(root, 'config', 'diff.renames', 'false');
  git(root, 'config', 'color.diff', 'always');
  const expected = ['rejected post("/").validator("json") accounts.ts:3 role {"name":"a","role":"viewer"}'];
  assert.deepEqual(brief(json(root, '--base', 'main')), expected);
  git(root, 'add', '-A');
  assert.deepEqual(brief(json(root, '--base', 'main')), expected);
  // Only the schema has moved, and the file is still there.
  const user = (most: number) => "import { z } from 'zod';\nexport const User = z.string().max(" + most + ');\n';
  const split = repository({ 'user.ts': user(9) }, { 'user.ts': "export * from './models';\n", 'models.ts': user(5) });
  assert.deepEqual(brief(json(split, '--base', 'main')), ['rejected User models.ts:2  "aaaaaa"']);
});

test('links, submodules, and names with a space', () => {
  const files = (most: number): Files => ({ 'shared/my limits.ts': 'export const MAX = ' + most + ';\n' });
  const schema = (from: string) => "import { z } from 'zod';\nimport { MAX } from '" + from + "/my limits';\nexport const a = z.string().max(MAX);\n";
  const root = installZod(put({ '.gitignore': 'node_modules\n', 'app/a.ts': schema('../shared'), ...files(9) }));
  // On Windows, git makes files out of links.
  const links = process.platform !== 'win32';
  if (links) {
    symlinkSync('../shared', join(root, 'app/linked'));
    put({ 'app/b.ts': schema('./linked') }, root);
    // One file on its own, as two apps may share it.
    symlinkSync('../shared/my limits.ts', join(root, 'app/limits.ts'));
  }
  git(root, 'init', '-q');
  for (const [tag, most, digit] of [['v1', 9, '1'], ['v2', 5, '2']] as const) {
    put(files(most), root);
    git(root, 'add', '-A');
    git(root, 'update-index', '--add', '--cacheinfo', '160000,' + digit.repeat(40) + ',vendor/lib');
    git(root, 'commit', '-qm', tag);
    git(root, 'tag', tag);
  }
  const found = json(root, 'v1..v2');
  assert.deepEqual(brief(found), ['app/a.ts', ...(links ? ['app/b.ts'] : [])].map((file) => 'rejected a ' + file + ':3  "aaaaaa"'));
  assert.deepEqual(found.findings.map(({ through }) => through), found.findings.map(() => ['shared/my limits.ts']));
  assert.deepEqual(found.notChecked, ['Submodules that changed, unless stillparses is run in there: vendor/lib']);
  if (!links) return;
  // From further down, a link can lead to something outside.
  const user = (most: number) => "import { z } from 'zod';\nexport const User = z.string().max(" + most + ');\n';
  const shared = repository({ 'shared/user.ts': user(9), 'app/package.json': '{"name":"app"}' }, {});
  symlinkSync('../shared/user.ts', join(shared, 'app/user.ts'));
  git(shared, 'add', '-A');
  git(shared, 'commit', '-qm', 'link');
  put({ 'shared/user.ts': user(5) }, shared);
  git(shared, 'commit', '-qam', 'less');
  for (const directory of ['.', 'app']) assert.deepEqual(brief(json(join(shared, directory), 'HEAD~1..HEAD')), ['rejected User shared/user.ts:2  "aaaaaa"']);
});

test('the result for other programs', () => {
  const source = (rule: string) => "import { z } from 'zod';\nexport const a = z.object({ at: z.date(), text: z.string()" + rule + " });\nexport const b = z.object({ n: z.number()" + rule + ' });\n';
  const root = installZod(put({ 'old.ts': source(''), 'new.ts': source('.max(5)') }));
  const { findings, ...rest } = json(root, 'old.ts', 'new.ts');
  assert.deepEqual(Object.keys(rest), ['version', 'zod', 'compared', 'notCompared', 'payloads', 'ignored', 'notChecked']);
  // JSON has no dates, so there is only the code.
  const [a, b] = ['a', 'b'].map((name) => findings.find(({ schema }) => schema === name)!);
  assert.equal(a!.payload, undefined);
  assert.match(a!.code, /^\{"at":new Date\("[^"]+"\),"text":"aaaaaa"\}$/);
  assert.deepEqual([b!.payload, b!.code], [{ n: 6 }, '{"n":6}']);
});

test('schemas for tables, when what makes them is not installed', () => {
  const table = (length: number) => "import { pgTable, varchar } from 'drizzle-orm/pg-core';\nimport { createInsertSchema } from 'drizzle-zod';\nimport { Hono } from 'hono';\nimport { validator } from 'hono/validator';\nexport const users = pgTable('users', { name: varchar({ length: " + length + " }) });\nexport const insertUser = createInsertSchema(users).omit({ id: true });\nexport const app = new Hono().put('/', validator('json', createInsertSchema(users).partial()));\n";
  assert.deepEqual(json(repository({ 'a.ts': table(120) }, { 'a.ts': table(60) }), '--base', 'main').notChecked, ['Schemas from drizzle-zod, which is not installed: insertUser, app.put("/").validator("json")']);
});

test('recorded payloads and data for the old version', () => {
  const root = repository(
    { 'a.ts': "import { z } from 'zod';\nexport const a = z.object({ kind: z.string(), n: z.number() });\n" },
    { 'a.ts': "import { z } from 'zod';\nconst known = (text: string) => [...text].reverse().join('') !== 'arbez';\nexport const a = z.object({ kind: z.string().refine(known), n: z.number().optional() });\n", 'log.jsonl': '{"kind":"zebra","n":1}\n\n{"kind":"horse","n":2}\n' },
  );
  assert.equal(run(root, '--base', 'main').code, 0);
  const found = json(root, '--base', 'main', '--payloads', 'log.jsonl', '--forward');
  assert.deepEqual(brief(found), ['accepted a a.ts:3 n {"kind":"a"}', 'rejected a a.ts:3 kind {"kind":"zebra","n":1}']);
  assert.equal(run(root, '--base', 'main', '--forward').code, 1);
  // They come from somewhere else, so they have keys that no version knows.
  put({ 'log.jsonl': '{"kind":"zebra","n":1,"createdAt":"2026-01-02"}\n{"id":7}\n' }, root);
  const { out } = run(root, '--base', 'main', '--payloads', 'log.jsonl');
  assert.match(out, /\n {4}\{"kind":"zebra","n":1\}\n/);
  assert.match(out, /\nOf the 2 recorded payloads, the old version accepts 1 as a\.\n/);
  put({ 'log.jsonl': '{"id":7}\n' }, root);
  assert.match(json(root, '--base', 'main', '--payloads', 'log.jsonl').notChecked.join(), /The recorded payloads, as/);
  put({ 'log.jsonl': '{"kind":"zebra","n":1}\nnot json\n' }, root);
  assert.match(run(root, '--base', 'main', '--payloads', 'log.jsonl').err, /log\.jsonl:2 is not JSON/);
});

test('being stopped halfway', { skip: process.platform === 'win32' && 'there are no signals' }, async (context) => {
  const waiting = (most: number) => "import { z } from 'zod';\nexport const a = z.string().max(" + most + ');\nawait new Promise(() => {});\n';
  const root = repository({ 'a.ts': waiting(9) }, { 'a.ts': waiting(5) });
  const temporary = put({});
  // npm keeps something there as well, which is its own business.
  const work = () => readdirSync(temporary).filter((name) => name.startsWith('stillparses-'));
  const until = async (condition: () => boolean) => {
    for (let tries = 0; !condition() && tries < 300; tries++) await sleep(50);
    assert.ok(condition());
  };
  const stop = async (args: string[], env: Record<string, string>, ready: () => boolean) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: root, env: { ...process.env, ...env, TMPDIR: temporary }, stdio: 'ignore' });
    await until(ready);
    child.kill('SIGTERM');
    assert.deepEqual(await once(child, 'exit'), [143, null]);
    assert.deepEqual(work(), []);
  };
  await stop(['--base', 'main'], {}, () => work().map((name) => join(temporary, name, 'modules', 'older')).some(existsSync));

  // A registry that never answers. npm would go on waiting for it, and then write to a directory that is gone.
  let waitingFor = 0;
  const server = createServer((socket) => (waitingFor++, socket.resume().on('error', () => {}).on('close', () => waitingFor--))).listen(0, '127.0.0.1');
  context.after(() => server.close());
  await once(server, 'listening');
  const registry = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/';
  await stop(['a@1.0.0', 'a@2.0.0'], { npm_config_registry: registry, npm_config_noproxy: '127.0.0.1' }, () => waitingFor > 0);
  await until(() => waitingFor === 0);
});

test('a rule that is too slow for some texts', () => {
  // The expression starts over at every character, unless there is something between them. So it takes seconds for 50,000 letters.
  const versions = (older: string, newer: string): Files => ({
    'old.ts': "import { z } from 'zod';\nexport const Post = z.string()" + older + ';\n',
    'new.ts': "import { z } from 'zod';\nexport const Post = z.string()" + newer + ';\n',
  });
  const isCalm = '.refine((s) => !/\\w+@\\w+/.test(s))';
  const recorded = 'hello world '.repeat(5_000);
  const words = put({ ...versions(isCalm, isCalm + ".refine((s) => s.split(' ').length <= 5000)"), 'payloads.jsonl': JSON.stringify(recorded) + '\n' });
  const { findings } = json(words, 'old.ts', 'new.ts', '--payloads', 'payloads.jsonl');
  assert.deepEqual(findings.map(({ kind, schema }) => kind + ' ' + schema), ['rejected Post']);
  const payload = findings[0]!.payload as string;
  assert.ok(payload.length <= recorded.length && payload.split(' ').length > 5_000);
  assert.equal(run(words, 'old.ts', 'new.ts', '--payloads', 'payloads.jsonl').code, 1);

  // Only a text that is too long for the new version shows the difference. A very fast machine may get an answer for it.
  const limit = (most: number) => '.refine((s) => s.length <= ' + most + ' && !/\\w+@\\w+/.test(s))';
  const { out } = run(put(versions(limit(100_000), limit(50_000))), 'old.ts', 'new.ts');
  assert.match(out, /"a"\.repeat\(50001\)|with one that takes too long: Post/);
});

test('a value that is only good enough because a better one is too slow', () => {
  const rules = (most: number) => `const MOST = ${most};
export const isShort = (text: string) => text.length <= MOST;
let secret: string | undefined;
// Stands for something that takes two seconds, but only the first time.
const load = () => {
  if (secret === undefined) for (const end = performance.now() + 2_000; performance.now() < end; );
  return (secret ??= 'secret');
};
export const isNotSecret = (text: string) => text !== load();
`;
  const schemas = (most: number) => `import { z } from 'zod';
import { isNotSecret, isShort } from './rules.ts';
const slow = z.string().min(60_000).regex(/^(?!.*?\\w+@)/);
export const A = z.object({
  key: z.string().refine(isNotSecret),
  note: z.string().max(${most}),
  body: slow,
  event: z.union([z.object({ type: z.literal('ping') }), z.object({ type: z.literal('post'), text: slow, title: z.string().refine(isShort) })]),
});
export const B = z.object({ event: A.shape.event });
`;
  const root = put({ 'old/rules.ts': rules(100), 'new/rules.ts': rules(50), 'old/schemas.ts': schemas(100), 'new/schemas.ts': schemas(50) });
  // A is tried first, and B takes over what is known about the event.
  const { findings, notChecked } = json(root, 'old', 'new');
  assert.ok(findings.some(({ schema }) => schema === 'B') || /with one that takes too long: (?:A, )?B/.test(notChecked.join('\n')), JSON.stringify({ findings, notChecked }));
});

test('questions that make no sense', () => {
  const root = repository({ 'a.ts': '' }, {});
  for (const [args, message] of [
    [[], /Nothing to compare/],
    [['--base', 'nowhere'], /nowhere/],
    [['a.ts', 'zod@4'], /a\.ts is a file, but zod@4 is a package/],
    [['a.ts', 'src'], /src does not exist/],
    [['main', 'change'], /put dots between them: main\.\.change/],
    [['main'], /--base main/],
    [['--base', 'main', 'main..change'], /--base takes no other versions/],
    [['a', 'b', 'c'], /Too many arguments/],
    [['--max', 'none'], /--max takes a number/],
    [['--unknown'], /unknown/],
  ] as [string[], RegExp][]) {
    const { code, err, out } = run(root, ...args);
    assert.equal(code, 2, args.join(' '));
    assert.match(err, message);
    assert.equal(out, '');
  }
  const { code, err } = run(put({}), '--base', 'main');
  assert.equal(code, 2);
  assert.match(err, /not a git repository/);
  assert.equal(run(root, '--help').code, 0);
  assert.match(run(root, '--version').out, /^\d+\.\d+\.\d+\n$/);
});
