import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { test } from 'node:test';
import { forgiving } from '../src/forgiving.ts';
import { actual } from '../src/decisions.ts';
import { start } from '../src/modules.ts';
import { isGuessed, standIn, standInLabel } from '../src/stand-in.ts';

/** Compiles modules like bundle.ts does, loads the first one, and returns what it exports and which statements failed. */
async function load(files: Record<string, string>, labelOf: (path: string) => string | undefined = (path) => path): Promise<{ exports: Record<string, unknown>; failures: string[] }> {
  const { outputFiles } = await build({
    bundle: true, minifyWhitespace: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent',
    stdin: { contents: 'export const modules = { first: () => import("first") };' },
    plugins: [{
      name: 'files',
      setup(esbuild) {
        esbuild.onResolve({ filter: /.*/ }, ({ path }) => ({ path: path === 'first' ? Object.keys(files)[0]! : path, namespace: 'test' }));
        esbuild.onLoad({ filter: /.*/, namespace: 'test' }, ({ path }) => ({ contents: files[path]!, loader: 'ts' }));
      },
    }],
  });
  const failures: string[] = [];
  Object.assign(globalThis, { __lost: (file: string, error: Error) => (failures.push(file + ': ' + error.message), 'stand-in') });
  // esbuild puts the namespace in front.
  const code = forgiving(outputFiles[0]!.text.replaceAll('"test:', '"'), labelOf);
  const { modules } = (await import('data:text/javascript,' + encodeURIComponent(code + '\n//' + Math.random()))) as { modules: { first: () => unknown } };
  return { exports: { ...((await start(modules.first)) as Record<string, unknown>) }, failures };
}

const fail = "const fail = (text) => { throw new Error(text); };\n";

test('a statement that fails leaves the others alone', async () => {
  const { exports, failures } = await load({
    'a.ts': fail + "import { b } from 'b.ts';\nif (!b.url) fail('one');\nexport const first = fail('two');\nexport const second = b.url ?? 'nowhere';\nfor (const one of b.list) fail('never');\nfail('three');\nexport default [first, second];\nthrow new Error('four');\n",
    'b.ts': 'export const b = { list: [] };\n',
  });
  assert.deepEqual(failures, ['a.ts: one', 'a.ts: two', 'a.ts: three', 'a.ts: four']);
  assert.deepEqual(exports, { first: 'stand-in', second: 'nowhere', default: ['stand-in', 'nowhere'] });
});

test('every kind of declaration', async () => {
  const { exports, failures } = await load({
    'a.ts': fail + "export const a = 1, b = fail('b'), c = a + 1;\nexport const { d, e: [f = 2, ...g], ...h } = fail('d');\nexport let [i] = [3];\nexport class J { static k = fail('J'); }\nexport class L {}\nexport enum M { N = 'n' }\nexport function o() { return fail('o'); }\nexport const p = () => fail('p');\nexport const q = await Promise.reject(new Error('q'));\nexport const r = await Promise.resolve(4);\nexport { a as s };\n",
  });
  assert.deepEqual(failures, ['b', 'd', 'J', 'q'].map((name) => 'a.ts: ' + name));
  const { L, o, p, ...rest } = exports;
  assert.deepEqual(rest, { a: 1, b: 'stand-in', c: 2, d: 'stand-in', f: 'stand-in', g: 'stand-in', h: 'stand-in', i: 3, J: 'stand-in', M: { N: 'n' }, q: 'stand-in', r: 4, s: 1 });
  assert.deepEqual([L, o, p].map((one) => typeof one), ['function', 'function', 'function']);
});

test('modules that use require() and module.exports', async () => {
  const { exports, failures } = await load({
    'a.ts': "export { default } from 'b.ts';\n",
    'b.ts': "'use strict';\n" + fail + "const { x } = fail('x'), y = 1;\nlet z;\nvar w = fail('w');\nfunction v() {}\nif (y) z = y;\nexports.late = fail('late');\nmodule.exports = { x, y, z, w, v: typeof v };\nif (z) return;\nfail('not reached');\n",
  });
  assert.deepEqual(failures, ['b.ts: x', 'b.ts: w', 'b.ts: late']);
  assert.deepEqual(exports, { default: { x: 'stand-in', y: 1, z: 1, w: 'stand-in', v: 'function' } });
});

