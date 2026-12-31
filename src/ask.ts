import { hash } from 'node:crypto';
import { cpuUsage } from 'node:process';
import { Script } from 'node:vm';
import type { ParseResult, Schema } from './model.ts';
import { show } from './show.ts';
import { idle } from './stand-in.ts';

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

/**
 * Runs something that may not come to an end, and says whether it did. "again" is called before another try. "pauses" is
 * how often it may be too slow although this process was working, say on the garbage of earlier calls.
 */
export function finishes(limit: number, task: () => void, again: () => void = () => {}, pauses = 0): boolean {
  Object.assign(globalThis, { __ask: task });
  for (let longer = 1; ; ) {
    const [began, before] = [performance.now(), cpuUsage()];
    try {
      run.runInThisContext({ timeout: limit * longer });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
      idle();
      const { user, system } = cpuUsage(before);
      const worked = (user + system) / 1_000;
      waited = Math.min(MOST, waited + Math.max(0, performance.now() - began - worked));
      if (worked > limit / 2 ? pauses-- <= 0 : longer === PATIENCE) return false;
      if (worked <= limit / 2) longer *= 2;
      again();
    }
  }
}

/** The same for a shorter text, for which some rules take their time on purpose. */
const BRIEF = 500;

/** The shortest text for which a schema was too slow, among the long ones and among the others. */
const slow = { long: new WeakMap<Schema, number>(), short: new WeakMap<Schema, number>() };

/**
 * The payloads with a long text for which a schema had an answer. They are only described, since thousands of long texts
 * take their time and fill the memory. If two of them look the same, the schema is asked once more than it had to be.
 */
const answered = new WeakMap<Schema, Set<string>>();

/** With no more characters than this, no expression takes long. Beyond that, each one can double the time. */
const HARMLESS = 20;

/** Texts that are not long, but only get so much time all the same. */
const suspects = new Set<string>();

/** Says that a text was made to be almost what a pattern allows. That is what an expression may take forever for. */
export function suspect(text: string): void {
  if (text.length > HARMLESS && text.length <= LONG) suspects.add(text);
}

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
 * unless it had an answer for the same payload before. "most" is how long a text may be that gets all the time it takes.
 */
export function ask(schema: Schema, make: () => unknown, most = LONG): ParseResult {
  let value = make();
  const length = longest(value);
  if (length <= most && !(length > HARMLESS && hasSuspect(value))) return parse(schema, value, make);
  const known = answered.get(schema) ?? answered.set(schema, new Set()).get(schema)!;
  const id = hash('sha1', show(value, true));
  const slowest = length > LONG ? slow.long : slow.short;
  const least = slowest.get(schema) ?? Infinity;
  if (length >= least - 1 && !known.has(id)) throw tooSlow();
  const limit = length > LONG ? LEAST + Math.ceil(length / SPEED) : BRIEF;
  // A single slow call may be a pause. A slow rule is slow the second time as well, and after that there is no need to make sure.
  const pauses = least === Infinity || known.has(id) ? 1 : 0;
  let result: ParseResult | undefined;
  if (finishes(limit, () => void (result = parse(schema, value, make)), () => (value = make()), pauses)) {
    known.add(id);
    return result!;
  }
  known.delete(id);
  slowest.set(schema, Math.min(least, length));
  throw tooSlow();
}

function parse(schema: Schema, value: unknown, make: () => unknown): ParseResult {
  let result: ParseResult;
  try {
    result = schema.safeParse(value);
  } catch (error) {
    // The code that Zod 4 makes for an object trips over a promise, say of an asynchronous transform. Without that code it says what is wrong.
    if (error instanceof TypeError) schema.safeParse(make(), { jitless: true });
    throw error;
  }
  // Zod 3 takes the promise of a z.preprocess() for the value.
  if (!result.success && result.error.issues.some(({ received }) => received === 'promise')) throw new Error('There is a promise in the place of the value');
  return result;
}

/** Milliseconds for a schema that does not answer at once. There is no network here, so all that it can wait for is a timer. */
const WAIT = 1_000;

/** The same once it has been too late. By then this is only about payloads for which it need not wait. */
const REST = 50;

const late = new WeakSet<Schema>();

/** Asks a schema that has to be waited for. */
export async function askLater(schema: Schema, value: unknown): Promise<ParseResult> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => (late.add(schema), reject(tooSlow())), late.has(schema) ? REST : WAIT);
  });
  try {
    return await Promise.race([schema.safeParseAsync(value), limit]);
  } finally {
    clearTimeout(timer);
  }
}

function tooSlow(): TooSlow {
  miss();
  return new TooSlow('No answer in time');
}

/** The length of the longest text in a payload. */
export function longest(value: unknown): number {
  if (typeof value === 'string') return value.length;
  let most = 0;
  for (const item of itemsOf(value)) most = Math.max(most, longest(item));
  return most;
}

function hasSuspect(value: unknown): boolean {
  if (typeof value === 'string') return suspects.has(value);
  for (const item of itemsOf(value)) if (hasSuspect(item)) return true;
  return false;
}

/** With the keys, as those of a record have to pass a pattern as well. */
function itemsOf(value: unknown): Iterable<unknown> {
  if (typeof value !== 'object' || value === null) return [];
  return value instanceof Map ? [...value].flat() : Array.isArray(value) || value instanceof Set ? value : [...Object.keys(value), ...Object.values(value)];
}
