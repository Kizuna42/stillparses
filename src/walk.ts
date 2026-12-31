import { ask } from './ask.ts';
import type { Issue, Model } from './model.ts';
import { EACH } from './show.ts';
import { standInLabel } from './stand-in.ts';

/** A key that no schema is expected to declare. */
export const STRANGER = 'undeclaredKey';

/** Whether a schema accepts a value. */
export function accepts(model: Model, value: unknown): boolean {
  return complaints(model, value).length === 0;
}

/**
 * What a schema has to say against a value. One that cannot answer without waiting is given the benefit of the doubt, as
 * long as none of its parts has something to say. One that takes too long is not, so the value may not be tried any
 * further, but misses() goes up.
 */
export function complaints(model: Model, value: unknown): Issue[] {
  try {
    const result = ask(model.schema, () => value);
    return result.success ? [] : result.error.issues;
  } catch (error) {
    return isWaiting(error) ? partial(model, value) : [{ code: 'custom', path: [], message: String(error) }];
  }
}

/** What the parts of a schema have to say against theirs of a value. */
function partial(model: Model, value: unknown): Issue[] {
  const from = (inner: () => Model, item: unknown, ...path: PropertyKey[]) => complaints(inner(), item).map((issue) => ({ ...issue, path: [...path, ...issue.path] }));
  switch (model.kind) {
    case 'object':
      return isPlain(value) ? [...model.keys].flatMap(([key, inner]) => from(inner, own(value, key), key)) : [];
    case 'record':
      return isPlain(value) ? Object.entries(value).flatMap(([key, item]) => from(model.value, item, key)) : [];
    case 'array':
      return Array.isArray(value) ? value.flatMap((item, index) => from(model.item, item, index)) : [];
    case 'both':
      return model.sides.flatMap((side) => from(side, value));
    case 'wrap':
      return model.catches || value === undefined || value === null ? [] : from(model.inner, value);
    case 'pipe':
      return model.from().kind === 'anything' ? [] : from(model.from, value);
    default:
      return [];
  }
}

/** Whether a schema threw this because it wants to be asked with safeParseAsync(). */
export function isWaiting(error: unknown): boolean {
  return /async|promise/i.test(String(error));
}

/** What is left of a schema without optional, nullable, default and the like. */
export function unwrap(model: Model): Model {
  let inner = model;
  for (let depth = 0; depth < 20; depth++) {
    if (inner.kind === 'wrap') inner = inner.inner();
    else if (inner.kind === 'pipe') inner = inner.from().kind === 'anything' ? inner.to() : inner.from();
    else break;
  }
  return inner;
}

/** Puts the options of a union in the order in which to ask them. */
export type Order = (options: Model[]) => Model[];

/** The model for a key or an item, if there is one. */
export function inside(outer: Model | undefined, key: string | number | typeof EACH, order: Order): Model | undefined {
  return part(holder(outer, key, order), key);
}

/** The part of a schema that has a key or an item: one option of a union, or one side of an intersection. */
function holder(outer: Model | undefined, key: string | number | typeof EACH, order: Order): Model | undefined {
  if (!outer) return undefined;
  const model = unwrap(outer);
  if (model.kind === 'union') {
    for (const one of order(model.options.map((option) => option()))) {
      const found = holder(one, key, order);
      if (found) return found;
    }
    return undefined;
  }
  if (model.kind !== 'both') return part(model, key) && model;
  // A record has every key, but a side that declares this one says more about it.
  const found = model.sides.map((side) => holder(side(), key, order)).filter((one) => one !== undefined);
  return found.find((one) => one.kind === 'object' && one.keys.has(key as string)) ?? found[0];
}

/** The same intersection, with the parts first that have the most in common with one side of another. */
export function facing(side: Model, other: Model): Model {
  const both = unwrap(other);
  if (both.kind !== 'both') return other;
  const known = faces.get(side) ?? faces.set(side, new WeakMap()).get(side)!;
  let result = known.get(other);
  if (!result) {
    const all = (model: Model, depth = 0): Model[] => (model.kind === 'both' && depth < 20 ? model.sides.flatMap((one) => all(one(), depth + 1)) : [model]);
    const sides = like(side)(all(both)).map((one) => () => one);
    known.set(other, (result = { ...both, sides } as Model));
  }
  return result;
}

