import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';
import { isSchema } from './model.ts';
import { both, denied, isGuessed, labelIn, labels, labelsIn, onUse, standIn, textOf, touch } from './stand-in.ts';

/**
 * Takes note of what the code of the project asks of stand-ins while its modules load. See questions.ts for where these
 * functions are called. If a statement, or a part of one, has asked for something, then a stand-in takes the place of what
 * came of it, since that could be another value with everything loaded.
 */
interface Statement {
  /** What was asked: one for the statement itself, and then one for each part that is being worked out. */
  parts: (Asked | undefined)[];
  /** All of that, also in a part that is done. */
  all: string | undefined;
  /** Who was asked in the parts that have a number, once they are done. */
  numbered?: Map<number, string>;
  /** How many blocks it is in that go on after an error. */
  tries: number;
}

interface Asked {
  /** The label of everything that was asked, as the answer of each can be another one. What was asked first comes first. */
  label: string;
  /** Whether that was only about the names of fields. */
  isName: boolean;
}

const fresh = (): Statement => ({ parts: [undefined], all: undefined, tries: 0 });

/** The statement that runs. What waits for something still belongs to the same one afterwards, whatever has run meanwhile. */
const statements = new AsyncLocalStorage<Statement>();
let outside = fresh();
let isLoading = true;
const current = (): Statement => statements.getStore() ?? outside;

/** Says that another statement begins. */
export function begin(): void {
  statements.enterWith(fresh());
}

/** Says that all modules are loaded. To keep track of what waits takes time, and nobody asks for it any more. */
export function end(): void {
  statements.disable();
  outside = fresh();
  isLoading = false;
}

/** Runs what has statements of its own, such as another module, in the middle of one. */
export function apart<T>(run: () => T): T {
  return statements.run(fresh(), run);
}

/** Whose stand-ins were asked in the statement that runs. If that fails, it may well be for an answer. */
export function decider(): string | undefined {
  return current().all;
}

/** The same without the parts that are done. What was asked in there is not why another one fails. */
export function undecided(): string | undefined {
  return together(current().parts)?.label;
}

function note(label: string, isGuess: boolean, isName = false): void {
  touch(label, isGuess);
  credit(current(), label, isName);
}

function credit(statement: Statement, label: string, isName = false): void {
  statement.all = both(statement.all, label);
  const asked = (statement.parts[statement.parts.length - 1] ??= { label, isName });
  asked.label = both(asked.label, label);
  asked.isName &&= isName;
}

/** How many blocks there are at the moment that go on after an error. */
let tries = 0;

/** Says that such a block begins. A stand-in never fails, but what it is in the place of may do so. */
function dare(): Statement {
  const statement = current();
  tries++;
  statement.tries++;
  return statement;
}

/** Says that it ends. */
function dared(statement: Statement): void {
  tries--;
  statement.tries--;
}

onUse((label) => {
  // Without a file or the network, what the code does instead is what gets compared.
  if (!tries || denied.has(label)) return;
  const statement = current();
  if (statement.tries) credit(statement, label);
});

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
 * returns. Each of these is another guess. One that is up to something else as well becomes a guess about both.
 */
