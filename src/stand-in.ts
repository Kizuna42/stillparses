import { AsyncLocalStorage } from 'node:async_hooks';
import { isBuiltin } from 'node:module';

const LABEL = Symbol.for('stillparses.stand-in');

/** Labels of the stand-ins that have been used since the set was last cleared. */
export const touched = new Set<string>();

/** Those that are not of a stand-in, but of something else that is out of reach. */
export const denied = new Set<string>();

let count = 0;

/** One call of a function, and what it has used. */
export interface Call {
  used?: Set<string>;
  /** How often it has asked for something that is out of reach. */
  denied: number;
  /** The call that this one is a part of. */
  outer: Call | undefined;
}

/** The call that is at work. */
let current: Call | undefined;

/** The same after a call has waited. In the meantime others have gone on, and what they used is not its doing. */
const calls = new AsyncLocalStorage<Call | undefined>();

export function caller(): Call | undefined {
  return current ?? calls.getStore();
}

/** Says that no call is at work any more. A function that is stopped because it takes too long does not get to say so. */
export function idle(): void {
  current = undefined;
}

/** Runs something as a part of a call. To keep track of one that waits takes much more time. */
export function within<T>(call: Call, waits: boolean, run: () => T): T {
  const before = current;
  current = call;
  try {
    return waits ? calls.run(call, run) : run();
  } finally {
    current = before;
  }
}

/** How often stand-ins can be used, and awaited, by one piece of code. Only a loop that waits for a real answer needs more. */
const PATIENCE = { used: 1_000_000, awaited: 10_000 };

let since = 0;
let awaited = 0;

/** Says that another piece of code begins. */
export function breathe(): void {
  since = count;
  awaited = 0;
}

export function touch(label: string): void {
  touched.add(label);
  for (let call = caller(); call; call = call.outer) (call.used ??= new Set()).add(label);
  if (++count - since > PATIENCE.used) throw new Error('it does not come to an end');
}

/** Notes something that gives other answers here than it does elsewhere. */
export function deny(label: string): void {
  denied.add(label);
  for (let call = caller(); call; call = call.outer) call.denied++;
  touch(label);
}

const PERMISSIONS: Record<string, string> = { ChildProcess: 'node:child_process', WorkerThreads: 'node:worker_threads', WASI: 'node:wasi', Inspector: 'node:inspector', Net: 'node:net', 'the network': 'node:net' };

/** For an error, the module of a package that failed with it. */
export const origins = new WeakMap<object, string>();

/** Whether an error only says that something is out of reach. A module that is not there may well be where the project is. */
export function blame(error: unknown): boolean {
  const { code = '', permission = '' } = (error ?? {}) as { code?: string; permission?: string };
  const [, name] = /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(origins.get(error as object) ?? '') ?? [];
  const label = code === 'ERR_ACCESS_DENIED' ? PERMISSIONS[permission] ?? 'node:fs' : /MODULE_NOT_FOUND$/.test(code) ? 'node:module' : undefined;
  if (name) touch(name);
  else if (label) deny(label);
  return !!(name ?? label);
}

