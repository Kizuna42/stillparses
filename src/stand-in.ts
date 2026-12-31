import { AsyncLocalStorage } from 'node:async_hooks';
import { isBuiltin } from 'node:module';

const LABEL = Symbol.for('stillparses.stand-in');

/** Behind the name in a label, this can say which variable has no value, as nobody needs all of those in a file. Only the name is for people. JSON, patterns and addresses leave these characters as they are. */
const MARK = '~~';
const MARKED = /~~\d+(?=\)|$)/g;
const failures = new Map<string, string>();

/** The label for a variable whose statement failed. It is the same in both versions if the variable is. */
export function labelFor(name: string, variable: string): string {
  const number = failures.get(variable) ?? String(failures.size);
  failures.set(variable, number);
  return name + MARK + number;
}

export const nameIn = (label: string): string => label.replace(MARKED, '');

/** Stands between the labels in one that is for several of them, as a value can be up to more than one package or variable. */
const AND = '\n';

/** The parts of a label. A loop can ask for the same ones a million times, and then a part of the work is done already. */
export function labelsIn(label: string): readonly string[] {
  let all = split.get(label);
  if (!all) split.set(label, (all = label.split(AND)));
  return all;
}

const split = new Map<string, readonly string[]>();

/** One label for both. If the first one has the other in it, that is the first one itself. */
export function both(one: string | undefined, other: string): string {
  if (one === undefined || one === other) return other;
  if ((AND + one + AND).includes(AND + other + AND)) return one;
  const all = labelsIn(one);
  const more = labelsIn(other).filter((label) => !all.includes(label));
  return more.length ? [...all, ...more].join(AND) : one;
}

/** The labels of all stand-ins. Whatever else answers to any name, as they do, is not in here. */
export const labels = new WeakMap<object, string>();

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

/** Who else has to know that one has been used. See decisions.ts. */
let tell: ((label: string) => void) | undefined;

export function onUse(listener: typeof tell): void {
  tell = listener;
}

/** Takes note that a stand-in has been used. Where there is a real value behind it, no loop waits for another one in vain. */
export function touch(label: string, isReal = false): void {
  for (const one of labelsIn(label)) {
    touched.add(one);
    tell?.(one);
    for (let call = caller(); call; call = call.outer) (call.used ??= new Set()).add(one);
  }
  if (!isReal && ++count - since > PATIENCE.used) throw new Error('it does not come to an end');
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
const IN_TEXT = /stand-in:([^\s"'`|,;]+);?(?:=;)?/;

/** What comes after it for a value that a stand-in has decided about. See guess() in decisions.ts. */
const GUESSED = '=;';

/** More text can follow, so it has an end. */
export const textOf = (label: string, isGuess = false): string => labelsIn(label).map((one) => TEXT + one + ';').join('') + (isGuess ? GUESSED : '');

/** What Zod 4 asks of a schema. In the place of one, a stand-in accepts everything, so that the rest can be checked. */
const ANY = { def: { type: 'any' }, traits: new Set(['$ZodType', '$ZodAny']), optin: 'optional', optout: 'optional', run: (payload: unknown) => payload, parse: (payload: unknown) => payload };

/**
 * Takes the place of a package that is not loaded. It can be called, constructed and read without end, and does
 * nothing. Most packages a schema module imports have no influence on its schemas; `touched` and `standInLabel`
 * reveal the ones that do. What it gives for everything that is asked of it is another one, or else itself.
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
  labels.set(self, label);
  return self;
}

/** Whether a text or a regular expression has such a value in it. In another version, the same text can stand for another one. */
export function isGuessed(value: unknown): boolean {
  const text = value instanceof RegExp ? value.source : value;
  return typeof text === 'string' && text.includes(TEXT) && text.includes(';' + GUESSED);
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

const EARLY = /\(([\w$]+) \?\? (?:\([\w$]+\.early(?:\(\.\.\.\))? , \1\)|[\w$]+\.early(?:\(\.\.\.\))?)\)/g;

/** Says what the stand-ins in a message are. An error can also name the code that it comes from, with what questions.ts puts around a variable. */
export function explained(message: string): string {
  return message.replace(EARLY, '$1').replace(new RegExp(IN_TEXT, 'g'), '(something from $1)').replace(MARKED, '');
}

/** The packages that such a message has in it. */
export function mentioned(message: string): string[] {
  return Array.from(message.matchAll(/\(something from (.+?)\)/g), ([, label]) => label!);
}

let latest: { text: string; label: string | undefined } = { text: '', label: undefined };

/** The label of a text that code may have written. A longer one takes too long to look at each time. */
export function labelIn(text: string): string | undefined {
  if (text.length <= TEXT.length || text.length >= 10_000 || !text.includes(TEXT)) return undefined;
  // A loop often asks for the same one.
  if (text !== latest.text) latest = { text, label: standInLabel(text) };
  return latest.label;
}

/** The labels of all that a value stands for, one by one. */
export function standInLabels(value: unknown): readonly string[] {
  const label = standInLabel(value);
  return label === undefined ? [] : labelsIn(label);
}

function labelInText(text: string): string | undefined {
  if (!text.includes(TEXT)) return undefined;
  const all = new Set(Array.from(text.matchAll(new RegExp(IN_TEXT, 'g')), ([, one]) => one!));
  return all.size ? [...all].join(AND) : undefined;
}

/** The source of a pattern has a backslash in front of each slash, and the project may have put more of them there. */
const textIn = (pattern: RegExp): string => pattern.source.replace(/\\(.)/g, '$1');

/** The package a stand-in replaces, also if it ended up in a text or in a regular expression, which can be made from several. Undefined for every other value. */
export function standInLabel(value: unknown): string | undefined {
  if (typeof value === 'string') return labelInText(value);
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined;
  if (value instanceof RegExp) return labelInText(textIn(value));
  try {
    const label = (value as Record<PropertyKey, unknown>)[LABEL];
    return typeof label === 'string' ? label : undefined;
  } catch {
    return undefined;
  }
}
