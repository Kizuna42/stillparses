import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import { Reader, type Schema } from '../src/model.ts';
import { onesided, pair, type Loss, type Named } from '../src/pair.ts';
import { isAlike } from '../src/same.ts';
import { standIn } from '../src/stand-in.ts';

let line = 1;
const named = (file: string, name: string, hash = '', schema = {} as Schema): Named => ({ file, name, hash, schema, line: line++ });

const held = (hash: string): Named => ({ ...named('a.ts', 'A', hash), own: true });

async function check(older: Named[], newer: Named[], expected: [number, number][], gone: number[] = [], added: number[] = [], renamed = {}, unknown: string[] = [], alike?: () => boolean): Promise<void> {
  const result = await pair(older, newer, renamed, new Set(unknown), alike);
  assert.deepEqual(result.pairs.map(([one, two]) => [older.indexOf(one), newer.indexOf(two)]).sort(), expected);
  assert.deepEqual([result.gone.map((one) => older.indexOf(one)), result.added.map((one) => newer.indexOf(one))], [gone, added]);
}

test('by file and name', () => check([named('a.ts', 'A'), named('b.ts', 'A')], [named('b.ts', 'A'), named('a.ts', 'A')], [[0, 1], [1, 0]]));

test('in a file that was renamed', () => check([named('old.ts', 'A')], [named('new.ts', 'A')], [[0, 0]], [], [], { 'new.ts': 'old.ts' }));

test('several with one name: the unchanged ones first, the others in order', async () => {
  await check([named('a.ts', 'f', '1'), named('a.ts', 'f', '2'), named('a.ts', 'f', '3')], [named('a.ts', 'f', '3'), named('a.ts', 'f', '1'), named('a.ts', 'f', '4')], [[0, 1], [1, 2], [2, 0]]);
});

test('no guess when their number changed', () => check([named('a.ts', 'f', '1'), named('a.ts', 'f', '2')], [named('a.ts', 'f', '1'), named('a.ts', 'f', '3'), named('a.ts', 'f', '4')], [[0, 0]], [1], [1, 2]));

test('what a variable holds, and not one of those that it chooses from', async () => {
  await check([held('1')], [held('2'), named('a.ts', 'A', '3'), named('a.ts', 'A', '1')], [[0, 0]], [], [1, 2]);
  await check([held('2'), named('a.ts', 'A', '3'), named('a.ts', 'A', '1')], [held('1')], [[0, 0]], [1, 2]);
  // It holds no schema in one version. In the other one, that is the only one there is, unless nobody knows what it holds.
  await check([named('a.ts', 'A', '1')], [held('1')], [[0, 0]]);
  await check([named('a.ts', 'A', '1')], [held('1')], [], [0], [0], {}, ['a.ts#A']);
});

test('moved to another file, if there is only one candidate', async () => {
  await check([named('a.ts', 'A'), named('a.ts', 'B'), named('b.ts', 'B')], [named('c.ts', 'A'), named('c.ts', 'B')], [[0, 0]], [1, 2], [1]);
});

test('moved to a file whose name only has another hash, if there are several builds', async () => {
  const built = (one: string, two: string) => [named('dist/chunk-' + one + '.js', 'A'), named('dist/chunk-' + two + '.cjs', 'A')];
  await check(built('B7RPS2XK', 'KQ3VW9TZ'), built('LM4NZ8YA', 'XE5TC2QD'), [[0, 0], [1, 1]]);
  await check(built('B7RPS2XK', 'KQ3VW9TZ').slice(1), built('LM4NZ8YA', 'XE5TC2QD'), [[0, 1]], [], [0]);
  // Two files of the same build leave a doubt, and so do names without a hash.
  await check([...built('B7RPS2XK', 'KQ3VW9TZ'), named('dist/chunk-DA6HF3WR.js', 'A')], built('LM4NZ8YA', 'XE5TC2QD'), [[1, 1]], [0, 2], [0]);
  await check(built('settings', 'settings'), built('accounts', 'accounts'), [], [0, 1], [0, 1]);
});

test('moved, with a name that is not its own', async () => {
  await check([named('a.ts', 'f.body', '1'), named('a.ts', 'g.body', '1')], [named('b.ts', 'f.body', '1'), named('b.ts', 'g.body', '2')], [[0, 0]], [1], [1]);
});