/** What a stand-in turns into where a text is needed. */
const TEXT = 'stand-in:';
const IN_TEXT = /stand-in:([^\s"'`|,;]+);?/;

/** More text can follow, so it has an end. */
const textOf = (label: string): string => TEXT + label + ';';

/** What Zod 4 asks of a schema. In the place of one, a stand-in accepts everything, so that the rest can be checked. */
const ANY = { def: { type: 'any' }, traits: new Set(['$ZodType', '$ZodAny']), optin: 'optional', optout: 'optional', run: (payload: unknown) => payload, parse: (payload: unknown) => payload };

/**
 * Takes the place of a package that is not loaded. It can be called, constructed and read without end, and does
 * nothing. Most packages a schema module imports have no influence on its schemas; `touched` and `standInLabel`
 * reveal the ones that do.
 */
export function standIn(label: string): unknown {
  const text = textOf(label);
  const answer = (key: PropertyKey): unknown => {
    if (key === LABEL) return label;
    // These mark things that a stand-in is not. Whoever awaits it goes on at once, until it looks like an endless loop.
    if (key === 'then' && ++awaited > PATIENCE.awaited) return () => {};
    // Packages import those of Node.js as well. What compiled them would copy a module without this mark, name by name.
    if (key === '__esModule' && isBuiltin(label)) return true;
    if (key === 'then' || key === '__esModule' || key === '_def') return undefined;
    if (key === '_zod') return ANY;
    touch(label);
    if (key === Symbol.toPrimitive || key === 'toString' || key === 'toJSON' || key === 'valueOf') return () => text;
    // Nobody knows how many there are. The first ones have names in a pattern such as [value, setValue].
    if (key === Symbol.iterator) return () => [self, self, self].values();
    if (key === 'forEach') return (run: Function) => [self, self, self].forEach((one) => run(one, one, self));
    if (key === Symbol.isConcatSpreadable) return false;
    if (key === 'length' || key === 'size') return 0;
    return self;
  };
  const use = () => {
    touch(label);
    return self;
  };
  const target = function () {};
  // esbuild reads named imports of a CommonJS module through its prototype, so the prototype has to answer too.
  const prototype = new Proxy({}, { get: (_, key) => answer(key), has: () => true });
  const self: any = new Proxy(target, {
    get: (fn, key) => (key === 'prototype' ? fn.prototype : answer(key)),
    getPrototypeOf: () => prototype,
    // Whoever copies it or lists what is in it ends up with a stand-in too.
    ownKeys: () => ['prototype', text],
    getOwnPropertyDescriptor: (fn, key) => (key === text ? { value: self, enumerable: true, configurable: true, writable: true } : key === 'prototype' ? Object.getOwnPropertyDescriptor(fn, key) : undefined),
    apply: use,
    construct: use,
    set: () => true,
    defineProperty: () => true,
    deleteProperty: () => true,
  });
  return self;
}

/** What a stand-in is in the place of, if there was a value that only could have been another one. */
const instead = new WeakMap<object, unknown>();

/**
 * Uses a value that is a condition, or that is compared with another one. A stand-in does not notice that. The code goes on
 * with the value that there was, as with !limits.wide, so that it does not read a field of something that is not there.
 */
export function look(value: unknown): unknown {
  const label = typeof value === 'function' ? standInLabel(value) : typeof value === 'string' ? labelIn(value) : undefined;
  if (label === undefined) return value;
  touch(label);
  return instead.has(value as object) ? instead.get(value as object) : value;
}

/** The stand-in in a text, unless it is so long that nobody has written it. */
function labelIn(text: string): string | undefined {
  return text.length > TEXT.length && text.length < 10_000 && text.includes(TEXT) ? standInLabel(text) : undefined;
}

/** What is in a list, a set, the names of a map or a pattern, as long as it has the same size. */
const held = new WeakMap<object, { size: number; label: string | undefined }>();

/** Uses what is about to be asked for something, such as a set. It does not say that a stand-in is in it. */
export function consult(value: unknown): unknown {
  if (typeof value === 'string') return look(value);
  if (typeof value !== 'object' || value === null) return value;
  const all = Array.isArray(value) ? value : value instanceof Set || value instanceof Map ? value.keys() : value instanceof RegExp ? [value] : undefined;
  if (!all) return value;
  const { size = (value as unknown[]).length ?? 1 } = value as Set<unknown>;
  let known = held.get(value);
  if (known?.size !== size) {
    known = { size, label: undefined };
    if (!(size > 10_000)) for (const one of all) if ((known.label = standInLabel(one)) !== undefined) break;
    held.set(value, known);
  }
  if (known!.label !== undefined) touch(known!.label);
  return value;
}

/** Takes the place of what a function returns, or of the value of a variable, if a stand-in has a part in the condition. */
export function unsure(condition: unknown, ...values: unknown[]): unknown {
  const [value] = values;
  if (typeof value === 'function' && standInLabel(value) !== undefined) return value;
  const self = standIn(standInLabel(condition)!) as object;
  if (values.length) instead.set(self, value);
  return self;
}

let outcome: unknown;

/** What isKnown() was last asked about, or the stand-in that takes its place. */
export function outcomeOf(): unknown {
  return outcome;
}

/**
 * Whether a value would be the same with everything loaded, as far as anybody can tell. It is not if a stand-in was used since
 * there had been this many uses. Then it could be another number, text or answer, but an object is what it is.
 */
export function isKnown(before: number, value: unknown): boolean {
  outcome = value;
  if (typeof value === 'function') {
    look(value);
    return standInLabel(value) === undefined;
  }
  if (count === before || (typeof value === 'object' && value !== null)) return true;
  // While this has waited for something, it may have been another rule that used one. But this one goes on with a stand-in.
  touch(latest);
  // A text says itself what is in it.
  if (typeof value !== 'string' || labelIn(value) === undefined) instead.set((outcome = standIn(latest)) as object, value);
  return false;
}

/** The options under which one version of Zod or the other takes a message. */
const MESSAGES = ['message', 'error', 'errorMap', 'required_error', 'invalid_type_error', 'description'];

/**
 * Prepares what Zod is given as a message, or as an object with messages. No message decides what a schema accepts, so
 * the text of a stand-in will do for one. Zod itself would take a stand-in for an object with every option at once.
 */
export function messages(given: unknown): unknown {
  if (typeof given === 'function') {
    const label = standInLabel(given);
    return label === undefined ? quietly(given) : { message: textOf(label) };
  }
  if (typeof given !== 'object' || given === null) return given;
  const options = given as Record<string, unknown>;
  const some = MESSAGES.filter((key) => typeof options[key] === 'function');
  if (!some.length) return given;
  return { ...options, ...Object.fromEntries(some.map((key) => [key, option(key, options[key] as Function)])) };
}

function option(key: string, value: Function): unknown {
  const label = standInLabel(value);
  if (label === undefined) return quietly(value);
  return key === 'errorMap' ? () => ({ message: textOf(label) }) : textOf(label);
}

const quietly = (make: Function) => (...input: unknown[]) => aside(() => messages(make(...input)));

/** Does something without taking note of the stand-ins that it uses. */
export function aside<T>(run: () => T): T {
  const [before, labels] = [count, [...touched]];
  try {
    return within({ denied: 0, outer: undefined }, false, run);
  } finally {
    count = before;
    touched.clear();
    for (const label of labels) touched.add(label);
  }
}

/** Says what the stand-ins in a message are. */
export function explained(message: string): string {
  return message.replace(new RegExp(IN_TEXT, 'g'), '(something from $1)');
}

/** The packages that such a message has in it. */
export function mentioned(message: string): string[] {
  return Array.from(message.matchAll(/\(something from (.+?)\)/g), ([, label]) => label!);
}

/** The package a stand-in replaces, also if it ended up in a text or in a regular expression. Undefined for every other value. */
export function standInLabel(value: unknown): string | undefined {
  if (typeof value === 'string') return IN_TEXT.exec(value)?.[1];
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined;
  if (value instanceof RegExp) return IN_TEXT.exec(value.source)?.[1];
  try {
    const label = (value as Record<PropertyKey, unknown>)[LABEL];
    return typeof label === 'string' ? label : undefined;
  } catch {
    return undefined;
  }
}
