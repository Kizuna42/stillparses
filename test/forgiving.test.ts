import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { test } from 'node:test';
import { forgiving } from '../src/forgiving.ts';
import { actual } from '../src/decisions.ts';
import { start } from '../src/modules.ts';
import { explained, isGuessed, standIn, standInLabel } from '../src/stand-in.ts';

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
  // It is called for each variable that a statement should have defined.
  let last: Error | undefined;
  Object.assign(globalThis, { __lost: (file: string, error: Error) => (error !== last && failures.push(file + ': ' + error.message), (last = error), 'stand-in') });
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
const attempts = [], attempt = (value) => { try { if (value === 1) return 'returned'; if (value === 2) throw new Error('two'); attempts.push(value); } catch ({ message }) { return message; } finally { attempts.push('done'); } return 'after'; };
export const tried = [attempt(1), attempt(2), attempt(3), attempts];
for (const one of [1, 2, 3]) { try { if (one === 1) continue; if (one === 2) break; } catch {} finally { attempts.push(one); } }
class Shape { #sides = 3; get sides() { const add = () => this.#sides + arguments.length; return add(); } static get none() {} get ['x' + 1]() { return super.toString === Object.prototype.toString; } }
export const shapes = [new Shape().sides, Shape.none, new Shape().x1];
function* count(most) { try { for (let n = 0; n < most; n++) yield n; } finally { attempts.push('closed'); } }
const [zero] = count(3), numbered = count(2);
export const counts = [zero, ...count(2), ...numbered, ...numbered, ...new Set('aab'), ...'ab', ...new Map([['a', 1]])];
let steps = 0;
const step = () => { steps++; attempts.push(...count(1)); }, wait = async (value) => { await null; step(); if (value) throw new Error(value); return steps; };
step();
const waiting = wait(), first = await waiting, failed = await wait('no').catch(({ message }) => message);
export const waited = [first, failed, steps, waiting instanceof Promise, await Promise.all([wait(), wait()]), [1, 2].reduce((sum, one) => sum + one, 0)];
export { box, i, seen };
if (box.value) box.last = box.value
` };
  const [{ exports, failures }, plain] = [await load(files), await load(files, () => undefined)];
  assert.deepEqual(failures, []);
  assert.deepEqual(exports, plain.exports);
});

test('what waits for a promise goes on in the same turn, and asks it for the same things', async () => {
  const makers = ['Promise.resolve(1)', "Promise.reject('no')", 'later(1)', "later('no')", 'Other.resolve(1)', 'Object.assign(Promise.resolve(1), { then: (use) => use?.(2) })', 'Object.assign(Promise.resolve(1), { constructor: Other })', 'Object.assign(Promise.resolve(1), { finally() { return this; } })', 'Task.resolve(1)', "Task.reject('no')", '1'];
  const uses = [
    ...['all', 'allSettled', 'race'].map((name) => (one: string) => `Promise.${name}([${one}])`),
    (one: string) => `Promise.any([${one}]).catch(({ errors }) => errors)`,
    ...['then((value) => [value])', 'then(undefined, (error) => [error])', 'then()', 'catch((error) => [error])', 'finally(() => {})'].map((call) => (one: string) => `Promise.prototype.isPrototypeOf(${one}) && ${one}.${call}`),
  ];
  const cases = makers.flatMap((make) => [
    (n: number) => `const one${n} = ${make}, clock${n} = clock();\ntry { known.push([await one${n}, clock${n}.turns]); } catch (error) { known.push([error, clock${n}.turns]); }`,
    ...uses.map((use) => (n: number) => `const one${n} = ${make}, clock${n} = clock();\nsettle(${use('one' + n)}, clock${n});\nawait pause();`),
  ]);
  const files = { 'a.ts': `
const clock = () => { const known = { turns: 0 }, next = () => { if (known.turns++ < 20) queueMicrotask(next); }; queueMicrotask(next); return known; };
const known = [], settle = (one, clock) => void (one?.then ? Promise.prototype.then.call(one, (value) => known.push([value, clock.turns]), (error) => known.push([error, clock.turns])) : known.push(one)), pause = () => new Promise((resolve) => setTimeout(resolve));
class Other extends Promise { catch() { return 'its own'; } }
class Task extends Promise { #end = 'end'; catch(use) { return super.then(undefined, use); } finally() { super.catch(() => {}); return this.#end; } }
const later = async (value) => { await null; if (value === 'no') throw value; return value; };
${cases.map((make, index) => make(index)).join('\n')}
const watched = Promise.resolve(1), reads = [];
Object.defineProperty(watched, 'then', { get() { reads.push('then'); return Promise.prototype.then; } });
export const all = [known, await Promise.all([watched]), reads];
` };
  const [{ exports, failures }, plain] = [await load(files), await load(files, () => undefined)];
  assert.deepEqual([failures, plain.failures], [[], []]);
  assert.equal((plain.exports as any).all[0].length, cases.length);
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

test('how many there are is only in doubt where a stand-in has decided about one of them', async () => {
  Object.assign(globalThis, { kit: standIn('kit') });
  const { exports, failures } = await load({ 'a.ts': `const kinds = ['a', kit.on ? 'b' : 'c'], tools = [kit.one, kit.two];
export const any = kit.list.length, both = tools.length, open = kinds.length;
` });
  assert.deepEqual(failures, []);
  assert.deepEqual(Object.entries(exports).map(([name, value]) => [name, actual(value), standInLabel(value)]), [['any', 0, 'kit'], ['both', 2, undefined], ['open', 2, 'kit']]);
});

test('the code goes on with the value that there was after a stand-in has decided about it', async () => {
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
count += 1;
less -= count;
export const text = 'v' + most, pattern = new RegExp(\`^\${count}$\`), copy = JSON.parse(JSON.stringify(rest));
export const none = kit.on ? undefined : 1, other = none ?? 'none', deep = none?.length?.a || 'deep';
const key = kit.on ? 'a' : 'b', named = { [key]: 1 }, map = new Map([[key, 2]]), set = new Set();
named['x' + key] = 3;
set.add(key);
export const byName = named.a, byText = named.xa, inMap = map.get(key), inSet = set.has('a') ? 4 : 0, inList = [key].includes('a') ? 5 : 0;
globalThis.texts = [['v', most].join(''), new RegExp(['v', most].join(''))];
` });
  assert.deepEqual(failures, []);
  assert.deepEqual(Object.entries(exports).filter(([, value]) => standInLabel(value) !== 'kit'), []);
  const { found, later, ...values } = Object.fromEntries(Object.entries(exports).map(([name, value]) => [name, actual(value)]));
  assert.deepEqual(values, {
    most: 5, first: 'a', others: ['b'], rest: { more: { c: 1 } }, second: 'b', limit: 3, next: 8, own: 8, list: ['c', 'd'], value: 9, all: ['c!'], count: 7, less: -2,
    text: 'v5', pattern: /^7$/, copy: { more: { c: 1 } }, none: undefined, other: 'none', deep: 'deep', byName: 1, byText: 3, inMap: 2, inSet: 4, inList: 5,
  });
  assert.deepEqual([(found as any).last, actual(await exports.later)], ['a', 10]);
  // Where nothing is asked, there can be something else behind the same text in another version.
  assert.deepEqual((globalThis as any).texts.map(actual).map(isGuessed), [true, true]);
  assert.deepEqual(['stand-in:kit;', 'v5', /^5$/].map(isGuessed), [false, false, false]);
});

