import { clock } from './ask.ts';
import type { Model } from './model.ts';
import { show } from './show.ts';
import { accepts, along, isPlain, set, unwrap } from './walk.ts';

/** Items for a list in which a rule may not want to see the same one twice. */
export interface Row {
  values: unknown[];
  /** There are only so many values, as with the choices of an enum, so that nothing is missed if the row is short. */
  finite: boolean;
  /** How many items a list can have in which every field has another value each time, leaving out fields with few choices. */
  reach: number;
}

const DAY = 86_400_000;

/** After so many values that do not fit, the rest of their kind is not tried. */
const PATIENCE = 20;

/** How many places of a list or a tuple get other values. A list of a thousand numbers is another one with the first of them. */
const PLACES = 10;

/**
 * Values that differ from each other. In an object every field differs, as far as that is possible, since nobody knows
 * which one a rule compares. "models" are the same position in one or in both versions, and all of them accept each value.
 */
export function rowOf(models: Model[], item: unknown, length: number, until = Infinity): Row {
  // When the time is up nothing fits any more, so that this ends soon.
  const fits = (value: unknown) => clock() <= until && models.every((model) => accepts(model, value));
  const row = isPlain(item) || Array.isArray(item) ? combined(models, item, length, fits, until) : single(models, item, length, fits);
  return clock() <= until ? row : { ...row, finite: false, reach: Math.min(row.reach, row.values.length) };
}

function single(models: Model[], item: unknown, length: number, fits: (value: unknown) => boolean): Row {
  const choices = models.map((model) => choicesIn(model)).find((some) => some !== undefined);
  if (choices) return { values: different([...choices, null, undefined].filter(fits), length), finite: true, reach: Infinity };
  let best: unknown[] = [];
  for (const values of similar(item, length)) {
    const fitting = new Map<string, unknown>();
    let left = PATIENCE;
    for (const value of values) {
      if (fits(value)) fitting.set(show(value), value);
      else if (!fitting.size && --left <= 0) break;
      if (fitting.size >= length) return { values: [...fitting.values()], finite: false, reach: Infinity };
    }
    if (fitting.size > best.length) best = [...fitting.values()];
  }
  return { values: best.length ? best : [item], finite: false, reach: Math.max(best.length, 1) };
}

/** A part of an object, a list or a tuple. */
interface Column {
  key: string | number;
  row: Row;
  /** Which of its values an item gets. */
  turn: (index: number) => number;
}

function combined(models: Model[], item: Record<string, unknown> | unknown[], length: number, fits: (value: unknown) => boolean, until: number): Row {
  const keys: (string | number)[] = Array.isArray(item) ? [...item.keys()].slice(0, PLACES) : Object.keys(item);
  let combinations = 1;
  let waiting = keys.flatMap((key): Column[] => {
    const inner = models.map((model) => along(model, [key], item)[0]!.inner).filter((one) => one !== undefined);
    if (!inner.length) return [];
    const row = rowOf(inner, (item as Record<string | number, unknown>)[key], length, until);
    const size = row.values.length;
    if (!row.finite || !size) return [{ key, row, turn: (index) => index % size }];
    // Side by side, two fields with three choices each would only make three items. So each time that all of them had their turn, one goes a step further.
    const [before, round] = [combinations, (combinations * size) / divisor(combinations, size)];
    if (before * size <= MOST_COMBINATIONS) combinations *= size;
    return [{ key, row, turn: (index) => ((index % (before * size)) + Math.floor((index % (before * size)) / round)) % size }];
  }).filter(({ row }) => row.values.length > 0);
  const parts = waiting;
  const columns: Column[] = [];
  const at = (index: number, some = columns) => replaced(item, some.map(({ key, row, turn }) => [key, row.values[turn(index)]]));
  // A rule for the item can compare two fields, as in from <= to, and one of them may only be free once the other one is.
  for (let before = Infinity; waiting.length && waiting.length < before; ) {
    before = waiting.length;
    waiting = waiting.filter((column) => {
      const isFree = [1, length - 1].every((index) => fits(at(index, [...columns, column])));
      if (isFree) columns.push(column);
      return !isFree;
    });
  }
  let values = different(Array.from({ length }, (_, index) => at(index)).filter(fits), length);
  if (values.length < length) values = different([...values, ...larger(item, columns, length).filter(fits)], length);
  // What is in a list or a record may be one of a few choices, but their number is not.
  const finite = parts.every(({ row }) => row.finite) && models.every((model) => !/^(?:array|record)$/.test(unwrap(model).kind));
  // Nothing makes another file, or another instance of some class. That only matters if nothing else differs, either.
  const matters = ({ row }: Column) => !row.finite && (!isInstance(row.values[0]) || !columns.some((one) => one.row.values.length > 1));
  const reaches = parts.filter(matters).map((column) => (columns.includes(column) ? column.row.reach : 1));
  return { values: values.length ? values : [item], finite, reach: Math.min(...reaches, finite || values.length >= length ? Infinity : values.length) };
}