test('moved to another file, but not the same one', async () => {
  const no = () => false;
  await check([named('a.ts', 'A', '1')], [named('b.ts', 'A', '2')], [], [0], [0], {}, [], no);
  // It is not even asked if they are written the same way, or if they are in the same file.
  await check([named('a.ts', 'A', '1')], [named('b.ts', 'A', '1')], [[0, 0]], [], [], {}, [], no);
  await check([named('a.ts', 'A', '1')], [named('a.ts', 'A', '2')], [[0, 0]], [], [], {}, [], no);
  await check([named('a.ts', 'A', '1')], [named('b.ts', 'A', '2')], [[0, 0]], [], [], { 'b.ts': 'a.ts' }, [], no);
  // The schema is still there under its other name, but what had this one is gone.
  const [one, two] = [{} as Schema, {} as Schema];
  await check([named('base.ts', 'base', '1', one), named('a.ts', 'A', '2', one)], [named('base.ts', 'base', '1', two), named('b.ts', 'A', '3')], [[0, 0]], [1], [1], {}, [], no);
});

const moves = (one: unknown, two: unknown) => isAlike(new Reader().read(one as Schema), new Reader().read(two as Schema));

for (const [version, z_] of [['Zod 4', z], ['Zod 3', z3]] as const) {
  // Both have the same methods for all of this.
  const z = z_ as typeof z3;
  const fields = (names: string) => z.object(Object.fromEntries([...names].map((name) => [name, z.string()])));
  const event = (type: string, names: string) => fields(names).extend({ type: z.literal(type) });

  test(version + ': alike and changed, if a third of all fields are in both', () => {
    assert.equal(moves(fields('ab'), fields('abc')), true);
    assert.equal(moves(fields('ab'), fields('abcd')), true);
    assert.equal(moves(fields('a'), fields('abc')), true);
    assert.equal(moves(fields('a'), fields('abcd')), false);
    assert.equal(moves(fields('ab'), fields('bcd')), false);
    assert.equal(moves(fields('a'), fields('bc')), false);
    // It is about their names, and not about what is in them.
    assert.equal(moves(z.object({ a: z.string() }), z.object({ a: z.number() })), true);
    // The fields can be further in.
    assert.equal(moves(z.array(fields('ab')).max(9), fields('ab').optional()), true);
    assert.equal(moves(z.array(fields('a')), z.array(fields('b'))), false);
    assert.equal(moves(z.record(z.string(), fields('a')), z.record(z.string(), fields('b'))), false);
    assert.equal(moves(fields('ab').refine(() => true), fields('ab').transform(String)), true);
    assert.equal(moves(z.intersection(fields('a'), fields('b')), fields('ab')), true);
  });

  test(version + ': alike, with options or choices', () => {
    assert.equal(moves(z.union([event('one', 'ab'), event('two', 'cd')]), event('one', 'ab')), true);
    assert.equal(moves(z.union([event('one', 'ab'), event('two', 'cd')]), z.union([fields('ef'), fields('gh')])), false);
    assert.equal(moves(z.enum(['a', 'b', 'c']), z.enum(['a', 'b'])), true);
    assert.equal(moves(z.enum(['a', 'b']), z.enum(['c', 'd'])), false);
    assert.equal(moves(z.enum(['a', 'b']), z.union([z.literal('b'), z.literal('a'), z.null()])), true);
    // A choice is not a field.
    assert.equal(moves(z.enum(['a']), fields('a')), false);
  });

  test(version + ': alike, with neither fields nor choices', () => {
    assert.equal(moves(z.string(), z.string().max(5)), true);
    assert.equal(moves(z.string(), z.number()), true);
    assert.equal(moves(z.string().url(), fields('a')), false);
    // Next to any text, a choice does not say much.
    assert.equal(moves(z.string().url().or(z.literal('')), z.string().url()), true);
    assert.equal(moves(z.string().nullable(), z.string().or(z.null())), true);
  });

  test(version + ': alike, with a part of which nobody knows what it is', () => {
    const missing = standIn('some-package') as any;
    assert.equal(moves(z.enum(['a', 'b']), z.enum([missing, 'c'])), true);
    assert.equal(moves(fields('a'), z.union([fields('b'), missing])), true);
    assert.equal(moves(z.object({ ...missing.shape, d: z.string() }), fields('abcd')), true);
    assert.equal(moves(z.object(missing.shape), fields('ab')), true);
  });

  test(version + ': alike, with itself inside', () => {
    const list: any = z.lazy(() => z.union([fields('a'), z.array(list)]));
    assert.equal(moves(list, fields('a')), true);
    assert.equal(moves(list, fields('b')), false);
    const endless = (): any => z.lazy(() => z.union([z.array(endless()), z.array(endless())]));
    assert.equal(moves(endless(), fields('b')), false);
  });
}

