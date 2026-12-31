import { hash } from 'node:crypto';
import { ALWAYS, originalOf } from './doubt.ts';
import type { Model } from './model.ts';
import { isJson, show } from './show.ts';
import { isGuessed, standInLabel } from './stand-in.ts';
import { unwrap } from './walk.ts';

/** Parts of a definition that hold other schemas, or that have no influence on what is accepted. */
const NOT_OWN = new Set((
  'error errorMap message description typeName checks shape catchall element innerType schema keyType valueType items rest options optionsMap ' +
  'left right in out getter cachedInner parts when isPlain'
).split(' '));

/** Writes down a definition without the schemas in it, and says whether some of it is code rather than data. */
export function describe(definitions: Record<string, unknown>[]): { rules: string; code: boolean } {
  let code = false;
  const around: object[] = [];
  const readable = (value: unknown): unknown => {
    if (typeof value === 'function') {
      code = true;
      const own = originalOf(value);
      return standInLabel(own) ?? Function.prototype.toString.call(own);
    }
    // In another version, the same text can stand for another value.
    if ((typeof value === 'string' || value instanceof RegExp) && standInLabel(value) !== undefined) code = true;
    if (typeof value !== 'object' || value === null || value instanceof RegExp || value instanceof Date) return value;
    if (around.includes(value) || '_zod' in value || '_def' in value) {
      // Something that this function does not know about. That is no reason to call two schemas equal.
      code = true;
      return '[schema]';
    }
    around.push(value);
    try {
      return plain(value);
    } finally {
      around.pop();
    }
  };
  const plain = (value: object): unknown => {
    if (value instanceof Map || value instanceof Set) return [...value].map(readable);
    return Array.isArray(value) ? value.map(readable) : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, readable(item)]));
  };
  const parts = definitions.map((definition) => {
    const own = Object.entries(definition).filter(([key, value]) => !NOT_OWN.has(key) && value !== undefined);
    return show(Object.fromEntries(own.sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => [key, readable(value)])));
  });
  return { rules: parts.join(), code };
}

/**
 * How far to follow a definition, and through how many schemas. A function can make a new one each time that it is asked
 * for what is inside, so one that contains itself may never come back to where it began.
 */
const DEEPEST = 60;
const MOST = 5_000;

/** The same for its fields. Only what is not inside another field counts, so this is a lot. */
const MOST_PARTS = 500;

/**
 * Whether two schemas are defined the same way. If they hold no code either, such as a refinement, then they cannot but
 * behave the same with the same version of Zod. Code is another matter: it may use something that changed elsewhere.
 */
export function equal(one: Model, two: Model, code: 'no code' | 'same code', assumed = new Map<Model, Model>(), depth = 0): boolean {
  if (depth > DEEPEST || assumed.size > MOST) return false;
  if (one.kind !== two.kind || one.rules !== two.rules || fate(one) !== fate(two)) return false;
  if (one.kind === 'unknown' || (code === 'no code' && (one.code || two.code))) return false;
  // A schema that contains itself is the same if nothing else in it differs.
  if (assumed.get(one) === two) return true;
  assumed.set(one, two);
  const [a, b] = [children(one), children(two)];
  return a.length === b.length && a.every(([key, child], index) => key === b[index]![0] && equal(child(), b[index]![1](), code, assumed, depth + 1));
}

