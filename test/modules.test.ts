import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, symlinkSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { brief, git, installZod, installZod3, json, prefixed, put, repository, run, type Files, type Json } from './project.ts';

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
    assert.equal(missing.notChecked[0], 'Schemas from choice-kit, which is not installed: forms, chosen, derived and 4 more');
    // Only the limit of this one is up to the package.
    assert.deepEqual(json(root, '--base', 'main', '--only', 'filtered').notChecked[0], 'Rules that use choice-kit, which is not installed: filtered');
    // An object like this counts as one, whatever is in it.
    assert.deepEqual(json(root, '--base', 'main', '--only', 'chosen.User').notChecked[0], 'Schemas from choice-kit, which is not installed: chosen');

    put({ 'node_modules/choice-kit/index.js': "exports.flags = { wide: false, debug: false, on: true };\nexports.KINDS = ['a', 'b'];\nexports.MASK = { name: true };\nexports.columns = 3;\nexports.prefix = 'crm';\nexports.isAllowed = (kind) => kind !== 'c';\n" }, root);
    const { findings, notChecked } = json(root, '--base', 'main');
    assert.deepEqual(findings.map(({ schema, code }) => schema + ' ' + code).sort(), [
      ...['User', 'chosen.User', 'derived', 'forms.User', 'kinds.a', 'kinds.b', 'member', 'shown'].map((name) => name + ' {"name":"aaaaaa"}'),
      'event {"type":"a","name":"aaaaaa"}', 'event {"type":"b","name":"aaaaaa"}', 'extra {"a":1,"undeclaredKey":"aaaaaa"}', 'fields.b "aaaaaa"', 'filtered "aaaaaa"', 'form {"a":"a","b":"aaaaaa"}',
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
      'Schemas from choice-kit, which is not installed: Team, first, others and 4 more', 'Rules that use choice-kit, which is not installed: sum, file, tag and 1 more',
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

test('what a package decides in a getter, in a function, in a generator, after an await and with an error', () => {
  const source = (zod: string, most: number) => `import { z } from '${zod}';
import { flags } from 'flag-kit';
const limits = { get most() { return flags.wide ? 100 : ${most}; } };
export const getter = z.string().max(limits.most);
export const shape = z.object({ get a() { return z.string().max(flags.wide ? 100 : ${most}); } });
let changed = 100;
const narrow = () => { if (!flags.wide) changed = ${most}; };
narrow();
export const variable = z.string().max(changed);
let skipped = 100;
const skip = () => { skipped = ${most}; }, skipAll = () => skip();
if (!flags.wide) skipAll();
export const uncalled = z.string().max(skipped);
const state = { most: 100 }, reduce = () => { if (!flags.wide) state.most = ${most}; };
reduce();
export const field = z.string().max(state.most);
function* sizes() { yield 'a'; if (!flags.wide) yield 'b${most}'; }
export const generator = z.enum([...sizes()]);
const waiting = sizes();
export const later = z.enum([...waiting]);
${zod === 'zod' ? `function* numbers() { yield 1; if (!flags.wide) yield ${most}; }\nexport const literal = z.literal([...numbers()]);` : ''}
const isWide = async () => flags.wide;
export const awaited = z.string().max((await isWide()) ? 100 : ${most});
const mostOf = async () => { await null; return flags.wide ? 100 : ${most}; }, promise = mostOf();
export const promised = z.string().max(await promise);
let least = 100;
try { flags.check('wide'); } catch { least = ${most}; }
export const caught = z.string().max(least);
const check = () => flags.check('wide'), attempt = () => { try { check(); return 100; } catch { return ${most}; } };
export const attempted = z.string().max(attempt());
let choices = 0;
for (const one of z.enum(['a', ...(flags.wide ? ['b'] : [])]).options) choices++;
export const counted = z.string().max(choices + ${most});
`;
  for (const zod of ['zod', 'zod/v3']) {
    const root = repository({ 'a.js': source(zod, 9) }, { 'a.js': source(zod, 5) });
    const missing = json(root, '--base', 'main');
    const names = ['getter', 'shape', 'variable', 'uncalled', 'field', 'generator', 'later', ...(zod === 'zod' ? ['literal'] : []), 'awaited', 'promised', 'caught', 'attempted', 'counted'];
    // The list of choices that the loop goes over is one more. It has no name, and it is the same in both versions.
    assert.deepEqual([missing.findings, missing.notChecked], [[], ['Rules that use flag-kit, which is not installed: getter, shape, variable and ' + (names.length + 1 - 3) + ' more']]);
    put({ 'node_modules/flag-kit/index.js': "exports.flags = { wide: false, check(name) { throw new Error(name + ' is off'); } };\n" }, root);
    const { findings, notChecked } = json(root, '--base', 'main');
    const payloads: Record<string, string> = { shape: '{"a":"aaaaaa"}', generator: '"b9"', later: '"b9"', literal: '9', counted: '"aaaaaaa"' };
    assert.deepEqual([findings.map(({ schema, code }) => schema + ' ' + code), notChecked], [names.map((name) => name + ' ' + (payloads[name] ?? '"aaaaaa"')), []]);
  }
});

test('what functions do to a variable of the module when a package has a say in it', () => {
  const kit = "exports.flags = { wide: false, check(name) { throw new Error(name + ' is off'); } };\n";
  const narrow = (most: number) => `let most = 100;\nconst narrow = () => { if (!flags.wide) most = ${most}; return 1; }, set = (value) => { most = value; };\n`;
  const cases: Record<string, (most: number) => string> = {
    kept: (most) => narrow(most) + 'export const done = narrow();',
    inside: (most) => narrow(most) + 'export const done = [narrow()];',
    inSchema: (most) => narrow(most) + 'export const other = z.number().max(narrow());',
    given: (most) => narrow(most) + `set(flags.wide ? 100 : ${most});`,
    chosen: (most) => narrow(most) + `export const done = flags.wide ? 1 : set(${most});`,
    written: (most) => `let most = 100;\nexport const done = flags.wide ? 1 : (most = ${most});`,
    merged: (most) => `const limits = { most: 100 };\nexport const done = flags.wide ? 1 : Object.assign(limits, { most: ${most} });\nconst most = limits.most;`,
    alias: (most) => narrow(most) + 'const other = narrow;\nother();',
    instance: (most) => `let most = 100;\nclass Limits { narrow() { if (!flags.wide) most = ${most}; } }\nconst limits = new Limits();\nlimits.narrow();`,
    awaited: (most) => `const isWide = async () => { await null; return flags.wide; }, one = isWide(), two = isWide();\nconst [isOne] = await Promise.all([one]), most = await two.then((value) => value || isOne ? 100 : ${most});`,
    passed: (most) => `const isWide = async () => { await null; return flags.wide; }, one = isWide();\nconst most = (await one.catch(() => false).finally(() => {})) ? 100 : ${most};`,
    handed: (most) => `class Task extends Promise { finally() { return { then: (use, fail) => super.then(use, fail) }; } }\nconst one = Task.resolve().then(() => flags.wide);\nconst most = (await one.finally(() => {})) ? 100 : ${most};`,
    itself: (most) => `const one = (async () => { await null; return flags.wide; })();\none.finally = function () { return this; };\nconst most = (await one.finally(() => {})) ? 100 : ${most};`,
    derived: (most) => `class Task extends Promise { catch(use) { return super.then(undefined, use); } }\nconst one = Task.resolve().then(() => flags.wide);\nconst most = (await one.catch(() => false)) ? 100 : ${most};`,
    rejected: (most) => `let most = 100;\nconst check = async () => { await null; flags.check('wide'); };\ntry { await check(); } catch { most = ${most}; }`,
  };
  const files = (most: number) => Object.fromEntries(Object.entries(cases).map(([name, make]) => [name + '.js', `import { z } from 'zod';\nimport { flags } from 'flag-kit';\n${make(most)}\nexport const ${name} = z.string().max(most);\n`]));
  const root = repository(files(9), files(5));
  const missing = json(root, '--base', 'main');
  assert.deepEqual([missing.findings, missing.notChecked.length], [[], 1]);
  assert.match(missing.notChecked[0]!, /^Rules that use flag-kit, which is not installed: \w+, \w+, \w+ and 13 more$/);
  put({ 'node_modules/flag-kit/index.js': kit }, root);
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual([findings.map(({ schema, code }) => schema + ' ' + code).sort(), notChecked], [Object.keys(cases).map((name) => name + ' "aaaaaa"').sort(), []]);
});

test('a getter for an item of a list that is looked through', () => {
  const start = `const limits = { get most() { return flags.wide ? 1 : 2; } };\nconst options = [];\nObject.defineProperty(options, 0, { get: () => limits.most });\n`;
  const unknown: Record<string, (most: number) => string> = {
    includes: (most) => start + `export const S = z.string().max(options.includes(2) ? 9 : ${most});`,
    indexOf: (most) => start + `export const S = z.string().max(options.indexOf(2) === 0 ? 9 : ${most});`,
    // The first question is no reason to take the list for one without a stand-in.
    twice: (most) => start + `const isOne = options.includes(3);\nexport const S = z.string().max(options.includes(2) ? 9 : ${most});`,
    frozen: (most) => start + `options.push(flags.wide ? 3 : 4);\nObject.freeze(options);\nexport const S = z.string().max(options.includes(2) && options.includes(4) ? 9 : ${most});`,
    renamed: (most) => start + `options.has = Array.prototype.includes;\nexport const S = z.string().max(options.has(2) ? 9 : ${most});`,
  };
  const simple = 'const options = [];\nObject.defineProperty(options, 0, { get: () => 2, enumerable: true });\n';
  const known: Record<string, (most: number) => string> = {
    // Only an item that nobody gets to is up to the package.
    before: (most) => `const options = [2];\nObject.defineProperty(options, 1, { get: () => (flags.wide ? 1 : 2) });\nexport const S = z.string().max(options.includes(2) ? ${most} : 100);`,
    reads: (most) => `let reads = 0;\nconst options = [];\nObject.defineProperty(options, 0, { get: () => ++reads });\nObject.defineProperty(options, 1, { get: () => ++reads });\noptions.push(flags.wide);\nexport const other = options.includes(1);\nexport const S = z.string().max(reads + ${most} - 1);`,
    // A method of the project gets the list itself.
    own: (most) => `class Limits extends Array { #most = ${most}; includes() { return this.#most; } }\nconst options = new Limits();\nObject.defineProperty(options, 0, { get: () => 1 });\nexport const S = z.string().max(options.includes(1));`,
    // The files share one Array.prototype, so each of these cleans up.
    added: (most) => simple + `Array.prototype.has = function (one) { return Object.values(this).includes(one); };\nexport const S = z.string().max(options.has(2) ? ${most} : 100);\ndelete Array.prototype.has;`,
    readOnce: (most) => simple + `let reads = 0;\nObject.defineProperty(Array.prototype, 'has', { configurable: true, get() { reads++; return () => true; } });\noptions.has(2);\nexport const S = z.string().max(reads === 1 ? ${most} : 100);\ndelete Array.prototype.has;`,
    unbound: (most) => simple + `options.has = Object.assign((one) => one === 2, { bind: null });\nexport const S = z.string().max(options.has(2) ? ${most} : 100);`,
  };
  const files = (most: number) => Object.fromEntries(Object.entries({ ...unknown, ...known }).map(([name, make]) => [name + '.js', `import { z } from 'zod';\nimport { flags } from 'flag-kit';\n${make(most)}\n`]));
  const root = repository(files(5), files(3));
  const found = Object.keys(known).map((name) => name + '.js "aaaa"').sort();
  const list = () => {
    const { findings, notChecked } = json(root, '--base', 'main', '--only', 'S');
    return [findings.map(({ file, code }) => file + ' ' + code).sort(), notChecked];
  };
  assert.deepEqual(list(), [found, ['Rules that use flag-kit, which is not installed: S, S, S and 2 more']]);
  put({ 'node_modules/flag-kit/index.js': 'exports.flags = { wide: false };\n' }, root);
  assert.deepEqual(list(), [found, []]);
});

test('schemas that a package only seems to have a say in', () => {
  const cases: Record<string, (most: number) => string> = {
    empty: (most) => `const get = () => { try { /* later */ } catch {} return ${most}; };\nexport const S = z.string().max(get());`,
    log: (most) => `const log = (text) => { try { flags.info(text); } catch {} }, field = (name, schema) => { log(name); return schema; };\nexport const S = field('a', z.string().max(${most}));`,
    text: (most) => `const t = (key) => { try { return flags.t(key); } catch { return key; } }, text = (error) => z.string({ error });\nexport const S = text(t('name')).max(${most});`,
    again: (most) => `const make = () => { try { const one = z.string().max(${most}); flags.register(one); return one; } catch (cause) { throw new Error('no', { cause }); } };\nexport const S = make();`,
    seen: (most) => `const seen = new Set(), define = (name, schema) => { if (seen.has(name)) throw new Error('twice'); seen.add(name); return schema; };\nexport const other = define('a', z.string().max(flags.wide ? 1 : 2));\nexport const S = define('b', z.string().max(${most}));`,
    read: (most) => `const forms = { S: z.string().max(${most}) };\nexport const names = Object.entries(forms).map(([name]) => (flags.wide ? name : 1));\nexport const S = forms.S.min(0);`,
    handed: (most) => `const forms = { S: z.string().max(${most}) }, list = (all) => Object.keys(all).filter(() => flags.wide);\nexport const names = list(forms);\nexport const S = forms.S.min(0);`,
    once: (most) => `let reads = 0;\nconst limits = [];\nObject.defineProperty(limits, 0, { get: () => ++reads });\nexport const S = z.string().max(limits.reduce((sum, one) => sum + one, ${most} - 1));`,
    onceEach: (most) => `let reads = 0;\nconst limits = [];\nObject.defineProperty(limits, 0, { get: () => Promise.resolve(++reads) });\nexport const S = z.string().max((await Promise.all(limits))[0] + ${most} - 1);`,
    own: (most) => `const waiting = Promise.resolve(${most});\nwaiting.then = () => Promise.resolve(100);\nexport const S = z.string().max(await waiting);`,
    chained: (most) => `const waiting = Promise.resolve(100);\nwaiting.then = () => ${most};\nexport const S = z.string().max(waiting.then((most) => most));`,
    itself: (most) => `const waiting = Promise.resolve(${most});\nwaiting.finally = function () { return this; };\nexport const S = z.string().max(await waiting.finally(() => {}));`,
    derived: (most) => `class Task extends Promise { catch(use) { return super.then(undefined, use); } }\nconst waiting = Task.reject('no');\nexport const S = z.string().max(await waiting.catch(() => ${most}));`,
    hidden: (most) => `class Task extends Promise { #most = ${most}; finally() { this.#most++; return super.finally(() => {}); } }\nconst waiting = Task.resolve(${most});\nexport const S = z.string().max(await waiting.finally(() => {}));`,
    shared: (most) => `const shared = Promise.resolve(${most}), ready = () => shared;\nexport const other = { ready: ready(), wide: flags.wide ? 1 : 0 };\nconst mine = ready();\nexport const S = z.string().max(await mine);`,
    failing: (most) => `const limits = [];\nObject.defineProperty(limits, 0, { get: () => { throw new Error('no'); } });\nlet least = 100;\ntry { least = await Promise.all(limits).catch(() => ${most}); } catch {}\nexport const S = z.string().max(least);`,
    promise: (most) => `const start = () => Object.assign(Promise.resolve(1), { most: ${most} }), started = start();\nexport const S = z.string().max(started.most);`,
    rule: (most) => `const limits = { get most() { return Promise.resolve(${most}); } };\nexport const other = z.string().refine((text) => !flags.wide || text !== 'x');\nexport const S = z.string().refine(async (text) => text.length <= await limits.most);`,
  };
  const files = (most: number) => Object.fromEntries(Object.entries(cases).map(([name, make]) => [name + '.js', `import { z } from 'zod';\nimport { flags } from 'flag-kit';\n${make(most)}\n`]));
  const { findings } = json(repository(files(9), files(5)), '--base', 'main', '--only', 'S');
  assert.deepEqual(findings.filter(({ schema }) => schema === 'S').map(({ file, code, missing }) => [file, code, ...missing].join(' ')).sort(), Object.keys(cases).map((name) => name + '.js "aaaaaa"').sort());
});

test('a promise with a then() of its own in Promise.all(), and what comes one turn after an await', () => {
  const own = (most: string) => `import { z } from 'zod';\nconst p = Promise.resolve(1);\np.then = (ok) => ok(2);\nexport const own = z.string().max(${most});\n`;
  const turn = (most: string) => `import { z } from 'zod';\nlet n = 1;\nconst p = Promise.resolve();\nqueueMicrotask(() => queueMicrotask(() => { n = 5; }));\nawait p;\nexport const turn = z.string().max(${most});\n`;
  const root = repository({ 'own.js': own('(await Promise.all([p]))[0]'), 'turn.js': turn('n') }, { 'own.js': own('1'), 'turn.js': turn('1') });
  const { findings, notChecked } = json(root, '--base', 'main');
  assert.deepEqual([findings.map(({ schema, code }) => schema + ' ' + code), notChecked], [['own "aa"'], []]);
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

test('what is made out of the folder of the file is the same in both versions', () => {
  const source = (zod: string, [comment, data, up, common]: string[]) => `import { z } from '${zod}';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { most } from 'careful';
const here = dirname(fileURLToPath(import.meta.url)), { dirname: folder } = import.meta, meta = import.meta;
// ${comment}
export const Config = z.object({ dir: z.string().default(import.meta.dirname) });
export const fromUrl = z.string().default(here);
export const worker = z.string().default(new URL('./worker.js', import.meta.url).href);
export const file = z.string().default(import.meta.filename);
export const resolved = z.string().transform((path) => resolve(here, path));
export const outside = z.string().refine((path) => !path.startsWith(here));
export const taken = z.string().default(folder);
export const passed = z.string().default(meta.url);
export const asked = z.string().default(import.meta.resolve('./worker.js'));
export const next = z.string().default(import.meta.resolve('.'));
export const limited = z.string().max(most);
export const data = z.string().default(join(import.meta.dirname, '${data}'));
export const above = z.string().default(join(here, '${up}'));
export const common = z.string().default(join(__dirname, '${common}'));
`;
  // There is such a file, so what this package does without it is not the answer.
  const careful = "import { readFileSync } from 'node:fs';\nlet most = 5;\ntry { most = readFileSync(new URL('./most.txt', import.meta.url)).length; } catch (error) { if (error.code !== 'ENOENT') throw error; }\nexport { most };\n";
  for (const zod of ['zod', 'zod/v3']) {
    const root = repository({ 'a.ts': source(zod, ['One', 'data', '../data', '../data']) }, { 'a.ts': source(zod, ['Two', 'data', '../data', '../data']) });
    put({ 'node_modules/careful/package.json': '{"type":"module"}', 'node_modules/careful/index.js': careful, 'node_modules/careful/most.txt': 'a' }, root);
    const same = json(root, '--base', 'main', '--forward');
    assert.deepEqual([same.findings, same.notChecked.length], [[], 1]);
    assert.match(same.notChecked[0]!, /^Rules that use careful, where something failed \(it needs to read .*most\.txt\): limited$/);
    put({ 'a.ts': source(zod, ['Two', 'files', 'data', 'data']) }, root);
    const { code, out } = run(root, '--base', 'main');
    assert.deepEqual([code, /stillparses-/.test(out)], [1, false], out);
    assert.deepEqual(json(root, '--base', 'main').findings.map(({ schema, kind }) => schema + ' ' + kind).sort(), ['above changed', 'common changed', 'data changed']);
  }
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
  assert.match(run(root, '--base', 'main').out, /\n2 of 3 schemas no longer read old data the same way\. 1 more could not be checked\.\n/);
  // Someone who asks for one schema is spared the rest, unless that is why it was not found.
  assert.deepEqual(json(root, '--base', 'main', '--only', 'email').notChecked, ['Rules that use validator, which is not installed: email']);
  assert.match(json(root, '--base', 'main', '--only', 'nothing').notChecked.join('\n'), /broken\.ts did not load/);
  // To have checked nothing at all is no success if there was something to check.
  assert.deepEqual(['stays', 'email', 'nothing', 'broken'].map((name) => run(root, '--base', 'main', '--only', name).code), [0, 1, 2, 2]);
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

test('a file that does not load is not taken for a package, wherever it is', () => {
  const uses = (most: number) => `import { z } from 'zod';\nimport { L1 } from './l1';\nimport { L2 } from './more/l2';\nimport { isDecimal } from 'decimal.js';
export const One = z.object({ l: L1, n: z.number().max(${most}) });\nexport const Two = z.object({ l: L2, n: z.number().max(${most}) });\nexport const Three = z.number().max(${most}).refine((value) => isDecimal(value));\n`;
  const broken = (name: string) => "import { z } from 'zod';\nexport const " + name + ' = z.string(;\n';
  const root = repository({ 'l1.ts': broken('L1'), 'more/l2.ts': broken('L2'), 'uses.ts': uses(9) }, { 'uses.ts': uses(5) });
  const rules = ['Rules that use l1.ts, which did not load: One', 'Rules that use more/l2.ts, which did not load: Two', 'Rules that use decimal.js, which is not installed: Three'];
  const found = json(root, '--base', 'main');
  assert.equal(found.findings.length, 3);
  assert.deepEqual(found.notChecked, [...['l1.ts', 'more/l2.ts'].map((file) => file + ' did not load: Unexpected ";" in line 2'), ...rules]);
  // Nothing else tells about the file here.
  assert.deepEqual(json(root, '--base', 'main', '--only', 'One').notChecked, rules.slice(0, 1));
  // It is enough if one version of it does not load.
  put({ 'l1.ts': "import { z } from 'zod';\nexport const L1 = z.string();\n" }, root);
  assert.deepEqual(json(root, '--base', 'main', '--only', 'One').notChecked, ['Rules that use l1.ts, which did not load in the old version: One']);
});

test('a file of a kind that is not read is not taken for a package, however an import leads to it', () => {
  const uses = (most: number) => `import { z } from 'zod';\nimport one from 'query.graphql';\nimport two from '@app/icon.svg';\nimport three from 'made.graphql';\nimport { isDecimal } from 'decimal.js';\nimport { isColor } from '@app/colors.js';
export const One = z.object({ l: one, n: z.number().max(${most}) });\nexport const Two = z.object({ l: two, n: z.number().max(${most}) });\nexport const Three = z.object({ l: three, n: z.number().max(${most}) });
export const Four = z.number().max(${most}).refine((value) => isDecimal(value));\nexport const Five = z.number().max(${most}).refine((value) => isColor(value));\n`;
  const root = repository({
    '.gitignore': 'node_modules\nmade.graphql\n', 'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["./app/*"]}}}',
    'query.graphql': 'query { a }\n', 'app/icon.svg': '<svg/>\n', 'uses.ts': uses(9),
  }, { 'made.graphql': 'query { b }\n', 'uses.ts': uses(5) });
  const found = json(root, '--base', 'main');
  assert.equal(found.findings.length, 5);
  assert.deepEqual(found.notChecked, [
    ...['query.graphql, which was not loaded: One', '@app/icon.svg, which was not loaded: Two', 'made.graphql, which was not loaded: Three'],
    ...['decimal.js, which is not installed: Four', '@app/colors.js, which is not installed: Five'],
  ].map((rule) => 'Rules that use ' + rule));
});

test('a file of a kind that is not read, if only a second configuration file or another commit has it', () => {
  const uses = (most: number, ...from: string[]) => "import { z } from 'zod';\n" + from.map((one, index) => `import a${index} from '${one}';\nexport const S${index} = z.object({ l: a${index}, n: z.number().max(${most}) });\n`).join('');
  // Vite has the aliases in a file that the tsconfig.json refers to.
  const names = ['query.graphql', '@app/icon.svg', '@app/pics/a.svg', 'decimal.js', '@app/gone.svg', 'shop-kit'];
  const vite = repository({
    'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.app.json"}]}', 'tsconfig.app.json': '{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["./app/*"],"shop-kit":["./types/shop-kit.d.ts"]}}}',
    'types/shop-kit.d.ts': 'export default 1;\n', 'query.graphql': 'query { a }\n', 'app/icon.svg': '<svg/>\n', 'app/pics/a.svg': '<svg/>\n', 'uses.ts': uses(9, ...names),
  }, { 'uses.ts': uses(5, ...names) });
  const expected = [
    ...['query.graphql, which was not loaded: S0', '@app/icon.svg, which was not loaded: S1', '@app/pics, which was not loaded: S2'],
    ...['decimal.js, which is not installed: S3', '@app/gone.svg, which is not installed: S4', 'shop-kit, which is not installed: S5'],
  ].map((rule) => 'Rules that use ' + rule);
  assert.deepEqual(json(vite, '--base', 'main').notChecked, expected);
  // Which commit is checked out makes no difference.
  git(vite, 'commit', '-qam', 'two');
  git(vite, 'switch', '-q', '--orphan', 'empty');
  assert.deepEqual(json(vite, 'main..change').notChecked.slice(0, 6), expected);
  // One name can be a file here, and a package that is not installed there.
  const both = repository({
    'a/tsconfig.json': '{"compilerOptions":{"paths":{"theme":["./theme.css"]}}}', 'a/theme.css': 'a {}\n', 'a/uses.ts': uses(9, 'theme'), 'b/uses.ts': uses(9, 'theme'),
  }, { 'b/uses.ts': uses(5, 'theme') });
  assert.deepEqual(json(both, '--base', 'main').notChecked, ['Rules that use theme, which is not installed: S0']);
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

test('modules that end their process on an error that nobody caught', () => {
  const files = (most: number): Files => ({
    'log.ts': `import { createWriteStream } from 'node:fs';
import { z } from 'zod';
const file = createWriteStream('app.log', { flags: 'a' });
process.on('uncaughtException', (error) => {
  file.write(String(error));
  process.exit(1);
});
export const line = z.string().max(${most});
`,
    'server.ts': `import { readFile } from 'node:fs/promises';
import { z } from 'zod';
process.once('unhandledRejection', () => process.exit(1));
export const port = z.number().max(${most});
async function main() {
  await readFile('settings.json');
}
void main();
await new Promise((resolve) => setTimeout(resolve, 50));
`,
    'capture.ts': `import { z } from 'zod';
process.setUncaughtExceptionCaptureCallback(() => process.exit(1));
export const capture = z.number().max(${most});
setTimeout(() => { throw new Error('late'); });
await new Promise((resolve) => setTimeout(resolve, 50));
`,
  });
  const found = json(repository(files(9), files(5)), '--base', 'main');
  assert.deepEqual([brief(found), found.notChecked], [['rejected capture capture.ts:3  6', 'rejected line log.ts:8  "aaaaaa"', 'rejected port server.ts:4  6'], []]);
  // Packages that make stack traces readable do this, and only if nobody listens.
  const alone = (most: number): Files => ({
    'trace.ts': `import { z } from 'zod';
const { emit } = process;
process.emit = function (this: NodeJS.Process, ...input: any[]) {
  if (input[0] === 'uncaughtException' && !this.listeners('uncaughtException').length) process.exit(1);
  return Reflect.apply(emit, this, input);
} as typeof process.emit;
export const trace = z.number().max(${most});
setTimeout(() => { throw new Error('late'); });
await new Promise((resolve) => setTimeout(resolve, 50));
`,
  });
  const traced = json(repository(alone(9), alone(5)), '--base', 'main');
  assert.deepEqual([brief(traced), traced.notChecked], [['rejected trace trace.ts:7  6'], []]);
});

test('a time or a random number that is taken once instead of each time', () => {
  const schemas = {
    Event: ['z.object({ at: z.number().default(() => Date.now()) })', 'z.object({ at: z.number().default(Date.now()) })'],
    Note: ['z.object({ at: z.date().default(() => new Date()) })', 'z.object({ at: z.date().default(new Date()) })'],
    Stamp: ['z.object({ n: z.number() }).transform((value) => ({ ...value, at: Date.now() }))', 'z.object({ n: z.number() }).transform((value) => ({ ...value, at: now }))'],
    Item: ['z.object({ id: z.string().default(() => crypto.randomUUID()) })', 'z.object({ id: z.string().default(crypto.randomUUID()) })'],
  };
  const source = (zod: string, index: number) => `import { z } from '${zod}';
import { validator } from 'server-kit';
const now = Date.now();
${Object.entries(schemas).map(([name, both]) => `export const ${name} = ${both[index]};\n`).join('')}
validator('json', ${schemas.Event[index]});
`;
  const wait = (time: number) => `await new Promise((resolve) => setTimeout(resolve, ${time}));\n`;
  // The others are not ready before all of them have begun, so they take turns.
  const files = (zod: string, index: number, more = ''): Files => ({ 'a.ts': source(zod, index) + more, 'b.ts': wait(250) + more + source(zod, index), 'c.ts': wait(300) + source(zod, index) });
  const expected = ['a.ts', 'b.ts', 'c.ts'].flatMap((file) => [...Object.keys(schemas), 'validator("json")'].map((name) => file + ' ' + name));
  for (const zod of ['zod', 'zod/v3']) {
    for (const [older, newer] of [[0, 1], [1, 0]] as const) {
      const { findings } = json(repository(files(zod, older), files(zod, newer)), '--base', 'main');
      assert.deepEqual(findings.map(({ kind, file, schema }) => kind + ' ' + file + ' ' + schema).sort(), expected.map((one) => 'changed ' + one).sort());
    }
  }
});

test('a time or a random number that both versions take in the same way', () => {
  const source = `import { z } from 'zod';
import { validator } from 'server-kit';
let last = Date.now();
setInterval(() => (last = Date.now()), 1);
export const once = z.object({ at: z.number().default(Date.now()), on: z.date().default(new Date()), id: z.string().default(crypto.randomUUID()) });
export const each = z.object({ at: z.number().default(() => Date.now()), on: z.date().default(() => new Date()), id: z.string().default(() => crypto.randomUUID()) });
export const often = z.object({ n: z.number() }).transform((value) => ({ ...value, at: last }));
validator('json', z.object({ at: z.number().default(Date.now()), id: z.string().default(crypto.randomUUID()) }));
`;
  const wait = (time: number) => `await new Promise((resolve) => setTimeout(resolve, ${time}));\n`;
  // One file now asks for a random number between the others, which are still waiting.
  const files = (most: number, more: string): Files => ({ 'a.ts': source, 'b.ts': wait(250) + `import { z } from 'zod';\n${more}export const name = z.string().max(${most});\n`, 'c.ts': wait(300) + source });
  for (const add of ['', 'export const other = z.string().default(crypto.randomUUID());\n']) {
    const root = repository(files(9, ''), { ...files(5, 'Math.random();\n'), 'a.ts': source + add, 'c.ts': files(5, '')['c.ts'] + add });
    assert.deepEqual(brief(json(root, '--base', 'main')), ['rejected name b.ts:4  "aaaaaa"']);
  }
});

test('a random number that is taken once, with other modules that take one before it', () => {
  const once = (name: string) => `export const ${name} = crypto.randomUUID();\n`;
  const source = (zod: string, fields: string, before = '') => `import { z } from '${zod}';\n${before}export const A = z.object({ ${fields} });\n`;
  const [id, salt] = ["import { id } from './ids';\n", "import { salt } from './salt';\n"];
  const own = 'z.string().default(id)';
  for (const zod of ['zod', 'zod/v3']) {
    const changes = (older: Files, newer: Files) => json(repository(older, newer), '--base', 'main').findings.map(({ kind, path, reason }) => [kind, path, reason.replace(/[\da-f]{8}-[-\da-f]{27}/g, '*')].join(' ')).sort();
    const older = { 'ids.ts': once('id'), 'b.ts': source(zod, `id: ${own}`, id) };
    // Another import comes first, and the file itself takes a number, too.
    const more = `const more = salt + Math.random();\n`;
    assert.deepEqual(changes(older, { 'salt.ts': once('salt'), 'b.ts': source(zod, `id: ${own}, salt: z.string().default(more)`, salt + id + more) }), []);
    // The same with a file that has another name now, and the other way round.
    const moved = { 'salt.ts': once('salt'), 'b.ts': source(zod, `id: ${own}`, salt + id.replace('ids', 'names') + more) };
    assert.deepEqual(changes(older, { ...moved, 'names.ts': once('id'), 'ids.ts': null }), []);
    assert.deepEqual(changes({ ...moved, 'names.ts': once('id') }, { ...older, 'names.ts': null }), []);
    // The number is taken in the file of the schema, and in another way.
    const local = `const id = Math.random().toString(36).slice(2);\n`;
    assert.deepEqual(changes({ 'b.ts': source(zod, `id: ${own}`, local) }, { 'salt.ts': once('salt'), 'b.ts': source(zod, `id: ${own}`, "import './salt';\n" + local) }), []);
    // It moves to a file that is new, or to one that was there before and takes one already.
    const here = { 'b.ts': source(zod, `id: ${own}`, once('id')), 'salt.ts': once('salt') };
    assert.deepEqual(changes(here, { 'ids.ts': once('id'), 'b.ts': source(zod, `id: ${own}`, id) }), []);
    assert.deepEqual(changes(here, { 'salt.ts': once('id') + once('salt'), 'b.ts': source(zod, `id: ${own}`, "import { id } from './salt';\n") }), []);
    // What did change is still shown, and the modules do not get the same numbers.
    const fields = (most: string, prefix: string, name: string) => `n: z.string().max(${most}), id: z.string().default('${prefix}' + id), name: z.string().default(${name})`;
    assert.deepEqual(
      changes({ ...older, 'b.ts': source(zod, fields('9', 'a-', 'id'), id) }, { 'salt.ts': once('salt'), 'b.ts': source(zod, fields('id === salt ? 9 : 5', 'b-', "'none'"), salt + id) }).map((one) => one.replace(/^(rejected n) .*/, '$1')),
      ['changed id "a-*" is now "b-*"', 'changed name "*" is now "none"', 'rejected n'],
    );
  }
});

test('a change that has to do with a random number is not taken for chance', () => {
  const start = 'const id = crypto.randomUUID(), coin = Math.random() < 0.5, [text, items] = [z.string(), z.array(z.number())];\n';
  const source = (zod: string, value: string, before = '') => `import { z } from '${zod}';\n${before}export const A = ${value};\n`;
  const salt = { 'salt.ts': 'Math.random();\n' };
  const found = (older: Files, newer: Files) => json(repository(older, newer), '--base', 'main').findings.map(({ kind, path, reason, code }) => [kind, path, reason, code].filter(Boolean).join(' '));
  for (const zod of ['zod', 'zod/v3']) {
    const changes = (older: string, newer: string) => found({ 'b.ts': source(zod, older, start) }, { ...salt, 'b.ts': source(zod, newer, "import './salt';\n" + start) });
    // The key is another one each time.
    const keyed = (n: number) => `z.object({ m: z.record(z.string(), z.number()).default({ [id]: ${n} }) })`;
    assert.notDeepEqual(changes(keyed(1), keyed(2)), []);
    // The value for one of the ways did change, and it can go the other way in the one that is looked at.
    assert.equal(changes("text.default(coin ? 'a' : 'b')", "text.default(coin ? 'a' : 'c')").length, 1);
    // Only one of the items is random.
    assert.ok(changes('items.transform((all) => [...all, id, 1])', 'items.transform((all) => [...all, id, 2])').some((one) => one.includes('1 is now 2')));
    // The smallest payload shows the default, but it is another one that shows what did change in the same place.
    assert.deepEqual(changes('z.object({ id: text.default(id) })', 'z.object({ id: text.trim().default(id) })'), ['changed id " " is now "" {"id":" "}']);
  }
  const [older, newer] = ['z.string()', 'z.string().trim()'];
  const trimmed = (value: (text: string) => string) => found({ 'b.ts': source('zod', value(older), start) }, { ...salt, 'b.ts': source('zod', value(newer), "import './salt';\n" + start) });
  // The same in a record and in a Map, where the place has another name then.
  assert.deepEqual(trimmed((text) => `z.object({ r: z.record(z.string(), ${text}).default({ main: id }) })`), ['changed r.* " " is now "" {"r":{"a":" "}}']);
  assert.match(trimmed((text) => `z.object({ m: z.map(z.string().max(3), ${text}).transform((m) => new Map([...m, ['generated', id]])) })`).join(), /^changed m\S* " " is now ""/);
  // Only one of two options is random, and the other one is still shown once.
  const options = (prefix: string) => `z.discriminatedUnion('k', [z.object({ k: z.literal('a'), id: text.default(id) }), z.object({ k: z.literal('b'), id: text.default('${prefix}' + id) })])`;
  const both = found({ 'b.ts': source('zod', options('p-'), start) }, { ...salt, 'b.ts': source('zod', options('q-'), "import './salt';\n" + start) });
  assert.match(both.join(), /^changed id "p-[^,]* is now "q-[^,]* {"k":"b"}$/);
  // A file that is not imported can matter for another one.
  const [reg, use] = ["import { reg } from './reg';\n", (prefix: string) => source('zod', 'z.string()', `import { reg } from './reg';\nreg.set('prefix', '${prefix}');\n`)];
  const fromReg = "z.object({ id: text.default((reg.get('prefix') ?? '') + id) })";
  const registered = found({ 'reg.ts': 'export const reg = new Map<string, string>();\n', 'a.ts': use('usr_'), 'b.ts': source('zod', fromReg, reg + start) }, { ...salt, 'a.ts': use('acct_'), 'b.ts': source('zod', fromReg, "import './salt';\n" + reg + start) });
  assert.match(registered.join(), /^changed id "usr_.* is now "acct_/);
  // With recorded payloads, a schema that turns out to be the same still counts as checked.
  const own = `z.object({ id: z.string().default(id) })`;
  const recorded = repository({ 'b.ts': source('zod', own, start) }, { ...salt, 'b.ts': source('zod', own, "import './salt';\n" + start), 'node_modules/data.jsonl': '{"id":"x"}\n' });
  const { findings, notChecked } = json(recorded, '--base', 'main', '--only', 'A', '--payloads', join(recorded, 'node_modules/data.jsonl'));
  assert.deepEqual([findings, notChecked], [[], []]);
  // What the new version leaves behind in the process is not there for the old one.
  const ids = { 'ids.ts': "export const id = ((globalThis as any).PREFIX ?? 'usr_') + crypto.randomUUID();\n" };
  const [read, value] = ["import { id } from './ids';\n", 'z.object({ id: z.string().default(id) })'];
  const prefixes = found({ ...ids, 'b.ts': source('zod', value, read) }, { 'salt.ts': "(globalThis as any).PREFIX = 'acct_';\nMath.random();\n", 'b.ts': source('zod', value, "import './salt';\n" + read) });
  assert.match(prefixes.join(), /^changed id "usr_.* is now "acct_/);
});

test('a statement that never ends is not waited for again to find out about random numbers', () => {
  const source = "import { z } from 'zod';\nexport const A = z.string().default(crypto.randomUUID());\n";
  const root = repository({ 'b.ts': source }, { 'salt.ts': 'Math.random();\nlet n = 0;\nwhile (true) n++;\n', 'b.ts': "import './salt';\n" + source });
  // To wait for it as long as the first time would take too long, and then the default would be shown.
  assert.deepEqual(json(root, '--base', 'main').findings, []);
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
  assert.deepEqual(brief(found), ['rejected a a.ts:7  "aaaaaa"', 'rejected b a.ts:8 n {"locale":"a","first":"a","n":6}', 'rejected fine b.ts:3  ""', 'rejected from.or a.ts:11  "aaaaaa"', 'rejected parts.later a.ts:10  6']);
  assert.deepEqual(found.findings.map(({ missing }) => missing), [[], ['a.ts'], [], ['a.ts'], []]);
  const all = found.notChecked.join('\n');
  assert.match(all, /Schemas from a\.ts, where something failed \(DATABASE_URL is missing\): c/);
  assert.match(all, /Rules that use a\.ts, where something failed \(DATABASE_URL is missing\): b/);
  assert.match(all, /Statements that failed.*: b\.ts \(never\)/);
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

test('modules that import each other', () => {
  for (const zod of ['zod', 'zod/v3']) {
    // Which one is loaded first depends on their names.
    for (const name of ['comment', 'reply']) {
      const files = (most: number, page: number, isCircle = true): Files => ({
        'post.ts': `import { z } from '${zod}';
${isCircle ? `import { Comment } from './${name}.ts';` : ''}
export const LONGEST = ${most}, PAGE = ${page};
export function longest() { return LONGEST; }
export const Author = z.object({ name: z.string().max(${most}) });
export const Price = z.number().max(${most});
${isCircle ? 'export const Post = z.object({ comments: z.lazy(() => Comment.array()) });' : ''}
`,
        [name + '.ts']: `import { z } from '${zod}';
import { LONGEST, PAGE, longest, Author, Price } from './post.ts';
export const Comment = z.string().max(LONGEST);
export const Title = z.string().max(longest());
export const List = z.object({ limit: z.number().default(PAGE) });
export const Item = z.object({ author: Author, title: z.string().max(100) });
export const Sale = z.object({ price: Price.optional() });
`,
      });
      const found = json(repository(files(9, 20), files(5, 30)), '--base', 'main');
      assert.deepEqual([brief(found), found.notChecked], [[
        `changed List ${name}.ts:5 limit {}`,
        'rejected Author post.ts:5 name {"name":"aaaaaa"}',
        `rejected Comment ${name}.ts:3  "aaaaaa"`,
        `rejected Item ${name}.ts:6 author.name {"author":{"name":"aaaaaa"},"title":"a"}`,
        'rejected Post post.ts:7 comments[] {"comments":["aaaaaa"]}',
        'rejected Price post.ts:6  6',
        `rejected Sale ${name}.ts:7 price {"price":6}`,
        `rejected Title ${name}.ts:4  "aaaaaa"`,
      ], []]);
      const same = json(repository(files(9, 20, false), files(9, 20)), '--base', 'main');
      assert.deepEqual([same.findings, same.notChecked], [[], []]);
    }
  }
});

test('modules that import each other, and one with a top-level await', () => {
  const files = (most: number, isCircle = true): Files => ({
    'post.ts': `import { z } from 'zod';\n${isCircle ? "import { Comment } from './comment.ts';" : ''}\nimport { MOST } from './config.ts';\nexport const LONGEST = 50;\nexport const Post = z.object({ name: z.string().max(MOST) });\n${isCircle ? 'export const All = z.object({ comments: z.lazy(() => Comment.array()) });' : ''}\n`,
    'comment.ts': "import { z } from 'zod';\nimport { LONGEST } from './post.ts';\nexport const Comment = z.string().max(LONGEST);\n",
    'config.ts': `export const MOST = await Promise.resolve(${most});\n`,
  });
  const found = json(repository(files(9), files(5)), '--base', 'main');
  assert.deepEqual([brief(found), found.notChecked], [['rejected Post post.ts:5 name {"name":"aaaaaa"}'], []]);
  const same = json(repository(files(9, false), files(9)), '--base', 'main');
  assert.deepEqual([same.findings, same.notChecked], [[], []]);
});

test('a schema that only one of the versions can make is not called removed', () => {
  const start = `import { z } from 'zod';
const Signup = z.object({ password: z.string(), confirm: z.string() }).refine((one) => one.password === one.confirm);
`;
  const project = (source: string, more: Files = {}) => {
    const root = put({ '.gitignore': 'node_modules\n', 'package.json': '{"dependencies":{"zod":"3.25.76"}}', 'signup.ts': start + source, ...more });
    installZod3(root);
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'one');
    return root;
  };
  const missing = (reason: string, names: string) => ['Schemas from signup.ts, where something failed (' + reason + '): ' + names];
  const gone = 'Signup.innerType is not a function';

  // What the settings are is not known in either version, but it is no schema.
  const settings = "import { z } from 'zod';\nexport const settings = z.object({ HOST: z.string() }).parse(process.env);\nexport const { HOST } = settings;\n";
  const one = project('export const Invite = Signup.innerType().extend({ team: z.string() });\n', { 'settings.ts': settings });
  const all = json(one, '--zod', '4').notChecked;
  assert.deepEqual(all.slice(0, -1), missing(gone, 'Invite'));
  assert.match(all.at(-1)!, /^Statements that failed, .*: settings\.ts \(/);
  assert.deepEqual(json(one, '--zod', '4', '--only', 'Invite').notChecked, missing(gone, 'Invite'));
  for (const args of [[], ['--only', 'Invite']]) assert.equal(run(one, '--zod', '4', ...args).code, 2);

  const several = project(`export const Password = Signup.innerType().shape.password;
export const Same = z.object({ name: z.string() }).refine((one) => one.name !== 'root').innerType();
export const forms = { invite: Signup.innerType().pick({ password: true }) };
`);
  assert.deepEqual(json(several, '--zod', '4').notChecked, missing(gone, 'Password, Same, forms.invite'));
  assert.deepEqual(json(several, '--zod', '4', '--only', 'invite').notChecked, missing(gone, 'forms.invite'));

  const other = project('export const Password = Signup.shape.password;\n');
  assert.deepEqual(json(other, '--zod', '3.25.76..4').notChecked, missing("Cannot read properties of undefined (reading 'password')", 'Password'));
  assert.equal(run(other, '--zod', '3.25.76..4').code, 2);
});

test('a schema that is gone, next to a statement that fails, is still called removed', () => {
  const source = (more: string, most: number) => `import { z } from 'zod';
export const Name = z.string();
${more}
export const Host = z.object({ HOST: z.string().max(${most}) })`;
  const root = repository({ 'a.ts': source('export const Old = z.number();', 9) + ';\n' }, { 'a.ts': source('export const old = process.env.OLD.trim();', 9) + ';\n' });
  const { notChecked } = json(root, '--base', 'main');
  assert.equal(notChecked.length, 2, notChecked.join('\n'));
  assert.match(notChecked[0]!, /^Statements that failed, .*: a\.ts \(/);
  assert.equal(notChecked[1], 'Schemas that were removed: Old');
  assert.equal(run(root, '--base', 'main').code, 0);

  // What the variable holds now is not known, but the schema in the middle of it is.
  const used = json(repository({ 'a.ts': source('', 9) + ';\n' }, { 'a.ts': source('', 5) + '.parse(process.env);\n' }), '--base', 'main');
  assert.deepEqual(brief(used), ['rejected Host a.ts:4 HOST {"HOST":"aaaaaa"}']);

  // The same in an object that fails because of something else in it.
  const forms = (most: number, more: string) => ({ 'a.ts': `import { z } from 'zod';\nexport const forms = { invite: z.string().max(${most}), ${more} };\n` });
  const partly = json(repository(forms(9, "age: z.number(), name: 'a'"), forms(5, 'age: Number(process.env.AGE.trim())')), '--base', 'main');
  assert.deepEqual([brief(partly), partly.notChecked.length], [['rejected forms.invite a.ts:2  "aaaaaa"'], 1]);
  assert.match(partly.notChecked[0]!, /^Schemas from a\.ts, where something failed \(.*\): forms\.age$/);
});
