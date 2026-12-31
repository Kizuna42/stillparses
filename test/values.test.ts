import assert from 'node:assert/strict';
import { test } from 'node:test';
import { constants, together, toTry } from '../src/constants.ts';
import { matching, nearly } from '../src/regex.ts';
import { ANY, EACH, remade, show, showPath, showShort, visible } from '../src/show.ts';
import { smaller } from '../src/shrink.ts';
import { standIn, standInLabel, touched } from '../src/stand-in.ts';

test('strings that match a regular expression', () => {
  const patterns = [
    /^\+?[1-9]\d{1,14}$/, /^#(?:[0-9a-f]{3}){1,2}$/i, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, /^(?<year>\d{4})-(?<month>0[1-9]|1[0-2])$/, /^(a|b)\1$/,
    /^sk_(test|live)_[A-Za-z0-9]{24,}$/, /^[\p{L}\p{N}_]+$/u, /^(?=.*\d)(?=.*[a-z]).{8,}$/, /^\/(?!api)[^?]*$/, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, /^v\d+\.\d+\.\d+(-[\w.]+)?$/, /\u{1f600}/u, /[\]\\-]/, /^$/,
  ];
  for (const pattern of patterns) {
    const found = matching(pattern);
    // A pattern whose lookarounds rule out everything the sampler can think of gives nothing, and never something wrong.
    if (!/\(\?=/.test(pattern.source)) assert.ok(found.length > 0, String(pattern));
    for (const text of found) assert.match(text, pattern);
  }
  assert.deepEqual(matching(/^(?:cat|dog)$/), ['cat', 'dog']);
  // Each character of a class may be the one that another version leaves out.
  assert.deepEqual(['a', '+', '.', '-'].filter((char) => !matching(/^[\w.+-]$/).includes(char)), []);
});

test('strings that miss a regular expression by a little', () => {
  for (const [pattern, expected] of [[/^\d{1,5}$/, '1'.repeat(6)], [/^[A-Z]{3}$/, 'AA'], [/^[a-z]{2,4}$/i, 'aaaaa']] as const) {
    const found = nearly(pattern);
    assert.ok(found.includes(expected), String(pattern) + ' ' + found);
    for (const text of found) assert.doesNotMatch(text, pattern);
  }
  assert.ok(nearly(/^[^;]*$/).includes(';'));
});

test('constants in the source of a function', () => {
  const found = toTry(constants(`(value) => value.length <= 280 && value !== 'none' && value !== "it's" && !/^tmp-\\d+$/.test(value) && value.size / 2 < 1_000 && big > 9n`));
  for (const expected of [280, 281, 279, 'none', "it's", 'tmp-1', 2, 1000, 9n]) assert.ok(found.includes(expected), String(expected));
  assert.ok(!constants('a1 + b2').values.length, 'a digit in a name is no number');
  const sums = toTry(constants('(value) => value > -273.15 && value < 5 * 1024 * 1024 && value !== 2 ** 20 && value !== 0xff && value < 1.5e3'));
  for (const expected of [-273.15, 5_242_880, 1_048_576, 255, 1500]) assert.ok(sums.includes(expected), String(expected));
});

test('constants of several files, if there are too many of them', () => {
  const prices = constants('[' + Array.from({ length: 300 }, (_, index) => index * 10) + ']');
  assert.deepEqual([prices.values.length, prices.cut, prices.values.slice(0, 3)], [200, true, [0, 10, 20]]);
  const limits = constants('text.length <= 5 * 1024 && text !== "none"');
  assert.deepEqual(limits, { values: [5120, 5, 1024, 'none'], near: [5121, 5119, 6, 4, 1025, 1023], cut: false });
  // The files take turns, and what is next to a number only gets the room that is left.
  const all = together(undefined, [prices, limits]);
  assert.deepEqual([all.values.length, limits.values.filter((value) => !all.values.includes(value)), all.cut], [100, [], true]);
  const some = together(undefined, [constants('[' + Array.from({ length: 90 }, (_, index) => index * 10) + ']'), limits]);
  assert.deepEqual([some.values.length, some.cut], [100, false]);
  // Among very many files, the module itself is still the most important, and then what it imports first.
  const many = Array.from({ length: 300 }, (_, index) => constants('"text ' + index + '"'));
  const nearby = constants("['one', 'two', 'three', 'four']");
  const { values } = together(limits, [nearby, ...many]);
  assert.deepEqual([...toTry(limits), ...nearby.values].filter((value) => !values.includes(value)), []);
  // A sentence or a comment is nothing to try, so it does not count.
  assert.equal(constants('/* ' + Array(300).fill('9') + ' */' + Array.from({ length: 300 }, (_, index) => '"this is number ' + index + ' of many messages"')).cut, false);
});

