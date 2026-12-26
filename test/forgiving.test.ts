import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { test } from 'node:test';
import { forgiving } from '../src/forgiving.ts';
import { start } from '../src/modules.ts';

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

test('packages are left as they are', async () => {
  const files = { 'a.ts': "import { b } from 'b.ts';\nexport const a = 1;\nexport const c = b;\n", 'b.ts': "export const b = 1;\nthrow new Error('b');\n" };
  const { exports, failures } = await load(files, (path) => (path === 'a.ts' ? 'of ' + path : undefined));
  assert.deepEqual(failures, ['of a.ts: b']);
  assert.deepEqual(exports, { a: 1, c: 1 });
});
