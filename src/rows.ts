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

/** A part of an object or of a tuple, with values for it. */
type Column = [key: string | number, row: Row];

const DAY = 86_400_000;

/** After so many values that do not fit, the rest of their kind is not tried. */
const PATIENCE = 20;

/**
 * Values that differ from each other. In an object every field differs, as far as that is possible, since nobody knows
 * which one a rule compares. "models" are the same position in one or in both versions, and all of them accept each value.
 */
export function rowOf(models: Model[], item: unknown, length: number): Row {
  const fits = (value: unknown) => models.every((model) => accepts(model, value));
  if (isPlain(item) || Array.isArray(item)) return combined(models, item, length, fits);

  const choices = models.map((model) => choicesIn(model)).find((some) => some !== undefined);
  if (choices) return { values: different(choices.filter(fits), length), finite: true, reach: Infinity };
  let best: unknown[] = [];
  const kinds = similar(item, length);
  for (const values of kinds) {
    const fitting = new Map<string, unknown>();
    let left = PATIENCE;
    for (const value of values) {
      if (fits(value)) fitting.set(show(value), value);
      else if (!fitting.size && --left <= 0) break;
      if (fitting.size >= length) return { values: [...fitting.values()], finite: false, reach: Infinity };
    }
    if (fitting.size > best.length) best = [...fitting.values()];
  }
  // Of a file or an instance of some class there is only the one, and no rule is expected to compare it.
  return { values: best.length ? best : [item], finite: !kinds.length, reach: kinds.length ? Math.max(best.length, 1) : Infinity };
}

function combined(models: Model[], item: Record<string, unknown> | unknown[], length: number, fits: (value: unknown) => boolean): Row {
  const keys: (string | number)[] = Array.isArray(item) ? [...item.keys()] : Object.keys(item);
  let waiting = keys.flatMap((key): Column[] => {
    const inner = models.map((model) => along(model, [key], item)[0]!.inner).filter((one) => one !== undefined);
    return inner.length ? [[key, rowOf(inner, (item as Record<string | number, unknown>)[key], length)]] : [];
  });
  const finite = waiting.every(([, row]) => row.finite);
  const columns: Column[] = [];
  const at = (index: number, some = columns) => replaced(item, some.map(([key, { values }]) => [key, values[index % values.length]]));
  // A rule for the item can compare two fields, as in from <= to, and one of them may only be free once the other one is.
  for (let before = Infinity; waiting.length && waiting.length < before; ) {
    before = waiting.length;
    waiting = waiting.filter((column) => {
      const isFree = [1, length - 1].every((index) => fits(at(index, [...columns, column])));
      if (isFree) columns.push(column);
      return !isFree;
    });
  }
  const values = different(Array.from({ length }, (_, index) => at(index)).filter(fits), length);
  if (finite && values.length < length) {
    // Side by side, two fields with three choices each only make three items, and not nine.
    const all = columns.reduce((product, [, row]) => product * row.values.length, 1);
    const more = Array.from({ length: Math.min(all, length * 4) }, (_, index) => {
      let rest = index;
      return replaced(item, columns.map(([key, { values }]) => {
        const value = values[rest % values.length];
        rest = Math.floor(rest / values.length);
        return [key, value];
      }));
    });
    values.push(...different([...values, ...more.filter(fits)], length).slice(values.length));
  }
  const reaches = [...columns.map(([, row]) => row.reach), ...waiting.map(([, row]) => (row.finite ? Infinity : 1))];
  return { values: values.length ? values : [item], finite, reach: Math.min(...reaches, finite || values.length >= length ? Infinity : values.length) };
}

function replaced(item: Record<string, unknown> | unknown[], entries: [string | number, unknown][]): unknown {
  if (Array.isArray(item)) return entries.reduce((copy, [key, value]) => copy.with(key as number, value), item);
  const copy = { ...item };
  for (const [key, value] of entries) set(copy, String(key), value);
  return copy;
}

function different(values: unknown[], length: number): unknown[] {
  return [...new Map(values.map((value) => [show(value), value])).values()].slice(0, length);
}

/** All values that a schema accepts, if it lists them. */
function choicesIn(model: Model, depth = 0): unknown[] | undefined {
  const inner = unwrap(model);
  if (inner.kind === 'leaf') return inner.complete ? inner.values : undefined;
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
