import { types } from 'node:util';
import { isSchema } from './model.ts';
import { isGuessed, labelIn, labels, standIn, textOf, touch } from './stand-in.ts';

/**
 * Takes note of what the code of the project asks of stand-ins while its modules load. See questions.ts for where these
 * functions are called. If a statement, or a part of one, has asked for something, then a stand-in takes the place of what
 * came of it, since that could be another value with everything loaded.
 */
interface Statement {
  /** What was asked first: one for the statement itself, and then one for each part that is being worked out. */
  parts: (string | undefined)[];
  /** The first of all, also in a part that is done. */
  first: string | undefined;
}

let statement: Statement;

/** Says that another statement begins. */
export function begin(): void {
  statement = { parts: [undefined], first: undefined };
}

begin();

/** Runs what has statements of its own, such as another module, in the middle of one. */
export function apart<T>(run: () => T): T {
  const before = statement;
  begin();
  try {
    return run();
  } finally {
    statement = before;
  }
}

/** Whose stand-in was asked first in the statement that runs. If that fails, it may well be for the answer. */
export function decider(): string | undefined {
  return statement.first;
}

function note(label: string, isGuess: boolean): void {
  touch(label, isGuess);
  statement.first ??= label;
  statement.parts[statement.parts.length - 1] ??= label;
}

/** What a stand-in is in the place of, if that is not a package. */
const instead = new WeakMap<object, unknown>();

/** The value that there was before a stand-in took its place. Every other value is itself. */
export function actual(value: unknown): unknown {
  return typeof value === 'function' && instead.has(value) ? instead.get(value) : value;
}

/** What a stand-in answers in a way of its own, other than by symbols. */
const SPECIAL = /^(?:then|__esModule|_def|_zod|length|size)$/;

/** A stand-in for each package, and what has taken the place of which value. A loop can read the same ones a million times. */
const packages = new Map<string, { known: any; guesses: Map<unknown, unknown> }>();

/**
 * Takes the place of a value that could be another one if everything was loaded. Whoever looks at it sees a stand-in for the
 * package. But the code of the project still gets what it would get out of that value, such as a field or what a function
 * returns. Each of these is another guess.
 */
function guess(label: string, value: any): unknown {
  if (labelOf(value) !== undefined) return value;
  let from = packages.get(label);
  if (!from) packages.set(label, (from = { known: standIn(label), guesses: new Map() }));
  const { known, guesses } = from;
  const before = guesses.get(value);
  if (before) return before;
  const next = (item: unknown) => guess(label, item) as object;
  const isFunction = typeof value === 'function';
  const isObject = isFunction || (typeof value === 'object' && value !== null);
  const self: object = new Proxy(known, {
    get: (_, key) => {
      if (key === Symbol.toPrimitive || key === 'toString' || key === 'toJSON' || key === 'valueOf') return () => textOf(label, true);
      if (key === Symbol.iterator && typeof value?.[key] === 'function') return () => Iterator.from(value).map(next);
      if (key === 'then' && types.isPromise(value)) return (use: (item: unknown) => unknown, ...others: []) => value.then(use && ((item) => use(next(item))), ...others);
      if (key === 'prototype' && isFunction) return value.prototype;
      if (typeof key === 'symbol' || SPECIAL.test(key)) {
        const answer = known[key];
        if (answer !== known) return answer;
      }
      // If the code would have failed with that value, it still does.
      if (value === undefined || value === null) note(label, true);
      else touch(label, true);
      return next(value[key]);
    },
    apply(_, owner, input) {
      isFunction ? touch(label, true) : note(label, true);
      return next(Reflect.apply(value, actual(owner), input));
    },
    construct(_, input, target) {
      isFunction ? touch(label, true) : note(label, true);
      return next(Reflect.construct(value, input, target === self ? value : target));
    },
    set: (_, key, item) => !isObject || Reflect.set(value, key, item) || true,
    defineProperty: (_, key, how) => !isObject || Reflect.defineProperty(value, key, how) || true,
    deleteProperty: (_, key) => !isObject || Reflect.deleteProperty(value, key) || true,
  });
  labels.set(self, label);
  instead.set(self, value);
  if (guesses.size === 10_000) guesses.clear();
  guesses.set(value, self);
  return self;
}

/**
 * Takes a value that is a condition, or that is compared with another one. If a stand-in has taken its place, the code goes
 * on with the value that there was, as with !limits.wide, so that it does not read a field of something that is not there.
 */
function look(value: unknown): unknown {
  // Most values are something else, and a loop can come here a million times.
  if (typeof value !== 'function' && (typeof value !== 'string' || value.length < 10)) return value;
  const label = value === plain ? undefined : labelOf(value);
  const real = actual(value);
  if (label !== undefined) note(label, real !== value);
  // Another text that is the same takes long to compare, but only once.
  else if (typeof value === 'string') plain = value;
  return real;
}

/** The last text and the last list that had no stand-in in it, and its size then. A loop often asks for the same one. */
let plain = '';
let [list, length]: [unknown, number] = [undefined, 0];

const labelOf = (value: unknown): string | undefined => (typeof value === 'function' ? labels.get(value) : typeof value === 'string' ? labelIn(value) : undefined);

/** What was in a list, in a set or in the names of a map when it had this size, and how many more of them to look at. */
const held = new WeakMap<object, { size: number; label: string | undefined; guess: string | undefined; left: number }>();

/** To go through all of it takes too long if that is done over and over again, while it grows or shrinks. */
const MOST = 100_000;