function guess(label: string, value: any): unknown {
  const own = labelOf(value);
  if (own !== undefined) {
    label = both(own, label);
    if (label === own) return value;
    // Such a text stays one, as there is more in it that counts. What it is up to as well comes after that.
    if (typeof value === 'string') return value + textOf(label.slice(own.length + 1), true);
    value = actual(value);
  }
  let from = packages.get(label);
  if (!from) packages.set(label, (from = { known: standIn(label), guesses: new Map() }));
  const { known, guesses } = from;
  // What a package itself gives is no guess.
  if (typeof value === 'function' && labels.has(value)) return known;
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

/**
 * Objects that a stand-in has taken the place of, and whether that is only because of the name of a field. Once something
 * else was up to a package as well, it stays that way.
 */
const named = new WeakMap<object, boolean>();

/** Takes what came of something that a stand-in was asked in. */
function decided({ label, isName }: Asked, value: unknown): unknown {
  const real = actual(value);
  if (typeof real === 'object' && real !== null && (!isName || (real === value && !named.has(real)))) named.set(real, isName);
  return guess(label, value);
}

/** The same as look() for the name of a field. A stand-in as a name does not show when something looks for another one. */
function lookName(name: unknown): unknown {
  const label = labelOf(name);
  if (label !== undefined) note(label, actual(name) !== name, true);
  return actual(name);
}

/** The same for an object that is spread into another one. */
function lookSpread(value: unknown): unknown {
  const real = actual(value);
  if (real === value || !named.get(real as object)) return look(value);
  note(labelOf(value)!, true, true);
  return real;
}

/** The last text and the last list that had no stand-in in it, and its size then. A loop often asks for the same one. */
let plain = '';
let [list, length]: [unknown, number] = [undefined, 0];

const labelOf = (value: unknown): string | undefined => (typeof value === 'function' ? labels.get(value) : typeof value === 'string' ? labelIn(value) : undefined);

/** What was in a list, in a set or in the names of a map when it had this size, and how many more of them to look at. */
const held = new WeakMap<object, { size: number; label: string | undefined; guess: string | undefined; hasGetter: boolean; left: number }>();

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
  if (!known) held.set(value as object, (known = { size: -1, label: undefined, guess: undefined, hasGetter: false, left: MOST }));
  if (known.size !== size) {
    known.size = size;
    if ((known.left -= size) >= 0) {
      known.label = known.guess = undefined;
      known.hasGetter = false;
      for (const one of itemsOf(value)) {
        if (one === GETTER) known.hasGetter = true;
        const label = labelOf(one);
        if (label === undefined) continue;
        known.label = both(known.label, label);
        if (actual(one) !== one || isGuessed(one)) known.guess = both(known.guess, label);
      }
    }
  }
  if (known.label === undefined && !known.hasGetter) {
    [list, length] = [value, size];
    return value;
  }
  if (isCounted) {
    if (known.guess !== undefined) note(known.guess, true);
    return value;
  }
  if (known.label !== undefined) note(known.label, false);
  if (known.hasGetter) return lookEach(value as unknown[]);
  // Nothing is found by a guess either.
  return Array.isArray(value) && (known.left -= size) >= 0 ? value.map(actual) : value;
}

/** What the language itself looks something up with. The project can put methods of its own under these names. */
const LOOKUPS = new Set<unknown>([Array.prototype.includes, Array.prototype.indexOf, Array.prototype.lastIndexOf]);

/**
 * Stands for a list with a getter in it while something is looked up in there. So each getter runs when its turn comes, if
 * it does at all, and what it gives is looked at then. A method of the project still gets the list itself.
 */
function lookEach(list: unknown[]): unknown {
  return new Proxy([], {
    get(_, key) {
      const item: unknown = Reflect.get(list, key);
      if (typeof key === 'string' && /^\d+$/.test(key)) return look(item);
      return typeof item !== 'function' || LOOKUPS.has(item) ? item : (...input: unknown[]) => Reflect.apply(item, list, input);
    },
    has: (_, key) => Reflect.has(list, key),
  });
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
  return Array.isArray(value) ? elementsOf(value) : types.isSet(value) ? Set.prototype.values.call(value) : Map.prototype.keys.call(value);
}

/** What stands for a getter in a list. It does not run, since it may give something else when it is read once more. */
const GETTER = Symbol('getter');

function* elementsOf(list: unknown[]): Generator<unknown> {
  for (let index = 0; index < list.length; index++) {
    const item = Object.getOwnPropertyDescriptor(list, index);
    yield item?.get ? GETTER : item?.value;
  }
}

/**
 * Takes what is about to become a part of something else, such as a term, a key or what a pattern takes apart. That needs the
 * value that there was. What a package itself gives stays a stand-in, since that shows in whatever comes of it.
 */
function own(value: unknown): unknown {
  return actual(value) === value ? value : look(value);
}

/** The same for what is in a list, or for what stands first in each part of it: the keys of a set or a map. */
function ownKeys(value: unknown): unknown {
  const items = look(value);
  const isGuess = (one: unknown) => actual(one) !== one;
  if (!Array.isArray(items) || !items.some((one) => isGuess(one) || (Array.isArray(one) && isGuess(one[0])))) return items;
  return items.map((one) => (Array.isArray(one) ? [own(one[0]), ...one.slice(1)] : own(one)));
}

/**
 * Takes Object.assign(). It copies what is in a stand-in, and then nothing shows which fields the package has. So that counts
 * as a question, unless the target is a stand-in itself, or a schema: what it accepts is not up to such a field.
 */
