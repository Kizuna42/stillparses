import assert from 'node:assert/strict';
import { cpSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { candidates, check, type Report } from '../src/check.ts';
import { unchecked } from '../src/report.ts';
import { brief, git, installZod, installZod3, json, prefixed, put, repository, run, type Files } from './project.ts';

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
  assert.deepEqual(result.findings.map(({ schema, code, missing }) => [schema, code, missing]), [['Slug', '"aaaaaa"', []], ['Fine', '"aaaaaa"', ['gone']]]);
  assert.deepEqual(result.notChecked, ['more.js did not load: Unexpected ";" in line 1', 'Rules that use gone, which is not installed: Fine']);
});

test('a module that only builds on the schemas of another one', () => {
  const user = "import { z } from 'zod';\nexport const User = z.object({ name: z.string(), age: z.number() });\n";
  const adult = (age: number, most: number) => "import { User } from './user';\nexport const Adult = User.refine((user) => user.age >= " + age + ");\nexport const Team = User.array().max(" + most + ');\n';
  const root = repository({ 'user.ts': user, 'adult.ts': adult(18, 12) }, { 'adult.ts': adult(21, 10) });
  assert.deepEqual(brief(json(root, '--base', 'main')), ['rejected Adult adult.ts:2  {"name":"a","age":18}', 'rejected Team adult.ts:3  Array(11).fill({"name":"a","age":1})']);
});

test('a module that only calls a method on a schema that it imports, however that is written', () => {
  const base = (zod: string) => `import { z } from '${zod}';
export { z };
export const Count = z.number();
export const Name = z.string();
export const User = z.object({ name: z.string(), age: z.number() });
`;
  // What each file has, with a gap for what changes. None of them mentions Zod.
  const forms: Record<string, [code: string, before: string, after: string]> = {
    catch: ["import { Count } from './base';\nexport const Page = Count.catch(_);", '1', '0'],
    describe: ["import { Count } from './base';\nexport const Page = Count.describe('Page of the list').max(_);", '100', '50'],
    positive: ["import { Count } from './base';\nexport const Page = Count_;", '.describe("1")', '.positive()'],
    trim: ["import { Name } from './base';\nexport const Page = Name_;", '.toLowerCase()', '.trim()'],
    starts: ["import { Name } from './base';\nexport const Page = Name.startsWith(_);", "'a'", "'b'"],
    includes: ["import { Name } from './base';\nexport const Page = Name.includes(_);", "'a'", "'b'"],
    field: ["import { User } from './base';\nexport const Page = User.shape.name.catch(_);", "'x'", "'y'"],
    line: ["import { User } from './base';\nexport const Page = User\n  // Same rule as in the user's form\n  .refine((user) => user.age >= _);", '18', '21'],
    block: ["import { User /* it's a person */ } from './base';\nexport const Page = User /* 'as is' */ .refine((user) => user.age >= _);", '18', '21'],
    typed: ["import { User } from './base';\nexport const Page = User.transform<string>((user) => user.name + _);", "'a'", "'b'"],
    returns: ["import { User } from './base';\nexport const Page = User.transform<{ name: string; age: () => number }>((user) => ({ name: user.name + _, age: () => user.age }));", "'a'", "'b'"],
    coerced: ["import { z } from './base';\nexport const Page = z.coerce.number<string>().max(_);", '9', '5'],
    brackets: ["import * as all from './base';\nexport const Page = all['Name'].max(_);", '80', '50'],
    coerce: ["import { z } from './base';\nexport const Page = z.coerce.number()_;", '.int()', '.positive()'],
    limit: ["import { Count } from './base';\nimport { most } from './most';\nexport const Page = Count.multipleOf(most);", '', ''],
  };
  const files = (at: 1 | 2): Files => Object.fromEntries(['zod', 'zod/v3'].flatMap((zod) => {
    const directory = zod.replace('/', '-') + '/';
    return [[directory + 'base.ts', base(zod)], [directory + 'most.ts', 'export const most = ' + at + ';\n'], ...Object.entries(forms).map(([name, form]) => [directory + name + '.ts', form[0].replace('_', () => form[at]) + '\n'])];
  }));
  const root = repository(files(1), files(2));
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual([...new Set(findings.map(({ schema, file }) => file + ' ' + schema))].sort(), Object.keys(files(1)).filter((file) => !/base|most/.test(file)).map((file) => file + ' Page').sort());
  assert.deepEqual(notChecked, []);
});

test('a script that only looks as if it built on a schema is not loaded', () => {
  const scripts = (text: string): Files => Object.fromEntries([
    "import { main } from './lib';\nmain().catch(() => process.exit(1));",
    "import { client } from './lib';\nclient.connect().catch(() => process.exit(1));",
    "import { client } from './lib';\nclient.connect('a')\n  // It is over then\n  .catch(() => process.exit(1));",
    "import { roles } from './lib';\nconst [role] = process.argv;\nif (!roles.includes(role)) process.exit(1);",
    "import path from 'node:path';\npath.normalize('a');",
    "import semver from 'semver';\nsemver.gt('1.0.0', '2.0.0');",
  ].map((code, index) => ['script' + index + '.ts', code + '\nthrow new Error(' + JSON.stringify(text) + ');\n']));
  const lib = 'export const main = async () => {};\nexport const client = { connect: async (name?: string) => name };\nexport const roles = ["admin"];\n';
  const user = (most: number) => "import { z } from 'zod';\nexport const Name = z.string().max(" + most + ');\n';
  const root = repository({ 'lib.ts': lib, 'user.ts': user(9), ...scripts('one') }, { 'user.ts': user(5), ...scripts('two') });
  const result = json(root, '--base', 'main');
  assert.deepEqual([brief(result), result.notChecked], [['rejected Name user.ts:2  "aaaaaa"'], []]);
});

function movedPackage(files: Files): string {
  const root = repository({ '.gitignore': 'node_modules\ngenerated\n', ...prefixed('packages/api', files) }, {});
  mkdirSync(join(root, 'apps'));
  git(root, 'mv', 'packages/api', 'apps/api');
  return root;
}

test('a package that moved keeps its own Zod, even if there is none in the root', () => {
  const update = "import { z } from 'zod';\nexport const Update = z.object({ archived: z.boolean().default(false) }).partial();\n";
  const root = movedPackage({ 'update.ts': update });
  installZod(join(root, 'apps/api'));
  rmSync(join(root, 'node_modules'), { recursive: true });
  installZod3(root);
  const current = run(root, '--base', 'main');
  assert.equal(current.code, 0, current.out + current.err);
  assert.match(current.out, /No difference found in 1 schema/);
  assert.match(current.out, /Zod 4[\d.]+\. This/);

  git(root, 'commit', '-qm', 'move');
  rmSync(join(root, 'node_modules'), { recursive: true });
  const { compared, findings, notChecked, zod } = json(root, 'main..change');
  assert.deepEqual([compared, findings, notChecked], [1, [], []]);
  assert.deepEqual(zod.older, zod.newer);
  assert.equal(zod.older[0]!.installed, true);
});

