import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Schema } from '../src/model.ts';
import { pair, type Named } from '../src/pair.ts';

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

test('one schema under two names is one pair, and not gone if one name goes away', () => {
  const [one, two] = [{} as Schema, {} as Schema];
  check([named('a.ts', 'A', '', one), named('a.ts', 'all.A', '', one)], [named('a.ts', 'A', '', two), named('a.ts', 'all.A', '', two)], [[0, 0]]);
  check([named('a.ts', 'A', '', one), named('a.ts', 'all.A', '', one)], [named('a.ts', 'all.A', '', two)], [[1, 0]]);
});

test('moved, and the new file or another one has a second name for it', () => {
  const two = {} as Schema;
  check([named('a.ts', 'A')], [named('b.ts', 'A', '', two), named('c.ts', 'A', '', two)], [[0, 0]]);
  // Only one of the names may be left.
  check([named('a.ts', 'A', '', two), named('a.ts', 'B', '', two)], [named('b.ts', 'B')], [[1, 0]]);
  // Every module can have a default export. That does not make this one the same schema.
  const one = {} as Schema;
  check([named('a.ts', 'A', '', one), named('a.ts', 'default', '', one)], [named('b.ts', 'B', '', two), named('b.ts', 'default', '', two)], [], [0], [0]);
  check([named('a.ts', 'default')], [named('b.ts', 'default')], [[0, 0]]);
  // The first name is the one to report.
  check([], [named('b.ts', 'A', '', two), named('b.ts', 'default', '', two)], [], [], [0]);
});

test('removed or renamed, which only a reader can tell', () => check([named('a.ts', 'A')], [named('a.ts', 'B')], [], [0], [0]));