const faces = new WeakMap<Model, WeakMap<Model, Model>>();

function part(model: Model | undefined, key: string | number | typeof EACH): Model | undefined {
  switch (model?.kind) {
    case 'object': {
      const own = typeof key === 'string' ? model.keys.get(key) : undefined;
      return own ? own() : typeof model.others === 'function' ? model.others() : undefined;
    }
    case 'array':
    case 'set':
      return typeof key === 'string' ? undefined : model.item();
    case 'tuple':
      return typeof key === 'number' ? (model.items[key] ?? model.rest)?.() : undefined;
    case 'record':
    case 'map':
      return model.value();
    case 'anything':
      return model.functions.length ? undefined : model;
    default:
      return undefined;
  }
}

/** What a schema has for each step of a path. The value that was found there tells which option of a union is meant. */
export function along(model: Model, path: PropertyKey[], value: unknown): { outer: Model | undefined; inner: Model | undefined }[] {
  let inner: Model | undefined = model;
  let here = value;
  return path.map((key) => {
    const place = typeof key === 'symbol' ? EACH : key;
    const outer = holder(inner, place, fit(here));
    inner = part(outer, place);
    here = at(here, [key]);
    return { outer, inner };
  });
}

/** Asks the options first that have the most in common with another schema. */
export function like(model: Model): Order {
  return (options) => options.map((option) => ({ option, score: likeness(model, option) })).sort((a, b) => b.score - a.score).map(({ option }) => option);
}

const scores = new WeakMap<Model, WeakMap<Model, number>>();

function likeness(one: Model, two: Model): number {
  const known = scores.get(one) ?? scores.set(one, new WeakMap()).get(one)!;
  let score = known.get(two);
  if (score !== undefined) return score;
  const [a, b] = [unwrap(one), unwrap(two)];
  score = kinship(a, b);
  if (a.kind === 'object' && b.kind === 'object') {
    for (const [key, inner] of a.keys) score += b.keys.has(key) ? kinship(unwrap(inner()), unwrap(b.keys.get(key)!())) : -1;
    for (const key of b.keys.keys()) if (!a.keys.has(key)) score--;
  }
  known.set(two, score);
  return score;
}

/** The same without a look at what is further in. Two literals that differ, such as the types of two events, outweigh everything else. */
function kinship(a: Model, b: Model): number {
  if (a.kind !== b.kind) return -2;
  if (a.rules === b.rules) return 2;
  if (a.kind !== 'leaf' || b.kind !== 'leaf') return 1;
  if (a.values.slice(0, 50).some((value) => accepts(a, value) && accepts(b, value))) return 1;
  return a.values.length === 1 || b.values.length === 1 ? -100 : -2;
}

/** Asks the option first that accepts a value, or else the one that was most likely meant by it. */
export function fit(value: unknown): Order {
  return (options) => ranked(options.map((option) => complaints(option, value)), options, value).map((index) => options[index]!);
}

/** Issues about a value that is not one of a list. */
export const CHOICE = /^invalid_(?:value|enum_value|literal|union_discriminator)$/;

/** The choices that such an issue gives. */
export function choicesOf(issue: Issue): unknown[] {
  return (issue.values ?? issue.options ?? [issue.expected]) as unknown[];
}

/**
 * Which options of a union were most likely meant by a value, by their position. "reasons" is what each of them has to say against
 * it, with paths that begin at the union. The options may be left out if they are not known.
 */
export function ranked(reasons: Issue[][], options: Model[], value: unknown): number[] {
  const keys = isPlain(value) ? Object.keys(value) : [];
  const knows = (index: number, key: PropertyKey) => {
    const option = options[index] && unwrap(options[index]);
    return option?.kind === 'object' && option.keys.has(String(key));
  };
  const ranks = reasons.map((issues, index) => {
    const wrong = issues.filter(({ code, path }) => path.length === 1 && CHOICE.test(String(code)));
    // This may be another type of event, above all if there is an option for that type.
    const taken = wrong.filter(({ path: [key] }) => reasons.some((others, other) => other !== index && knows(other, key!) && !others.some(({ path }) => path[0] === key)));
    const strange = options[index] ? keys.filter((key) => !knows(index, key)) : [];
    const deepest = Math.max(0, ...issues.map(({ path }) => path.length));
    return [Math.sign(issues.length), taken.length, strange.length, Math.max(0, ...wrong.map((one) => (choicesOf(one).length === 1 ? 2 : 1))), issues.length, -deepest];
  });
  return [...reasons.keys()].sort((a, b) => ranks[a]!.map((rank, index) => rank - ranks[b]![index]!).find(Boolean) ?? 0);
}