const assign = (copy: typeof Object.assign) => (target: unknown, ...sources: unknown[]): unknown => {
  const shown = (value: unknown) => (actual(value) === value ? value : lookSpread(value));
  const real = shown(target) as object;
  const isSure = !sources.some((one) => labelOf(one) !== undefined) || labelOf(real) !== undefined || (!types.isProxy(real) && isSchema(real));
  return copy(real, ...sources.map(isSure ? shown : lookSpread));
};

/**
 * Takes the names and values that Object.fromEntries() makes an object of. A stand-in among the names does not show when
 * something looks for another one, so that counts as a question. Each pair is read when its turn comes, as it may be
 * another one after that.
 */
function lookKeys(value: unknown): unknown {
  const pairs = look(value);
  return typeof pairs === 'object' && pairs !== null && Symbol.iterator in pairs ? eachLooked(pairs as Iterable<unknown>) : pairs;
}

/** A generator would not do. Node.js closes what it goes through after any error in there, and it would not pass that on. */
const eachLooked = (pairs: Iterable<unknown>): Iterable<unknown> => ({
  [Symbol.iterator]() {
    const from = pairs[Symbol.iterator]();
    const { next } = from;
    return {
      next() {
        const step = next.call(from);
        if (Object(step) !== step) return step;
        return step.done ? { done: true, value: undefined } : { done: false, value: lookPair(step.value) };
      },
      return: () => from.return?.() ?? { done: true, value: undefined },
    };
  },
});

function lookPair(value: unknown): unknown {
  const pair = look(value) as unknown[];
  return (typeof pair === 'object' && pair !== null) || typeof pair === 'function' ? [lookName(pair[0]), pair[1]] : pair;
}

/**
 * Takes a list that is about to become a part of a longer one. What is in it shows that a stand-in has decided about it. If
 * that is nothing, there is a guess in it now. When Zod cannot do with any of that, it is because of the package.
 */
function items(value: unknown): unknown {
  if (actual(value) === value) return value;
  const label = labelOf(value)!;
  const statement = current();
  statement.all = both(statement.all, label);
  const all = [...(value as Iterable<unknown>)];
  return all.length ? all : [guess(label, undefined)];
}

/** Takes the same list before that. A generator only runs, and asks, while somebody goes through it. */
function all(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) return value;
  // It can come from a getter, which the code itself would ask only once.
  const method: unknown = (value as Iterable<unknown>)[Symbol.iterator];
  return typeof method === 'function' ? [...{ [Symbol.iterator]: () => method.call(value) as Iterator<unknown> }] : value;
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
  return current().parts.push(undefined) - 1;
}

/** Says that it ends, and what came of it. After an error that the code itself takes care of, smaller ones may still be open. */
function part(at: number, value: unknown, place?: number): unknown {
  const statement = current();
  const asked = together(statement.parts.splice(at));
  if (!asked) {
    // What has yet to finish can still ask.
    if (isLoading && types.isPromise(value)) promises.set(value, statement);
    return value;
  }
  if (place !== undefined) (statement.numbered ??= new Map()).set(place, asked.label);
  return decided(asked, value);
}

/** What was asked in several parts. */
function together(parts: Statement['parts']): Asked | undefined {
  return parts.reduce((one, other) => (one && other ? { label: both(one.label, other.label), isName: one.isName && other.isName } : one ?? other), undefined);
}

/** The statements that promises come from. */
const promises = new WeakMap<object, Statement>();

const statementOf = (value: unknown): Statement | undefined => (types.isPromise(value) ? promises.get(value) : undefined);

/** What is awaited next. Nothing else runs before awaited() gives it back. */
let coming: unknown;

/** Takes what is about to be awaited. The await gets the promise itself, since it would go on a turn later with another one. */
function wait(value: unknown): Statement | undefined {
  coming = value;
  return statementOf(value);
}

function awaited(): unknown {
  const value = coming;
  coming = undefined;
  return value;
}

/** Takes what came of a promise. By now, the statement that it is from has asked for all that it depends on. */
const waited = (statement: Statement | undefined, item: unknown): unknown => (statement?.all === undefined ? item : guess(statement.all, item));

