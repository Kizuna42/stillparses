import { cpuUsage } from 'node:process';
import { Script } from 'node:vm';
import type { ParseResult, Schema } from './model.ts';

/** Thrown instead of an answer that does not come in time. */
export class TooSlow extends Error {}

/** With more characters than this, a text only gets so much time. That takes a thread, which is too much for every payload. */
const LONG = 1_000;

/** Milliseconds for a long text, and how many more characters get another one. */
const [LEAST, SPEED] = [100, 50_000];

/** How often to ask if the time passes while this process waits for its turn, as it does on a busy machine. */
const TURNS = 5;

const run = new Script('__ask()');

/** The shortest text for which a schema was too slow. */
const slow = new WeakMap<Schema, number>();

/**
 * Asks a schema about the value that a function makes, which is called again for every turn. An expression that starts
 * over at every character takes a few milliseconds for a thousand of them, but half a minute for a hundred thousand. A
 * schema that has been too slow once is not asked about longer ones.
 */
export function ask(schema: Schema, make: () => unknown): ParseResult {
  let value = make();
  const length = longest(value);
  if (length <= LONG) return schema.safeParse(value);
  if (length >= (slow.get(schema) ?? Infinity)) throw new TooSlow('No answer in time');
  const timeout = LEAST + Math.ceil(length / SPEED);
  let result: ParseResult | undefined;
  Object.assign(globalThis, { __ask: () => void (result = schema.safeParse(value)) });
  for (let turn = 1; ; turn++) {
    const before = cpuUsage();
    try {
      run.runInThisContext({ timeout });
      return result!;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
      const { user, system } = cpuUsage(before);
      if (turn === TURNS || (user + system) / 1_000 > timeout / 2) break;
      value = make();
    }
  }
  slow.set(schema, length);
  throw new TooSlow('No answer in time');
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