test('a module that uses require() for one that uses export', async () => {
  const { exports, failures } = await load({ 'a.ts': "export { default } from 'b.ts';\n", 'b.ts': "const { c, d } = require('c.ts');\nmodule.exports = [c, d];\n", 'c.ts': 'export const c = 1;\nexport const d = c + 1;\n' });
  assert.deepEqual(failures, []);
  assert.deepEqual(exports, { default: [1, 2] });
});

test('names that are taken out of a text', async () => {
  const { exports, failures } = await load({
    'a.ts': "export { d } from 'd.ts';\nexport const { length } = 'one';\nexport const { b: { c } } = 'two';\n",
    'd.ts': "const { length } = 'three';\nconst { e: { f } } = 'four';\nconst {} = 'five';\nmodule.exports = { d: [length, f] };\n",
  });
  assert.deepEqual(failures, ["d.ts: Cannot read properties of undefined (reading 'f')", "a.ts: Cannot read properties of undefined (reading 'c')"]);
  assert.deepEqual(exports, { d: [5, 'stand-in'], length: 3, c: 'stand-in' });
});

test('variables with the names of methods that every object has', async () => {
  const { exports, failures } = await load({ 'a.ts': "export let toString;\nexport const { hasOwnProperty } = Object.prototype;\nexport const valueOf = 'value';\n" });
  assert.deepEqual(failures, []);
  assert.deepEqual(exports, { toString: undefined, hasOwnProperty: Object.prototype.hasOwnProperty, valueOf: 'value' });
});

test('code that has nothing to do with a stand-in does what it always did', async () => {
  const files = { 'a.ts': `const seen = [], note = (value) => (seen.push(value), value);
let i = 0;
export const either = [note(0) && note(1), note(0) || note(2), note(null) ?? note(3), note(1) ? note(4) : note(5)];
export const chains = [undefined?.has(1), { a: undefined }.a?.b.has(2), { a: { b: new Set([2]) } }.a?.b.has(note(2)), { a: null }.a?.length];
export const asked = [[1, 2].includes(note(2)), 'abc'.indexOf('c'), /b/g.test('abc'), 'a,b'.split(','), 'abc'.replace(/b/, '-'), new Map([['a', 1]]).get('a'), 'abc'.startsWith(...['a'])];
export const types = [typeof nowhere, typeof note, typeof i, typeof i++, typeof typeof i, void 0, i];
export const numbers = [-i, +'3', ~i, 1 + 2, 'a' + 1, 2 ** 3, Number('4'), Math.max(1, 5), parseInt('12px'), [1, 2].length];
class Base { has(one) { return one === 'base'; } }
class Own extends Base { #secret = 1; has(one) { return super.has(one) || one === 'own'; } static is(one) { return #secret in one; } }
export const classes = [new Own().has('base'), new Own().has('own'), new Own().has('other'), Own.is(new Own()), Own.is({}), new Own() instanceof Base, 'has' in new Own()];
const kind = (value) => { switch (typeof value) { case 'string': case 'number': value += '!'; case 'object': return value; default: break; } return 'other'; };
export const kinds = [kind('a'), kind(1), kind(null), kind(true)];
const sign = (value) => { let text = ''; if (value > 0) text = 'more'; else if (value < 0) { const text = 'less'; return text; } return text; };
export const signs = [sign(1), sign(-1), sign(0)];
export const loops = [];
outer: for (const one of [1, 2, 3, 4]) for (const two of [1, 2]) { if (one === 2) continue outer; if (one === 4) break outer; if (two === 2 && one !== 3) loops.push([one, two, (i += 10)]); }
while (i > 3) i -= 7;
do i++; while (i < 5);
const box = { count: 0, get value() { return ++this.count; } };
i > 4 && note('last');
const makers = { size: class { constructor(most) { this.most = most; } }, get: function (most) { this.most = most; } };
export const made = [new makers.size(10).most, new makers.get(5).most];
const strict = (target) => new Proxy(target, { get(target, key) { if (key in target) return target[key]; throw new Error('no ' + String(key)); } });
const settings = strict({ most: '10' }), mostOf = (from) => from.most, { most = mostOf(settings) } = {};
export const read = [mostOf(settings), most];
const calls = [], limits = new (class extends Map { keys() { calls.push('keys'); return super.keys(); } })([['a', 1]]);
export const limited = [limits.has('a'), limits.get('a'), calls];
export { box, i, seen };
if (box.value) box.last = box.value
` };
  const [{ exports, failures }, plain] = [await load(files), await load(files, () => undefined)];
  assert.deepEqual(failures, []);
  assert.deepEqual(exports, plain.exports);
});