/** What trim(), toLowerCase(), toUpperCase(), normalize(), slugify() and z.stringbool() are in Zod 4. No constant of the project matters to them. */
export const OF_ZOD = /^\(?([\w$]+)\)?\s*=>\s*(?:\1\.(?:trim|toLowerCase|toUpperCase|normalize)\([\w$]*\)|[\w$.]*slugify\(\1\))$|\btruthySet\.has\(/;

/** Whether a schema has code of its own that is not from Zod, and that may use something that changed. */
function isCoded({ code, functions }: Model): boolean {
  return code && (!functions.length || functions.some((fn) => !OF_ZOD.test(Function.prototype.toString.call(fn))));
}

/**
 * Whether two schemas differ, or may do so because of code in them, in more than what is at some paths. If one of these ends
 * right here, it is about a rule for the whole, so only what is inside counts.
 */
export function differs(one: Model, two: Model, paths: PropertyKey[][], assumed = new Map<Model, Model>(), depth = 0): boolean {
  // One that contains itself is the same if nothing else in it differs. What is at a path here is no news further in.
  if (!paths.length && assumed.get(one) === two) return false;
  assumed.set(one, two);
  if (depth > DEEPEST || assumed.size > MOST || one.kind !== two.kind || one.kind === 'unknown') return true;
  if (paths.every((path) => path.length) && (one.rules !== two.rules || fate(one) !== fate(two) || isCoded(one) || isCoded(two))) return true;
  // Of something inside, nothing is left to say if a path ends there.
  const isMore = (child: () => Model, other: () => Model, further: PropertyKey[][]) => further.every((path) => path.length) && differs(child(), other(), further, assumed, depth + 1);
  const inside = paths.filter((path) => path.length);
  const next = inside.map((path) => path.slice(1));
  const [ones, twos] = [children(one), children(two)];
  if (one.kind !== 'object') {
    if (ones.length !== twos.length) return true;
    // These pass a value on, so a path that ends here is still about the whole. The others have it one step further in.
    if (['wrap', 'pipe', 'union', 'both'].includes(one.kind)) return ones.some(([, child], index) => differs(child(), twos[index]![1](), paths, assumed, depth + 1));
    // In a tuple, each item has a place of its own.
    const items = one.kind === 'tuple' ? one.items.length : 0;
    const under = (index: number) => (items ? next.filter((_, at) => Math.min(Number(inside[at]![0]), items) === index) : next);
    return ones.some(([, child], index) => isMore(child, twos[index]![1], under(index)));
  }
  if (two.kind !== 'object') return true;
  const under = Map.groupBy(inside, ([first]) => (one.keys.has(String(first)) || two.keys.has(String(first)) ? String(first) : undefined));
  const isOther = (child: (() => Model) | undefined, other: (() => Model) | undefined, key?: string) => {
    const further = (under.get(key) ?? []).map((path) => path.slice(1));
    return child && other ? isMore(child, other, further) : further.every((path) => path.length);
  };
  // What a .catchall() is for has no name, and a field can have an empty one.
  const [others, theirs] = [one, two].map(({ others }) => (typeof others === 'function' ? others : undefined));
  return ((others || theirs) && isOther(others, theirs)) || [...new Set([...one.keys.keys(), ...two.keys.keys()])].some((key) => isOther(one.keys.get(key), two.keys.get(key), key));
}

const prints = new WeakMap<Model, string>();
let read = 0;

/** The same for two schemas if they are equal down to the very functions in them, so that they can stand in for each other. */
export function fingerprint(model: Model, around: Model[] = []): string {
  const known = prints.get(model);
  if (known) return known;
  if (!around.length) read = 0;
  if (around.includes(model) || around.length > DEEPEST || ++read > MOST) return String(identity(model.schema));
  const inner = children(model).map(([key, child]) => key + ':' + fingerprint(child(), [...around, model]));
  const own = model.kind === 'unknown' ? [identity(model.schema)] : [...model.functions.map(identity), ...caught(model)];
  const print = hash('sha1', [model.kind, model.rules, fate(model), ...own, ...inner].join('\n'));
  prints.set(model, print);
  return print;
}

/** What Zod makes of a plain value in .catch(), and what a function looks like that only gives a variable. */
const PLAIN = /^\(\) ?=> ?[\w$]+$/;

/**
 * What a .catch() gives. Its function looks the same for each plain value, so the value has to tell two of them apart.
 * If that cannot be written down without a loss, or if there is more to the function, only the very same one will do.
 */
function caught(model: Model): (string | number)[] {
  if (model.kind !== 'wrap' || !model.catches) return [];
  return model.guesses.flatMap(({ rule }) => (rule ? [plainly(rule) ?? identity(rule)] : []));
}

function plainly(make: Function): string | undefined {
  if (!PLAIN.test(Function.prototype.toString.call(make))) return undefined;
  try {
    const value: unknown = make();
    const text = value === undefined || isJson(value) ? 'gives ' + show(value) : undefined;
    return isGuessed(text) ? undefined : text;
  } catch {
    // Such as a value that contains itself.
    return undefined;
  }
}

const identities = new WeakMap<object, number>();
let last = 0;

function identity(value: object): number {
  let own = identities.get(value);
  if (!own) identities.set(value, (own = ++last));
  return own;
}

/** What an object does with keys it does not know. */
function fate(model: Model): string {
  return model.kind === 'object' && typeof model.others === 'string' ? model.others : '';
}

export function children(model: Model): [string, () => Model][] {
  switch (model.kind) {
    case 'object': {
      const keys = [...model.keys].sort(([a], [b]) => (a < b ? -1 : 1));
      return typeof model.others === 'function' ? [...keys, ['', model.others]] : keys;
    }
    case 'array':
    case 'set':
      return [['', model.item]];
    case 'tuple':
      return [...model.items.map((item): [string, () => Model] => ['', item]), ...(model.rest ? [['rest', model.rest] as [string, () => Model]] : [])];
    case 'record':
    case 'map':
      return [['key', model.key], ['value', model.value]];
    case 'union':
      return model.options.map((option) => ['', option]);
    case 'both':
      return model.sides.map((side) => ['', side]);
    case 'wrap':
      return [['', model.inner]];
    case 'pipe':
      return [['', model.from], ['', model.to]];
    default:
      return [];
  }
}

/**
 * Whether one schema can be what became of another one: at least a third of all the fields that either of them has are in
 * both. Choices count if there are no fields. Without any of these, or if nobody knows all of them, there is nothing to go by.
 */
export function isAlike(one: Model, two: Model): boolean {
  const [ones, twos] = [partsOf(one), partsOf(two)];
  if (!ones || !twos || (!ones.size && !twos.size)) return true;
  const shared = [...ones].filter((part) => twos.has(part)).length;
  return shared * 3 >= ones.size + twos.size - shared;
}

/** The fields of a schema, of its items or of all its options, or else the choices. Nothing if a stand-in is in the place of some. */
function partsOf(model: Model): Set<string> | undefined {
  const [fields, choices] = [new Set<string>(), new Set<string>()];
  const seen = new Set<Model>();
  let isKnown = true;
  /** Whether other values than the choices are fine, too, as in z.url().or(z.literal('')). */
  let isOpen = false;
  const visit = (outer: Model): void => {
    const inner = unwrap(outer);
    if (seen.has(inner) || seen.size > MOST_PARTS) return;
    seen.add(inner);
    if (inner.kind === 'unknown' || inner.doubts.some(({ last, rule }) => last === ALWAYS && !rule)) isKnown = false;
    // With { ...shape } of a shape that was not loaded, one of the keys is a stand-in.
    else if (inner.kind === 'object') for (const key of inner.keys.keys()) standInLabel(key) === undefined ? fields.add('.' + key) : (isKnown = false);
    else if (inner.kind === 'array' || inner.kind === 'set') visit(inner.item());
    else if (inner.kind === 'record' || inner.kind === 'map') visit(inner.value());
    else if (inner.kind === 'union') inner.options.forEach((option) => visit(option()));
    else if (inner.kind === 'both') inner.sides.forEach((side) => visit(side()));
    else if (inner.kind !== 'leaf' || !inner.complete) isOpen = true;
    // That it can be null is no more of a choice than .nullable().
    else for (const value of inner.values) if (value !== null && value !== undefined) choices.add(typeof value + ' ' + String(value));
  };
  visit(model);
  if (!isKnown) return undefined;
  return fields.size || isOpen ? fields : choices;
}
