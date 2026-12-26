import { runInThisContext } from 'node:vm';
import { breathe, consult, isKnown, look, outcomeOf, unsure, uses } from './stand-in.ts';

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

/** For an error, the module of a package that failed with it. */
const origins = new WeakMap<object, string>();

export function originOf(error: unknown): string | undefined {
  return typeof error === 'object' && error ? origins.get(error) : undefined;
}

/** Runs a module the first time that it is asked for. */
function lazily(definition: Record<string, () => unknown>): () => unknown {
  const [path, run] = Object.entries(definition)[0]!;
  const endless = new Set<number>();
  let begun = false;
  let result: unknown;
  let failure: [error: unknown] | undefined;
  const fail = (error: unknown) => {
    // It goes on to whoever imports the module. The last one to say so is the one that the project imports.
    if (path.includes('node_modules/') && typeof error === 'object' && error) origins.set(error, path);
    throw error;
  };
  return () => {
    if (failure) return fail(failure[0]);
    if (begun) return result;
    begun = true;
    running.push({ step: 0, endless, reset: () => (begun = false) });
    try {
      return (result = run());
    } catch (error) {
      failure = [error];
      return fail(error);
    } finally {
      running.pop();
    }
  };
}

/** The same for CommonJS. */
function lazilyCommon(definition: Record<string, (exports: unknown, module: { exports: unknown }) => void>): () => unknown {
  const [path, run] = Object.entries(definition)[0]!;
  const module = { exports: {} as unknown };
  const load = lazily({ [path]: () => run((module.exports = {}), module) });
  return () => (load(), module.exports);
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
  var __look: typeof look;
  var __consult: typeof consult;
  var __uses: typeof uses;
  var __isKnown: typeof isKnown;
  var __outcome: typeof outcomeOf;
  var __unsure: typeof unsure;
  var __start: () => unknown;
}

Object.assign(globalThis, { __module: lazily, __common: lazilyCommon, __step: step, __look: look, __consult: consult, __uses: uses, __isKnown: isKnown, __outcome: outcomeOf, __unsure: unsure });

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