/**
 * Takes what is about to be asked whether it has something in it. The answer does not show that a stand-in is one of these.
 * If all of it is a stand-in, then so is the answer.
 */
function lookIn(value: unknown, isCounted = false): unknown {
  if (typeof value === 'string') return look(value);
  if (actual(value) !== value) return lookIn(look(value));
  const size = sizeOf(value);
  if (size === undefined || (value === list && size === length)) return value;
  let known = held.get(value as object);
  if (!known) held.set(value as object, (known = { size: -1, label: undefined, guess: undefined, left: MOST }));
  if (known.size !== size) {
    known.size = size;
    if ((known.left -= size) >= 0) {
      known.label = known.guess = undefined;
      for (const one of itemsOf(value)) {
        const label = labelOf(one);
        known.label ??= label;
        if (label === undefined || (actual(one) === one && !isGuessed(one))) continue;
        known.guess = label;
        break;
      }
    }
  }
  if (known.label === undefined) {
    [list, length] = [value, size];
    return value;
  }
  if (isCounted) {
    if (known.guess !== undefined) note(known.guess, true);
    return value;
  }
  note(known.label, false);
  // Nothing is found by a guess either.
  return Array.isArray(value) && (known.left -= size) >= 0 ? value.map(actual) : value;
}

/** Takes what is about to be counted. Only a guess can be there in the place of more, or of nothing. */
const count = (value: unknown): unknown => lookIn(look(value), true);

/** A class of the project that is a set or a map can have methods of its own under these names, and those do as they like. */
const [sizeOfSet, sizeOfMap] = [Set, Map].map(({ prototype }) => Object.getOwnPropertyDescriptor(prototype, 'size')!.get!);

/** How much there is in a list, in a set or in a map. For everything else, and where the project would be asked, the result is undefined. */
function sizeOf(value: unknown): number | undefined {
  if (types.isProxy(value)) return undefined;
  return Array.isArray(value) ? value.length : types.isSet(value) ? sizeOfSet!.call(value) : types.isMap(value) ? sizeOfMap!.call(value) : undefined;
}

function itemsOf(value: unknown): Iterable<unknown> {
  return Array.isArray(value) ? Array.prototype.values.call(value) : types.isSet(value) ? Set.prototype.values.call(value) : Map.prototype.keys.call(value);
}

/**
 * Takes what is about to become a part of something else, such as a term, a key or what a pattern takes apart. That needs the
 * value that there was. What a package itself gives stays a stand-in, since that shows in whatever comes of it.
 */
function own(value: unknown): unknown {
  return actual(value) === value ? value : look(value);
}

/** The same for what is in a list, or for what stands first in each part of it: the keys of a set, a map or an object. */
function ownKeys(value: unknown): unknown {
  const items = look(value);
  const isGuess = (one: unknown) => actual(one) !== one;
  if (!Array.isArray(items) || !items.some((one) => isGuess(one) || (Array.isArray(one) && isGuess(one[0])))) return items;
  return items.map((one) => (Array.isArray(one) ? [own(one[0]), ...one.slice(1)] : own(one)));
}

/**
 * Takes a list that is about to become a part of a longer one. What is in it shows that a stand-in has decided about it. If
 * that is nothing, there is a guess in it now. When Zod cannot do with any of that, it is because of the package.
 */
function items(value: unknown): unknown {
  if (actual(value) === value) return value;
  const label = labelOf(value)!;
  statement.first ??= label;
  const all = [...(value as Iterable<unknown>)];
  return all.length ? all : [guess(label, undefined)];
}

/** Takes a value after a variable has got it back. There is no other way to ask for what n++ is about to change. */
const ready = () => same;
const same = (value: unknown) => value;

/** Takes the owner of a field that is about to change in this way. A getter runs only when the code itself asks for it. */
const field = (key: unknown, ask: (value: unknown) => unknown) => (value: unknown): unknown => {
  const owner = own(value);
  if (owner === null || (typeof owner !== 'object' && typeof owner !== 'function') || types.isProxy(owner)) return owner;
  const name = own(key) as PropertyKey;
  const known = Object.getOwnPropertyDescriptor(owner, name)?.value;
  const real = ask(known);
  if (real !== known) Reflect.set(owner, name, real);
  return owner;
};

/** Takes the type of a variable, and a way to read it. A stand-in is a function, whatever it is in the place of. */
function typeOf(type: string, get: () => unknown): string {
  return type === 'function' ? typeof look(get()) : type;
}

/** Says that a part of the statement begins. */
function open(): number {
  return statement.parts.push(undefined) - 1;
}

/** Says that it ends, and what came of it. After an error that the code itself takes care of, smaller ones may still be open. */
function part(at: number, value: unknown): unknown {
  let label: string | undefined;
  for (const one of statement.parts.splice(at)) label ??= one;
  return label === undefined ? value : guess(label, value);
}

/** Takes a value that depends on all of a statement, once that is done. */
export function made(value: unknown): unknown {
  const label = statement.parts.find((one) => one !== undefined);
  return label === undefined ? value : guess(label, value);
}

/** The same for what a statement may have changed, such as a list. Nothing changes a schema: every method makes another one. */
function changed(value: unknown): unknown {
  const other = made(value);
  // A proxy can refuse to say whether it is a schema.
  return other !== value && typeof value === 'object' && value !== null && (types.isProxy(value) || !isSchema(value)) ? other : value;
}

Object.assign(globalThis, { __look: look, __lookIn: lookIn, __count: count, __own: own, __ownKeys: ownKeys, __items: items, __ready: ready, __field: field, __typeOf: typeOf, __open: open, __part: part, __made: made, __changed: changed });
