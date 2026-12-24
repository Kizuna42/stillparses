import { fileOf } from './files.ts';
import { isPlain } from './walk.ts';

/** An object with more keys than this is a record. It has so many because their number matters, or for the sake of one of them. */
const MANY = 50;

/** Slightly simpler versions of a value, the boldest first. Each one is simpler than the last, so this always ends. */
export function* smaller(value: unknown): Generator<unknown> {
  if (typeof value === 'string') {
    // Plain words are easier to read than the leftovers of something longer, so only plain or long text is cut.
    if (value === 'a') return;
    yield 'a';
    if (value === '') return;
    yield '';
    const plain = 'a'.repeat(value.length);
    if (value !== plain) yield plain;
    if (value === plain || value.length > 40) for (const length of shorter(value.length)) yield value.slice(0, length);
  } else if (typeof value === 'number') {
    const nearer = [...shorter(Math.abs(Math.trunc(value)))].map((size) => Math.sign(value) * size);
    for (const simple of [1, 0, -value, Math.trunc(value), ...nearer]) if (weight(simple) < weight(value)) yield simple;
  } else if (Array.isArray(value)) {
    if (value.length > 1) yield [];
    for (const less of alike(value)) yield value.map(() => less);
    if (value.length > MANY) for (const length of shorter(value.length)) yield value.slice(0, length);
    else {
      if (value.length > 2) yield value.slice(0, Math.ceil(value.length / 2));
      for (const index of value.keys()) yield value.toSpliced(index, 1);
      for (const [index, item] of value.entries()) for (const less of smaller(item)) yield value.with(index, less);
    }
  } else if (value instanceof Map) {
    for (const entries of smaller([...value])) yield new Map(entries as [unknown, unknown][]);
  } else if (value instanceof Set) {
    for (const items of smaller([...value])) yield new Set(items as unknown[]);
  } else if (value instanceof File) {
    for (const size of shorter(value.size)) yield fileOf(size, value.type);
  } else if (isPlain(value)) {
    const keys = Object.keys(value);
    const items = Object.values(value);
    for (const less of alike(items)) yield Object.fromEntries(keys.map((key) => [key, less]));
    if (keys.length > MANY) {
      const isNumbered = keys.every((key, index) => key === 'a' + index);
      if (!isNumbered) yield Object.fromEntries(items.map((item, index) => ['a' + index, item]));
      const entries = Object.entries(value);
      for (const length of shorter(keys.length)) yield* [Object.fromEntries(entries.slice(0, length)), Object.fromEntries(entries.slice(-length))];
      if (isNumbered) return;
    }
    for (const key of keys) {
      const { [key]: _, ...rest } = value;
      yield rest;
    }
    for (const key of keys) for (const less of smaller(value[key])) yield { ...value, [key]: less };
  }
}

/** Smaller versions of what all items of a longer list are. */
function* alike(items: unknown[]): Generator<unknown> {
  if (items.length > 5 && items.every((item) => item === items[0])) yield* smaller(items[0]);
}

/** The length without a power of two, the largest one first. This ends at the shortest one also if that has to be a multiple of four. */
function* shorter(length: number): Generator<number> {
  for (let cut = 2 ** Math.ceil(Math.log2(length) - 1); cut >= 1 && cut < length; cut /= 2) yield length - cut;
}

function weight(value: number): number {
  return value === 1 ? 0 : value === 0 ? 1 : 2 + Math.abs(value) + (value < 0 ? 0.5 : 0) + (Number.isInteger(value) ? 0 : 0.25);
}
