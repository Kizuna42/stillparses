import { types } from 'node:util';
import { isSchema } from './model.ts';
import { actual, guess, labelIn, labels, touch } from './stand-in.ts';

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

function note(label: string): void {
  touch(label);
  statement.first ??= label;
  statement.parts[statement.parts.length - 1] ??= label;
}

/**
 * Takes a value that is a condition, or that is compared with another one. If a stand-in has taken its place, the code goes
 * on with the value that there was, as with !limits.wide, so that it does not read a field of something that is not there.
 */
function look(value: unknown): unknown {
  // Most values are something else, and a loop can come here a million times.
  if (typeof value === 'string' ? value.length < 10 || value === plain : typeof value !== 'function') return value;
  const label = labelOf(value);
  if (label !== undefined) note(label);
  else if (typeof value === 'string') plain = value;
  return actual(value);
}

/** The last text and the last list that had no stand-in in it, and its size then. A loop often asks for the same one. */
let plain = '';
let [list, length]: [unknown, number] = [undefined, 0];

const labelOf = (value: unknown): string | undefined => (typeof value === 'function' ? labels.get(value) : typeof value === 'string' ? labelIn(value) : undefined);

/** What was in a list, in a set or in the names of a map when it had this size, and how many more of them to look at. */
const held = new WeakMap<object, { size: number; label: string | undefined; left: number }>();

/** To go through all of it takes too long if that is done over and over again, while it grows or shrinks. */
const MOST = 100_000;

/**
 * Takes what is about to be asked whether it has something in it. The answer does not show that a stand-in is one of these.
 * If all of it is a stand-in, then so is the answer.
 */
function lookIn(value: unknown): unknown {
  if (typeof value === 'string') return look(value);
  const size = sizeOf(value);
  if (size === undefined || (value === list && size === length)) return value;
  let known = held.get(value as object);
  if (!known) held.set(value as object, (known = { size: -1, label: undefined, left: MOST }));
  if (known.size !== size) {
    known.size = size;
    if ((known.left -= size) >= 0) {
      known.label = undefined;
      for (const one of itemsOf(value)) if ((known.label = labelOf(one)) !== undefined) break;
    }
  }
  if (known.label !== undefined) note(known.label);
  else [list, length] = [value, size];
  return value;
}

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

Object.assign(globalThis, { __look: look, __lookIn: lookIn, __typeOf: typeOf, __open: open, __part: part, __made: made, __changed: changed });