test('one schema under two names is one pair, and not gone if one name goes away', async () => {
  const [one, two] = [{} as Schema, {} as Schema];
  await check([named('a.ts', 'A', '', one), named('a.ts', 'all.A', '', one)], [named('a.ts', 'A', '', two), named('a.ts', 'all.A', '', two)], [[0, 0]]);
  await check([named('a.ts', 'A', '', one), named('a.ts', 'all.A', '', one)], [named('a.ts', 'all.A', '', two)], [[1, 0]]);
});

test('moved, and the new file or another one has a second name for it', async () => {
  const two = {} as Schema;
  await check([named('a.ts', 'A')], [named('b.ts', 'A', '', two), named('c.ts', 'A', '', two)], [[0, 0]]);
  // Only one of the names may be left.
  await check([named('a.ts', 'A', '', two), named('a.ts', 'B', '', two)], [named('b.ts', 'B')], [[1, 0]]);
  // Every module can have a default export. That does not make this one the same schema.
  const one = {} as Schema;
  await check([named('a.ts', 'A', '', one), named('a.ts', 'default', '', one)], [named('b.ts', 'B', '', two), named('b.ts', 'default', '', two)], [], [0], [0]);
  await check([named('a.ts', 'default')], [named('b.ts', 'default')], [[0, 0]]);
  // The first name is the one to report.
  await check([], [named('b.ts', 'A', '', two), named('b.ts', 'default', '', two)], [], [], [0]);
  // Another name for something called V1, in both. That is not the same source.
  const alias = (file: string) => ({ ...named(file, 'A', 'V1'), code: null });
  await check([alias('a.ts')], [alias('b.ts')], [], [0], [0], {}, [], () => false);
});

test('removed or renamed, which only a reader can tell', () => check([named('a.ts', 'A')], [named('a.ts', 'B')], [], [0], [0]));

test('variables that only one of the versions had to do without', () => {
  const loss = (file: string, name: string, code = file + name): Loss => ({ file, name, code, label: file });
  const all = (losses: Loss[], ...others: string[]) => ({ losses, declared: Map.groupBy([...losses.map(({ file, name }) => file + '#' + name), ...others], (one) => one.split('#')[0]!) });
  const setsOf = ({ losses, declared }: ReturnType<typeof all>) => ({ losses, declared: new Map([...declared].map(([file, some]) => [file, new Set(some.map((one) => one.split('#')[1]!))])) });
  const left = (older: ReturnType<typeof all>, newer: ReturnType<typeof all>, renamed = {}) => onesided(setsOf(older), setsOf(newer), renamed).map(({ file, name }) => file + '#' + name);
  assert.deepEqual(left(all([loss('a.ts', 'A')]), all([loss('a.ts', 'A'), loss('a.ts', 'B'), loss('b.ts', 'A')])), ['a.ts#B', 'b.ts#A']);
  assert.deepEqual(left(all([loss('a.ts', 'A'), loss('a.ts', 'B')]), all([])), ['a.ts#A', 'a.ts#B']);
  assert.deepEqual(left(all([loss('a.ts', 'A', 'one')]), all([loss('a.ts', 'A', 'two')])), []);
  assert.deepEqual(left(all([loss('a.ts', 'A1')]), all([loss('a.ts', 'A2')])), ['a.ts#A1', 'a.ts#A2']);
  assert.deepEqual(left(all([loss('old.ts', 'A', 'one')]), all([loss('new.ts', 'A', 'two')]), { 'new.ts': 'old.ts' }), []);
  // One stands for one other, unless the name was there before, or still is.
  assert.deepEqual(left(all([loss('a.ts', 'A', 'one')]), all([loss('b.ts', 'B', 'one'), loss('b.ts', 'C', 'one')])), ['b.ts#C']);
  assert.deepEqual(left(all([loss('a.ts', 'A', 'one')], 'a.ts#B'), all([loss('a.ts', 'B', 'one')])), ['a.ts#B', 'a.ts#A']);
  assert.deepEqual(left(all([loss('old.ts', 'A', 'one')]), all([loss('new.ts', 'B', 'one')], 'new.ts#A'), { 'new.ts': 'old.ts' }), ['old.ts#A', 'new.ts#B']);
});