test('a package that moved can still use its own dependencies and generated code', () => {
  const rules = (minutes: number) => "import { z } from 'zod';\nimport ms from 'ms';\nimport { Role } from './generated/client';\nexport const Ttl = z.number().max(ms('" + minutes + "m'));\nexport const UserRole = z.nativeEnum(Role);\n";
  const root = movedPackage({ 'rules.ts': rules(2) });
  put({
    'apps/api/rules.ts': rules(1),
    'apps/api/node_modules/ms/index.js': 'module.exports = (text) => parseInt(text) * 60000;\n',
    'apps/api/generated/client.ts': "export const Role = { admin: 'admin' } as const;\n",
  }, root);
  const found = json(root, '--base', 'main');
  assert.deepEqual([found.compared, found.notChecked], [2, []]);
  assert.deepEqual(brief(found), ['rejected Ttl apps/api/rules.ts:4  60001']);
});

test('a package that moved also asks for another version of Zod', () => {
  const manifest = (range: string) => '{"name":"api","dependencies":{"zod":"' + range + '"}}';
  const root = movedPackage({ 'package.json': manifest('^3.23.8'), 'src/a.ts': "import { z } from 'zod';\nexport const a = z.string();\n" });
  put({ 'apps/api/package.json': manifest('^4.6.0') }, root);
  assert.match(json(root, '--base', 'main').notChecked.join(), /^The upgrade of Zod from \^3\.23\.8 to \^4\.6\.0/);
});

for (const manifest of [true, false]) {
  test(`moving a file between packages keeps the old Zod ${manifest ? 'with' : 'without'} a manifest`, () => {
    const files: Files = { 'b/package.json': '{"name":"b"}', 'a/src/user.ts': "import { z } from 'zod';\nexport const User = z.string();\n" };
    if (manifest) files['a/package.json'] = '{"name":"a"}';
    const root = repository(files, {});
    installZod3(join(root, 'a'));
    git(root, 'mv', 'a/src', 'b/src');
    const { zod } = json(root, '--base', 'main');
    assert.equal(zod.older[0]!.version, '3.25.76');
    assert.match(zod.newer[0]!.version, /^4\./);
  });
}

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
  assert.deepEqual(findings.map(({ schema, code, missing }) => [schema, code, missing]), names.map((name) => [name, '"aaaaaa"', name === 'slug' ? [] : [name === 'late' ? 'inner' : name]]));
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
  assert.deepEqual(findings.map(({ schema, code, missing }) => [schema, code, missing]).sort(), names.toSorted().map((name) => [name, '"aaaaaa"', ['letters', 'words'].includes(name) ? [name] : []]));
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
  assert.deepEqual(findings.map(({ schema, code, missing }) => [schema, code, missing]).sort(), ['maker', 'orm', 'orm_driver', 'plugins', 'torn', 'torn_gone', 'torn_whole'].map((name) => [name, '"aaaaaa"', { orm_driver: ['orm'], torn: ['torn'], torn_gone: ['torn'] }[name] ?? []]));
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
  assert.deepEqual(result.findings.map(({ schema, code, missing }) => [schema, code, missing]), [['words', '"aaaaaa"', []], ['linked', '"aaaaaa"', ['@acme/shared']], ['near', '"aaaaaa"', ['../shared/near']]]);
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

test('a schema in another file, when only a package knows all of its fields', () => {
  for (const zod of ['zod', 'zod/v3']) {
    const source = (schema: string, more = '') => `import { z } from '${zod}';\n${more}export const bodySchema = ${schema};\n`;
    const compared = (older: string, newer: string) => {
      const root = repository({ 'old.ts': older }, { 'old.ts': null, 'new.ts': newer });
      put({ 'node_modules/acme/package.json': '{"type":"module"}', 'node_modules/acme/index.js': `import { z } from '${zod}';\nexport const Meta = z.object({ source: z.string() });\nexport const shape = { a: z.string(), b: z.string(), c: z.string() };\n` }, root);
      return json(root, '--base', 'main');
    };
    // One that is not the same after all, which only shows once the package is loaded.
    const other = compared(source('z.object({ email: z.string() })'), source('z.object({ customer: z.string(), amount: z.number() }).and(Meta)', "import { Meta } from 'acme';\n"));
    assert.deepEqual([other.findings, other.notChecked], [[], ['Schemas that were removed or renamed: bodySchema']]);
    // And one that is.
    const same = compared(source('z.object({ ...shape, note: z.string() })', "import { shape } from 'acme';\n"), source('z.object({ a: z.string().max(5), b: z.string(), c: z.string(), note: z.string() })'));
    assert.deepEqual(brief(same), ['rejected bodySchema new.ts:2 a {"a":"aaaaaa","b":"a","c":"a","note":"a"}']);
  }
});

test('a rule of a package is left out until the package is there, and then it has the last word', () => {
  const source = (zod: string, most: number) => `import { z } from '${zod}';
import { taken, isCode } from 'directory-kit';
export const User = z.string().max(${most}).refine((name) => !taken(name));
export const Code = z.string().max(${most}).refine((text) => isCode(text));
export const Both = z.object({ code: z.string().refine((text) => isCode(text)), name: z.string().max(${most}).refine((name) => !taken(name)) });
export const Keys = z.record(z.string().max(${most}).refine((text) => isCode(text)), z.number()).refine((all) => Object.keys(all).length > 0);
`;
  const root = repository({ 'three.ts': source('zod/v3', 5), 'four.ts': source('zod', 5) }, { 'three.ts': source('zod/v3', 3), 'four.ts': source('zod', 3) });
  const found = () => json(root, '--base', 'main').findings.map(({ schema, file, code, missing }) => [file, schema, code, ...missing].join(' ')).sort();
  const both = (...lines: string[]) => ['four.ts ', 'three.ts '].flatMap((file) => lines.map((line) => file + line));
  assert.deepEqual(found(), both('Both {"code":"a","name":"aaaa"} directory-kit', 'Code "aaaa" directory-kit', 'Keys {"aaaa":1} directory-kit', 'User "aaaa" directory-kit'));
  assert.match(run(root, '--base', 'main', '--only', 'User').out, /"aaaa"\n.*3.*\n(?: +the same in .*\n)? +leaving out rules that use directory-kit\n/);
  // No value that was tried is a code, so "aaaa" was never accepted.
  put({ 'node_modules/directory-kit/index.js': "exports.taken = (name) => name === 'root';\nexports.isCode = () => false;\n" }, root);
  assert.deepEqual(found(), both('User "aaaa"'));
  assert.deepEqual(json(root, '--base', 'main').notChecked, ['Schemas with a part that accepts nothing that was tried: Code, Both, Keys, Code, Both and 1 more']);
  put({ 'node_modules/directory-kit/index.js': 'exports.taken = (name) => name.length > 3;\nexports.isCode = (text) => text.length < 3;\n' }, root);
  assert.deepEqual(found(), []);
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
    // Two of them, in each file, are what the shape gets later.
    assert.deepEqual([findings, notChecked, compared], [[], [], 50]);
  }
});