test('what the language makes out of such a value', async () => {
  Object.assign(globalThis, { kit: standIn('kit') });
  const { exports, failures } = await load({ 'a.ts': `const base = kit.on ? { max: 9, min: 2 } : {}, list = kit.on ? ['a', 'b'] : [], state = { n: kit.on ? 1 : 100 }, counts = {};
export const copy = JSON.parse(JSON.stringify(base)), both = Object.assign({ other: 1 }, base), names = Object.keys(base), most = Math.max(...Object.values(base));
export const pairs = Object.entries(base).map(([name, value]) => name + value), clone = structuredClone(base), frozen = Object.isFrozen(Object.freeze(base));
export const more = ['z'].concat(list), all = [...new Set(['c']).union(new Set(list))], last = Array.prototype.slice.call(list, 1), high = Math.max.apply(null, kit.on ? [3, 4] : []);
state.n++;
state.n += 2;
for (const one of [...list, 'a']) {
  counts[one] ??= 0;
  counts[one]++;
}
class Money extends (kit.on ? class { rate = 3; } : class {}) {
  #sum;
  constructor(sum) { super(); if (kit.debug) kit.log(sum); this.#sum = sum; }
  plus(other) { return new Money(this.#sum + other.#sum); }
  get value() { return this.#sum * this.rate; }
}
export const sum = new Money(1).plus(new Money(2)).value, n = state.n, a = counts.a;
let total = 0;
for (let i = 0; i < 1_100_000; i++) total += base.min;
export { total };
` });
  assert.deepEqual(failures, []);
  assert.deepEqual(Object.entries(exports).filter(([, value]) => standInLabel(value) !== 'kit'), []);
  assert.deepEqual(Object.fromEntries(Object.entries(exports).map(([name, value]) => [name, actual(value)])), {
    copy: { max: 9, min: 2 }, both: { other: 1, max: 9, min: 2 }, names: ['max', 'min'], most: 9, pairs: ['max9', 'min2'], clone: { max: 9, min: 2 }, frozen: true,
    more: ['z', 'a', 'b'], all: ['c', 'a', 'b'], last: ['b'], high: 4, sum: 9, n: 4, a: 2, total: 2_200_000,
  });
});