/** Takes the place of a promise that somebody calls then() on, and passes that on to it at once. So it takes no longer, and a then() of its own is asked as well. */
function passing(value: Promise<unknown>, statement: Statement, thenOf = (): unknown => value.then): Promise<unknown> {
  // For everything else, it is the same as the promise. Promise.all() also looks at the constructor.
  return Object.defineProperty(Object.setPrototypeOf(Promise.resolve(), value) as Promise<unknown>, 'then', {
    get: () => {
      const then = thenOf();
      if (typeof then !== 'function') return then;
      return (use: unknown, ...others: unknown[]) => then.call(value, (item: unknown) => (typeof use === 'function' ? use(waited(statement, item)) : waited(statement, item)), ...others);
    },
  });
}

/** Takes a promise that a method is called on, unless it has a then() of its own. */
function waitOwner(value: unknown): unknown {
  const statement = statementOf(value);
  const [promise, { then }] = [value as Promise<unknown>, Promise.prototype];
  if (!statement || promise.then !== then) return value;
  const owner = passing(promise, statement, () => then);
  const plain = async () => waited(statement, await promise);
  for (const name of ['catch', 'finally'] as const) {
    if (promise[name] === Promise.prototype[name]) continue;
    // One of its own could get at the value in a way that does not show who has decided about it. So the one of the language runs.
    Object.defineProperty(owner, name, { value: (use: () => void) => plain()[name](use) });
  }
  return owner;
}

/** Takes a list of them. It is read once, and only by Promise.all() itself, which also takes care of an error in there. */
const waitEach = (value: unknown): unknown => (Array.isArray(value) ? eachWaited(value) : value);

function* eachWaited(list: unknown[]): Generator<unknown> {
  for (const one of list) {
    const statement = statementOf(one);
    yield statement ? passing(one as Promise<unknown>, statement) : one;
  }
}

/**
 * Takes the object that Zod 4 is given for .extend(), which has to be a plain one. If only the name of a field is up to a
 * package, then an object with the same fields will do. What is in each one may still be up to the package.
 */
function fields(shape: unknown): unknown {
  const before = actual(shape) as Record<string, unknown>;
  if (before === shape || !named.get(before)) return shape;
  const label = labelOf(shape)!;
  // A field can be a getter that needs the schema itself, so Zod reads it later.
  return Object.defineProperties({}, Object.fromEntries(Object.keys(before).map((name) => [name, { get: () => guess(label, before[name]), enumerable: true, configurable: true }])));
}

/** Runs what is in a getter. */
function got(run: () => unknown): unknown {
  const at = open();
  return part(at, run());
}

/** Takes a value that depends on all of a statement, once that is done. */
export function made(value: unknown): unknown {
  const asked = together(current().parts);
  return asked ? decided(asked, value) : value;
}

/** The same for what a statement may have changed, such as a list. Nothing changes a schema: every method makes another one. */
function changed(value: unknown, other = made(value)): unknown {
  const real = actual(value);
  // A proxy can refuse to say whether it is a schema.
  return other !== value && typeof real === 'object' && real !== null && (types.isProxy(real) || !isSchema(real)) ? other : value;
}

/**
 * The same for a variable that a function gives another value to. It takes the parts of the statement that may have called
 * it, with 0 for the statement itself. What decorators keep on Reflect does not count: they ask for that each time, and
 * then they add to it.
 */
function later(value: unknown, ...places: number[]): unknown {
  const { parts, numbered } = current();
  const asked = places.flatMap((place) => (place ? [numbered?.get(place)] : parts.map((one) => one?.label))).flatMap((label) => (label === undefined ? [] : labelsIn(label)));
  const others = asked.filter((one) => one !== 'reflect-metadata');
  return others.length ? decided({ label: others.reduce(both), isName: false }, value) : value;
}

/** And for what such a function may have changed. */
const changedLater = (value: unknown, ...places: number[]): unknown => changed(value, later(value, ...places));

Object.assign(globalThis, { __look: look, __lookIn: lookIn, __lookName: lookName, __lookSpread: lookSpread, __count: count, __own: own, __assign: assign, __ownKeys: ownKeys, __lookKeys: lookKeys, __items: items, __ready: ready, __field: field, __typeOf: typeOf, __fields: fields, __open: open, __part: part, __made: made, __changed: (value: unknown) => changed(value), __all: all, __got: got, __later: later, __changedLater: changedLater, __wait: wait, __awaited: awaited, __waited: waited, __waitEach: waitEach, __waitOwner: waitOwner, __dare: dare, __dared: dared });