test('values are written as they would be typed', () => {
  assert.equal(show({ a: [1, 'b', null], c: undefined }), '{"a":[1,"b",null],"c":undefined}');
  assert.equal(show([-0, NaN, 10n, new Date(0), new Set([1]), new Map([['a', 1]])]), '[-0,NaN,10n,new Date("1970-01-01T00:00:00.000Z"),new Set([1]),new Map([["a",1]])]');
  assert.equal(show(new Date(NaN)), 'new Date(NaN)');
  assert.equal(show([new URL('https://example.com/a'), new RangeError('too far'), new (class Money { cents = 5 })(), new (class Lock {})()]), '[new URL("https://example.com/a"),new RangeError("too far"),Money {"cents":5},Lock {}]');
  assert.equal(show('a'.repeat(300), true), '"aaaaaaaaaaaa…" (300 characters)');
  assert.equal(showPath(['items', EACH, 'price', ANY, 'a-b', 3]), 'items[].price.*["a-b"][3]');
});

test('a value can be made again from what is written', () => {
  for (const value of [{ a: [1, 'b', null], c: undefined }, [-0, NaN, 10n, new Date(0), new Set([1]), new Map([['a', 1]])], new URL('https://example.com/a'), JSON.parse('{"__proto__":1}')]) assert.deepEqual(remade(show(value)), [value]);
  assert.deepEqual(remade(show(() => {})), []);
});

const numbered = (length: number, item: unknown) => Object.fromEntries(Array.from({ length }, (_, index) => ['a' + index, item]));

test('the short form of a payload gives the payload', () => {
  for (const value of [{ s: 'a'.repeat(81) }, ['sk_' + 'a'.repeat(90) + '!'], { list: Array(11).fill({ a: 'x' }) }, { a: '"' + "'".repeat(50) }, 'plain', { __proto__: null, a: 1 }, [undefined, 1n], { ['k'.repeat(90)]: 1 }, numbered(30, {})]) {
    const short = showShort(value);
    assert.equal(show(new Function('return (' + short + ')')()), show(value), short);
    assert.ok(short.length < 80, short);
  }
});

test('characters that nobody sees, or that a terminal acts on, are spelled out', () => {
  const text = 'a' + String.fromCharCode(0x1b, 0x9b, 0xa0, 0x200b, 0x202e, 0xfeff) + 'é\u{1f600}';
  assert.equal(visible(text), 'a' + ['001b', '009b', '00a0', '200b', '202e', 'feff'].map((code) => '\\' + 'u' + code).join('') + 'é\u{1f600}');
  assert.equal(JSON.parse(visible(JSON.stringify(text))), text);
});

test('making a value smaller comes to an end', () => {
  for (const start of ['https://example.com', 'é'.repeat(100), -123456.5, [[['x', 5]], 'y'], { a: { b: [1, 2, 3], c: 'word' }, d: -1 }, new Map([['key', [7]]]), new Set(['b', 'c']), numbered(70, ['word', 2]), { ...numbered(60, 'word'), last: 5 }, Array(60).fill({ a: 'word' })]) {
    let value: unknown = start;
    let steps = 0;
    // Whatever is offered is taken, by turns the first and the last.
    for (; steps < 10_000; steps++) {
      const offers = [...smaller(value)];
      if (!offers.length) break;
      value = steps % 2 ? offers[0] : offers.at(-1);
    }
    assert.ok(steps < 10_000, show(start));
  }
});

test('a stand-in takes part in anything, and leaves its name', () => {
  touched.clear();
  const db: any = standIn('pg');
  assert.equal(standInLabel(db), 'pg');
  assert.equal(touched.size, 0, 'looking for the label is no use');
  class Child extends db.Model {}
  new Child();
  const { a, b: [c] = db } = db.connect({ a: 1 })`select 1`;
  assert.equal(standInLabel(a), 'pg');
  assert.equal(standInLabel(c), 'pg');
  assert.equal(standInLabel(`${db}-pool`), 'pg');
  // Nobody knows how many there are, but a list that has them in it should show it.
  assert.deepEqual([...db.rows, ...[1].concat(db.rows).slice(1)].map(standInLabel), ['pg', 'pg', 'pg', 'pg']);
  // An enum or a shape that is made from one has to show it.
  assert.deepEqual([Object.values(db), { ...db }, Object.keys(db)].map((one) => standInLabel(Object.values(one)[0])), ['pg', 'pg', 'pg']);
  assert.deepEqual([...touched], ['pg']);
});

test('a stand-in is no promise, so it can be awaited', async () => {
  const label = standInLabel(await (standIn('pg') as any).query());
  assert.equal(label, 'pg');
});
