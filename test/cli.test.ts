import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CLI, brief, git, installZod, installZod3, json, prefixed, put, repository, run, type Files } from './project.ts';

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

test('two directories with a package.json, of which the entry does not reach everything', () => {
  const schema = (name: string, most: number) => "import { z } from 'zod';\nexport const " + name + ' = z.object({ name: z.string().max(' + most + ') });\n';
  const compared = (older: Files, newer: Files) => {
    const root = installZod(put({ ...prefixed('old', older), ...prefixed('new', newer) }));
    return { ...run(root, 'old', 'new'), result: json(root, 'old', 'new') };
  };

  // Another script of the project. What is left out is listed as it is without a package.json.
  const server = (most: number): Files => ({
    'package.json': '{"name":"api","type":"module","scripts":{"start":"node index.js","worker":"node jobs/mail.js"}}',
    'index.js': "import './routes/user.js';\n", 'routes/user.js': schema('User', 30), 'jobs/mail.js': schema('Mail', most), 'test/mail.js': schema('Sent', most), 'page.vue': schema('Page', most),
  });
  const scripts = compared(server(9), server(5));
  assert.equal(scripts.code, 1, scripts.out);
  assert.deepEqual(brief(scripts.result), ['rejected Mail jobs/mail.js:2 name {"name":"aaaaaa"}']);
  assert.equal(scripts.result.compared, 2);
  assert.deepEqual(scripts.result.notChecked, ['Tests and examples, unless --tests is given: test/mail.js', 'Files of a kind that is not read: page.vue']);

  // A build that is older than its source, and one that is not.
  const built = (source: number, build: number): Files => ({ 'package.json': '{"name":"api","type":"module","main":"dist/server.js"}', 'src/schemas/user.ts': schema('User', source), 'dist/server.js': schema('User', build) });
  const stale = compared(built(9, 9), built(5, 9));
  assert.equal(stale.code, 1, stale.out);
  assert.deepEqual(brief(stale.result), ['rejected User src/schemas/user.ts:2 name {"name":"aaaaaa"}']);
  const { out } = compared(built(9, 9), built(5, 5));
  assert.deepEqual(out.split('\n\n').slice(1, -1).map((entry) => entry.split('\n').map((line) => line.trim())), [
    ['User  dist/server.js:2', '{"name":"aaaaaa"}', 'name: Too big: expected string to have <=5 characters', 'the same in src/schemas/user.ts'],
  ]);

  // The entry of a project can be an example, and then it is not left out.
  const example = (most: number): Files => ({ 'package.json': '{"type":"module","main":"example/index.js"}', 'example/index.js': schema('User', most) });
  assert.deepEqual(compared(example(9), example(5)).result.notChecked, []);

  // A package is often built twice, and each file that its modules share has a hash in its name.
  const twice = (most: number, one: string, two: string): Files => ({
    'package.json': '{"name":"x","type":"module","exports":{".":{"import":"./dist/index.js","require":"./dist/index.cjs"}}}',
    ['dist/chunk-' + one + '.js']: schema('User', most), 'dist/index.js': "export { User } from './chunk-" + one + ".js';\n",
    ['dist/chunk-' + two + '.cjs']: "const { z } = require('zod');\nconst User = z.object({ name: z.string().max(" + most + ') });\nexports.User = User;\n', 'dist/index.cjs': "exports.User = require('./chunk-" + two + ".cjs').User;\n",
  });
  const { code, result } = compared(twice(9, 'B7RPS2XK', 'KQ3VW9TZ'), twice(5, 'LM4NZ8YA', 'XE5TC2QD'));
  assert.equal(code, 1);
  assert.deepEqual([brief(result), result.notChecked], [['rejected User dist/chunk-LM4NZ8YA.js:2 name {"name":"aaaaaa"}', 'rejected User dist/chunk-XE5TC2QD.cjs:2 name {"name":"aaaaaa"}'], []]);
});

