import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import type { Schema } from '../src/model.ts';
import { pair, type Named } from '../src/pair.ts';
import { standIn } from '../src/stand-in.ts';

let line = 1;
const named = (file: string, name: string, hash = '', schema = {} as Schema): Named => ({ file, name, hash, schema, line: line++ });

const held = (hash: string): Named => ({ ...named('a.ts', 'A', hash), own: true });

function check(older: Named[], newer: Named[], expected: [number, number][], gone: number[] = [], added: number[] = [], renamed = {}, unknown: string[] = []): void {
  const result = pair(older, newer, renamed, new Set(unknown));
  assert.deepEqual(result.pairs.map(([one, two]) => [older.indexOf(one), newer.indexOf(two)]).sort(), expected);
  assert.deepEqual([result.gone.map((one) => older.indexOf(one)), result.added.map((one) => newer.indexOf(one))], [gone, added]);
}

test('by file and name', () => check([named('a.ts', 'A'), named('b.ts', 'A')], [named('b.ts', 'A'), named('a.ts', 'A')], [[0, 1], [1, 0]]));

test('in a file that was renamed', () => check([named('old.ts', 'A')], [named('new.ts', 'A')], [[0, 0]], [], [], { 'new.ts': 'old.ts' }));

test('several with one name: the unchanged ones first, the others in order', () => {
  check([named('a.ts', 'f', '1'), named('a.ts', 'f', '2'), named('a.ts', 'f', '3')], [named('a.ts', 'f', '3'), named('a.ts', 'f', '1'), named('a.ts', 'f', '4')], [[0, 1], [1, 2], [2, 0]]);
});

test('no guess when their number changed', () => check([named('a.ts', 'f', '1'), named('a.ts', 'f', '2')], [named('a.ts', 'f', '1'), named('a.ts', 'f', '3'), named('a.ts', 'f', '4')], [[0, 0]], [1], [1, 2]));

test('what a variable holds, and not one of those that it chooses from', () => {
  check([held('1')], [held('2'), named('a.ts', 'A', '3'), named('a.ts', 'A', '1')], [[0, 0]], [], [1, 2]);
  check([held('2'), named('a.ts', 'A', '3'), named('a.ts', 'A', '1')], [held('1')], [[0, 0]], [1, 2]);
  // It holds no schema in one version. In the other one, that is the only one there is, unless nobody knows what it holds.
  check([named('a.ts', 'A', '1')], [held('1')], [[0, 0]]);
  check([named('a.ts', 'A', '1')], [held('1')], [], [0], [0], {}, ['a.ts#A']);
});

test('moved to another file, if there is only one candidate', () => {
  check([named('a.ts', 'A'), named('a.ts', 'B'), named('b.ts', 'B')], [named('c.ts', 'A'), named('c.ts', 'B')], [[0, 0]], [1, 2], [1]);
});

test('moved, with a name that is not its own', () => {
  check([named('a.ts', 'f.body', '1'), named('a.ts', 'g.body', '1')], [named('b.ts', 'f.body', '1'), named('b.ts', 'g.body', '2')], [[0, 0]], [1], [1]);
});

/** What becomes of a schema that is in another file now, where its source is not the same. */
const moves = (one: unknown, two: unknown) => pair([named('a.ts', 'A', '1', one as Schema)], [named('b.ts', 'A', '2', two as Schema)], {}).pairs.length === 1;

for (const [version, z_] of [['Zod 4', z], ['Zod 3', z3]] as const) {
  // Both have the same methods for all of this.
  const z = z_ as typeof z3;
  const fields = (names: string) => z.object(Object.fromEntries([...names].map((name) => [name, z.string()])));
  const event = (type: string, names: string) => fields(names).extend({ type: z.literal(type) });

  test(version + ': moved and changed, if a third of all fields are in both', () => {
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

  test(version + ': moved, with options or choices', () => {
    assert.equal(moves(z.union([event('one', 'ab'), event('two', 'cd')]), event('one', 'ab')), true);
    assert.equal(moves(z.union([event('one', 'ab'), event('two', 'cd')]), z.union([fields('ef'), fields('gh')])), false);
    assert.equal(moves(z.enum(['a', 'b', 'c']), z.enum(['a', 'b'])), true);
    assert.equal(moves(z.enum(['a', 'b']), z.enum(['c', 'd'])), false);
    assert.equal(moves(z.enum(['a', 'b']), z.union([z.literal('b'), z.literal('a'), z.null()])), true);
    // A choice is not a field.
    assert.equal(moves(z.enum(['a']), fields('a')), false);
  });

  test(version + ': moved, with neither fields nor choices', () => {
    assert.equal(moves(z.string(), z.string().max(5)), true);
    assert.equal(moves(z.string(), z.number()), true);
    assert.equal(moves(z.string().url(), fields('a')), false);
    // Next to any text, a choice does not say much.
    assert.equal(moves(z.string().url().or(z.literal('')), z.string().url()), true);
    assert.equal(moves(z.string().nullable(), z.string().or(z.null())), true);
  });

  test(version + ': moved, with a part of which nobody knows what it is', () => {
    const missing = standIn('some-package') as any;
    assert.equal(moves(z.enum(['a', 'b']), z.enum([missing, 'c'])), true);
    assert.equal(moves(fields('a'), z.union([fields('b'), missing])), true);
  });

  test(version + ': moved, with itself inside, or with something that fails', () => {
    const list: any = z.lazy(() => z.union([fields('a'), z.array(list)]));
    assert.equal(moves(list, fields('a')), true);
    assert.equal(moves(list, fields('b')), false);
    const endless = (): any => z.lazy(() => z.union([z.array(endless()), z.array(endless())]));
    assert.equal(moves(endless(), fields('b')), false);
    // To compare them says what is wrong.
    assert.equal(moves(z.lazy(() => { throw new Error('no'); }), fields('b')), true);
  });
}

test('one schema under two names is one pair, and not gone if one name goes away', () => {
  const [one, two] = [{} as Schema, {} as Schema];
  check([named('a.ts', 'A', '', one), named('a.ts', 'all.A', '', one)], [named('a.ts', 'A', '', two), named('a.ts', 'all.A', '', two)], [[0, 0]]);
  check([named('a.ts', 'A', '', one), named('a.ts', 'all.A', '', one)], [named('a.ts', 'all.A', '', two)], [[1, 0]]);
});

test('removed or renamed, which only a reader can tell', () => check([named('a.ts', 'A')], [named('a.ts', 'B')], [], [0], [0]));