test('a question changes nothing about how the code runs', async () => {
  Object.assign(globalThis, { kit: standIn('kit') });
  const { exports, failures } = await load({ 'a.ts': `let id = 0, reads = 0;
const ids = { get next() { return ++id; }, set next(value) {} }, held = new Proxy({ n: 1 }, { get: (target, key) => (reads++, target[key]) });
ids.next += 0;
held.n++;
let times = 0;
const z = { enum: (all) => all }, once = { get [Symbol.iterator]() { const at = ++times; return function* () { yield at; yield this === once; }; } };
export const choices = z.enum(['a', ...once]);
const read = [], entry = (name, value) => ({ get 0() { read.push(name); return name; }, get 1() { read.push(value); return value; } });
function* pairs() { const pair = ['a', 1]; yield pair; pair[0] = 'b'; pair[1] = 2; yield pair; yield entry('c', 3); read.push('end'); }
export const made = [Object.fromEntries(pairs()), read];
const stuck = { next() { throw new Error('stuck'); }, return() { read.push('closed'); return {}; }, [Symbol.iterator]() { return this; } };
try { Object.fromEntries(stuck); } catch ({ message }) { read.push(message); }
const spent = { next: () => ({ get done() { read.push('done'); return true; } }), [Symbol.iterator]() { return this; } };
Object.fromEntries(spent);
try { Object.fromEntries({ next: () => 1, [Symbol.iterator]() { return this; } }); } catch { read.push('no result'); }
class Money {
  #cents;
  constructor(cents) { this.#cents = cents; }
  static of(order) { return order?.price.#cents ?? 0; }
  static more(price) { price.#cents++; price.#cents += 1; return price.#cents; }
}
export const next = ids.next, seen = reads, none = Money.of(null), some = Money.of({ price: new Money(5) }), more = Money.more(kit.on ? new Money(6) : null);
export const first = undefined || null || 0 || 'first', second = undefined ?? (null ?? 'second'), both = (1 && 0) || (2 && 'both');
` });
  assert.deepEqual(failures, []);
  assert.deepEqual(Object.fromEntries(Object.entries(exports).map(([name, value]) => [name, actual(value)])), { choices: ['a', 1, true], made: [{ a: 1, b: 2, c: 3 }, ['c', 3, 'end', 'closed', 'stuck', 'done', 'no result']], next: 2, seen: 1, none: 0, some: 5, more: 8, first: 'first', second: 'second', both: 'both' });
});

test('a module that is asked for a value before it has run goes on first', async () => {
  Object.assign(globalThis, { __inherit: () => {} });
  const { exports, failures } = await load({
    'a.ts': `export * from 'e.ts';
import { b, seen } from 'b.ts';
import { d } from 'd.ts';
note('a');
export const one = 1, none = undefined;
export function note(name) { (globalThis.order ??= []).push(name); }
export function twice() { let [one, two] = [2, one2()]; one++; return { one, two }; }
const one2 = () => one * 2;
export enum Kind { A = 'a' }
export class Base { static name2 = 'base'; }
export { b, d, seen };
export const later = () => seen.later();
`,
    'b.ts': `import * as a from 'a.ts';
import { one, none, note, twice, Kind, Base } from 'a.ts';
import { c } from 'c.ts';
note('b');
class Own extends Base {}
export const b = [one, a['one'], c, Kind.A, new Own() instanceof Base, typeof one, twice()], names = Object.entries(a).length;
export const seen = { one, none, [one]: one, later: () => one, label() { one: for (;;) break one; return { one: 5 }.one; } };
`,
    // This one asks while the first one is on its way already.
    'c.ts': "import { one } from 'a.ts';\nimport { d } from 'd.ts';\nexport const c = [one, d];\n",
    'd.ts': "import { one } from 'a.ts';\nexport const d = one + 1;\n",
    'e.ts': "exports.e = 'e';\n",
  });
  assert.deepEqual(failures, []);
  const { note, twice, Base, Kind, seen, later, ...rest } = exports as Record<string, any>;
  assert.deepEqual([rest, (globalThis as any).order], [{ e: 'e', one: 1, none: undefined, b: [1, 1, [1, 2], 'a', true, 'number', { one: 3, two: 2 }], d: 2 }, ['a', 'b']]);
  assert.deepEqual([seen.one, seen.none, seen[1], seen.label(), later()], [1, undefined, 1, 5, 1]);
});