test('an object whose keys are constants of a package', () => {
  const source = (zod: string, most: number) => `import { z } from '${zod}';
import { Role } from 'shop-kit';
const SEATS = { [Role.User]: 5, [Role.Admin]: ${most} };
export const seats = z.number().max(SEATS.admin);
const NAMED = { [\`\${Role.Admin}_seats\`]: ${most} };
export const named = z.number().max(NAMED.admin_seats);
const role = z.enum(['user', 'admin']), CONFIG = { levels: { [Role.User]: 1, [Role.Admin]: ${most} } };
export const nested = role.transform((one) => CONFIG.levels[one] ?? 0);
const LEVELS = { [Role.User]: 1, [Role.Admin]: ${most} };
export const level = z.string().transform((one) => LEVELS[one] ?? 0);
const WRITTEN = {};
WRITTEN[Role.User] = 1;
WRITTEN[Role.Admin] = ${most};
export const written = z.string().transform((one) => WRITTEN[one] ?? 0);
const PAIRS = Object.fromEntries([[Role.User, 1], [Role.Admin, ${most}]]);
export const pairs = z.string().transform((one) => PAIRS[one] ?? 0);
const COPY = Object.fromEntries(new Map([[Role.User, 1], [Role.Admin, ${most}]]));
export const copy = z.string().transform((one) => COPY[one] ?? 0);
const CHOSEN = Object.fromEntries([Role.User === 'user' ? ['admin', ${most}] : ['admin', 1]]);
export const chosen = z.string().transform((one) => CHOSEN[one] ?? 0);
const ALLOWED = { [Role.User]: ['read'], [Role.Admin]: ['read', 'write${most}'] };
export const allowed = z.object({ role, action: z.enum(['read', 'write9', 'write5']) }).refine((one) => ALLOWED[one.role]?.includes(one.action));
const map = new Map([[Role.User, 1], [Role.Admin, ${most}]]);
export const inMap = z.string().transform((one) => map.get(one) ?? 0);
export const inside = z.string().transform((one) => ({ [Role.User]: 1, [Role.Admin]: ${most} })[one] ?? 0);
`;
  // The first one is the same in both versions, and no schema uses the labels.
  const others = (zod: string, most: number) => `import { z } from '${zod}';
import { Role } from 'shop-kit';
const INVITED = { [Role.User]: true, [Role.Admin]: false };
export const Invite = z.object({ role: z.enum(['user', 'admin']) }).refine((invite) => ${most === 9 ? "invite.role === 'user'" : 'INVITED[invite.role]'});
export const LABELS = { [Role.User]: 'User', [Role.Admin]: 'Admin' };
export const plain = z.string().max(${most});
export const fields = z.object({ [Role.User]: z.string(), name: z.string().max(${most}) });
`;
  for (const zod of ['zod', 'zod/v3']) {
    const files = (most: number) => ({ 'a.js': source(zod, most), 'b.js': others(zod, most) });
    const root = repository(files(9), files(5));
    const missing = json(root, '--base', 'main');
    assert.deepEqual(brief(missing), ['rejected fields b.js:7 name {"name":"aaaaaa"}', 'rejected plain b.js:6  "aaaaaa"']);
    // All eleven of the first file, and two of the other one.
    assert.deepEqual(missing.notChecked, ['Rules that use shop-kit, which is not installed: seats, named, nested and 10 more']);
    put({ 'node_modules/shop-kit/index.js': "exports.Role = { User: 'user', Admin: 'admin' };\n" }, root);
    const { findings, notChecked } = json(root, '--base', 'main');
    assert.deepEqual([findings.map(({ kind, schema, code }) => [kind, schema, code].join(' ')).sort(), notChecked], [[
      'changed chosen "admin"', 'changed copy "admin"', 'changed inMap "admin"', 'changed inside "admin"', 'changed level "admin"', 'changed nested "admin"', 'changed pairs "admin"', 'changed written "admin"',
      'rejected allowed {"role":"admin","action":"write9"}', 'rejected fields {"user":"a","name":"aaaaaa"}', 'rejected named 6', 'rejected plain "aaaaaa"', 'rejected seats 6',
    ], []]);
  }
});