test('a copy outside of the project runs on the Zod of the project', () => {
  // Not the version that comes with stillparses, which reads this default in another way.
  const project = (files: Files, place = '.') => {
    const root = put(files);
    installZod3(join(root, place));
    return root;
  };
  const schema = (most: number) => "import { z } from 'zod';\nexport const Settings = z.object({ theme: z.string().max(" + most + ").default('light').optional() });\n";
  const root = project({ 'package.json': '{}', 'src/user.ts': schema(9) });
  const copy = put({ 'user.ts': schema(9), 'old/src/user.ts': schema(9), 'changed/user.ts': schema(20) });
  const same = [['src/user.ts', join(copy, 'user.ts')], ['src', join(copy, 'old/src')]] as const;
  for (const [here, there] of same) {
    for (const args of [[there, here], [here, there]]) {
      const { code, out } = run(root, ...args);
      assert.equal(code, 0, out);
      assert.match(out, /Zod 3\.25\.76\./);
      assert.doesNotMatch(out, /not installed/);
    }
  }
  assert.deepEqual(brief(json(root, join(copy, 'changed/user.ts'), 'src/user.ts')), ['rejected Settings src/user.ts:2 theme {"theme":"aaaaaaaaaa"}']);

  // Only Zod is shared. The file of the project with this name may have changed as well.
  const limited = "import { z } from 'zod';\nimport { MAX } from './limits';\nexport const Name = z.string().max(MAX);\n";
  const flat = project({ 'package.json': '{}', 'name.ts': limited, 'limits.ts': 'export const MAX = 5;\n' });
  assert.match(json(flat, join(put({ 'name.ts': limited }), 'name.ts'), 'name.ts').notChecked.join('\n'), /Rules that use \.\/limits, which was not loaded/);

  // In a monorepo, Zod may only be installed further down.
  const nested = project({ 'packages/api/user.ts': schema(9) }, 'packages/api');
  assert.deepEqual(brief(json(nested, put({ 'packages/api/user.ts': schema(9) }), '.')), []);
  // What this version does not have still comes from the other one, in the copy as in the project.
  const four = "import { z } from 'zod/v4';\nexport const Name = z.string();\n";
  const later = project({ 'package.json': '{}', 'name.ts': four });
  assert.equal(json(later, join(put({ 'name.ts': four }), 'name.ts'), 'name.ts').compared, 1);

  // A file outside of the two directories needs the same Zod as those inside.
  const split = (most: number): Files => ({ 'src/user.ts': "import { z } from 'zod';\nimport { Theme } from '../lib/theme';\nexport const Settings = z.object({ theme: Theme });\n", 'lib/theme.ts': "import { z } from 'zod';\nexport const Theme = z.string().max(" + most + ');\n' });
  const shared = project({ 'package.json': '{}', ...split(5) });
  assert.deepEqual(brief(json(shared, join(put(split(9)), 'src'), 'src')), ['rejected Settings user.ts:3 theme {"theme":"aaaaaa"}']);
  assert.deepEqual(brief(json(shared, 'src', join(put(split(5)), 'src'))), []);

  // A copy that asks for another version than the project is not the same project any more.
  const asking = (range: string): Files => ({ 'package.json': JSON.stringify({ dependencies: { zod: range } }), 'user.ts': schema(9) });
  const upgraded = (from: string, to: string) => brief(json(project(asking(from)), '.', put(asking(to))));
  assert.deepEqual(upgraded('^3.25.0', '^4.0.0'), ['changed Settings user.ts:2 theme {}']);
  assert.deepEqual(upgraded('^3.25.0', '^3.20.0 || ^4.0.0'), []);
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

test('static schemas of a class with a decorator', () => {
  const users = (...lines: string[]) => "import { z } from 'zod';\nimport { Controller } from '@nestjs/common';\n\n@Controller('users')\nexport class UsersController {\n" + lines.map((line) => '  static readonly ' + line + ';\n').join('') + '}\n';
  const [create, update, invite] = ['create = z.object({ email: z.string() })', 'update = z.object({ name: z.string().max(80) })', 'invite = z.object({ token: z.string() })'] as const;
  const root = installZod(put({ 'a/users.ts': users(create, update), 'b/users.ts': users(create, update.replace('80', '50'), invite), 'c/users.ts': users(invite, update) }));
  assert.deepEqual(brief(json(root, 'a', 'b')), ['rejected UsersController.update users.ts:7 name {"name":"a".repeat(51)}']);
  assert.equal(json(root, 'a', 'b', '--only', 'UsersController').findings.length, 1);
  const { code, out } = run(root, 'a', 'b');
  assert.equal(code, 1);
  assert.doesNotMatch(out, /removed or renamed|__publicField/);
  // One that is gone is not compared with a new one.
  assert.deepEqual(brief(json(root, 'a', 'c')), []);
  assert.match(run(root, 'a', 'c').out, /removed or renamed: UsersController\.create\n/);
});

test('a schema that is used right where it is written', () => {
  for (const zod of ['zod', 'zod/v3']) {
    const source = (user: string, env: string, shape: string) => `import { z } from '${zod}';
export const isUser = (input: unknown) => z.object({ name: z.string()${user} }).safeParse(input).success;
export const env = z.object({ PORT: z.string()${env} }).safeParse(process.env);
export const shape = z.object({ id: z.string()${shape} }).shape;
`;
    const root = installZod(put({ 'old.ts': source('', '', ''), 'new.ts': source(', role: z.string()', ', HOST: z.string()', '.max(5)') }));
    assert.deepEqual(brief(json(root, 'old.ts', 'new.ts')), [
      'rejected env new.ts:3 HOST {"PORT":"a"}',
      'rejected isUser new.ts:2 role {"name":"a"}',
      'rejected shape.id new.ts:4  "aaaaaa"',
    ], zod);
    assert.equal(run(root, 'old.ts', 'new.ts').code, 1);
  }
});

test('a variable that is another name for a schema', () => {
  for (const zod of ['zod', 'zod/v3']) {
    const head = `import { z } from '${zod}';\n`;
    const events = head + 'export const V1 = z.object({ id: z.string() });\nexport const V2 = V1.extend({ at: z.number() });\n';
    const both = (name: string) => ({
      'events.ts': events,
      'variable.ts': events + `export const Event = ${name};\n`,
      'default.ts': events + `export default ${name};\n`,
      'parts.ts': events + `const [one, two] = [{ body: V1 }, { body: V2 }];\nexport const { body } = ${name === 'V1' ? 'one' : 'two'};\n`,
      'cast.ts': events + `export const Event = ${name} as z.ZodType;\n`,
      'imported.ts': head + `import { V1, V2 } from './events';\nexport const id = z.string();\nexport const Event = ${name};\n`,
      'list.ts': events + `export { ${name} as Event };\n`,
    });
    const root = installZod(put({ ...prefixed('a', both('V1')), ...prefixed('b', both('V2')) }));
    assert.deepEqual(brief(json(root, 'a', 'b')), [
      'rejected Event cast.ts:4 at {"id":"a"}',
      'rejected Event imported.ts:4 at {"id":"a"}',
      'rejected Event list.ts:4 at {"id":"a"}',
      'rejected Event variable.ts:4 at {"id":"a"}',
      'rejected body parts.ts:5 at {"id":"a"}',
      'rejected default default.ts:4 at {"id":"a"}',
    ], zod);
    assert.equal(run(root, 'a/variable.ts', 'b/variable.ts').code, 1);
  }
});

test('a schema that becomes another name, one with several names, and other names for something else', () => {
  const root = installZod(put({
    'a/update.ts': "import { z } from 'zod';\nexport const Base = z.object({ id: z.string() });\nexport const Update = Base.extend({ n: z.number() });\n",
    'b/update.ts': "import { z } from 'zod';\nexport const Base = z.object({ id: z.string() });\nexport const Update = Base;\n",
    'a/several.ts': "import { z } from 'zod';\nexport { User as Person };\nconst User = z.string();\nexport const Member = User;\nexport default User;\n",
    'b/several.ts': "import { z } from 'zod';\nexport { User as Person };\nconst User = z.string().max(5);\nexport const Member = User;\nexport default User;\n",
    'a/other.ts': "import { z } from 'zod';\nimport { schema, limit } from 'somewhere';\nconst five = 5;\nexport const id = z.string();\nexport const most = five;\nexport const wide = limit;\nexport default five;\n",
    'b/other.ts': "import { z } from 'zod';\nimport { schema, limit } from 'somewhere';\nconst five = 6;\nexport const id = z.string();\nexport const most = five;\nexport const wide = limit;\nexport default five;\n",
  }));
  const found = json(root, 'a', 'b');
  assert.deepEqual(brief(found), ['changed Update update.ts:3 n {"id":"a","n":1}', 'rejected User several.ts:3  "aaaaaa"']);
  assert.equal(found.compared, 4);
  assert.deepEqual(found.notChecked.filter((note: string) => !/^Zod /.test(note)), []);
});

test('a default export keeps the schema that its variable had, unless it stands in a list', () => {
  const source = (first: string, later: string, list = '') => `import { z } from 'zod';\nlet current: z.ZodType = z.string()${first};\n${list || 'export default current;'}\ncurrent = z.number()${later};\n`;
  const list = 'export { current as default };';
  const root = installZod(put({
    'a/first.ts': source('', ''), 'b/first.ts': source('.max(5)', ''),
    'a/later.ts': source('', ''), 'b/later.ts': source('', '.max(5)'),
    'a/list.ts': source('', '', list), 'b/list.ts': source('.max(5)', '.max(5)', list),
  }));
  assert.deepEqual(brief(json(root, 'a', 'b')), [
    // What stands in the last line is found there as well.
    ...['later.ts:2', 'later.ts:4', 'list.ts:2', 'list.ts:4'].map((place) => 'rejected current ' + place + '  6'),
    'rejected default first.ts:3  "aaaaaa"',
  ]);
});

test('the constants in a rule are still tried if the schema has a second name', () => {
  const source = "import { z } from 'zod';\nimport { closed } from './closed';\nconst isSpecial = (seat: number) => seat === 4711;\nexport const seat = z.number().refine((one) => !closed || !isSpecial(one));\nexport const place = seat;\nexport { seat as chair };\n";
  const root = installZod(put({ 'a/seat.ts': source, 'a/closed.ts': 'export const closed = false;\n', 'b/seat.ts': source, 'b/closed.ts': 'export const closed = true;\n' }));
  assert.deepEqual(brief(json(root, 'a', 'b')), ['rejected seat seat.ts:4  4711']);
});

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

test('a change inside of an undeclared key is an entry of its own next to a schema that keeps or drops these keys now', () => {
  const source = (isNew: boolean) => {
    const [value, trim, color, kept, dropped] = isNew ? ['2', '.trim()', '', '.passthrough()', ''] : ['1', '', ', color: z.string().optional()', '', '.passthrough()'];
    return `import { z } from 'zod';
export const Kept = z.object({ a: z.string() })${kept};
export const Dropped = z.object({ b: z.string() })${dropped};
export const Env = z.object({ PORT: z.string() }).catchall(z.string()${trim});
export const Flags = z.object({ flag: z.string() }).catchall(z.object({ on: z.boolean().default(${!isNew}) }));
export const Points = z.object({ point: z.string() }).catchall(z.object({ x: z.number().default(${value}), y: z.number().default(${value}) }));
export const Labels = z.object({ label: z.string() }).catchall(z.object({ text: z.string()${color} }));
`;
  };
  const root = installZod(put({ 'old.ts': source(false), 'new.ts': source(true) }));
  const entries = run(root, 'old.ts', 'new.ts').out.split('\n\n').slice(1, -1).map((entry) => entry.split('\n').map((line) => line.trim()));
  assert.deepEqual(entries, [
    ['Kept  new.ts:2', '{"a":"a","undeclaredKey":1}', 'undeclared keys are now kept'],
    ['Dropped  new.ts:3', '{"b":"a","undeclaredKey":1}', 'undeclared keys are now dropped'],
    ['Flags  new.ts:5', '{"flag":"a","undeclaredKey":{}}', 'undeclaredKey.on: true is now false'],
    ['Env  new.ts:4', '{"PORT":"a","undeclaredKey":" "}', 'undeclaredKey: " " is now ""'],
    ['Points  new.ts:6', '{"point":"a","undeclaredKey":{}}', 'undeclaredKey.x: 1 is now 2', 'the same for undeclaredKey.y'],
    ['Labels  new.ts:7', '{"label":"a","undeclaredKey":{"text":"a","color":"a"}}', 'undeclaredKey.color: is now dropped'],
  ]);
});

test('two defaults that only differ in the number of spaces are two entries', () => {
  const source = (one: string, two: string) => `import { z } from 'zod';
export const Options = z.object({ indent: z.string().default('${one}') });
export const Other = z.object({ indent: z.string().default('${two}') });
`;
  const root = installZod(put({ 'old.ts': source('  ', ' '), 'new.ts': source('    ', '  ') }));
  const entries = run(root, 'old.ts', 'new.ts').out.split('\n\n').slice(1, -1).map((entry) => entry.split('\n').map((line) => line.trim()));
  assert.deepEqual(entries, [
    ['Options  new.ts:2', '{}', 'indent: "  " is now "    "'],
    ['Other  new.ts:3', '{}', 'indent: " " is now "  "'],
  ]);
  assert.deepEqual(json(root, 'old.ts', 'new.ts').findings.map(({ schema, reason }) => schema + ' ' + reason), ['Options "  " is now "    "', 'Other " " is now "  "']);
});

test('a payload is given once for everything that is wrong with it', () => {
  const source = (fields: string) => "import { z } from 'zod';\nexport const user = z.object({ " + fields + " });\nexport const team = z.object({ lead: user });\n";
  const root = installZod(put({ 'old.ts': source('id: z.string()'), 'new.ts': source('id: z.string(), name: z.string(), age: z.number()') }));
  const entries = run(root, 'old.ts', 'new.ts').out.split('\n\n').slice(1, -1).map((entry) => entry.split('\n').map((line) => line.trim()));
  assert.deepEqual(entries, [
    ['user  new.ts:2', '{"id":"a"}', 'name: Invalid input: expected string, received undefined', 'the same in team', 'age: Invalid input: expected number, received undefined', 'the same in team'],
  ]);
});

test('the text only calls two things the same if they are', () => {
  const source = (zod: string, isNew: boolean) => {
    const [state, on, text] = [isNew ? '' : ", 'late'", isNew ? '' : ", 'daily'", (rule: string) => 'z.string()' + (isNew ? rule : '')];
    const [stuck, weekly] = isNew ? ['', ''] : [", 'stuck'", ", 'weekly'"];
    return `import { z } from '${zod}';
const State = z.enum(['new', 'done'${state}]);
export const Task = z.object({ state: State });
export const Ticket = z.object({ state: z.enum(['new', 'done'${state}${stuck}]), title: z.string() });
export const Todo = z.object({ state: State.optional(), title: z.string(), text: z.string() });
export const Prefs = z.object({ mail: z.enum(['on', 'off'${on}]), post: z.enum(['on', 'off'${on}]), push: z.enum(['on', 'off'${on}${weekly}]) });
export const Post = z.object({ slug: ${text('.refine((s) => s.length >= 3)')} });
export const Page = z.object({ slug: ${text(".refine((s) => s.startsWith('/'))")}, title: z.string() });
export const Link = z.object({ url: ${text(".regex(/^\\/\\w/, 'Invalid link')")} });
export const Anchor = z.object({ url: ${text(".regex(/^#\\w/, 'Invalid link')")}, title: z.string() });
export const Tag = z.object({ tag: ${text('.regex(/^[a-z]{3}$/)')} });
export const Label = z.object({ tag: ${text('.regex(/^[A-Z]{3}$/)')}, title: z.string() });
export const Short = z.object({ code: ${text(".min(3, 'Invalid code')")} });
export const Long = z.object({ code: ${text(".min(9, 'Invalid code')")}, title: z.string() });
export const Names = z.object({ first: ${text('.refine((s) => s.length >= 3)')}, last: ${text('.refine((s) => s.length >= 3)')} });
`;
  };
  for (const zod of ['zod', 'zod/v3']) {
    const root = installZod(put({ 'old.ts': source(zod, false), 'new.ts': source(zod, true) }));
    const { out } = run(root, 'old.ts', 'new.ts');
    const entries = out.split('\n\n').slice(1, -1).map((entry) => entry.split('\n').map((line) => line.trim())).map(([name, , , ...more]) => [name!.split(' ')[0]!, ...more]);
    // Two patterns are different rules. Zod 3 does not say which one it was, and nobody knows what a function does.
    const patterns = zod === 'zod' ? [['Link'], ['Anchor'], ['Tag'], ['Label']] : [['Link', 'also rejected in Anchor'], ['Tag', 'also rejected in Label']];
    assert.deepEqual(entries.sort(), [
      ['State'],
      ['Task', 'the same in Todo'],
      ['Ticket', 'also "stuck"'],
      ['Prefs', 'the same for post'],
      ['Prefs', 'also "weekly"'],
      ['Post', 'also rejected in Page'],
      ['Names', 'also rejected for last'],
      ['Short'],
      ['Long'],
      ...patterns,
    ].sort(), zod);
    // With --json, there is one for each place anyway.
    const found = json(root, 'old.ts', 'new.ts').findings;
    assert.equal(found.length, 17, zod);
    assert.deepEqual(Object.keys(found[0]!), ['kind', 'schema', 'file', 'line', 'path', 'reason', 'values', 'payload', 'code', 'through', 'missing']);
  }
});

test('what little is known of a rule does not get in the way', () => {
  const entries = (root: string) => run(root, 'old.ts', 'new.ts').out.split('\n\n').slice(1, -1).map((entry) => entry.split('\n').slice(2).map((line) => line.trim()));
  for (const zod of ['zod', 'zod/v3']) {
    const ip = (version: number) => (zod === 'zod' ? `z.jwt({ alg: 'HS${version}56' })` : `z.string().ip({ version: 'v${version}' })`);
    const source = (isNew: boolean) => `import { z } from '${zod}';
const text = z.string();
const Json = ${isNew ? 'z.number()' : 'z.any()'};
export const One = z.object({ from: ${isNew ? ip(4) : 'text'} });
export const Other = z.object({ from: ${isNew ? ip(6) : 'text'}, title: text });
export const Run = z.object({ meta: Json.optional(), extra: z.record(text, Json) });
export const Odd = z.object({ list: text${isNew ? ".transform((value, context) => { context.addIssue({ code: 'invalid_union', errors: [{ code: 'custom', path: [], message: 'a' }], message: 'Not a list' }); return z.NEVER; })" : ''} });
`;
    const found = entries(installZod(put({ 'old.ts': source(false), 'new.ts': source(true) })));
    assert.deepEqual(found.filter(([reason]) => /^(?:from|list)/.test(reason!)), [[zod === 'zod' ? 'from: Invalid JWT' : 'from: Invalid ip', 'also rejected in Other'], ['list: Not a list']], zod);
    assert.equal(found.filter(([reason]) => /^(?:meta|extra)/.test(reason!)).length, 1, zod);
  }
  // An error is the same for all schemas, whatever the rest of the payload is.
  const source = (zod: string) => `import { z } from '${zod}';
const top = (text: string, context: any) => { if (context.path.length === 0) context.addIssue({ code: 'custom', message: 'top' }); };
export const one = z.object({ name: z.string().superRefine(top) });
export const other = z.object({ title: z.string().superRefine(top), n: z.string() });
`;
  const errors = entries(installZod(put({ 'old.ts': source('zod/v3'), 'new.ts': source('zod') }))).filter(([reason]) => reason!.startsWith('threw TypeError'));
  assert.deepEqual(errors.map(([, ...more]) => more), [['also rejected in other']]);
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

test('a schema is asked for by its name, and its file does not load', () => {
  const file = (...schemas: string[]) => "import { z } from 'zod';\n" + schemas.map((schema) => 'export const ' + schema + ';\n').join('');
  const [order, limited] = ['Order = z.object({ id: z.string() })', 'Order = z.object({ id: z.string().max(5) }'];
  const lines = file('OrderLine = z.object({ sku: z.string() })');
  const [longer, plain, broken] = [lines.replace(' })', ', note: z.string().optional() })'), file(order), file(limited)];
  const outcome = (root: string, only: string) => {
    const { code, out } = run(root, '--base', 'main', '--only', only);
    return [code, ...(out.match(/(?<=\n {2})\S+ did not load(?: in the old version)?(?=: )/g) ?? [])];
  };

  const [now, before] = ['shop.ts did not load', 'shop.ts did not load in the old version'];
  for (const [older, newer, said] of [[plain, broken, now], [broken, plain, before]] as const) {
    for (const after of [longer, lines]) {
      const root = repository({ 'shop.ts': older, 'lines.ts': lines }, { 'shop.ts': newer, 'lines.ts': after });
      for (const only of ['Order', 'shop.ts#Order']) assert.deepEqual(outcome(root, only), [2, said], only + ' ' + said);
    }
    const root = repository({ 'shop.ts': older, 'lines.ts': lines }, { 'shop.ts': newer, 'lines.ts': longer });
    assert.deepEqual(outcome(root, 'OrderLine'), [0]);
    const three = (source: string) => source.replace("'zod'", "'zod/v3'");
    const old = repository({ 'shop.ts': three(older), 'lines.ts': three(lines) }, { 'shop.ts': three(newer), 'lines.ts': three(longer) });
    assert.deepEqual([outcome(old, 'Order'), outcome(old, 'OrderLine')], [[2, said], [0]], 'Zod 3, ' + said);
  }

  // The file has another name now. Both names count.
  const moved = repository({ 'old/shop.ts': plain + '(;\n', 'old/lines.ts': lines }, { 'old/shop.ts': null, 'old/lines.ts': null, 'new/shop.ts': plain, 'new/lines.ts': longer });
  for (const only of ['Order', 'old/shop.ts#Order', 'new/shop.ts#Order']) assert.deepEqual(outcome(moved, only), [2, 'old/' + before], only);

  // Another name for the same schema, one in an object, and one from a package that is not loaded.
  const several = file(order, 'Same = Order', 'routes = { post: z.string() }', 'Kit = base.extend({ id: z.string() })').replace('\n', "\nimport { base } from 'order-kit';\n");
  const all = repository({ 'shop.ts': several, 'lines.ts': lines }, { 'shop.ts': several + '(;\n', 'lines.ts': longer });
  for (const only of ['#Same', 'routes.post', 'Kit']) assert.deepEqual(outcome(all, only), [2, now], only);

  // It has moved to a file that does load, and is compared there.
  const away = repository({ 'shop.ts': file(order, 'Shop = z.string()'), 'order.ts': file('Other = z.string()') }, { 'shop.ts': file('Shop = z.string('), 'order.ts': file('Other = z.string()', order) });
  assert.deepEqual([outcome(away, 'Order'), outcome(away, 'Shop')], [[0], [2, now]]);
});

test('a schema is asked for by its name, and its file ends the process in one version, or does not load in either', () => {
  const file = (...schemas: string[]) => "import { z } from 'zod';\n" + schemas.map((schema) => 'export const ' + schema + ';\n').join('');
  const lines = file('OrderLine = z.object({ sku: z.string() })');
  const longer = lines.replace(' })', ', note: z.string().optional() })');
  const outcome = (root: string, ...only: string[]) => {
    const { code, out } = run(root, '--base', 'main', ...only.flatMap((one) => ['--only', one]));
    return [code, ...(out.match(/(?<=\n {2})\S+ did not load(?: in the old version)?(?=: )/g) ?? [])];
  };
  const between = (older: string, newer: string) => repository({ 'shop.ts': older, 'lines.ts': lines }, { 'shop.ts': newer, 'lines.ts': longer });
  const shop = file('Order = z.object({ id: z.string() })', 'routes = { post: z.string() }');
  const [ends, broken] = [shop + '(process as any).reallyExit(3);\n', shop + '(;\n'];
  const [now, before] = ['shop.ts did not load', 'shop.ts did not load in the old version'];

  // One that ends the process is left out of both versions, so nobody knows the names in it. What counts is whether its text
  // mentions the one that was asked for.
  for (const [older, newer] of [[shop, ends], [ends, shop]] as const) {
    const root = between(older, newer);
    assert.deepEqual(['Order', 'routes.post', 'OrderLine', 'lines.ts'].map((only) => outcome(root, only)), [[2, now], [2, now], [0], [0]]);
  }

  const root = between(broken, broken + '// changed\n');
  for (const only of ['Order', 'shop.ts#Order', 'routes.post']) assert.deepEqual(outcome(root, only, 'OrderLine'), [2, now], only);
  for (const only of ['OrderLine', 'lines.ts', 'lines.ts#Order']) assert.deepEqual(outcome(root, only), [0], only);
  assert.deepEqual(outcome(between(broken, ends), 'Order'), [2, now]);
  // It is enough if one of the versions does, and the file can have another name now.
  const other = broken.replace('Order', 'Purchase');
  assert.deepEqual([outcome(between(broken, other), 'Order'), outcome(between(other, broken), 'Order')], [[2, now], [2, now]]);
  const moved = repository({ 'old/shop.ts': broken, 'old/lines.ts': lines }, { 'old/shop.ts': null, 'old/lines.ts': null, 'new/shop.ts': broken, 'new/lines.ts': longer });
  assert.deepEqual(['Order', 'old/shop.ts#Order', 'OrderLine'].map((only) => outcome(moved, only)), [[2, 'new/' + now, 'old/' + before], [2, 'new/' + now, 'old/' + before], [0]]);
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

test('the exit code when a statement that a schema needs fails in one of the versions only', () => {
  const user = "import { z } from 'zod';\nimport { words } from './words.ts';\nexport const Name = z.string().refine((name) => !words.includes(name));\nexport const Age = z.number();\n";
  const [plain, reads] = ["export const words = ['root'];\n", "import { readFileSync } from 'node:fs';\nexport const words = JSON.parse(readFileSync('words.json', 'utf8'));\n"];
  const between = (older: Files, newer: Files) => repository({ 'user.ts': user, 'words.ts': plain, ...older }, newer);
  const codeOf = (older: Files, newer: Files) => run(between(older, newer), '--base', 'main').code;

  const root = between({}, { 'words.ts': reads });
  const { code, out } = run(root, '--base', 'main');
  assert.equal(code, 2, out);
  assert.match(out, /^No difference found in 2 schemas .*\nSomething that changed could not be checked, so this ends with exit code 2\.\n/m);
  assert.match(out, /\n {2}Rules that use words\.ts, where something failed \(it needs to read .*words\.json\): Name\n/);
  assert.equal(run(root, '--base', 'main', '--only', 'Age').code, 0);
  assert.equal(run(root, '--base', 'main', '--ignore', 'Name').code, 0);
  assert.equal(codeOf({ 'words.ts': reads }, { 'words.ts': plain }), 2);
  // Another statement in there has always failed.
  const env = "if (!process.env.HOME_PAGE) throw new Error('no page');\nexport const page = new URL(process.env.HOME_PAGE!);\n";
  assert.equal(codeOf({ 'words.ts': plain + env }, { 'words.ts': reads + env }), 2);

  // If it fails in both, nothing is worse than before, also if it is not the same rule or the file has another name.
  const more = 'export const more = 1;\n';
  assert.equal(codeOf({ 'words.ts': reads }, { 'words.ts': reads + more }), 0);
  assert.equal(codeOf({ 'words.ts': reads }, { 'user.ts': user.replace('z.number()', 'z.number().refine((age) => !words.includes(age))') }), 0);
  assert.equal(codeOf({ 'words.ts': reads }, { 'words.ts': null, 'list.ts': reads, 'user.ts': user.replace('words.ts', 'list.ts') }), 0);
  // Two files with the same name in them make esbuild call one of them words2.
  const both = "import { words as others } from './others.ts';\n" + user.replace('z.number()', 'z.number().refine((age) => !others.includes(age))');
  assert.equal(codeOf({ 'words.ts': reads }, { 'others.ts': plain, 'user.ts': both }), 0);
  // It has moved to a file that was there before, or the old version had no use for it yet.
  const moved = { 'user.ts': user.replace('words.ts', 'others.ts'), 'others.ts': reads + more };
  assert.equal(codeOf({ 'words.ts': reads, 'others.ts': more }, { ...moved, 'words.ts': more }), 0);
  assert.equal(codeOf({ 'user.ts': user.replace(/import.*words.*\n/, '').replace(/\.refine.*(?=;)/, ''), 'words.ts': reads }, { 'user.ts': user }), 0);
  // Nor does it matter what else fails in there, or for the same reason elsewhere, if no schema needs that.
  assert.equal(codeOf({}, { 'words.ts': plain + reads.replace('words =', 'other =') }), 0);
  const url = (name: string) => 'export const ' + name + ' = new URL(process.env.' + name.toUpperCase() + '!).host;\n';
  assert.equal(codeOf({ 'words.ts': url('words') }, { 'words.ts': url('words') + url('page') }), 0);
  assert.equal(codeOf({ 'words.ts': plain + url('page') }, { 'words.ts': url('words') }), 2);
  const two = (names: string) => reads.replace('words =', '{ ' + names + ' } =');
  assert.equal(codeOf({ 'words.ts': two('words, page') }, { 'words.ts': two('words') }), 0);
  assert.equal(codeOf({ 'words.ts': plain + two('page') }, { 'words.ts': two('page, words') }), 2);
  // Another variable that had its value in the same way before is not the same one.
  assert.equal(codeOf({ 'words.ts': plain + reads.replace('words =', 'page =') }, { 'words.ts': reads }), 2);
  assert.equal(codeOf({ 'words.ts': plain + two('page') }, { 'words.ts': two('words') }), 2);
  const [checks, loads] = ['words.includes(name)', "createRequire(import.meta.url)('./words.json').check;\n"];
  const [declares, fails] = ["import { createRequire } from 'node:module';\nexport function words(name: string) { return name === 'root'; }\n", "import { createRequire } from 'node:module';\n"];
  assert.equal(codeOf({ 'user.ts': user.replace(checks, 'words(name)'), 'words.ts': declares + 'export const page = ' + loads }, { 'words.ts': fails + 'export const words = ' + loads }), 2);
  const list = user.replace('words }', 'list }').replace('!words', '!list');
  assert.equal(codeOf({ 'user.ts': user.replace(/import.*words.*\n/, '').replace('words.', "['root']."), 'words.ts': two('page') }, { 'user.ts': list, 'words.ts': two('list') }), 2);
  assert.equal(codeOf({ 'words.ts': two('words') }, { 'user.ts': list, 'words.ts': two('words: list') }), 0);
  // More than one of them can be in the same place, and only the last one is new.
  const [first, joins] = [reads.replace('words =', 'page ='), "import { z } from 'zod';\nimport { page, words } from './words.ts';\nconst all = JSON.stringify([page, words]);\nexport const Name = "];
  for (const rule of ['z.object({ a: z.literal(all), b: z.string() })', 'z.string().regex(new RegExp(all))', 'z.string().refine((name) => !all.includes(name))', 'z.string().refine((name) => ![page, words].includes(name))', 'z.string().refine((name) => !new Set([page, words]).has(name))']) {
    const both = { 'user.ts': joins + rule + ';\n', 'words.ts': first + plain };
    assert.deepEqual([codeOf(both, { 'words.ts': first + reads.replace(/import.*\n/, '') }), codeOf({ ...both, 'words.ts': first }, { 'words.ts': first + 'export const more = 1;\n' })], [2, 0], rule);
  }
  // The label goes through a text and a pattern as well.
  const pattern = user.replace('!words.includes(name)', 'new RegExp(words.join()).test(name)').replace('./words.ts', './src/words.ts');
  // Here Zod gets the pattern itself, and in the source of that a slash is escaped.
  const given = pattern.replace(/refine.*(?=;)/, () => "regex(new RegExp('^' + words.join('|') + '$'))");
  const escaped = given.replace("join('|')", () => "join('|').replace(/[.]/g, '\\\\$&')");
  const written = pattern.replace(/z\.string\(\).*(?=;)/, 'z.object({ a: z.literal(JSON.stringify(words)), b: z.string() })');
  for (const source of [pattern, given, escaped, written]) {
    const result = run(between({ 'user.ts': source, 'src/words.ts': plain }, { 'src/words.ts': reads }), '--base', 'main');
    assert.deepEqual([result.code, /\n {2}Rules that use src\/words\.ts, where something failed \(it needs to read .*words\.json\): Name\n/.test(result.out)], [2, true], source + result.out);
  }
});

test('the exit code when a value that is worked out while a module loads needs several variables, and one more of them fails', () => {
  const file = (name: string) => "import { readFileSync } from 'node:fs';\nexport const " + name + " = JSON.parse(readFileSync('words.json', 'utf8'));\n";
  const plain = (name: string) => 'export const ' + name + " = 'root';\n";
  const imports = "import { z } from 'zod';\nimport { page } from './page.ts';\nimport { words } from './words.ts';\n";
  const rule = '\nexport const Name = z.string().refine((name) => !blocked && name);\n';
  const outcome = (user: string, older: Files, newer: Files) => run(repository({ 'user.ts': user, 'page.ts': file('page'), ...older }, newer), '--base', 'main');
  const one = { 'words.ts': plain('words') };
  const both = { 'words.ts': file('words') };

  const user = imports + "const blocked = [page, words].includes('root');" + rule;
  const { code, out } = outcome(user, one, both);
  assert.equal(code, 2, out);
  assert.match(out, /\n {2}Rules that use page\.ts, where something failed \(.*\): Name\n {2}Rules that use words\.ts, where something failed \(.*\): Name\n/);
  // Both can be in one file as well.
  const together = user.replace(/import \{ page.*\n/, '').replace('{ words }', '{ page, words }');
  const twice = file('page') + file('words').replace(/import.*\n/, '');
  assert.equal(outcome(together, { 'words.ts': file('page') + plain('words') }, { 'words.ts': twice }).code, 2);
  // Nothing is worse if both have always failed, or if the value does not need what fails now.
  assert.equal(outcome(together, { 'words.ts': twice }, { 'words.ts': twice + 'export const more = 1;\n' }).code, 0);
  assert.equal(outcome(user.replace('words]', "'words']").replace(rule, "\nexport const other = words === 'root';" + rule), one, both).code, 0);

  // There are other ways to need two of them.
  for (const [values, uses = '!blocked'] of [
    ["let blocked = false;\nfunction find() { if (page === 'x' || words === 'root') blocked = true; }\nfind();"],
    ["const blocked = page === 'x' ? ['a'] : [];\nif (words === 'root') blocked.push('b');", '!blocked.includes(name)'],
    ["const blocked = await (async () => { const isPage = page === 'x'; return words === 'root' || isPage; })();"],
    // This one fails itself, and does so in both versions.
    ["const blocked = JSON.parse([page, words].includes('x') ? 'true' : 'no');"],
  ]) {
    assert.equal(outcome(imports + values + rule.replace('!blocked', uses!), one, both).code, 2, values);
  }
  // Another field may have asked for one, but that is not why this fails.
  const field = "const both = { a: words === 'x', b: new URL(process.env.PAGE!).host };\nconst blocked = both.b;";
  assert.equal(outcome(imports + field + rule, one, both).code, 0);
  // A text with one of them in it is still that text if another one decides about it, so nothing else is lost.
  const text = (older: boolean, rest: string) => imports + "const text = words === 'a' ? `^${page}/a` : `^${page}/b`;\nexport const Name = " + rest.replace('MOST', older ? '5' : '3') + ';\n';
  for (const rest of [
    'z.object({ url: z.string().regex(new RegExp(text)), id: z.string().max(MOST) })',
    'z.string().refine((name) => { if (name.length > MOST) throw new Error(text); return true; })',
  ]) {
    const { code, out } = outcome(text(true, rest), both, { 'user.ts': text(false, rest) });
    assert.equal(code, 1, rest + out);
  }
  const blocks = text(true, 'z.string().refine((name) => name !== text)');
  assert.equal(outcome(blocks, one, both).code, 2);
  // The same goes for packages.
  const kits = "import { z } from 'zod';\nimport page from 'page';\nimport words from 'words';\nconst blocked = [page, words].includes('root');" + rule;
  const packages = outcome(kits, {}, { 'user.ts': kits + 'export const more = 1;\n' });
  assert.match(packages.out, /\n {2}Rules that use page, which is not installed: Name\n {2}Rules that use words, which is not installed: Name\n/);
});

test('a commit without any code', () => {
  const root = repository({ 'README.md': '# app\n' }, {});
  git(root, 'rm', '-q', 'package.json');
  git(root, 'commit', '-qm', 'no code');
  git(root, 'branch', '-f', 'main');
  put({ 'user.ts': "import { z } from 'zod';\nexport const User = z.object({ name: z.string() });\n" }, root);
  const { code, out, err } = run(root, '--base', 'main');
  assert.deepEqual([code, err], [0, '']);
  assert.match(out, /^No schema to compare in the 1 module that changed\.$/m);
  const { findings, compared, notChecked } = json(root, '--base', 'main');
  assert.deepEqual([findings, compared, notChecked], [[], 0, []]);

  // The other way round, and with a commit that has no files at all.
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'two');
  git(root, 'tag', 'v1');
  for (const tag of ['v2', 'v3']) {
    git(root, 'rm', '-q', tag === 'v2' ? 'user.ts' : '*');
    git(root, 'commit', '-qm', tag);
    git(root, 'tag', tag);
    const { code, out, err } = run(root, 'v1..' + tag);
    assert.deepEqual([code, err], [0, ''], tag);
    assert.match(out, /Schemas that were removed: User\n$/, tag);
  }
  assert.equal(run(root, 'v3..v1').code, 0);
});

test('names and messages of the project do not get to control the terminal', () => {
  const source = (rule: string) => "import { z } from 'zod';\nexport const routes = { '\\x1b[31mred': z.string()" + rule + ' };\n';
  const root = installZod(put({ 'old.ts': source(''), 'new.ts': source(".max(1, '::error::made up')") }));
  assert.ok(run(root, 'old.ts', 'new.ts').out.includes('  routes.\\' + 'u001b[31mred  new.ts:2\n    "aa"\n    \\x3a:error::made up\n'));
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

test('a limit in a file that is imported, among many other values that changed', () => {
  const list = (length: number, item: (index: number) => unknown) => JSON.stringify(Array.from({ length }, (_, index) => item(index)));
  const prices = (length: number, isNew: boolean) => 'export const PRICES = ' + list(length, (index) => (index + 1) * 100 + (isNew ? 50 : 0)) + ';\n\n';
  const limit = (isNew: boolean) => 'const MAX_LENGTH = ' + (isNew ? 60 : 80) + ';\nexport const isShort = (text: string) => text.length <= MAX_LENGTH;\n';
  const title = (before = '', after = '', zod = 'zod') => before + "import { z } from '" + zod + "';\nimport { isShort } from './settings';\n" + after + "export const Title = z.string().refine(isShort, 'Too long');\n";
  const patterns = 'export const PATTERNS = [/^[a-z0-9]+(?:-[a-z0-9]+)*$/, /^#(?:[0-9a-f]{3}){1,2}$/i, /^\\+?[1-9]\\d{1,14}$/, /^v\\d+\\.\\d+\\.\\d+(-[\\w.]+)?$/];\n';
  const forms: Record<string, (isNew: boolean) => Files> = {
    'zod-4': (isNew) => ({ 'title.ts': title(), 'settings.ts': prices(17, isNew) + limit(isNew) }),
    'zod-3': (isNew) => ({ 'title.ts': title('', '', 'zod/v3'), 'settings.ts': prices(17, isNew) + limit(isNew) }),
    'more-prices': (isNew) => ({ 'title.ts': title(), 'settings.ts': prices(40, isNew) + limit(isNew) }),
    'more-prices-zod-3': (isNew) => ({ 'title.ts': title('', '', 'zod/v3'), 'settings.ts': prices(40, isNew) + limit(isNew) }),
    'same-file': (isNew) => ({ 'title.ts': title('', prices(17, isNew)), 'settings.ts': limit(isNew) }),
    'other-file': (isNew) => ({ 'title.ts': title("import './prices';\n"), 'prices.ts': prices(17, isNew), 'settings.ts': limit(isNew) }),
    texts: (isNew) => ({ 'title.ts': title(isNew ? "import './texts';\n" : ''), 'settings.ts': limit(isNew), ...(isNew && { 'texts.ts': 'export const TEXTS = ' + list(110, (index) => 'text ' + index) + ';\n' }) }),
    patterns: (isNew) => ({ 'title.ts': title('', isNew ? patterns : ''), 'settings.ts': limit(isNew) }),
    tags: (isNew) => ({
      'title.ts': "import { z } from 'zod';\nimport './prices';\nimport { TAGS } from './tags';\nexport const Title = z.string().refine((tag) => TAGS.includes(tag));\n",
      'tags.ts': 'export const TAGS = ' + JSON.stringify(Array.from({ length: 60 }, (_, index) => 'tag' + (index + 1)).filter((tag) => !isNew || tag !== 'tag55')) + ';\n',
      'prices.ts': prices(17, isNew),
    }),
  };
  const all = (isNew: boolean): Files => Object.assign({}, ...Object.entries(forms).map(([name, files]) => prefixed(name, files(isNew))));
  const { findings, notChecked } = json(repository(all(false), all(true)), '--base', 'main');
  assert.deepEqual(Object.fromEntries(findings.map(({ file, code }) => [file.split('/')[0], code])), { ...Object.fromEntries(Object.keys(forms).map((name) => [name, '"a".repeat(61)'])), tags: '"tag55"' });
  // Of 82 numbers, those next to them are not all tried.
  assert.deepEqual(notChecked, ['Schemas with a rule that may compare with a value that was not tried, as there are too many: Title, Title']);
});

test('it says so if more values changed than can be tried', () => {
  const settings = (from: number) => 'export const PRICES = [' + Array.from({ length: 2_000 }, (_, index) => from + index) + '];\nconst MAX_LENGTH = ' + from + ';\nexport const isShort = (text: string) => text.length <= MAX_LENGTH;\n';
  const schemas = "import { z } from 'zod';\nimport { isShort } from './settings';\nexport const Title = z.string().refine(isShort);\nexport const Post = z.object({ title: Title });\nexport const Name = z.string().max(9);\nexport const Trimmed = z.object({ name: z.string().trim().max(9) });\n";
  const rest = (settings: string, schemas: string): Files => ({ 'settings.ts': settings, 'schemas.ts': schemas });
  const root = repository(rest(settings(10_000), schemas), rest(settings(20_000), schemas.replaceAll('max(9)', 'max(8)')));
  // A schema without rules of its own has no use for them.
  assert.deepEqual(json(root, '--base', 'main').notChecked, ['Schemas with a rule that may compare with a value that was not tried, as there are too many: Title, Post']);

  // Of a list in a rule, the first items are tried. The lines that changed do not help if they are not code.
  const names = (last: string, length = 60, ...first: string[]) => JSON.stringify([...first, ...Array.from({ length }, (_, index) => 'name' + index), last]);
  const rule = (name: string) => "import { z } from 'zod';\nimport NAMES from './" + name + ".json';\nimport './limit';\nexport const " + name + ' = z.string().refine((text) => !NAMES.includes(text));\n';
  // What was among the first items in one version, and is behind them now, has been tried.
  const lists = (last: string, limit: number): Files => ({ 'moved.ts': rule('moved'), 'moved.json': limit === 1 ? names('root') : names('root', 60, 'admin'), 'longer.ts': rule('longer'), 'longer.json': limit === 1 ? names('root', 49) : names('root', 49, 'admin'), 'changed.ts': rule('changed'), 'changed.json': names(last), 'same.ts': rule('same'), 'same.json': names('root'), 'limit.ts': 'export const LIMIT = ' + limit + ';\n' });
  assert.deepEqual(json(repository(lists('admin', 1), lists('owner', 2)), '--base', 'main').notChecked, ['Schemas with a rule that may compare with a value that was not tried, as there are too many: changed']);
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

test('other changes behind a finding that is ignored', () => {
  // The fields before and after, and the path that is ignored. What the new version always rejects is Job, or the place at the end.
  const team = 'team: z.string(), ';
  const [three, five] = ['retries: z.number().default(3)', 'retries: z.number().default(5)'];
  const job = (fields: string) => 'z.object({ ' + fields + ' })';
  const event = (fields: string) => "z.discriminatedUnion('type', [z.object({ type: z.literal('a'), " + fields + " }), z.object({ type: z.literal('b') })])";
  const hiding: Record<string, [older: string, newer: string, ignored: string, place?: string]> = {
    Default: [job('to: z.string(), ' + three), job('to: z.string(), ' + team + five), 'team'],
    Dropped: [job('to: z.string(), note: z.string().optional()'), job('to: z.string(), ' + team), 'team'],
    Refined: [job('to: z.string()'), job('to: z.string(), ' + team) + ".refine((job) => job.to !== 'a')", 'team'],
    Turned: [job('to: z.string()'), job('to: z.string(), ' + team) + '.transform(({ to }) => to)', 'team'],
    Trimmed: [job('to: z.string()'), job(team + 'to: z.string().trim()'), 'team'],
    Typed: [job('id: z.number(), ' + three), job('id: z.string(), ' + five), 'id'],
    Limited: [job('to: z.string().max(10), ' + three), job(team + 'to: z.string().max(5), ' + five), 'team'],
    Ruled: [job('job: ' + job('to: z.string(), ' + three)), job('job: ' + job('to: z.string(), team: z.string().optional(), ' + five) + '.refine((job) => job.team)'), 'job', 'job'],
    Sided: [job('job: z.intersection(' + job(three) + ', z.object({}))'), job('job: z.intersection(' + job(five) + ', ' + job('team: z.string().optional()') + '.refine((job) => job.team))'), 'job', 'job'],
    List: [job('jobs: z.array(' + job(three) + ')'), job('jobs: z.array(' + job(team + five) + ')'), 'jobs[].team', 'jobs[]'],
    Optional: [job('job: ' + job(three) + '.optional()'), job('job: ' + job(team + five) + '.optional()'), 'job.team', 'job'],
    Union: [event(three), event(team + five), 'team'],
    Pair: [job('pair: z.tuple([z.object({}), ' + job('team: z.number().default(3)') + '])'), job('pair: z.tuple([' + job('team: z.string()') + ', ' + job('team: z.number().default(5)') + '])'), 'pair[0].team'],
    Unnamed: [job("'': z.number().default(3)") + '.catchall(z.number())', job("'': z.number().default(5), " + team) + '.catchall(z.number())', 'team'],
    Chosen: ['z.union([' + job('n: z.number()') + '.transform(({ n }) => n + 1), z.string()])', 'z.union([' + job('n: z.number(), ' + team) + '.transform(({ n }) => n + 2), z.string()])', 'team'],
    Awaited: [job(three), job('team: z.string().optional(), ' + five) + ".refine(async (job) => !!job.team, { path: ['team'] })", 'team'],
    // Base has the same object without the rule, and is compared before this one.
    Guarded: [job(three), job('team: z.string().optional(), ' + five) + ".refine((job) => job.team, { path: ['team'] })", 'team'],
  };
  const open: typeof hiding = {
    Base: [job(three), job('team: z.string().optional(), ' + five), 'retries'],
    Alone: [job('to: z.string().trim(), ' + three), job('to: z.string().trim(), ' + team + three), 'team'],
    Inside: [job('job: ' + job('to: z.string()')), job('job: ' + job('to: z.string(), ' + team)), 'job.team'],
    Nested: ["z.object({ to: z.string(), get jobs() { return z.array(Nested).optional(); } })", 'z.object({ to: z.string(), ' + team + "get jobs() { return z.array(Nested).optional(); } })", 'team'],
    // The same change in another field is a finding of its own there.
    Shared: [job('one: Part, two: Part.optional()'), job('one: Part, two: Part.optional()'), 'one.team'],
    Asked: [job('to: z.string(), ' + three), job('to: z.string(), ' + five) + ".refine(async (job) => job.to === 'x', { path: ['to'] })", 'to'],
    Shorter: [job('to: z.string().max(10), ' + three), job('to: z.string().max(5), ' + five), 'to'],
    Choice: [job("to: z.enum(['a', 'b']), " + three), job("to: z.enum(['b']), " + five), 'to'],
    Null: [job('to: z.string().nullable(), ' + three), job('to: z.string(), ' + five), 'to'],
    Beside: [job('job: ' + job('to: z.string()') + '.optional(), ' + three), job('job: ' + job('to: z.string(), ' + team) + '.optional(), ' + five), 'job.team'],
    Both: [job(three), job(team + 'owner: z.string(), ' + five), 'team'],
  };
  const all = { ...open, ...hiding };
  const schemas = (version: string, side: 0 | 1) => 'import { z } from ' + JSON.stringify(version) + ';\nconst Part = ' + job(side ? 'team: z.string()' : 'team: z.number()') + ';\n' + Object.entries(all).map(([name, one]) => 'export const ' + name + ' = ' + one[side] + ';\n').join('');
  const files = (side: 0 | 1): Files => ({ 'four.ts': schemas('zod', side), 'three.ts': schemas('zod/v3', side) });
  const root = repository(files(0), files(1));
  const left = (...entries: string[]) => json(root, '--base', 'main', ...entries.flatMap((entry) => ['--ignore', entry]));
  const START = 'Other changes in an object that the new version always rejects because of what is ignored: ';
  const plain = left();
  assert.deepEqual(plain.notChecked, []);
  const fields = Object.entries(all).map(([name, [, , path]]) => name + ':' + path);
  const names = Object.keys(hiding);
  // A list shows five of them.
  for (const some of [names.slice(0, 5), names.slice(5, 10), names.slice(10, 15), names.slice(15)]) {
    const [entries, places] = [some.map((name) => name + ':' + all[name]![2]), some.map((name) => name + (all[name]![3] ? ':' + all[name]![3] : ''))];
    for (const file of ['four.ts', 'three.ts']) assert.deepEqual(left(...entries.map((entry) => file + '#' + entry)).notChecked, [START + places.join(', ')]);
  }
  const rest = left(...Object.keys(open).map((name) => name + ':' + all[name]![2]));
  assert.deepEqual([rest.notChecked, rest.findings.length + rest.ignored], [[], plain.findings.length]);
  assert.deepEqual(left('Both:team', 'Both:owner').notChecked, [START + 'Both, Both']);
  // Whoever ignores a whole file or a whole schema does not want to know.
  assert.deepEqual(left('four.ts', ...Object.keys(all).map((name) => 'three.ts#' + name), ...fields).notChecked, []);
  const { code, out } = run(root, '--base', 'main', '--only', 'four.ts#Default', '--ignore', 'four.ts#Default:team');
  assert.equal(code, 0);
  assert.match(out, /\nNo other difference found in 1 schema .*\n1 finding ignored\.\n[^]*\nNot checked\n  Other changes in an object that .* is ignored: Default\n$/);
});

test('nothing that has changed, and names that nothing has', () => {
  const schema = "import { z } from 'zod';\nexport const a = z.string();\n";
  const root = repository({ 'a.ts': schema, 'b.ts': schema, 'c.ts': 'export const c = 1;\n' }, { 'c.ts': 'export const c = 2;\n' });
  assert.match(run(root, '--base', 'main').out, /\nNone of the 2 modules with schemas changed, and neither did anything that they import\.\n$/);
  put({ 'old.ts': schema, 'new.ts': schema }, root);
  const { code, out } = run(root, 'old.ts', 'new.ts', '--only', 'user');
  assert.deepEqual([code, out], [2, 'old.ts and new.ts\nNo schema has "user" in its name or path.\nNothing was compared, so this ends with exit code 2.\n']);
});

test('an import that leads somewhere else because of a tsconfig.json or a package.json', () => {
  const schema = (from: string) => "import { z } from 'zod';\nimport { most } from '" + from + "';\nexport const Name = z.string().max(most);\n";
  const sources: Files = {
    'app/src/name.ts': schema('#limits'),
    // Between the schema and the import there can be another module.
    'app/src/far.ts': schema('./near'),
    'app/src/near.ts': "export { most } from '#limits';\n",
    'app/src/based.ts': schema('limits/most'),
    'app/src/plain.ts': schema('./wide'),
    'app/src/wide.ts': 'export const most = 9;\n',
    'app/src/narrow.ts': 'export const most = 5;\n',
    'app/wide/limits/most.ts': 'export const most = 9;\n',
    'app/narrow/limits/most.ts': 'export const most = 5;\n',
  };
  const config = (compilerOptions: object, more = {}) => JSON.stringify({ ...more, compilerOptions });
  const paths = (name: string, more = {}) => config({ strict: true, paths: { '#limits': ['./src/' + name + '.ts'], ...more } });
  const manifest = (name: string, more = {}) => JSON.stringify({ name: 'app', type: 'module', imports: { '#limits': './src/' + name + '.ts' }, ...more });
  /** What is in packages is linked, as an installation does it, and so is what pnpm has installed. */
  const start = (older: Files, newer: Files) => {
    const root = repository({ ...sources, ...older }, newer);
    mkdirSync(join(root, 'node_modules/@acme'));
    for (const name of new Set(Object.keys(older).flatMap((file) => /^packages\/([^/]+)/.exec(file)?.[1] ?? []))) symlinkSync(join(realpathSync.native(root), 'packages', name), join(root, 'node_modules/@acme', name), 'junction');
    if (existsSync(join(root, 'node_modules/.pnpm'))) symlinkSync(join(realpathSync.native(root), 'node_modules/.pnpm/corp@1.0.0/node_modules/corp'), join(root, 'node_modules/corp'), 'junction');
    return root;
  };
  const outcome = (older: Files, newer: Files) => {
    const { findings } = json(start(older, newer), '--base', 'main');
    return findings.map(({ file, code, through }) => [file, code, ...through].join(' ')).sort();
  };
  const both = (...through: string[]) => ['app/src/far.ts', 'app/src/name.ts'].map((file) => [file, '"aaaaaa"', ...through].join(' '));

  assert.deepEqual(outcome({ 'app/tsconfig.json': paths('wide') }, { 'app/tsconfig.json': paths('narrow') }), both('app/tsconfig.json'));
  assert.deepEqual(outcome({ 'app/package.json': manifest('wide') }, { 'app/package.json': manifest('narrow') }), both('app/package.json'));
  // Only the file that has something to do with it is named.
  assert.deepEqual(outcome({ 'app/package.json': '{"version":"1.0.0"}', 'app/tsconfig.json': paths('wide') }, { 'app/package.json': '{"version":"1.0.1"}', 'app/tsconfig.json': paths('narrow') }), both('app/tsconfig.json'));
  const based = (name: string) => config({ baseUrl: './' + name });
  assert.deepEqual(outcome({ 'app/tsconfig.json': based('wide') }, { 'app/tsconfig.json': based('narrow') }), ['app/src/based.ts "aaaaaa" app/tsconfig.json']);
  // Another file has the paths: one that this extends, or that it refers to, as Vite has it.
  const extending = config({}, { extends: ['./other', './config/base'] });
  assert.deepEqual(outcome({ 'app/tsconfig.json': extending, 'app/config/base.json': config({ baseUrl: '..', paths: { '#limits': ['src/wide'] } }) }, { 'app/config/base.json': config({ baseUrl: '..', paths: { '#limits': ['src/narrow'] } }) }), both('app/config/base.json'));
  assert.deepEqual(outcome({ 'app/tsconfig.json': '{"references":[{"path":"./tsconfig.app.json"}]}', 'app/tsconfig.app.json': paths('wide') }, { 'app/tsconfig.app.json': paths('narrow') }), both('app/tsconfig.app.json'));
  // The paths are meant from the directory that another file names, or from that of the file that extends the others.
  const near: Files = { 'app/one/limits.ts': 'export const most = 9;\n', 'app/two/limits.ts': 'export const most = 5;\n', 'app/base.json': config({ paths: { '#limits': ['./limits.ts'] } }) };
  const moving = (name: string) => config({ baseUrl: './' + name }, { extends: './base.json' });
  assert.deepEqual(outcome({ ...near, 'app/tsconfig.json': moving('one') }, { 'app/tsconfig.json': moving('two') }), both('app/tsconfig.json'));
  const shared: Files = { 'tsconfig.json': config({ paths: { '#limits': ['${configDir}/limits.ts'] } }), 'limits.ts': 'export const most = 9;\n', 'app/limits.ts': 'export const most = 5;\n' };
  assert.deepEqual(outcome(shared, { 'app/tsconfig.json': '{"extends":"../tsconfig.json"}' }), both('app/tsconfig.json'));
  // Without paths of its own, a later one leaves none.
  const none = (more: object) => ({ 'app/package.json': manifest('narrow'), 'app/a.json': paths('wide'), 'app/b.json': config(more), 'app/tsconfig.json': '{"extends":["./a.json","./b.json"]}' });
  assert.deepEqual(outcome(none({}), { 'app/b.json': config({ paths: {} }) }), both('app/b.json'));
  assert.deepEqual(outcome({ 'app/tsconfig.json': '{"extends":"./base.jsonc"}', 'app/base.jsonc': paths('wide') }, { 'app/base.jsonc': paths('narrow') }), both('app/base.jsonc'));
  // So can a package of the workspace, by any of the ways in which it says where the file is.
  const limits = (name: string) => config({ paths: { '#limits': ['${configDir}/src/' + name + '.ts'] } });
  const sharing = (path: string, more = {}): Files => ({ 'app/tsconfig.json': JSON.stringify({ extends: path }), 'packages/t/package.json': JSON.stringify({ name: '@acme/t', ...more }) });
  for (const [path, file, more] of [
    ['@acme/t/base.json', 'base.json'], ['@acme/t/base', 'base.json'], ['@acme/t', 'tsconfig.json'], ['@acme/t/base', 'base/tsconfig.json'],
    ['@acme/t', 'main.json', { tsconfig: './main.json' }], ['@acme/t/app', 'configs/app.json', { exports: { './*': './configs/*.json' } }],
  ] as const) assert.deepEqual(outcome({ ...sharing(path, more), ['packages/t/' + file]: limits('wide') }, { ['packages/t/' + file]: limits('narrow') }), both('packages/t/' + file), path + ' ' + file);
  // Its paths are meant from where it is, and not from the link that leads there.
  const next = (name: string) => config({ paths: { '#limits': ['../../app/src/' + name + '.ts'] } });
  assert.deepEqual(outcome({ ...sharing('@acme/t/base.json'), 'packages/t/base.json': next('wide') }, { 'packages/t/base.json': next('narrow') }), both('packages/t/base.json'));
  // One package can extend another one, and it can say that another of its files is meant now.
  assert.deepEqual(outcome({ ...sharing('@acme/t/base.json'), 'packages/t/base.json': '{"extends":"@acme/u/base.json"}', 'packages/u/package.json': '{"name":"@acme/u"}', 'packages/u/base.json': limits('wide') }, { 'packages/u/base.json': limits('narrow') }), both('packages/u/base.json'));
  // Vite has the paths in a file that this only refers to.
  assert.deepEqual(outcome({ ...sharing('@acme/t/base.json'), 'app/tsconfig.json': '{"references":[{"path":"./tsconfig.app.json"}]}', 'app/tsconfig.app.json': '{"extends":"@acme/t/base.json"}', 'packages/t/base.json': limits('wide') }, { 'packages/t/base.json': limits('narrow') }), both('packages/t/base.json'));
  const pointing = (name: string) => sharing('@acme/t/base.json', { exports: { './base.json': './' + name + '.json' } });
  assert.deepEqual(outcome({ ...pointing('one'), 'packages/t/one.json': limits('wide'), 'packages/t/two.json': limits('narrow') }, pointing('two')), both('packages/t/package.json'));
  // Only the file that has something to do with it is named here as well.
  const exporting = (version: string) => sharing('@acme/t/base.json', { version, exports: { './*': './*' } });
  assert.deepEqual(outcome({ ...exporting('1.0.0'), 'packages/t/base.json': limits('wide') }, { ...exporting('1.0.1'), 'packages/t/base.json': limits('narrow') }), both('packages/t/base.json'));
  // Between two commits it takes no installation.
  const committed = repository({ ...sources, ...sharing('@acme/t/base.json'), 'packages/t/base.json': limits('wide') }, { 'packages/t/base.json': limits('narrow') });
  git(committed, 'commit', '-qam', 'two');
  assert.deepEqual(json(committed, 'main..change').findings.map(({ file, code, through }) => [file, code, ...through].join(' ')).sort(), both('packages/t/base.json'));
  // On Windows, git makes files out of links.
  if (process.platform !== 'win32') {
    const linked = repository({ ...sources, 'app/tsconfig.json': '{"extends":"./config/base.json"}', 'wide/base.json': config({ paths: { '#limits': ['${configDir}/src/wide.ts'] } }), 'narrow/base.json': config({ paths: { '#limits': ['${configDir}/src/narrow.ts'] } }) }, {});
    symlinkSync('../wide', join(linked, 'app/config'));
    git(linked, 'add', '-A');
    git(linked, 'commit', '-qm', 'link');
    rmSync(join(linked, 'app/config'));
    symlinkSync('../narrow', join(linked, 'app/config'));
    assert.deepEqual(json(linked, '--base', 'HEAD').findings.map(({ file, through }) => [file, ...through].join(' ')).sort(), ['app/src/far.ts app/config', 'app/src/name.ts app/config']);
    // The file in a package can be a link as well, and its paths are meant from where that leads.
    const deep = (name: string) => config({ paths: { '#limits': ['../../../app/src/' + name + '.ts'] } });
    const twice = start({ ...sharing('@acme/t/base.json'), 'packages/u/deep/base.json': deep('wide') }, {});
    symlinkSync('../u/deep/base.json', join(twice, 'packages/t/base.json'));
    git(twice, 'add', '-A');
    git(twice, 'commit', '-qm', 'link');
    put({ 'packages/u/deep/base.json': deep('narrow') }, twice);
    assert.deepEqual(json(twice, '--base', 'HEAD').findings.map(({ file, code, through }) => [file, code, ...through].join(' ')).sort(), both('packages/u/deep/base.json'));
  }
  // A new file takes the place of the one further up, and one that is gone leaves it to that.
  const [above, below] = [{ 'tsconfig.json': config({ paths: { '#limits': ['./app/src/wide.ts'] } }) }, { 'app/tsconfig.json': paths('narrow') }];
  assert.deepEqual(outcome(above, below), both('app/tsconfig.json'));
  assert.deepEqual(outcome({ 'tsconfig.json': config({ paths: { '#limits': ['./app/src/narrow.ts'] } }), 'app/tsconfig.json': paths('wide') }, { 'app/tsconfig.json': null }), both('app/tsconfig.json'));

  // Whatever else changes in these files, the old version is not even compiled.
  const unmoved = (older: Files, newer: Files) => assert.match(run(start(older, newer), '--base', 'main').out, /\nNone of the 4 modules with schemas changed, and neither did anything that they import\.\n$/);
  unmoved({ 'app/package.json': manifest('wide') }, { 'app/package.json': manifest('wide', { version: '1.0.1', dependencies: { react: '^19.0.0' } }) });
  unmoved({ 'app/tsconfig.json': paths('wide') }, { 'app/tsconfig.json': config({ strict: false, paths: { '@/*': ['./src/*'], '#limits': ['./src/wide.ts'] }, baseUrl: '.' }) });
  unmoved({ 'app/tsconfig.json': config({ baseUrl: './src', paths: { '#limits': ['wide.ts'] } }) }, { 'app/tsconfig.json': config({ paths: { '*': ['./types/*'], '#limits': ['./src/wide.ts'] } }) });
  unmoved({ ...sharing('@acme/t/base.json'), 'packages/t/base.json': limits('wide') }, { ...sharing('@acme/t/base.json', { version: '1.0.1' }), 'packages/t/base.json': config({ strict: false, paths: { '@/*': ['./src/*'], '#limits': ['${configDir}/src/wide.ts'] } }) });
  // Both versions have the same installed packages, wherever these say that a file is.
  const installed = prefixed('node_modules/.pnpm/corp@1.0.0/node_modules/corp', { 'package.json': '{"name":"corp"}', 'limits.ts': 'export const most = 9;\n', 'base.json': config({ paths: { '#limits': ['./limits.ts'] } }) });
  unmoved({ 'app/tsconfig.json': '{"extends":"corp/base.json"}' }, { ...installed, 'app/tsconfig.json': '{"extends":"corp/base.json","compilerOptions":{"paths":{"#limits":["../node_modules/.pnpm/corp@1.0.0/node_modules/corp/limits.ts"],"@/*":["./src/*"]}}}' });
  // It can also be linked from outside of the project, extend a package that is only installed there, and lead back into the project.
  const outside = (older: Files, newer: Files) => {
    const root = start(older, newer);
    const back = (name: string) => config({ paths: { '#limits': ['../../../' + basename(root) + '/app/src/' + name + '.ts'], '#own': ['./own.ts'] } });
    symlinkSync(put({ 'package.json': '{"name":"near"}', 'wide.json': '{"extends":"far/wide.json"}', 'narrow.json': '{"extends":"far/narrow.json"}', ...prefixed('node_modules/far', { 'own.ts': 'export const most = 9;\n', 'wide.json': back('wide'), 'narrow.json': back('narrow') }) }), join(root, 'node_modules/near'), 'junction');
    return root;
  };
  const beside = (name: string, more = {}) => JSON.stringify({ extends: 'near/' + name + '.json', ...more });
  const own = { 'app/src/own.ts': schema('#own') };
  assert.match(run(outside({ ...own, 'app/tsconfig.json': beside('wide') }, { 'app/tsconfig.json': beside('wide', { compilerOptions: { strict: true } }) }), '--base', 'main').out, /\nNone of the 5 modules/);
  const referring = { 'app/tsconfig.json': '{"references":[{"path":"./tsconfig.app.json"}]}' };
  const { findings } = json(outside({ ...referring, 'app/tsconfig.app.json': beside('wide') }, { 'app/tsconfig.app.json': beside('narrow') }), '--base', 'main');
  assert.deepEqual(findings.map(({ file, code, through }) => [file, code, ...through].join(' ')).sort(), both('app/tsconfig.app.json'));
  // This one is generated, as SvelteKit does it, so only the working tree has it.
  unmoved({ '.gitignore': 'node_modules\n.kit\n', 'app/tsconfig.json': '{"extends":"./.kit/tsconfig.json"}', 'app/package.json': '{"version":"1.0.0"}' }, { 'app/.kit/tsconfig.json': config({ paths: { '#limits': ['../src/wide.ts'] } }), 'app/package.json': '{"version":"1.0.1"}' });
  // Nor does it matter if they make no sense.
  for (const text of ['7', '{"extends":[7,"./tsconfig.json","./missing"],"compilerOptions":null}', '{"compilerOptions":{"baseUrl":7,"paths":null}}']) unmoved({ 'app/package.json': manifest('wide') }, { 'app/tsconfig.json': text });
  unmoved({ 'app/src/package.json': '{"imports":null}' }, { 'app/src/package.json': '{"imports":7}' });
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

test('a schema that is gone, and a new one in another file with the same name', () => {
  for (const zod of ['zod', 'zod/v3']) {
    const route = (method: string, schema: string) => `import { z } from '${zod}';\nconst bodySchema = ${schema};\nexport const ${method} = async (request: Request) => bodySchema.parse(await request.json());\n`;
    const status = (choices: string) => `import { z } from '${zod}';\nexport const statusSchema = z.enum([${choices}]);\nexport const same = z.string();\n`;
    const root = repository(
      { 'api/avatar/route.ts': route('DELETE', 'z.object({ email: z.string() })'), 'posts.ts': status("'draft', 'published'") },
      { 'api/avatar/route.ts': null, 'api/invoices/route.ts': route('POST', 'z.object({ customer: z.string(), amount: z.number() })'), 'posts.ts': `import { z } from '${zod}';\nexport const same = z.string();\n`, 'tickets.ts': status("'open', 'closed'").replace('same', 'other') },
    );
    const { code, out } = run(root, '--base', 'main');
    assert.match(out, /Schemas that were removed or renamed: (?:bodySchema, statusSchema|statusSchema, bodySchema)\n/);
    assert.deepEqual([code, json(root, '--base', 'main').findings], [0, []]);
    // The schema is still there, but not under this name. This method returns the same one.
    const alias = repository({ 'base.ts': status("'a'"), 'old.ts': `import { z } from '${zod}';\nimport { same } from './base';\nexport const bodySchema = same.openapi('Body');\n` }, { 'base.ts': status("'a'") + '\n', 'old.ts': null, 'new.ts': route('POST', 'z.object({ a: z.string() })') });
    assert.deepEqual(json(alias, '--base', 'main').notChecked, ['Schemas that were removed or renamed: bodySchema']);
    // One that has moved and changed is still found.
    const moved = repository({ 'user.ts': route('POST', 'z.object({ a: z.string(), b: z.string() })') }, { 'user.ts': 'export {};\n', 'body.ts': route('POST', 'z.object({ a: z.string(), b: z.string(), c: z.string() })') });
    assert.deepEqual(brief(json(moved, '--base', 'main')), ['rejected bodySchema body.ts:2 c {"a":"a","b":"a"}']);
  }
});

test('a schema in another file that ends the process when it is read', () => {
  const source = (most: number) => `import { z } from 'zod';\nexport const code = z.string().max(${most}).default(() => (process as any).reallyExit(3));\n`;
  const more = (most: number) => `import { z } from 'zod';\nexport const more = z.string().max(${most});\n`;
  const root = repository({ 'old.ts': source(9), 'more.ts': more(9) }, { 'old.ts': null, 'new.ts': source(5), 'more.ts': more(5) });
  const result = json(root, '--base', 'main');
  assert.deepEqual([brief(result), result.notChecked], [['rejected more more.ts:2  "aaaaaa"'], ['Schemas that could not be compared, because its process ran out of memory or crashed: code']]);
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

test('aliases that a tsconfig.json gets from a package or from a file that git ignores', () => {
  const schema = "import { z } from 'zod';\nimport { most } from '#limits';\nexport const Name = z.string().max(most);\n";
  const limit = (most: number) => 'export const most = ' + most + ';\n';
  const paths = (target: string) => JSON.stringify({ compilerOptions: { paths: { '#limits': [target] } } });
  const extending = (path: string) => JSON.stringify({ extends: path });
  const shared = (name: string, config: string, file = 'base.json'): Files => prefixed('packages/' + name, { 'package.json': JSON.stringify({ name: '@acme/' + name }), [file]: config });
  const [here, narrow] = ['${configDir}/src/limits.ts', '${configDir}/src/narrow.ts'];
  /** A project for each tsconfig.json, or for none. */
  const start = (configs: Record<string, string>, more: Files, ignored: Files, links: Record<string, string>) => {
    const apps = Object.entries(configs).map(([app, config]) => prefixed(app, { 'src/name.ts': schema, 'src/limits.ts': limit(9), 'src/narrow.ts': limit(5), ...(config && { 'tsconfig.json': config }) }));
    const root = repository(Object.assign({ '.gitignore': 'node_modules\n.gen\n/whole/tsconfig.json\n', ...more }, ...apps), ignored);
    for (const [name, directory] of Object.entries(links)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      // A package manager uses the path that git has as well, and not the short name of the temporary directory on Windows.
      symlinkSync(join(realpathSync.native(root), directory), join(root, name), 'junction');
    }
    return root;
  };
  const found = (root: string, ...args: string[]) => json(root, ...args).findings.map(({ file, code }) => file + ' ' + code).sort();
  const every = (configs: object) => Object.keys(configs).map((app) => app + '/src/name.ts "aaaaaa"').sort();

  const configs = {
    // A package of the workspace, linked at the top or next to the one that needs it, or asked for by its path.
    top: extending('@acme/top/base.json'),
    near: extending('@acme/near/base.json'),
    path: extending('../node_modules/@acme/top/base'),
    // An installed package, also if it takes one of the workspace to get there.
    installed: extending('@corp/tsconfig/base.json'),
    both: extending('@acme/both/base.json'),
    // Files that a tool has generated. One of them leads back to a file of the project.
    generated: extending('./.gen/tsconfig.json'),
    back: extending('./.gen/tsconfig.json'),
    referred: '{"references":[{"path":"./.gen/tsconfig.app.json"}]}',
    whole: '',
    folder: extending('./.gen/tsconfig.json'),
  };
  const packages = { ...shared('top', paths(here)), ...shared('near', paths('../../near/src/limits.ts')), ...shared('both', extending('@corp/tsconfig/base.json')), 'back/base.json': paths('./src/limits.ts') };
  const ignored = {
    ...prefixed('node_modules/@corp/tsconfig', { 'package.json': '{"name":"@corp/tsconfig"}', 'base.json': paths(here) }),
    'generated/.gen/tsconfig.json': paths('../src/limits.ts'), 'back/.gen/tsconfig.json': extending('../base.json'), 'referred/.gen/tsconfig.app.json': paths('../src/limits.ts'), 'whole/tsconfig.json': paths(here), 'folder/.gen/tsconfig.json': paths('../src/limits'),
  };
  const root = start(configs, packages, ignored, { 'node_modules/@acme/top': 'packages/top', 'near/node_modules/@acme/near': 'packages/near', 'node_modules/@acme/both': 'packages/both' });
  put(Object.fromEntries(Object.keys(configs).map((app) => [app + '/src/limits.ts', limit(5)])), root);
  // The same alias can lead to a file in one version, and to a folder in the other one.
  put({ 'folder/src/limits.ts': null, 'folder/src/limits/index.ts': limit(5) }, root);
  assert.deepEqual(found(root, '--base', 'main'), every(configs));
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'two');
  // What is in the working tree now belongs to neither of the two commits.
  put(Object.fromEntries(Object.keys(configs).map((app) => [app + '/src/limits' + (app === 'folder' ? '/index.ts' : '.ts'), limit(7)])), root);
  assert.deepEqual(found(root, 'main..change'), every(configs));
  assert.ok(['@acme/top', '@corp/tsconfig'].every((name) => existsSync(join(root, 'node_modules', name, 'base.json'))));

  // Each version has its own paths, also if the package is somewhere else now, or gone, and whatever the file is called.
  const others = { changed: extending('@acme/changed/base.json'), commented: extending('@acme/commented/base.jsonc'), gone: extending('@acme/gone/base.json'), moved: extending('@acme/moved/base.json'), alias: extending('@acme/alias/base.json') };
  const before = { ...shared('changed', paths(here)), ...shared('commented', paths(here), 'base.jsonc'), ...shared('gone', paths(here)), ...shared('moved', paths(here)), ...shared('alias', paths(here)), 'packages/alias/package.json': '{"private":true}',
    // One that only looks like a package of the workspace.
    'package.json': '{"workspaces":["packages/*"]}', 'examples/gone/package.json': '{"name":"@acme/gone"}', 'examples/gone/base.json': paths(narrow) };
  const moving = start(others, before, {}, { 'node_modules/@acme/changed': 'packages/changed', 'node_modules/@acme/commented': 'packages/commented', 'node_modules/@acme/moved': 'tools/moved', 'node_modules/@acme/alias': 'packages/alias' });
  put({
    ...Object.fromEntries(Object.keys(others).map((app) => [app + '/src/name.ts', schema + '// Changed\n'])),
    'packages/changed/base.json': paths(narrow), 'packages/commented/base.jsonc': paths(narrow), 'packages/alias/base.json': paths(narrow), 'gone/tsconfig.json': paths(narrow),
    ...Object.fromEntries(['gone', 'moved'].flatMap((name) => ['package.json', 'base.json'].map((file) => ['packages/' + name + '/' + file, null]))),
    'tools/moved/package.json': '{"name":"@acme/moved"}', 'tools/moved/base.json': paths(narrow),
  }, moving);
  assert.deepEqual(found(moving, '--base', 'main'), every(others));

  // On Windows, git makes files out of links.
  if (process.platform === 'win32') return;
  // Nothing is written to where a link in the commit leads, and links that lead in circles come to an end.
  const linked = repository({ 'src/name.ts': schema, 'src/limits.ts': limit(9), 'shared/a.ts': '', 'tsconfig.json': extending('./base.json'), 'x/tsconfig.json': '{"extends":["./a/b.json","./c/b.json"]}', 'x/b.json': '{"extends":["./a/b.json","./c/b.json"]}' }, {});
  for (const [name, target] of [['base.json', join(linked, 'shared/base.json')], ['x/a', '.'], ['x/c', '.']] as const) symlinkSync(target, join(linked, name));
  git(linked, 'add', '-A');
  git(linked, 'commit', '-qm', 'links');
  rmSync(join(linked, 'base.json'));
  put({ 'base.json': paths(here), 'src/name.ts': schema + '// Changed\n' }, linked);
  run(linked, '--base', 'HEAD');
  assert.deepEqual(readdirSync(join(linked, 'shared')), ['a.ts']);
});

test('an alias that names a file that git ignores first', () => {
  const schema = "import { z } from 'zod';\nimport { most } from '~/limits';\nexport const Name = z.string().max(most);\n";
  const limit = (most: number) => 'export const most = ' + most + ';\n';
  const paths = (...targets: string[]) => JSON.stringify({ compilerOptions: { paths: { '~/*': targets } } });
  const [both, one] = [['${configDir}/.gen/*', '${configDir}/src/*'], ['${configDir}/src/*']];
  /** A project for each place that can have the paths. */
  const start = (before: string[], after: string[], newer: Files = {}) => {
    const configs = (targets: string[]): Files => ({
      'own/tsconfig.json': paths(...targets), 'base/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: './src', paths: { '~/*': targets.map((target) => target.replace('${configDir}', '..')) } } }),
      'local/base.json': paths(...targets), 'referred/tsconfig.app.json': paths(...targets), 'packages/config/base.json': paths(...targets),
    });
    const extending = (path: string) => JSON.stringify({ extends: path });
    const fixed = { 'local/tsconfig.json': extending('./base.json'), 'referred/tsconfig.json': '{"references":[{"path":"./tsconfig.app.json"}]}', 'packaged/tsconfig.json': extending('@acme/config/base.json'), 'packages/config/package.json': '{"name":"@acme/config"}' };
    const root = repository({ '.gitignore': 'node_modules\n.gen\n', ...fixed, ...configs(before), ...Object.assign({}, ...apps.map((app) => prefixed(app, { 'src/name.ts': schema, 'src/limits.ts': limit(9) }))) }, { ...configs(after), ...newer });
    mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
    symlinkSync(join(realpathSync.native(root), 'packages/config'), join(root, 'node_modules/@acme/config'), 'junction');
    return put(Object.fromEntries(apps.flatMap((app) => [[app + '/src/name.ts', schema + '// Changed\n'], [app + '/.gen/limits.ts', limit(5)]])), root);
  };
  const apps = ['own', 'base', 'local', 'referred', 'packaged'];
  const found = (root: string, ...args: string[]) => json(root, ...args).findings.map(({ file, code }) => file + ' ' + code).sort();
  const every = apps.map((app) => app + '/src/name.ts "aaaaaa"').sort();

  // Nothing has changed, and between two commits it is the same.
  const same = start(both, both);
  assert.deepEqual(found(same, '--base', 'main'), []);
  git(same, 'commit', '-qam', 'two');
  assert.deepEqual(found(same, 'main..change'), []);
  // Each version has its own paths.
  const changed = start(one, both);
  assert.deepEqual(found(changed, '--base', 'main'), every);
  git(changed, 'commit', '-qam', 'two');
  assert.deepEqual(found(changed, 'main..change'), every);

  // These two only exist in the generated file, or in a package that was installed.
  const outside = repository({ '.gitignore': 'node_modules\n.gen\n', 'generated/tsconfig.json': '{"extends":"./.gen/tsconfig.json"}', 'installed/tsconfig.json': '{"extends":"@corp/tsconfig/base.json"}', ...prefixed('generated', { 'src/name.ts': schema, 'src/limits.ts': limit(9) }), ...prefixed('installed', { 'src/name.ts': schema, 'src/limits.ts': limit(9) }) }, {
    'generated/.gen/tsconfig.json': paths('./*', '../src/*'), 'node_modules/@corp/tsconfig/package.json': '{"name":"@corp/tsconfig"}', 'node_modules/@corp/tsconfig/base.json': paths(...both),
    ...Object.fromEntries(['generated', 'installed'].flatMap((app) => [[app + '/src/name.ts', schema + '// Changed\n'], [app + '/.gen/limits.ts', limit(5)]])),
  });
  assert.deepEqual(found(outside, '--base', 'main'), []);

  // A file that is new, and that git does not ignore, is a change.
  const added = repository({ 'tsconfig.json': paths('./first/*', './src/*'), 'src/name.ts': schema, 'src/limits.ts': limit(9) }, { 'src/name.ts': schema + '// Changed\n', 'first/limits.ts': limit(5) });
  assert.deepEqual(found(added, '--base', 'main'), ['src/name.ts "aaaaaa"']);
  // For a package of the workspace, its source is used and not what was built from it.
  const built = repository({ '.gitignore': 'node_modules\ndist\n', 'package.json': '{"workspaces":["packages/*"]}', 'packages/limits/package.json': '{"name":"@acme/limits"}', 'packages/limits/src/index.ts': limit(9), 'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@acme/*': ['./packages/*/dist', './packages/*/src'] } } }), 'src/name.ts': schema.replace('~/', '@acme/') }, { 'src/name.ts': schema.replace('~/', '@acme/') + '// Changed\n', 'packages/limits/dist/index.js': limit(5) });
  assert.deepEqual(found(built, '--base', 'main'), []);
});

test('a package of the workspace that only an installation leads to', () => {
  const schema = (name: string, from: string) => "import { z } from 'zod';\nimport { " + name + " } from '" + from + "';\nexport const Name = z.string().max(" + name + ');\n';
  const source = (most: number) => 'export const most = ' + most + ';\n';
  const root = repository({
    // JSON, and a package that is linked under another name than its own.
    'data.ts': schema('most', '@acme/data/limits.json'), 'packages/data/package.json': '{"name":"@acme/data"}', 'packages/data/limits.json': '{"most":9}',
    'alias.ts': schema('most', '@acme/alias/limits'), 'packages/other/package.json': '{"name":"other"}', 'packages/other/limits.ts': source(9),
  }, { 'packages/data/limits.json': '{"most":5}', 'packages/other/limits.ts': source(5) });
  mkdirSync(join(root, 'node_modules/@acme'));
  for (const [name, directory] of [['data', 'data'], ['alias', 'other']] as const) symlinkSync(join(realpathSync.native(root), 'packages', directory), join(root, 'node_modules/@acme', name), 'junction');
  const found = (...args: string[]) => json(root, ...args).findings.map(({ file, code, through }) => [file, code, ...through].join(' ')).sort();
  const expected = ['alias.ts "aaaaaa" packages/other/limits.ts', 'data.ts "aaaaaa" packages/data/limits.json'];
  assert.deepEqual(found('--base', 'main'), expected);
  git(root, 'commit', '-qam', 'two');
  put({ 'packages/data/limits.json': '{"most":7}', 'packages/other/limits.ts': source(7) }, root);
  assert.deepEqual(found('main..change'), expected);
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

test('a file that gets Zod in another way than with an import', () => {
  const heads: Files = {
    'a.cjs': "const z = require('zod').z;",
    'b.cjs': "const { z } = require('./zod.cjs');",
    'c.cjs': "const __importStar = (one) => ({ ...one, default: one });\nconst z = __importStar(require('zod'));",
    'd.js': "import * as zod from 'zod';\nconst { z } = zod;",
    'e.js': "import z from './z.js';",
    'f.js': "import * as z from './z.js';",
    'g.js': "const { z } = await import('zod');",
    'h.js': "import { object, string } from 'zod';\nconst z = { object, string };",
    'i.cjs': "const z = require('./z.cjs');",
  };
  const files = (most: number): Files => Object.fromEntries(Object.entries(heads).map(([file, head]) => [file, head + '\n' + (file.endsWith('.cjs') ? 'exports.User = ' : 'export const users = { check: (input) => ') + `z.object({ name: z.string().max(${most}) })` + (file.endsWith('.cjs') ? ';' : '.parse(input) };') + '\n']));
  const helpers = { 'zod.cjs': "exports.z = require('zod').z;\n", 'z.cjs': "module.exports = require('zod');\n", 'z.js': "import { z } from 'zod';\nexport * from 'zod';\nexport default z;\n" };
  for (const zod3 of [false, true]) {
    const root = repository({ ...helpers, ...files(50) }, files(20));
    if (zod3) {
      rmSync(join(root, 'node_modules/zod'));
      installZod3(root);
    }
    const report = json(root, '--base', 'main');
    assert.deepEqual(brief(report), Object.keys(heads).map((file) => `rejected ${file.endsWith('.cjs') ? 'User' : 'users.check'} ${file}:${/^[cdh]/.test(file) ? 3 : 2} name {"name":"${'a'.repeat(21)}"}`).sort());
    assert.deepEqual(report.notChecked, []);
    assert.equal(run(root, '--base', 'main').code, 1);
  }
  const root = repository({ 'a.js': "export async function read(input) {\n  const { z } = await import('zod');\n  return z.string().max(50).parse(input);\n}\n" }, { 'a.js': "export async function read(input) {\n  const { z } = await import('zod');\n  return z.string().max(20).parse(input);\n}\n" });
  assert.deepEqual(json(root, '--base', 'main').notChecked, ['Schemas inside functions that depend on their local values: a.js:3']);
});

test('schemas that are made from another one, also from one of a package', () => {
  const kit: Files = {
    'node_modules/shop-kit/package.json': '{"name":"shop-kit","type":"module","main":"index.js"}',
    'node_modules/shop-kit/index.js': `import { z } from 'zod';
export const Email = z.string().min(3);
export const limits = { max: (most) => ({ most }) };
export const text = { default: (value) => ({ value }) };
// Whoever asks a second time gets another answer.
let count = 0;
export const limiter = { check: () => ++count, pipe: () => ++count, count: () => count };
`,
  };
  const example = (most: number) => `import { z } from 'zod';
import { Email } from 'shop-kit';
import { app } from './app.ts';
const Item = z.object({ sku: z.string() });

export const Recipients = Email.array().max(${most});
app.post('/items', Item.array().max(${most}));
`;
  const app = 'export const app = { post: (path: string, ...rest: unknown[]) => rest };\n';
  const more = (rule: string, most: number) => `import { z } from 'zod';
import { app } from './app.ts';
import { Email, limits, text, limiter } from 'shop-kit';
export const Maybe = Email.${rule}();
app.post('/refine', Email.refine((text) => text.length < ${most}));
app.post('/transform', Email.transform((text) => text + ${most}));
app.post('/default', Email.default('${'a'.repeat(most)}'));
app.post('/and', z.object({ id: z.string() }), Email.or(
  z.number().max(${most}),
));
export const size = limits.max(${most});
export const start = text.default('a');
app.post('/limits', limits.max(${most}), text.default('a'));
export const range = (most: number) => limits.max(most);
app.post('/queue', limiter.pipe(app), limiter.check(app));
export const Count = z.number().max(limiter.count() + ${most});
`;
  for (const zod3 of [false, true]) {
    const root = repository({ 'app.ts': app, 'a.ts': example(100), 'b.ts': more('optional', 9) }, { 'a.ts': example(10), 'b.ts': more('nullable', 5) });
    if (zod3) {
      rmSync(join(root, 'node_modules/zod'));
      installZod3(root);
    }
    const without = json(root, '--base', 'main', '--only', 'a.ts');
    assert.deepEqual(brief(without), ['rejected post("/items") a.ts:7  Array(11).fill({"sku":"a"})']);
    assert.deepEqual(without.notChecked, ['Schemas from shop-kit, which is not installed: Recipients']);
    put(kit, root);
    const { findings, notChecked } = json(root, '--base', 'main');
    assert.deepEqual([...new Set(findings.map(({ schema }) => schema))].sort(), ['Count', 'Maybe', 'Recipients', 'post("/and")', 'post("/default")', 'post("/items")', 'post("/refine")', 'post("/transform")']);
    // Both have been asked once, by the module itself.
    assert.equal(findings.find(({ schema }) => schema === 'Count')!.code, '8');
    assert.deepEqual(notChecked, []);
  }
});

test('schemas for tables, when what makes them is not installed', () => {
  const table = (length: number) => "import { pgTable, varchar } from 'drizzle-orm/pg-core';\nimport { createInsertSchema } from 'drizzle-zod';\nimport { Hono } from 'hono';\nimport { validator } from 'hono/validator';\nexport const users = pgTable('users', { name: varchar({ length: " + length + " }) });\nexport const insertUser = createInsertSchema(users).omit({ id: true });\nexport const app = new Hono().put('/', validator('json', createInsertSchema(users).partial()));\n";
  assert.deepEqual(json(repository({ 'a.ts': table(120) }, { 'a.ts': table(60) }), '--base', 'main').notChecked, ['Schemas from drizzle-zod, which is not installed: insertUser, app.put("/").validator("json")']);
});

test('a value of a package inside of a longer text', () => {
  const forms = {
    starts: 'z.string().startsWith(`${prefix.user}_`)', added: "z.string().startsWith(prefix.user + '_')", preset: 'z.string().default(`${prefix.user}_1`)', literal: 'z.literal(`${prefix.user}_1`)',
    choice: "z.enum([`${prefix.user}_1`, 'x'])", pattern: 'z.string().regex(new RegExp(`^${prefix.user}_`))', field: 'z.object({ id: z.string().startsWith(`${prefix.user}_`) })',
  };
  const names = Object.keys(forms).sort();
  for (const name of ['shop-kit', '@shop/contracts']) {
    const files = (value: string) => Object.fromEntries(['zod', 'zod/v3'].map((from, index) => [
      'ab'[index] + '.ts', [`import { z } from '${from}';`, `import { prefix } from '${name}';`, ...Object.entries(forms).map(([key, code]) => `export const ${key} = ${code.replace('prefix.user', value)};`)].join('\n'),
    ]));
    const changed = repository(files('prefix.user'), files('prefix.team'));
    const unchanged = repository(files("'usr'"), files('prefix.user'));
    for (const root of [changed, unchanged]) {
      const { findings, notChecked } = json(root, '--base', 'main');
      assert.deepEqual([findings, notChecked], [[], [`Rules that use ${name}, which is not installed: starts, added, preset and 11 more`]]);
      put(prefixed('node_modules/' + name, { 'package.json': JSON.stringify({ name, type: 'module', main: 'index.js' }), 'index.js': "export const prefix = { user: 'usr', team: 'team' };\n" }), root);
    }
    const { findings, notChecked } = json(changed, '--base', 'main');
    for (const file of ['a.ts', 'b.ts']) assert.deepEqual([...new Set(findings.filter((one) => one.file === file).map(({ schema }) => schema))].sort(), names, file);
    assert.deepEqual(notChecked, []);
    const same = json(unchanged, '--base', 'main');
    assert.deepEqual([same.findings, same.notChecked], [[], []]);
  }
});

test('values of a package inside of a list or an object', () => {
  const source = (zod: string, currency: string, code: string) => `import { z } from '${zod}';
import { Currency } from 'shop-kit';
const all = [Currency.${currency}];
export const listed = z.array(z.string()).default([Currency.${currency}]);
export const named = z.object({ currency: z.string() }).default({ currency: Currency.${currency} });
export const inside = z.object({ currencies: z.array(z.string()).default([Currency.${currency}]) });
export const caught = z.array(z.string()).catch([Currency.${currency}]);
export const made = z.string().transform((text) => ({ text, all }));
export const same = z.array(z.string()).default([${code}]);
`;
  const files = (currency: string, code: string) => ({ 'four.ts': source('zod', currency, code) + `export const before = z.array(z.string()).prefault([${code}]);\n`, 'three.ts': source('zod/v3', currency, code) });
  const root = repository(files('euro', "'EUR'"), files('yen', 'Currency.euro'));
  const missing = json(root, '--base', 'main');
  assert.deepEqual(brief(missing), []);
  // That is all of them.
  assert.deepEqual([missing.notChecked, missing.compared], [['Rules that use shop-kit, which is not installed: listed, named, inside and 10 more'], 13]);
  put({ 'node_modules/shop-kit/index.js': "exports.Currency = { euro: 'EUR', yen: 'JPY' };\n" }, root);
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual(notChecked, []);
  const expected = ['caught [] "EUR" is now "JPY"', 'inside currencies[] "EUR" is now "JPY"', 'listed [] "EUR" is now "JPY"', 'made all[] "EUR" is now "JPY"', 'named currency "EUR" is now "JPY"'];
  for (const file of ['four.ts', 'three.ts']) assert.deepEqual(findings.filter((one) => one.file === file).map(({ schema, path, reason }) => [schema, path, reason].join(' ')).toSorted(), expected);
});

test('values of a package inside of a list, a Map or a Set that a function makes or a default has', () => {
  const source = (zod: string, currency: string, code: string) => `import { z } from '${zod}';
import { Currency } from 'shop-kit';
const [one, same] = [[Currency.${currency}], [${code}]];
export const piped = z.string().transform(() => one).pipe(z.array(z.string()));
export const pre = z.preprocess((value) => value ?? one, z.array(z.string()));
export const map = z.map(z.string(), z.string()).default(new Map([['a', Currency.${currency}]]));
export const set = z.set(z.string()).default(new Set([Currency.${currency}]));
export const samePiped = z.string().transform(() => same).pipe(z.array(z.string()));
export const samePre = z.preprocess((value) => value ?? same, z.array(z.string()));
export const sameMap = z.map(z.string(), z.string()).default(new Map([['a', ${code}]]));
export const sameSet = z.set(z.string()).default(new Set([${code}]));
`;
  const files = (currency: string, code: string) => ({ 'four.ts': source('zod', currency, code), 'three.ts': source('zod/v3', currency, code) });
  const root = repository(files('euro', "'EUR'"), files('yen', 'Currency.euro'));
  const missing = json(root, '--base', 'main');
  assert.deepEqual(brief(missing), []);
  // All that piped gives is what comes from the package, so nobody knows whether the old version accepts anything.
  assert.deepEqual([missing.notChecked, missing.compared], [['Rules that use shop-kit, which is not installed: piped, pre, map and 13 more', 'Schemas for which no payload was found that the old version accepts: piped, piped'], 14]);
  put({ 'node_modules/shop-kit/index.js': "exports.Currency = { euro: 'EUR', yen: 'JPY' };\n" }, root);
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual(notChecked, []);
  const expected = ['map  new Map([["a","EUR"]]) is now new Map([["a","JPY"]])', 'piped [] "EUR" is now "JPY"', 'pre [] "EUR" is now "JPY"', 'set  new Set(["EUR"]) is now new Set(["JPY"])'];
  for (const file of ['four.ts', 'three.ts']) assert.deepEqual(findings.filter((one) => one.file === file).map(({ schema, path, reason }) => [schema, path, reason].join(' ')).toSorted(), expected);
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
  put({ 'log.jsonl': '{"kind":"zebra","n":1}\n\n\r\n{"kind":"horse","n":2}\nnot json\n' }, root);
  const { code, err } = run(root, '--base', 'main', '--payloads', 'log.jsonl');
  assert.equal(code, 2);
  assert.match(err, /log\.jsonl:5 is not JSON/);
});

test('recorded payloads for a schema that did not change', () => {
  const file = (most: string, more = '') => "import { z } from 'zod';\n" + more + 'export const User = z.object({ name: z.string() });\nexport const Order = z.object({ total: z.number()' + most + ' });\n';
  const other = (name: string) => "import { z } from 'zod';\nexport const " + name + ' = z.object({ ' + name.toLowerCase() + ': z.string() });\n';
  const root = repository({ 'a.ts': file(''), 'b.ts': other('Team') }, { 'a.ts': file('.max(100)'), 'log.jsonl': '{"name":"Ann"}\n' });
  const all = () => run(root, '--base', 'main', '--payloads', 'log.jsonl').out;
  const one = all();
  assert.match(one, /\nOf the 1 recorded payload, the old version accepts 1 as User\.\n/);
  assert.match(one, / for 1 schema, 1 more is defined the same way\./);
  assert.doesNotMatch(one, /The recorded payloads/);
  // Some editors begin a file with a mark that nobody can see.
  put({ 'log.jsonl': '\uFEFF{"name":"Ann"}\r\n{"name":"Bob"}\r\n{"total":1}\r\n' }, root);
  assert.match(all(), /\nOf the 3 recorded payloads, the old version accepts 2 as User, 1 as Order\.\n/);
  // The schema that this one is for is in a file that did not change, so nobody asked it.
  put({ 'log.jsonl': '{"team":"red"}\n' }, root);
  assert.match(all(), /\n {2}The recorded payloads, as no schema that was compared accepts any of them in the old version\n/);
  put({ 'a.ts': file('', '// Only this is new.\n'), 'log.jsonl': '{"name":"Ann"}\n' }, root);
  const same = all();
  assert.match(same, /No difference found in 2 schemas/);
  assert.match(same, /\nOf the 1 recorded payload, the old version accepts 1 as User\.\n/);
  assert.match(same, /Both versions define them the same way\./);
  assert.doesNotMatch(same, /Not checked/);
  // To count them is worth less than the result, which stays as it is if a pattern never comes to an end.
  const slow = (note: string) => "import { z } from 'zod';\n" + note + 'export const Slug = z.object({ slug: z.string().regex(/^(a+)+$/) });\n';
  const stuck = repository({ 'a.ts': slow('') }, { 'a.ts': slow('// Only this is new.\n'), 'log.jsonl': JSON.stringify({ slug: 'a'.repeat(60) + '!' }) + '\n' });
  const { code, out } = run(stuck, '--base', 'main', '--payloads', 'log.jsonl');
  assert.equal(code, 0);
  assert.match(out, /No difference found in 1 schema /);
  assert.match(out, /with one that takes too long: Slug\n/);
  assert.doesNotMatch(out, /The recorded payloads, as/);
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