test('the same with a top-level await', async () => {
  const { exports, failures } = await load({
    'a.ts': "import { b } from 'b.ts';\nexport const one = 1;\nexport const two = await Promise.resolve(2);\nexport { b };\n",
    'b.ts': "import { one } from 'a.ts';\nexport const b = one + 1;\n",
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(exports, { one: 1, two: 2, b: 2 });
});

test('what a module that goes on early has to wait for comes first', async () => {
  const { exports, failures } = await load({
    'a.ts': "import { b } from 'b.ts';\nimport { c } from 'c.ts';\nimport { most } from 'config.ts';\nexport const one = most + c, __ahead0 = 1;\nexport { b };\n",
    'b.ts': "import { one } from 'a.ts';\nexport const b = one + 1;\n",
    'c.ts': "import { b } from 'b.ts';\nimport { least } from 'other.ts';\nexport const c = least, later = () => b;\n",
    'config.ts': "import 'other.ts';\nexport const most = await Promise.resolve(9);\n",
    'other.ts': 'export const least = await Promise.resolve(20);\n',
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(exports, { one: 29, __ahead0: 1, b: 30 });
});

test('modules with a top-level await that wait for each other', async () => {
  const { exports, failures } = await load({
    'a.ts': "import { b } from 'b.ts';\nimport { c } from 'c.ts';\nexport const one = 1;\nexport const two = await Promise.resolve(2);\nexport { b, c };\n",
    'b.ts': "import { one } from 'a.ts';\nexport const b = one + 1;\n",
    'c.ts': "import { one } from 'a.ts';\nexport const c = await Promise.resolve(one + 2);\n",
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(exports, { one: 1, two: 2, b: 2, c: 3 });
});

test('a value from behind a top-level await that is needed too early is not known', async () => {
  const { exports, failures } = await load({
    'a.ts': "import { b } from 'b.ts';\nexport const one = 1, two = await Promise.resolve(2);\nexport { b };\n",
    'b.ts': "import { one, two } from 'a.ts';\nexport const b = [one, two];\n",
  });
  assert.deepEqual(failures, ['test:a.ts: a value of it is needed before its top-level await is over'].map((text) => text.replace('test:', '')));
  assert.deepEqual(exports, { one: 1, two: 2, b: [1, 'stand-in'] });
});

test('a variable that is empty although it has got its value', async () => {
  const { exports, failures } = await load({
    'a.ts': "import { use } from 'b.ts';\nexport const none = null, open = undefined;\nawait Promise.resolve();\nexport const late = null;\nexport const used = use();\n",
    'b.ts': "import { none, open, late } from 'a.ts';\nexport const use = () => [none, open, late];\n",
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(exports.used, [null, undefined, null]);
});

test('names in such a module that are no variables', async () => {
  const { exports, failures } = await load({
    'a.ts': "import { b } from 'b.ts';\nexport const meta = 1, target = 2;\nexport function A() { return [new.target === A, target]; }\nexport { b };\n",
    'b.ts': "import { meta, target } from 'a.ts';\nfunction B() { this.own = new.target === B; }\nexport const b = [typeof import.meta.url, new B().own, meta, target];\n",
  });
  assert.deepEqual(failures, []);
  assert.deepEqual([exports.b, (exports.A as Function)()], [['string', true, 1, 2], [false, 2]]);
});

test('an error names a variable of such a module as the code does', async () => {
  const { failures } = await load({
    'a.ts': "import { b } from 'b.ts';\nexport const none = undefined;\nexport { b };\n",
    'b.ts': "import { none } from 'a.ts';\nexport const b = [];\nb.push(none());\nb.push(new none(1));\n",
  });
  assert.deepEqual(failures.map(explained), ['is not a function', 'is not a constructor'].map((text) => 'b.ts: none ' + text));
});

test('packages are left as they are', async () => {
  const files = { 'a.ts': "import { b } from 'b.ts';\nexport const a = 1;\nexport const c = b;\n", 'b.ts': "export const b = 1;\nthrow new Error('b');\n" };
  const { exports, failures } = await load(files, (path) => (path === 'a.ts' ? 'of ' + path : undefined));
  assert.deepEqual(failures, ['of a.ts: b']);
  assert.deepEqual(exports, { a: 1, c: 1 });
});
