import { hash } from 'node:crypto';
import { ask, askLater, TooSlow } from './ask.ts';
import type { Issue, Model, Schema } from './model.ts';
import { fingerprint } from './same.ts';
import { EACH, show } from './show.ts';
import { standInLabel, standInLabels } from './stand-in.ts';

/** A key that no schema is expected to declare. */
export const STRANGER = 'undeclaredKey';

/** Whether a schema accepts a value. */
export function accepts(model: Model, value: unknown): boolean {
  return complaints(model, value).length === 0;
}

/**
 * What a schema has to say against a value. One that cannot answer without waiting is given the benefit of the doubt, as
 * long as none of its parts has something to say. Then unanswered() goes up, and learn() gets the answer. One that takes
 * too long is not, so the value may not be tried any further, but misses() goes up.
 */
export function complaints(model: Model, value: unknown): Issue[] {
  const known = answers.get(model.schema);
  const answer = known?.size ? known.get(idOf(value)) : undefined;
  if (answer) return answer;
  try {
    const result = ask(model.schema, () => value);
    return result.success ? [] : result.error.issues;
  } catch (error) {
    if (!isWaiting(error)) return [complaint(error)];
    if (!known) answers.set(model.schema, new Map());
    const found = partial(model, value);
    if (!found.length) open++;
    return found;
  }
}

function complaint(error: unknown): Issue {
  return { code: 'custom', path: [], message: String(error) };
}

/** What the schemas that have to be waited for have said about a value, by a hash of it. */
const answers = new WeakMap<Schema, Map<string, Issue[]>>();

function idOf(value: unknown): string {
  return hash('sha1', show(value));
}

let open = 0;

/** Goes up whenever a schema is given the benefit of the doubt, as it has to be waited for. */
export function unanswered(): number {
  return open;
}

/** Whether a schema has asked to be waited for. */
export function hasToWait({ schema }: Model): boolean {
  return answers.has(schema);
}