/** Whether a schema treats all values of a key or an item alike, since it has no such place. It may still keep them, see keeps(). */
export function ignores(outer: Model | undefined, key: string | number | typeof EACH, depth = 0): boolean {
  if (!outer) return true;
  if (outer.functions.length || depth > 20) return false;
  switch (outer.kind) {
    case 'object':
      return typeof outer.others === 'string' && !outer.keys.has(key as string);
    case 'wrap':
      return ignores(outer.inner(), key, depth + 1);
    case 'pipe':
      return ignores(outer.from(), key, depth + 1);
    case 'union':
      return outer.options.every((option) => ignores(option(), key, depth + 1));
    case 'both':
      return outer.sides.every((side) => ignores(side(), key, depth + 1));
    case 'array':
    case 'set':
    case 'tuple':
      return typeof key === 'string';
    case 'leaf':
    case 'nothing':
      return true;
    default:
      return false;
  }
}

/** Whether a schema may leave what is under a key as it is, although it does not declare the key. */
export function keeps(outer: Model, key: string, depth = 0): boolean {
  const model = unwrap(outer);
  if (model.kind === 'object') return model.others === 'kept' && !model.keys.has(key);
  const further = depth > 20 ? [] : model.kind === 'union' ? model.options : model.kind === 'both' ? model.sides : [];
  return further.some((one) => keeps(one(), key, depth + 1));
}

/** Leaves out the keys that a schema does not know. Returns the value itself if there are none. */
export function prune(model: Model, value: unknown): unknown {
  const inner = unwrap(model);
  switch (inner.kind) {
    case 'object': {
      if (!isPlain(value)) return value;
      const result = map(value, (item, key) => {
        const own = inner.keys.get(key);
        return own ? prune(own(), item) : item;
      });
      const strange = Object.keys(value).filter((key) => !inner.keys.has(key) && key !== STRANGER && typeof inner.others !== 'function');
      return strange.length ? Object.fromEntries(Object.entries(result).filter(([key]) => !strange.includes(key))) : result;
    }
    case 'array': {
      if (!Array.isArray(value)) return value;
      const items = value.map((item) => prune(inner.item(), item));
      return items.every((item, index) => item === value[index]) ? value : items;
    }
    case 'record':
      return isPlain(value) ? map(value, (item) => prune(inner.value(), item)) : value;
    case 'union': {
      const options = inner.options.map((option) => option());
      const option = options.find((one) => accepts(one, value)) ?? options.find((one) => accepts(one, prune(one, value)));
      return option ? prune(option, value) : value;
    }
    default:
      return value;
  }
}

/** Applies a function to every item of an object, and copies it only if something changes. */
function map(value: Record<string, unknown>, change: (item: unknown, key: string) => unknown): Record<string, unknown> {
  let result = value;
  for (const [key, item] of Object.entries(value)) {
    const next = change(item, key);
    if (next === item) continue;
    if (result === value) result = { ...value };
    result[key] = next;
  }
  return result;
}

/** What is in a payload at a path. */
export function at(value: unknown, path: PropertyKey[]): unknown {
  let here = value;
  for (const key of path) here = here instanceof Map ? here.get(key) : own(here, key);
  return here;
}

/** What an object has under a key. Every one has a constructor, but not of its own. */
export function own(value: unknown, key: PropertyKey): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key) ? (value as Record<PropertyKey, unknown>)[key] : undefined;
}

export function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The package that a stand-in replaces, also if it is somewhere in a list or in a plain object. Such a value can hold itself. */
export function labelWithin(value: unknown): string | undefined {
  // A set also goes through what is added to it on the way.
  const all = new Set([value]);
  for (const one of all) {
    const label = standInLabel(one);
    if (label !== undefined) return label;
    if (Array.isArray(one) || isPlain(one)) for (const item of Object.values(one)) all.add(item);
  }
  return undefined;
}

/** Assigns even __proto__ as an ordinary property. */
export function set(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  else target[key] = value;
}
