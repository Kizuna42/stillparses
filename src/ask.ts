import { hash } from 'node:crypto';
import { cpuUsage } from 'node:process';
import { Script } from 'node:vm';
import type { ParseResult, Schema } from './model.ts';
import { show } from './show.ts';

/** Thrown instead of an answer that does not come in time. */
export class TooSlow extends Error {}

/** With more characters than this, a text only gets so much time. That takes a thread, which is too much for every payload. */
export const LONG = 1_000;

/** Milliseconds for a long text, and how many more characters get another one. */
const [LEAST, SPEED] = [100, 50_000];

/** A busy machine may not let this process run in that time. The schema is asked again then, and gets twice as long, up to this many times. */
const PATIENCE = 4;

/** Milliseconds that went by like that. Only so many are left out, as a process that takes half a minute for a schema is stopped. */
const MOST = 10_000;
let waited = 0;

/** What every limit on the time goes by. It stands still while a schema was asked but did not get to run. */
export function clock(): number {
  return performance.now() - waited;
}

const run = new Script('__ask()');

/** The shortest text for which a schema was too slow. */
const slow = new WeakMap<Schema, number>();

/** The payloads with a long text for which a schema had an answer, as hashes. Thousands of long texts would fill the memory. */
const answered = new WeakMap<Schema, Set<string>>();

let count = 0;

/** Goes up whenever something is not known because an answer did not come in time. */
export function misses(): number {
  return count;
}

/** Says that something is not known for that reason, although no schema was asked this time. */
export function miss(): void {
  count++;
}

/**
 * Asks a schema about the value that a function makes, which is called again for every try. An expression that starts
 * over at every character takes a few milliseconds for a thousand of them, but half a minute for a hundred thousand. A
 * schema that has been too slow once is not asked about longer ones, nor about one that is a single character shorter,
 * unless it had an answer for the same payload before.
 */
export function ask(schema: Schema, make: () => unknown): ParseResult {
  let value = make();
  const length = longest(value);
  if (length <= LONG) return parse(schema, value);
  const known = answered.get(schema) ?? answered.set(schema, new Set()).get(schema)!;
  const id = hash('sha1', show(value));
  const least = slow.get(schema) ?? Infinity;
  if (length >= least - 1 && !known.has(id)) throw tooSlow();
  const limit = LEAST + Math.ceil(length / SPEED);
  let result: ParseResult | undefined;
  Object.assign(globalThis, { __ask: () => void (result = parse(schema, value)) });
  for (let longer = 1; ; longer *= 2) {
    const [began, before] = [performance.now(), cpuUsage()];
    try {
      run.runInThisContext({ timeout: limit * longer });
      known.add(id);
      return result!;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
      const { user, system } = cpuUsage(before);
      const worked = (user + system) / 1_000;
      waited = Math.min(MOST, waited + Math.max(0, performance.now() - began - worked));
      if (worked > limit / 2 || longer === PATIENCE) break;
      value = make();
    }
  }
  known.delete(id);
  slow.set(schema, Math.min(least, length));
  throw tooSlow();
}

function parse(schema: Schema, value: unknown): ParseResult {
  try {
    return schema.safeParse(value);
  } catch (error) {
    // The code that Zod 4 makes for an object trips over a promise, say of an asynchronous transform. Without that code it says what is wrong.
    if (error instanceof TypeError) schema.safeParse(value, { jitless: true });
    throw error;
  }
}

function tooSlow(): TooSlow {
  miss();
  return new TooSlow('No answer in time');
}

/** The length of the longest text in a payload. */
function longest(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (typeof value !== 'object' || value === null) return 0;
  const items = value instanceof Map ? [...value].flat() : Array.isArray(value) || value instanceof Set ? value : Object.values(value);
  let most = 0;
  for (const item of items) most = Math.max(most, longest(item));
  return most;
}