/** More combinations than any list has items. */
const MOST_COMBINATIONS = 1_000_000;

function divisor(one: number, two: number): number {
  return two ? divisor(two, one % two) : one;
}

/** Lists with more items, or records with another key, for when the values in them are not enough. */
function larger(item: Record<string, unknown> | unknown[], columns: Column[], length: number): unknown[] {
  const [first] = columns;
  if (!first) return [];
  if (!Array.isArray(item)) return Array.from({ length }, (_, index) => ({ ['a' + index]: first.row.values[0] }));
  const some = first.row.values;
  if (some.length < 2) return [];
  const width = Math.ceil(Math.log(length) / Math.log(some.length)) + 1;
  return Array.from({ length }, (_, index) => Array.from({ length: width }, (_, place) => some[Math.floor(index / some.length ** place) % some.length]));
}

function isInstance(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !isPlain(value) && !Array.isArray(value) && !(value instanceof Date);
}

/** In an object, undefined means that the key is left out. */
function replaced(item: Record<string, unknown> | unknown[], entries: [string | number, unknown][]): unknown {
  if (Array.isArray(item)) {
    const copy = [...item];
    for (const [key, value] of entries) copy[key as number] = value;
    return copy;
  }
  const copy = { ...item };
  for (const [key, value] of entries) {
    if (value === undefined) delete copy[key];
    else set(copy, String(key), value);
  }
  return copy;
}

function different(values: unknown[], length: number): unknown[] {
  return [...new Map(values.map((value) => [show(value), value])).values()].slice(0, length);
}

/** All values that a schema accepts, if it lists them. */
function choicesIn(model: Model, depth = 0): unknown[] | undefined {
  const inner = unwrap(model);
  if (inner.kind === 'leaf') return inner.complete || !inner.values.some((value) => typeof value !== 'boolean' && accepts(inner, value)) ? inner.values : undefined;
  if (inner.kind !== 'union' || depth > 8) return undefined;
  const all = inner.options.map((option) => choicesIn(option(), depth + 1));
  return all.every((some) => some !== undefined) ? all.flat() : undefined;
}

/** Values of the same type, in several ways to make one out of another, the most readable one first. */
function similar(item: unknown, length: number): Iterable<unknown>[] {
  const each = (make: (index: number) => unknown) => Array.from({ length }, (_, index) => make(index));
  if (typeof item === 'number') return [each((index) => item + index), each((index) => index), each((index) => item - index), each((index) => item * (index + 1)), each((index) => index / length)];
  if (typeof item === 'bigint') return [each((index) => item + BigInt(index)), each((index) => item - BigInt(index)), each((index) => item * BigInt(index + 1))];
  if (item instanceof Date) return [DAY, -DAY, 1, -1].map((step) => each((index) => new Date(+item + index * step)));
  return typeof item === 'string' ? texts(item, length) : [];
}

const ALPHABETS = ['abcdefghijklmnopqrstuvwxyz', '0123456789', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];

/** The same text with a counter in it. */
function texts(text: string, length: number): Iterable<string>[] {
  const first = (count: string) => count + text.slice(count.length);
  const second = (count: string) => text.slice(0, 1) + count + text.slice(1);
  const last = (count: string) => text.slice(0, -count.length) + count;
  const after = (count: string) => text + count;
  // The beginning of an address says what kind it is.
  const ways = text.includes('://') ? [after, last, second] : [first, second, last, after];
  return ways.flatMap((way) => ALPHABETS.map((alphabet) => counted(alphabet, length, way)));
}

/** Goes on for longer than it has to, as some of the characters may not be allowed. */
function* counted(alphabet: string, length: number, way: (count: string) => string): Generator<string> {
  let width = 1;
  while (alphabet.length ** width < length) width++;
  const most = Math.min(alphabet.length ** width, length * 2 + PATIENCE);
  for (let index = 0; index < most; index++) {
    let count = '';
    for (let rest = index; count.length < width; rest = Math.floor(rest / alphabet.length)) count = alphabet[rest % alphabet.length] + count;
    yield way(count);
  }
}