test('a list is not read from end to end each time that something is looked up in it', async () => {
  const { exports } = await load({ 'a.ts': `export let reads = 0;
const list = Array.from({ length: 500 }, (_, index) => index);
Object.defineProperty(list, 0, { get: () => (reads++, 0) });
for (let i = 0; i < 2000; i++) { list.push(i); list.includes(0); list.pop(); list.includes(0); }
` });
  // The code itself reads the first item 4000 times.
  assert.ok((exports.reads as number) < 4500, 'read ' + exports.reads + ' times');
});

test('what a stand-in decides is one as well, and the rest goes on as it would without that', async () => {
  Object.assign(globalThis, { kit: standIn('kit') });
  const { exports, failures } = await load({ 'a.ts': `const isSet = (value) => !kit.isNone(value), cookie = undefined;
export const set = isSet(cookie), sum = kit.most + 1, count = kit.list.length, same = kit.one === kit.two, type = typeof kit.one === 'string';
export const some = [...kit.list, 'a'].includes('b'), known = new Set(kit.list).has('b'), many = new Set([...Array(2000).keys(), kit.one]).has('b'), match = new RegExp(\`^\${kit.start}\`).test('b'), equal = 'b' === \`\${kit.start}b\`;
export const chosen = set ? cookie.name : 'none', both = set && cookie.name, first = kit.none ?? 'none';
const pick = (mode) => { switch (mode) { case 'wide': return 1; } return 2; }, short = (value) => { if (isSet(value)) return value.length; return 0; };
export const picked = pick(kit.mode), length = short(cookie);
export let name = 'none', most = 1;
if (isSet(cookie)) name = cookie.name;
switch (kit.mode) { case 'wide': most = 2; }
` });
  assert.deepEqual(failures, []);
  assert.deepEqual(Object.entries(exports).filter(([, value]) => standInLabel(value) !== 'kit'), []);
  assert.equal(Object.keys(exports).length, 17);
});

test('the code still gets what is in a value after a stand-in has decided about it', async () => {
  Object.assign(globalThis, { kit: standIn('kit') });
  const { exports, failures } = await load({ 'a.ts': `const make = (most) => (kit.on ? { most, names: ['a', 'b'], more: { c: 1 } } : {});
export const { most, names: [first, ...others], ...rest } = make(5), { names: [, second], limit = 3 } = make(6);
const Kind = kit.on ? class { constructor(most) { this.most = most; } next() { return this.most + 1; } } : class {};
class Own extends Kind { own() { return this.most; } }
export const next = new Kind(7).next(), own = new Own(8).own();
export const found = new Map(kit.on ? [['a', 9]] : []), list = kit.on ? ['c'] : [], later = Promise.resolve(kit.on ? 10 : 100);
export const value = found.get('a'), all = list.map((one) => one + '!');
list.push('d');
found.last = 'a';
export let count = kit.on ? 5 : 100, less = kit.on ? 5 : 100;
count++;
less -= count;
globalThis.texts = ['v' + most, \`\${list}\`, new RegExp(\`^\${count}$\`)];
` });
  assert.deepEqual(failures, []);
  assert.deepEqual(Object.entries(exports).filter(([, value]) => standInLabel(value) !== 'kit'), []);
  const { found, later, ...others } = Object.fromEntries(Object.entries(exports).map(([name, value]) => [name, actual(value)]));
  assert.deepEqual(others, { most: 5, first: 'a', others: ['b'], rest: { more: { c: 1 } }, second: 'b', limit: 3, next: 8, own: 8, list: ['c', 'd'], value: 9, all: ['c!'], count: 6, less: -1 });
  assert.deepEqual([(found as any).last, actual(await exports.later)], ['a', 10]);
  // In another version there can be something else behind the same text.
  assert.deepEqual((globalThis as any).texts.map(actual).map(isGuessed), [true, true, true]);
  assert.deepEqual(['stand-in:kit;', 'v5', /^5$/].map(isGuessed), [false, false, false]);
});

test('packages are left as they are', async () => {
  const files = { 'a.ts': "import { b } from 'b.ts';\nexport const a = 1;\nexport const c = b;\n", 'b.ts': "export const b = 1;\nthrow new Error('b');\n" };
  const { exports, failures } = await load(files, (path) => (path === 'a.ts' ? 'of ' + path : undefined));
  assert.deepEqual(failures, ['of a.ts: b']);
  assert.deepEqual(exports, { a: 1, c: 1 });
});