/** Waits for what a schema has to say, so that complaints() knows it from now on. Without an answer in time the result is false. */
export async function learn(model: Model, value: unknown): Promise<boolean> {
  const before = open;
  if (complaints(model, value).length || open === before) return true;
  // The rule may change the value.
  const id = idOf(value);
  let issues: Issue[];
  try {
    const result = await askLater(model.schema, value);
    issues = result.success ? [] : result.error.issues;
  } catch (error) {
    if (error instanceof TooSlow) return false;
    issues = [complaint(error)];
  }
  answers.get(model.schema)!.set(id, issues);
  return true;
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

/**
 * The option of a union that has the most in common with all of an intersection. One side alone may not know the type of
 * the event. If a side is a union itself, its options can be those of the other version, so there is no single one.
 */
export function opposite(both: Model, other: Model): Model | undefined {
  if (unwrap(other).kind !== 'union' || !isObject(both)) return undefined;
  const whole = unwrap(both);
  const options = optionsOf(other);
  const [best] = like(both)(options);
  const has = (option: Model | undefined, key: string) => !!option && !!fieldsOf(unwrap(option))?.has(key);
  const isOtherType = (option: Model) => inCommon(whole, unwrap(option), 0).some(isOther);
  // One without a field that others have may not be the one that was meant, unless these are for another type of event.
  const isMeant = [...fieldsOf(whole)!].every(([key, inner]) => has(best, key) || !options.some((option) => has(option, key) && (isLiteral(unwrap(inner())) || !isOtherType(option))));
  return isMeant ? best : undefined;
}

/** Whether a schema is an object, or an intersection of nothing but objects. */
function isObject(model: Model, depth = 0): boolean {
  const inner = unwrap(model);
  return inner.kind === 'object' || (inner.kind === 'both' && depth < 20 && inner.sides.every((side) => isObject(side(), depth + 1)));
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
  return (options) => {
    const all = options.map((option) => ({ option, score: likeness(model, option, 0) })).sort((a, b) => b.score - a.score);
    // A look further in never adds to a score, so most options do not need one.
    let [best, most] = [0, -Infinity];
    for (const [index, { option, score }] of all.entries()) {
      if (score <= most) break;
      const closer = likeness(model, option, DEEPEST);
      if (closer > most) [best, most] = [index, closer];
    }
    return [...all.splice(best, 1), ...all].map(({ option }) => option);
  };
}

/** How far to look into the fields and items of two options. */
const DEEPEST = 3;

/** What it counts if two literals differ, such as the types of two events. This outweighs everything else. */
const OTHER_TYPE = -100;

const isOther = (score: number) => score <= OTHER_TYPE;

/** What an option of a union has in common with another schema. */
function likeness(one: Model, two: Model, depth: number): number {
  const [a, b] = [unwrap(one), unwrap(two)];
  if (b.kind === 'union') return Math.max(...optionsOf(b).map((option) => likeness(a, option, depth)));
  return remember(a, b, 'whole' + depth, () => {
    const score = kinship(a, b);
    if (a.kind !== b.kind && !(fieldsOf(a) && fieldsOf(b))) return score;
    return inCommon(a, b, depth).reduce((sum, one) => sum + one, score);
  });
}

/**
 * The same for a field or an item. This is never more than without a look at what is in it, and never as little as for
 * another kind of value. A literal further in may have changed, so it does not outweigh what is around it.
 */
function closeness(one: Model, two: Model, depth: number): number {
  const [a, b] = [unwrap(one), unwrap(two)];
  const near = kinship(a, b);
  if (!depth || near < 1 || a.kind === 'leaf' || fingerprint(a) === fingerprint(b)) return near;
  return remember(a, b, 'part' + depth, () => {
    const isUnion = a.kind === 'union';
    const others = isUnion ? optionsOf(b) : [];
    const all = isUnion ? optionsOf(a).map((option) => Math.max(...others.map((other) => closeness(option, other, depth)))) : inCommon(a, b, depth - 1);
    if (!all.length) return near;
    const share = all.reduce((sum, score) => sum + Math.max(score, -2) + 2, 0) / all.length / 4;
    return (near + 1) * share * ((isUnion ? all.every(isOther) : all.some(isOther)) ? 0.1 : 1) - 1;
  });
}

/** What two schemas have in common in each of their fields or items. */
function inCommon(a: Model, b: Model, depth: number): number[] {
  const [ones, twos] = [partsOf(a), partsOf(b)];
  const shared = [...ones.keys()].filter((key) => twos.has(key));
  const missing = Array<number>(ones.size + twos.size - 2 * shared.length).fill(-1);
  const compare = (depth: number) => shared.map((key) => closeness(ones.get(key)!(), twos.get(key)!(), depth));
  const near = compare(0);
  // Another type of event is not worth a closer look.
  return [...(depth && !near.some(isOther) ? compare(depth) : near), ...missing];
}

const scores = new WeakMap<Model, WeakMap<Model, Map<string, number>>>();

function remember(a: Model, b: Model, what: string, measure: () => number): number {
  const known = scores.get(a) ?? scores.set(a, new WeakMap()).get(a)!;
  const all = known.get(b) ?? known.set(b, new Map()).get(b)!;
  let score = all.get(what);
  if (score === undefined) all.set(what, (score = measure()));
  return score;
}

/** A function can make a new union each time that it is asked for what is inside. */
const MOST_OPTIONS = 1_000;

/** All options of a union, also of those in it. */
function optionsOf(model: Model, found: Model[] = [], seen = new Set<Model>()): Model[] {
  const inner = unwrap(model);
  if (seen.has(inner) || seen.size >= MOST_OPTIONS) return found;
  seen.add(inner);
  if (inner.kind === 'union') for (const option of inner.options) optionsOf(option(), found, seen);
  else found.push(model);
  return found;
}

/** What is in a schema, by its place. */
function partsOf(model: Model): Map<string | number, () => Model> {
  switch (model.kind) {
    case 'array':
    case 'set':
      return new Map([['item', model.item]]);
    case 'tuple':
      return new Map<string | number, () => Model>([...model.items.entries(), ...(model.rest ? [['rest', model.rest] as const] : [])]);
    case 'record':
    case 'map':
      return new Map([['key', model.key], ['value', model.value]]);
    default:
      return fieldsOf(model) ?? new Map();
  }
}

/** The fields of an object, or of both sides of an intersection. If both have the same one, a literal says more. */
function fieldsOf(model: Model, depth = 0): Map<string, () => Model> | undefined {
  if (model.kind === 'object') return model.keys;
  if (model.kind !== 'both' || depth > 20) return undefined;
  const all = model.sides.map((side) => fieldsOf(unwrap(side()), depth + 1)).filter((one) => one !== undefined);
  if (!all.length) return undefined;
  const result = new Map(all[0]);
  for (const [key, inner] of all[1] ?? []) {
    const known = result.get(key);
    if (!known || !isLiteral(unwrap(known()))) result.set(key, inner);
  }
  return result;
}

function isLiteral(model: Model): boolean {
  return model.kind === 'leaf' && model.values.length === 1;
}

/** The same without a look at what is further in. */
function kinship(a: Model, b: Model): number {
  if (a.kind !== b.kind) return -2;
  if (a.rules === b.rules) return 2;
  if (a.kind !== 'leaf' || b.kind !== 'leaf') return 1;
  // Large options have the same few kinds of text and number over and over again.
  const known = a.code || b.code ? undefined : (leaves.get(a.rules) ?? leaves.set(a.rules, new Map()).get(a.rules)!);
  let score = known?.get(b.rules);
  if (score === undefined) {
    const isShared = a.values.slice(0, 50).some((value) => accepts(a, value) && accepts(b, value));
    score = isShared ? 1 : isLiteral(a) || isLiteral(b) ? OTHER_TYPE : -2;
    known?.set(b.rules, score);
  }
  return score;
}

const leaves = new Map<string, Map<string, number>>();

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

/** Zod 3 writes 0.value for the first value in a Map, where Zod 4 writes its key. */
export function placeOf(payload: unknown, path: PropertyKey[]): PropertyKey[] {
  const found: PropertyKey[] = [];
  let here = payload;
  for (let index = 0; index < path.length; index++) {
    let key = path[index]!;
    if (here instanceof Map && !here.has(key) && typeof key === 'number' && /^(?:key|value)$/.test(String(path[index + 1]))) {
      key = [...here.keys()][key] as PropertyKey;
      index++;
    }
    found.push(key);
    here = at(here, [key]);
  }
  return found;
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

/** The package that a stand-in replaces, also if it is somewhere in a list, in a plain object, in a Map or in a Set, or one of the keys there. */
export function labelWithin(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null ? labelsWithin(value).next().value : standInLabel(value);
}

/** The same for all that are in there. Such a value can hold itself. */
export function* labelsWithin(value: unknown): Generator<string, undefined> {
  // A set also goes through what is added to it on the way.
  const all = new Set([value]);
  for (const one of all) {
    const labels = standInLabels(one);
    if (labels.length) yield* labels;
    else if (one instanceof Map) for (const [key, item] of one) all.add(key).add(item);
    else if (one instanceof Set) for (const item of one) all.add(item);
    else if (Array.isArray(one)) for (const item of one) all.add(item);
    else if (isPlain(one)) for (const [key, item] of Object.entries(one)) all.add(key).add(item);
  }
  return undefined;
}

/** Assigns even __proto__ as an ordinary property. */
export function set(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  else target[key] = value;
}