test('a constant of a package as a key in a class, in a pattern, and for functions such as Object.defineProperty()', () => {
  // Each schema has the name of its file. The limit is behind the key Role.Admin, or it is there if that key is not.
  const forms: Record<string, string> = {
    property: 'class Seats { static [Role.Admin] = _; }\nexport const property = z.number().max(Seats.admin);',
    getter: 'class Seats { static get [Role.Admin]() { return _; } }\nexport const getter = z.number().max(Seats.admin);',
    expression: 'const Seats = class { static [`${Role.Admin}_seats`] = _; };\nexport const expression = z.number().max(Seats.admin_seats);',
    pattern: 'const { [Role.Admin]: most = 100 } = { user: 1, admin: _ };\nexport const pattern = z.number().max(most);',
    inner: 'let most;\n({ levels: { [Role.Admin]: most = 100 } } = { levels: { user: 1, admin: _ } });\nexport const inner = z.number().max(most);',
    parameter: 'const pick = ({ [Role.Admin]: most = 100 }) => most;\nexport const parameter = z.number().max(pick({ user: 1, admin: _ }));',
    define: 'const seats = {};\nObject.defineProperty(seats, Role.Admin, { value: _ });\nexport const define = z.number().max(seats.admin);',
    reflected: 'const seats = Object.create(null);\nReflect.defineProperty(seats, Role.Admin, { value: _ });\nexport const reflected = z.number().max(seats.admin);',
    set: 'const seats = {};\nReflect.set(seats, Role.Admin, _);\nexport const set = z.number().max(seats.admin);',
    nested: 'const seats = { levels: {} };\nReflect.set(seats.levels, Role.Admin, _);\nexport const nested = z.number().max(seats.levels.admin);',
    filled: 'const seats = {};\nfunction fill() { Reflect.set(seats, Role.Admin, _); }\nfill();\nexport const filled = z.number().max(seats.admin);',
    get: 'const most = Reflect.get({ user: 1, admin: _ }, Role.Admin) ?? 100;\nexport const get = z.number().max(most);',
    has: 'export const has = z.number().max(Reflect.has({ admin: true }, Role.Admin) ? _ : 100);',
    descriptor: 'const most = Object.getOwnPropertyDescriptor({ user: 1, admin: _ }, Role.Admin)?.value ?? 100;\nexport const descriptor = z.number().max(most);',
  };
  // With the package, these are the same in both versions.
  const same: Record<string, string> = {
    fallback: 'const { [Role.Admin]: most = _ } = { user: 1, admin: 100 };\nexport const fallback = z.number().max(most);',
    others: 'const { [Role.Admin]: admin, ...rest } = { user: 1, admin: _ };\nexport const others = z.enum(["user", "admin"]).transform((one) => rest[one] ?? 0);',
    unset: 'const seats = { levels: {} };\nReflect.set(seats.levels, Role.Admin, 100);\nexport const unset = z.number().max(seats.levels.admin ?? _);',
    deleted: 'const seats = { user: 1, admin: _ };\nReflect.deleteProperty(seats, Role.Admin);\nexport const deleted = z.enum(["user", "admin"]).transform((one) => seats[one] ?? 0);',
  };
  // The key of a method is mostly there for the package. A class with one, and what is made of it, is still compared without that.
  const model = 'class Model {\n  static [Role.User](one) { return one; }\n  [Role.Admin]() { return this; }\n  constructor() { this.most = _; }\n}\nexport const model = z.number().max(new Model().most);';
  // No package has a say in this one.
  const own = 'class Seats { static ["admin"] = _; static [Symbol.toStringTag] = "Seats"; }\nconst { ["admin"]: most } = Seats;\nexport const own = z.number().max(most);';
  const all = { ...forms, ...same, own, model };
  for (const zod of ['zod', 'zod/v3']) {
    const files = (most: number) => Object.fromEntries(Object.entries(all).map(([name, code]) => [name + '.js', `import { z } from '${zod}';\nimport { Role } from 'shop-kit';\n${code.replaceAll(/(?<!\w)_(?!\w)/g, String(most))}\n`]));
    const root = repository(files(9), files(5));
    const missing = json(root, '--base', 'main');
    assert.deepEqual(missing.findings.map(({ schema }) => schema).sort(), ['model', 'own']);
    const count = Object.keys({ ...forms, ...same }).length;
    assert.match(missing.notChecked.join('\n'), new RegExp(`^Rules that use shop-kit, which is not installed: \\w+, \\w+, \\w+ and ${count - 3} more$`));
    put({ 'node_modules/shop-kit/index.js': "exports.Role = { User: 'user', Admin: 'admin' };\n" }, root);
    const { findings, notChecked } = json(root, '--base', 'main');
    assert.deepEqual([findings.map(({ schema, code }) => schema + ' ' + code).sort(), notChecked], [[...Object.keys(forms), 'own', 'model'].map((name) => name + ' 6').sort(), []]);
  }
});

