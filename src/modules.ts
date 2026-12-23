import { runInThisContext } from 'node:vm';
import { breathe } from './stand-in.ts';

/**
 * Runs the modules of a program that forgiving.ts has been through, and gets out of those that never end, for example
 * because they ask for input until they get some.
 */

/** Milliseconds for a module and everything it imports. */
const PATIENCE = 20_000;

/** Modules that have begun to run. Each one waits for the next, which it imports. */
const running: Running[] = [];

interface Running {
  /** Counts its statements. */
  step: number;
  /** The statements that did not end. */
  endless: Set<number>;
  reset: () => void;
}

/** Runs a module the first time that it is asked for. */
function lazily(definition: Record<string, () => unknown>): () => unknown {
  const endless = new Set<number>();
  let begun = false;
  let result: unknown;
  let failure: [error: unknown] | undefined;
  return () => {
    if (failure) throw failure[0];
    if (begun) return result;
    begun = true;
    running.push({ step: 0, endless, reset: () => (begun = false) });
    try {
      return (result = Object.values(definition)[0]!());
    } catch (error) {
      failure = [error];
      throw error;
    } finally {
      running.pop();
    }
  };
}

/** The same for CommonJS. */
function lazilyCommon(definition: Record<string, (exports: unknown, module: { exports: unknown }) => void>): () => unknown {
  const module = { exports: {} as unknown };
  const run = lazily({ '': () => Object.values(definition)[0]!((module.exports = {}), module) });
  return () => (run(), module.exports);
}

/** Every statement of a module that may fail begins with this. */
function step(): void {
  breathe();
  const module = running.at(-1);
  if (module?.endless.has(++module.step)) throw new Error('it did not end within ' + PATIENCE / 1000 + ' seconds');
}

declare global {
  var __module: typeof lazily;
  var __common: typeof lazilyCommon;
  var __step: typeof step;
  var __start: () => unknown;
}

Object.assign(globalThis, { __module: lazily, __common: lazilyCommon, __step: step });

/** Loads a module. If a statement in it never ends, that counts as one that failed. */
export async function start(module: () => unknown): Promise<unknown> {
  globalThis.__start = module;
  for (;;) {
    running.length = 0;
    try {
      return await runInThisContext('globalThis.__start()', { timeout: PATIENCE });
    } catch (error) {
      if ((error as { code?: string } | undefined)?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
      // A function that is stopped like this does not get to its finally, so all that waited for the statement is still here.
      const last = running.findLast(({ step }) => step > 0);
      if (!last) throw error;
      last.endless.add(last.step);
      for (const { reset } of running) reset();
    }
  }
}
