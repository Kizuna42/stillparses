import { hash } from 'node:crypto';
import { originalOf } from './doubt.ts';
import type { Model } from './model.ts';
import { isJson, show } from './show.ts';
import { isGuessed, standInLabel } from './stand-in.ts';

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
    if (isGuessed(value)) code = true;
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