test('an object with a constant of a package as a key, for .extend()', () => {
  // Only the name of a field is up to the package.
  const named: Record<string, string> = {
    Order: 'const shape = { [Role.User]: z.string() };',
    Tree: 'const shape = { [Role.User]: z.string(), size: z.number(), get inner() { return Tree.optional(); } };',
    Written: 'const shape = {};\nshape[Role.User] = z.string();',
    Listed: 'const shape = Object.fromEntries([[Role.User, z.string()]]);',
    Spread: 'const first = { [Role.User]: z.string() }, shape = { ...first };',
  };
  // The package has a say in whether there is another note. Zod 3 has a finding for these, see #170.
  const chosen: Record<string, string> = {
    Replaced: 'const shape = flags.on ? { note: z.string(), [Role.User]: z.string() } : { [Role.User]: z.string() };',
    Other: 'const shape = flags.off ? { [Role.User]: z.string() } : { note: z.string(), [Role.User]: z.string() };',
    Added: 'const shape = { [Role.User]: z.string() };\nif (!flags.off) shape.note = z.string();',
    AddedFirst: 'const shape = {};\nif (!flags.off) shape.note = z.string();\nshape[Role.User] = z.string();',
    Picked: 'const first = { [Role.User]: z.string() }, shape = flags.off ? first : { note: z.string() };',
    Unpacked: "const shape = { [Role.User]: z.string(), ...more };",
    Paired: "const shape = Object.fromEntries([[Role.User, z.string()], flags.off ? ['a', z.string()] : ['note', z.string()]]);",
  };
  for (const zod of ['zod', 'zod/v3']) {
    const cases = { ...named, ...(zod === 'zod' ? chosen : {}) };
    const files = (most: number) => Object.fromEntries(Object.entries(cases).map(([name, shape]) => [name + '.js', `import { z } from '${zod}';\nimport { Role, flags, more } from 'shop-kit';\n${shape}\nexport const ${name} = z.object({ note: z.string().max(${most}) }).extend(shape);\n${zod === 'zod' && name === 'Order' ? `export const Safe = z.object({ note: z.string().max(${most}) }).refine((one) => one.note).safeExtend(shape);\n` : ''}`]));
    const root = repository(files(9), files(5));
    const found = () => {
      const { findings, notChecked } = json(root, '--base', 'main');
      return [findings.filter(({ schema }) => /^[A-Z]/.test(schema)).map(({ schema, code, missing }) => [schema, code, ...missing].join(' ')).sort(), notChecked];
    };
    const names = ['Listed', 'Order', ...(zod === 'zod' ? ['Safe'] : []), 'Spread', 'Tree', 'Written'];
    const [findings, notChecked] = found();
    assert.deepEqual(findings, names.map((name) => name + ' {"note":"aaaaaa"} shop-kit'));
    assert.equal(notChecked!.filter((one) => one.includes('expected a plain object')).length, zod === 'zod' ? Object.keys(chosen).length : 0);
    put({ 'node_modules/shop-kit/index.js': `const { z } = require('${zod}');\nexports.Role = { User: 'user' };\nexports.flags = { on: true, off: false };\nexports.more = { note: z.string() };\n` }, root);
    assert.deepEqual(found(), [names.map((name) => name + ' {"note":"aaaaaa","user":"a"' + (name === 'Tree' ? ',"size":1}' : '}')), []]);
  }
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

test('what Object.assign() takes from a package', () => {
  /** The same limit as before, now from the package. */
  const same = {
    first: 'const sizes = Object.assign({ name: 5 }, limits);',
    later: 'const sizes = { name: 5 };\nObject.assign(sizes, limits);',
    inside: 'const withDefaults = (given) => Object.assign({ name: 5 }, given), sizes = withDefaults(limits);',
    empty: 'const sizes = Object.assign({}, limits);',
    pairs: 'const sizes = Object.fromEntries(Object.entries(limits));',
    listed: 'const all = [{ name: 5 }, limits], sizes = Object.assign({}, ...all);',
    made: 'class Sizes { name = 5; constructor(given) { Object.assign(this, given); } }\nconst sizes = new Sizes(limits);',
  };
  // In each of these, something shows that the package is in there, or what it has does not matter.
  const others = (most: number) => `export const titled = Object.assign(z.string().max(${most}), { title: limits.name });
export const all = z.object({ marked: Object.assign(z.string().max(${most}), limits) });
export const fields = z.object(Object.assign({ note: z.string().max(${most}) }, shape));
export const more = z.object({ note: z.string().max(${most}) }).extend(Object.assign({}, shape));
const first = { [limits.key]: z.number().optional() }, copy = Object.assign({}, first);
export const named = z.object({ note: z.string().max(${most}) }).extend(copy);
`;
  const files = (zod: string, isNew: boolean): Files => {
    const start = `import { z } from '${zod}';\nimport { limits, shape } from 'shop-kit';\n`;
    return {
      ...Object.fromEntries(Object.entries(same).map(([name, code]) => [name + '.js', start + (isNew ? code + '\n' : '') + 'export const ' + name + ' = z.string().max(' + (isNew ? 'sizes.name' : 9) + ');\n'])),
      'lost.js': start + 'const sizes = Object.assign({ name: 100 }, limits);\nexport const lost = z.string().max(' + (isNew ? 'sizes.name' : 100) + ');\n',
      'others.js': start + others(isNew ? 5 : 9),
    };
  };
  for (const zod of ['zod', 'zod/v3']) {
    const root = repository(files(zod, false), files(zod, true));
    const found = () => {
      const { findings, notChecked } = json(root, '--base', 'main', '--forward');
      return [[...new Set(findings.map(({ schema, code }) => schema + ' ' + code))].sort(), notChecked];
    };
    const expected = ['all {"marked":"aaaaaa"}', 'fields {"note":"aaaaaa"}', 'more {"note":"aaaaaa"}', 'named {"note":"aaaaaa"}', 'titled "aaaaaa"', 'titled.assign "aaaaaa"'];
    const [findings, notChecked] = found();
    assert.deepEqual(findings, expected, zod);
    // The eight whose limit is up to the package, and the three with fields from it.
    assert.match(notChecked!.join('\n'), /^Rules that use shop-kit, which is not installed: \w+, \w+, \w+ and 8 more$/m);
    put({ 'node_modules/shop-kit/index.js': `const { z } = require('${zod}');\nexports.limits = { name: 9, key: 'size' };\nexports.shape = { size: z.number().optional() };\n` }, root);
    assert.deepEqual(found(), [[...expected.slice(0, 2), 'lost "aaaaaaaaaa"', ...expected.slice(2)], []], zod);
  }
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

test('an old build next to its sources, which git ignores', () => {
  const max = (from: string) => "import { z } from 'zod';\nimport { most } from '" + from + "';\nexport const text = z.string().max(most);\n";
  const limit = (most: number) => 'export const most: number = ' + most + ';\n';
  /** What imports the limit, what it is written in, and what was built from that. */
  const cases: Record<string, [from: string, source: string, built: string, others?: Files]> = {
    near: ['./most.js', 'most.ts', 'most.js'],
    module: ['./most.mjs', 'most.mts', 'most.mjs'],
    common: ['./most.cjs', 'most.cts', 'most.cjs'],
    markup: ['./most.js', 'most.tsx', 'most.js'],
    kept: ['./most.jsx', 'most.tsx', 'most.jsx'],
    folder: ['./most/index.js', 'most/index.ts', 'most/index.js'],
    alias: ['@/most.js', 'src/most.ts', 'src/most.js', { 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}' }],
    referred: ['@/most.js', 'src/most.ts', 'src/most.js', { 'tsconfig.json': '{"references":[{"path":"./tsconfig.app.json"}]}', 'tsconfig.app.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}' }],
    inner: ['#most', 'src/most.ts', 'src/most.js', { 'package.json': '{"name":"inner","imports":{"#most":"./src/most.js"}}' }],
    outer: ['@acme/most', 'lib/most.ts', 'lib/most.js', { 'package.json': '{"name":"@acme/most","exports":"./lib/most.js"}' }],
    outerCommon: ['@acme/common', 'src/most.cts', 'src/most.cjs', { 'package.json': '{"name":"@acme/common","exports":"./src/most.cjs"}' }],
  };
  const each = (files: (one: (typeof cases)[string]) => Files): Files => Object.assign({}, ...Object.entries(cases).map(([name, one]) => prefixed(name, files(one))));
  const ignored = 'node_modules\n' + Object.entries(cases).map(([name, [, , built]]) => '/' + name + '/' + built + '\n').join('');
  const start = (after: number, note: string, built: number) => repository(
    { '.gitignore': ignored, ...each(([from, source, , others]) => ({ 'a.ts': max(from), [source]: limit(9), ...others })) },
    each(([from, source, output]) => ({ 'a.ts': max(from) + note, [source]: limit(after), [output]: output.endsWith('.cjs') ? 'exports.most = ' + built + ';\n' : 'export const most = ' + built + ';\n' })),
  );
  const found = (root: string, ...args: string[]) => json(root, ...args).findings.map(({ file, code }) => file + ' ' + code).sort();

  const changed = start(5, '', 9);
  assert.deepEqual(found(changed, '--base', 'main'), Object.keys(cases).map((name) => name + '/a.ts "aaaaaa"').sort());
  assert.deepEqual(json(changed, '--base', 'main').findings.find(({ file }) => file === 'near/a.ts')!.through, ['near/most.ts']);
  assert.deepEqual(found(start(9, '// Changed\n', 5), '--base', 'main'), []);
  // An installation links the package, so that esbuild finds it as well.
  mkdirSync(join(changed, 'node_modules/@acme'));
  symlinkSync(join(changed, 'outer'), join(changed, 'node_modules/@acme/most'), 'junction');
  assert.deepEqual(found(changed, '--base', 'main', '--only', 'outer/a.ts'), ['outer/a.ts "aaaaaa"']);
});

test('what an old build is not used for, and what it still is', () => {
  const limit = (most: number) => 'export const most = ' + most + ';\n';
  const text = (from: string) => "import { z } from 'zod';\nimport { most } from '" + from + "';\nexport const text = z.string().max(most);\n";
  // A schema that extends another one changes with it.
  const base = (most: number) => "import { z } from 'zod';\nexport const Base = z.object({ a: z.string().max(" + most + ') });\n';
  const more = "import { z } from 'zod';\nimport { Base } from './base.js';\nexport const More = Base.extend({ b: z.string() });\n";
  const extended = repository({ '.gitignore': 'node_modules\nsrc/*.js\n', 'src/base.ts': base(9), 'src/more.ts': more }, { 'src/base.ts': base(5), 'src/base.js': base(9) });
  assert.deepEqual(brief(json(extended, '--base', 'main')).map((line) => line.split(' ')[1]), ['Base', 'More']);

  // The aliases are only in the working tree, so both versions look there.
  const aliases = '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}';
  const generated = repository({ '.gitignore': 'node_modules\ntsconfig.json\nsrc/*.js\n', 'src/most.ts': limit(9), 'src/a.ts': text('@/most.js') }, { 'tsconfig.json': aliases, 'src/most.ts': limit(5), 'src/most.js': limit(5) });
  assert.deepEqual(brief(json(generated, '--base', 'main')), ['rejected text src/a.ts:3  "aaaaaa"']);

  // One that is under version control is used if it is asked for, whatever is next to it.
  const both = repository({ 'most.js': limit(9), 'most.ts': limit(1), 'a.ts': text('./most.js') }, { 'most.js': limit(5) });
  assert.deepEqual(brief(json(both, '--base', 'main')), ['rejected text a.ts:3  "aaaaaa"']);

  // Without a source under version control, both versions use what is there. A folder of the same name is not its source.
  const alone = repository({ '.gitignore': 'node_modules\nmost.js\n', 'most/index.ts': limit(9), 'a.ts': text('./most.js') }, { 'most.js': limit(5), 'a.ts': text('./most.js') + '// Changed\n' });
  const { findings, notChecked } = json(alone, '--base', 'main');
  assert.deepEqual([findings, notChecked], [[], []]);
});

test('a source that is used in place of its old build is compiled as its tsconfig.json says', () => {
  const text = "import { z } from 'zod';\nimport { most } from './most.js';\nexport const text = z.string().max(most);\n";
  const found = (options: string, before: string, after: string, others: Files = {}) => {
    const root = repository({ '.gitignore': 'node_modules\nmost.js\n', 'tsconfig.json': '{"compilerOptions":' + options + '}', 'most.ts': before, 'a.ts': text, ...others }, { 'most.ts': after, 'most.js': 'export const most = 9;\n', 'a.ts': text + '// Changed\n' });
    const { findings, notChecked } = json(root, '--base', 'main');
    return [findings.map(({ code }) => code), notChecked];
  };
  // Each of these gives another limit, or none, if the setting is not known.
  const decorated = (name: string, most: number) => 'const limits = new Map<unknown, number>();\nconst ' + name + ' = (most: number) => (target: object, _: string) => void limits.set(target.constructor, most);\nclass Name { @' + name + '(' + most + ") text = ''; }\nexport const most = limits.get(Name)!;\n";
  for (const name of ['Max', '$Max', 'Größe']) assert.deepEqual(found('{"experimentalDecorators":true}', decorated(name, 9), decorated(name, 5)), [['"aaaaaa"'], []], name);
  const assigned = 'class A { most = 5; set limit(most: number) { this.most = most; } }\nclass B extends A { limit = 9; }\nexport const most = new B().most;\n';
  for (const options of ['{"useDefineForClassFields":false}', '{"target":"es2020"}', '{"target":"es2020","experimentalDecorators":true}']) assert.deepEqual(found(options, assigned, assigned), [[], []], options);
  assert.deepEqual(found('{"target":"es2022"}', assigned.replace('5', '9').replace('9; }\nexport', '5; }\nexport'), assigned), [['"aaaaaa"'], []]);
  const effect = "import { unused } from './effect';\nimport { state } from './state';\nexport const most = state.most;\n";
  assert.deepEqual(found('{"verbatimModuleSyntax":true}', effect, effect, { 'state.ts': 'export const state = { most: 5 };\n', 'effect.ts': "import { state } from './state';\nstate.most = 9;\nexport const unused = 1;\n" }), [[], []]);
  // A type that is passed on is no missing value.
  const types = (most: number) => "import { Kind } from './kind';\nexport { Kind };\nexport const most = " + most + ';\n';
  for (const more of ['', 'class A { a = 1; }\n']) assert.deepEqual(found('{"target":"es2020"}', types(9) + more, types(5) + more, { 'kind.ts': 'export type Kind = 1;\n' }), [['"aaaaaa"'], []]);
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

test('a version of Zod in which two of its names lead to the same classes', () => {
  // This is how it is in 3.25. The Zod 4 in the other tests has classes of its own for each.
  const same = (root: string) => {
    const zod = join(root, 'node_modules/zod');
    const v3 = join(realpathSync(zod), 'v3');
    rmSync(zod, { recursive: true });
    cpSync(v3, join(zod, 'v3'), { recursive: true });
    put({
      'node_modules/zod/package.json': '{"name":"zod","version":"3.25.76","type":"module","exports":{".":"./index.js","./v3":"./v3/index.js"}}',
      'node_modules/zod/index.js': "export * from './v3/index.js';\nexport { default } from './v3/index.js';\n",
      // Like zod-to-json-schema, this one asks for zod/v3 whatever the project does.
      'node_modules/zod-to-words/package.json': '{"name":"zod-to-words","type":"module","main":"index.js"}',
      'node_modules/zod-to-words/index.js': "import { ZodFirstPartyTypeKind } from 'zod/v3';\nexport const wordFor = (schema) => (schema._def.typeName === ZodFirstPartyTypeKind.ZodObject ? 'object' : 'other');\n",
    }, root);
    return json(root, '--base', 'main');
  };
  const name = (most: number) => "import { z } from 'zod';\nexport const Name = z.string().max(" + most + ');\n';
  const direct = same(repository({ 'name.ts': name(9), 'age.ts': "import { z } from 'zod/v3';\nexport const Age = z.number();\n" }, { 'name.ts': name(5) }));
  assert.deepEqual([brief(direct), direct.notChecked], [['rejected Name name.ts:2  "aaaaaa"'], []]);

  const search = (most: number) => `import { z } from 'zod';
import { wordFor } from 'zod-to-words';
import { entity } from 'entities';
export const Search = z.object({ query: z.string().max(${most}) });
export const word = wordFor(Search);
export const List = z.object({ all: z.record(z.string(), entity('user')), n: z.number().max(${most}) });
`;
  const { findings, notChecked } = same(repository({ 'a.ts': search(9) }, { 'a.ts': search(5) }));
  assert.deepEqual(findings.map(({ schema, code, missing }) => [schema, code, missing]), [['Search', '{"query":"aaaaaa"}', []], ['List', '{"all":{},"n":6}', ['entities']]]);
  assert.deepEqual(notChecked, ['Rules that use entities, which is not installed: List']);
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

  const commandOf = ({ notChecked }: { notChecked: string[] }) => /--zod (\S+)$/.exec(notChecked[0]!)?.[1];
  const app = (range: string, note = ''): Files => ({ 'package.json': '{"name":"app","dependencies":{"zod":"' + range + '"}}', 'a.ts': schema + note });
  // The new version is not installed yet.
  const early = repository(app('^3.23.8'), app('^4.6.0', '// changed\n'));
  rmSync(join(early, 'node_modules/zod'), { recursive: true });
  installZod3(early);
  assert.equal(commandOf(json(early, '--base', 'main')), '3.23.8..4.6.0');
  // Two commits from before the version that is installed now.
  const past = repository(app('^3.22.4'), app('^3.23.8', '// changed\n'));
  git(past, 'commit', '-qam', 'two');
  assert.equal(commandOf(json(past, 'main..change')), '3.22.4..3.23.8');
  // Another package stays on Zod 3, and changes as well.
  const files = (range: string, note = ''): Files => ({ ...packages(range), 'b/package.json': '{"name":"b","dependencies":{"zod":"^3.23.8"}}', 'a/a.ts': schema + note, 'b/b.ts': schema + note });
  const both = repository(files('^3.23.8'), files('^4.1.0', '// changed\n'));
  installZod3(join(both, 'b'));
  const { zod, notChecked } = json(both, '--base', 'main');
  const four = zod.newer.map(({ version }) => version).find((version) => version !== '3.25.76');
  assert.deepEqual([zod.newer.length, commandOf({ notChecked })], [2, '3.23.8..' + four]);
});

test('the version that is proposed for an upgrade of Zod fits the new range', () => {
  const proposed = (range: string, ...versions: string[]) => {
    const report: Report = {
      only: [], modules: 1, affected: 1, checked: [], failed: [], lost: [], gone: [], added: [], foreign: [], stuck: [], local: [], tests: [], unread: [], absent: [], submodules: [], available: new Set(), present: new Set(),
      zod: { older: [], newer: versions.map((version) => ({ version, installed: true })) }, ranges: { older: '^3.22.4', newer: range },
    };
    return /--zod 3\.22\.4\.\.(\S+)$/.exec(unchecked(report)[0]!)?.[1];
  };
  // Which one is first depends on the file that esbuild gets to first.
  for (const versions of [['3.25.76', '4.1.12', '4.6.7'], ['4.6.7', '4.1.12', '3.25.76']]) {
    const cases: [range: string, version: string][] = [
      ['^4.1.0', '4.6.7'], ['^4.6.8', '4.6.8'], ['~4.1.0', '4.1.12'], ['~4.2.0', '4.2.0'], ['4.1.0', '4.1.0'], ['4.1.12', '4.1.12'], ['=v4.1.12', '4.1.12'], ['4', '4.6.7'], ['4.1', '4.1.12'], ['4.1.x', '4.1.12'], ['~3', '3.25.76'],
      ['>=3.25.0', '4.6.7'], ['>=3.25.0 <4', '3.25.76'], ['>=3.25.0 <=4.1', '4.1.12'], ['>4.1 <5', '4.6.7'], ['3.25.0 - 4.2.0', '4.1.12'], ['^3.25.0 || ^4.0.0', '4.6.7'], ['^3.24.0||~4.1.0', '4.1.12'],
      ['npm:zod@^3.25.0', '3.25.76'], ['workspace:^4.1.0', '4.6.7'], ['latest', '4.6.7'], ['*', '4.6.7'],
    ];
    assert.deepEqual(cases.map(([range]) => [range, proposed(range, ...versions)]), cases);
  }
  // npm only takes a version from before a release if the range names one of the same release.
  const early: [range: string, installed: string[], version: string][] = [
    ['^4.0.0', ['4.0.0-beta.2'], '4.0.0'], ['>=3.25.0', ['4.0.0-beta.2'], '3.25.0'], ['^4.0.0-beta.1', ['4.1.0-beta.2'], '4.0.0-beta.1'], ['^4.0.0-beta.1 || ^3.25.0', ['4.0.0-beta.2'], '4.0.0-beta.2'],
    ['^4.0.0-beta.2', ['4.0.0-beta.1'], '4.0.0-beta.2'], ['4.0.0-beta.1', ['4.0.0-beta.2'], '4.0.0-beta.1'], ['<=4.0.0-beta.2', ['4.0.0-beta.1', '4.0.0-beta.3'], '4.0.0-beta.1'],
    ['^4.0.0-beta.1', ['4.0.0-beta.2', '4.0.0-beta.10'], '4.0.0-beta.10'], ['^4.0.0-beta.1', ['4.0.0', '4.0.0-beta.2'], '4.0.0'],
    ['canary', ['4.0.0-beta.2'], '4.0.0-beta.2'],
  ];
  for (const sorted of [(all: string[]) => all, (all: string[]) => all.toReversed()]) assert.deepEqual(early.map(([range, installed]) => [range, installed, proposed(range, ...sorted(installed))]), early);
});

test('an upgrade of Zod in one package of a monorepo, while another one stays on Zod 3', () => {
  const update = "import { z } from 'zod';\nexport const Update = z.object({ archived: z.boolean().default(false) }).partial();\n";
  const files = (range: string, note = ''): Files => ({
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/api/package.json': '{"name":"api","dependencies":{"zod":"^3.23.8"}}',
    'packages/api/id.ts': "import { z } from 'zod';\nexport const Id = z.string();\n",
    'packages/web/package.json': '{"name":"web","dependencies":{"zod":"' + range + '"}}',
    'packages/web/update.ts': update + note,
  });
  const root = repository(files('^3.23.8'), files('^4.1.0', '// changed\n'));
  installZod3(join(root, 'packages/api'));
  const { compared, notChecked, zod } = json(root, '--base', 'main');
  const four = zod.newer[0]!.version;
  assert.match(four, /^4\./);
  assert.deepEqual([compared, zod.older.map(({ version }) => version), zod.newer.map(({ version }) => version)], [1, [four], [four]]);
  assert.deepEqual(notChecked, ['The upgrade of Zod from ^3.23.8 to ^4.1.0, as both versions ran on ' + four + '. To compare them: --zod 3.23.8..' + four]);
});

test('an upgrade of Zod that only some files were compared on, as nothing is installed', () => {
  const update = "import { z } from 'zod';\nexport const Update = z.object({ archived: z.boolean().default(false) }).partial();\n";
  const user = "import { z } from 'zod';\nexport const User = z.object({ name: z.string() });\n";
  const files = (range: string): Files => ({
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/web/package.json': '{"name":"web","dependencies":{"zod":"' + range + '"}}',
    'packages/web/update.ts': update,
    'packages/web/user.ts': user,
    // This one stays where it is, so nobody has to look at it.
    'packages/api/package.json': '{"name":"api","dependencies":{"zod":"^3.23.8"}}',
    'packages/api/id.ts': "import { z } from 'zod';\nexport const Id = z.string();\n",
  });
  const root = repository(files('^3.23.8'), { ...files('^4.1.0'), 'packages/web/user.ts': user + '// changed\n' });
  rmSync(join(root, 'node_modules'), { recursive: true });
  const upgrades = ({ notChecked }: { notChecked: string[] }) => notChecked.filter((gap) => gap.startsWith('The upgrade'));
  const some = json(root, '--base', 'main');
  assert.deepEqual([some.compared, brief(some)], [1, []]);
  assert.deepEqual(upgrades(some), ['The upgrade of Zod from ^3.23.8 to ^4.1.0, in the files that were not compared on both. To compare them: --zod 3.23.8..4.1.0']);

  put({ 'packages/web/update.ts': update + '// changed\n' }, root);
  const all = json(root, '--base', 'main');
  assert.deepEqual([all.compared, brief(all)], [2, ['changed Update packages/web/update.ts:2 archived {}']]);
  assert.deepEqual(upgrades(all), []);

  // The same schemas in files with other names, too different for git to see that they are the same.
  put({ 'packages/web/update.ts': null, 'packages/web/user.ts': null, 'packages/web/all.ts': update + user.split('\n')[1] + '\n' }, root);
  const moved = json(root, '--base', 'main');
  assert.deepEqual([moved.compared, brief(moved)], [2, ['changed Update packages/web/all.ts:2 archived {}']]);
  assert.deepEqual(upgrades(moved), []);
});

test('a change in a package on Zod 3 while another one is on Zod 4', () => {
  const orders = (text: string) => "import { z } from 'zod';\nexport const User = z.object({ name: " + text + ' });\nexport const Order = z.object({ note: ' + text + ', amount: z.number() });\n';
  const files = (text: string): Files => ({
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/api/package.json': '{"name":"api","dependencies":{"zod":"^3.23.8"}}',
    'packages/api/order.ts': orders(text),
    'packages/web/package.json': '{"name":"web","dependencies":{"zod":"^4.1.0"}}',
    'packages/web/id.ts': "import { z } from 'zod';\nexport const Id = z.string();\n",
  });
  const root = repository(files('z.string()'), files('z.string().max(5)'));
  installZod3(join(root, 'packages/api'));
  const isRight = () => {
    const { out } = run(root, '--base', 'main');
    assert.match(out, /^ {2}User .*\n.*\n {4}name: /m);
    assert.match(out, /^ {2}Order .*\n.*\n {4}note: /m);
    assert.doesNotMatch(out, /the same in/);
    assert.match(out, / s, Zod 3\.25\.76\. This is/);
  };
  isRight();
  // Then only the old version has a file on Zod 4.
  rmSync(join(root, 'packages/web/id.ts'));
  isRight();
});

/** Puts a Zod like 3.24 into a directory, which has no other module than the main one. */
function installOldZod(root: string): string {
  const zod = join(root, 'node_modules/zod');
  installZod(root);
  const v3 = join(realpathSync(zod), 'v3');
  rmSync(zod, { recursive: true });
  cpSync(v3, zod, { recursive: true });
  return put({ 'node_modules/zod/package.json': '{"name":"zod","version":"3.24.1","type":"module","exports":{".":"./index.js"}}' }, root);
}

test('an import that one of two versions of Zod does not have', async () => {
  const settings = "import { z } from 'zod';\nexport const Settings = z.object({ archived: z.boolean().default(false) }).partial();\n";
  const files: Files = {
    'package.json': '{"name":"app","type":"module"}',
    'settings.ts': settings,
    'legacy.ts': "import { z } from 'zod/v3';\nexport const Legacy = z.string().max(9);\n",
    'common.cjs': "const { z } = require('zod/v3');\nexports.Common = z.string().max(9);\n",
    'small.ts': "import * as z from 'zod/mini';\nexport const Small = z.string();\n",
    'contact.ts': "import { z } from 'zod';\nimport { isShort } from 'zod-kit';\nexport const Contact = z.object({ size: z.number().refine((size) => isShort(size)), kind: z.literal(6).optional() });\n",
  };
  const root = installZod(put(files));
  put({
    'node_modules/zod-kit/package.json': '{"name":"zod-kit","type":"module","main":"index.js"}',
    'node_modules/zod-kit/index.js': "import { z } from 'zod/v4';\nconst Short = z.number().max(4);\nexport const isShort = (size) => Short.safeParse(size).success;\n",
  }, root);
  const tree = { root, files: Object.keys(files), installed: root };
  const old = { ...tree, zod: installOldZod(put({})) };
  const sources = await candidates(tree);
  const compared = async (older: typeof tree, newer: typeof tree) => {
    const report = await check({ older, newer, files: { older: sources, newer: sources }, sameCode: true, renamed: {}, constants: {}, only: [], most: 2000, work: realpathSync.native(put({})) });
    return [report.checked.flatMap(({ schema, comparison }) => comparison.findings.map(({ kind }) => kind + ' ' + schema.name)), unchecked(report).sort()];
  };
  const gaps = (where: string) => [
    'Rules that use zod-kit, where something failed (zod-kit/index.js: Zod has no module called zod/v4): Contact',
    ...[['common.cjs', 'zod/v3'], ['legacy.ts', 'zod/v3'], ['small.ts', 'zod/mini']].map(([file, path]) => file + ' did not load' + where + ': Zod has no module called ' + path),
  ];
  assert.deepEqual(await compared(old, tree), [['changed Settings'], gaps(' in the old version')]);
  assert.deepEqual(await compared(tree, old), [['changed Settings'], gaps('')]);
});

test('an import that no version of Zod has, and one that only the installed Zod does not have', () => {
  const source = (zod: string, most: number) => `import * as z from '${zod}';\nexport const Name = z.object({ name: z.string().check(z.maxLength(${most})) });\n`;
  const next = "import { z } from 'zod/v5';\nexport const Next = z.string();\n";
  const root = repository({ 'name.ts': source('zod/mini', 9), 'next.ts': next }, { 'name.ts': source('zod/mini', 5), 'next.ts': next + '// changed\n' });
  rmSync(join(root, 'node_modules/zod'), { recursive: true });
  installOldZod(root);
  const result = json(root, '--base', 'main');
  assert.deepEqual(brief(result), ['rejected Name name.ts:2 name {"name":"aaaaaa"}']);
  assert.match(result.notChecked.join('\n'), /^next\.ts did not load: Zod has no module called zod\/v5\nZod is not installed here, so this ran on the copy that comes with stillparses, version 4[\d.]+$/);

  const { code, out, err } = run(repository({ 'next.ts': next }, { 'next.ts': next + '// changed\n' }), '--base', 'main');
  assert.deepEqual([code, err], [2, '']);
  assert.match(out, /next\.ts did not load: Zod has no module called zod\/v5/);
});
