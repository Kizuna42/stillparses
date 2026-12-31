import { runInThisContext } from 'node:vm';
import { apart, begin } from './decisions.ts';
import { breathe, origins } from './stand-in.ts';
import { within } from './steady.ts';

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
  /** Gives up a module of a package. For one of the project, it is enough to go without the statement. */
  end?: (error: Error) => void;
}

/** Runs a module. The rest is for one that is in a circle of imports. See forgiving.ts. */
interface Lazy {
  (): unknown;
  /**
   * Called by whoever needs a value of it that is not there, with a way to read that. If it still waits for the modules that it
   * imports, it goes on now. For what comes after a top-level await that is too early as well, so the result is a stand-in.
   */
  early: (get?: () => unknown) => unknown;
  /** Whether that is why it runs. Then it cannot wait for anything. */
  isEarly: () => boolean;
  /** Called once it has what it imports. If it has gone on without that, there is nothing left to do. */
  isDone: () => boolean;
  /** Loads another one, and waits for it if it has a top-level await, unless that one waits for this one already. */
  waitFor: (other: Lazy) => unknown;
  /** The one that it waits for. */
  next: () => Lazy | undefined;
  /** What came of it then: a promise, if it has a top-level await. */
  result: () => unknown;
}

/** The statements that did not end, by module. */
export type Endless = Map<string, Set<number>>;
let known: Endless = new Map();

/** Says which statements of the modules that are defined next did not end before. More are added to them. */
export function without(endless: Endless): void {
  known = endless;
}

/** Runs a module the first time that it is asked for. */
function lazily(definition: Record<string, () => unknown>): Lazy {
  const [path, run] = Object.entries(definition)[0]!;
  const isPackaged = path.includes('node_modules/');
  const endless = known.get(path) ?? new Set<number>();
  known.set(path, endless);
  let [begun, passed, isEarly, waits] = [false, false, false, false];
  let [result, ahead]: unknown[] = [];
  let next: Lazy | undefined;
  let failure: [error: unknown] | undefined;
  const fail = (reason: unknown) => {
    // A text can be thrown as well, but it cannot be told from another one.
    const error = typeof reason === 'object' && reason ? reason : new Error(String(reason));
    // It goes on to whoever imports the module. The last one to say so is the one that the project imports.
    if (isPackaged) origins.set(error, path);
    throw error;
  };
  const go = () => {
    running.push({ step: 0, endless, reset: () => {
      begun = passed = isEarly = waits = false;
      ahead = next = undefined;
    }, ...(isPackaged && { end: (error) => (failure = [error]) }) });
    try {
      const result = within(path, () => apart(run));
      if (result instanceof Promise) {
        waits = true;
        const done = () => void (waits &&= !passed);
        result.then(done, done);
      }
      return result;
    } finally {
      running.pop();
    }
  };
  const load = () => {
    if (failure) return fail(failure[0]);
    if (begun) return result;
    begun = true;
    try {
      result = go();
      // One with a top-level await can still fail later.
      if (result instanceof Promise) result = result.catch(fail);
      return result;
    } catch (error) {
      failure = [error];
      return fail(error);
    }
  };
  const early = (get?: () => unknown) => {
    if (!begun) load();
    else if (!passed) goOn();
    const value = get?.();
    return get && waits && value === undefined ? globalThis.__lost(path, new Error('a value of it is needed before its top-level await is over')) : value;
  };
  const goOn = () => {
    const before = isEarly;
    isEarly = true;
    try {
      // What this one imports can need another value of it. Then the inner call is the one that gets through.
      const result = go();
      ahead ??= result;
    } finally {
      isEarly = before;
    }
  };
  const waitFor = (other: Lazy) => {
    next = other;
    const result = other();
    let one: Lazy | undefined = other;
    // One that goes on early has run this one on its way, so it is not done before this one is.
    while (one && one !== self && !one.isEarly()) one = one.next();
    if (!one && result instanceof Promise) return result.finally(() => (next = undefined));
    next = undefined;
    return undefined;
  };
  const self: Lazy = Object.assign(load, { early, waitFor, next: () => next, isEarly: () => isEarly, isDone: () => passed || !(passed = true), result: () => ahead });
  return self;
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
  begin();
  const module = running.at(-1);
  if (module?.endless.has(++module.step)) throw endless();
}

const endless = () => new Error('it did not end within ' + PATIENCE / 1000 + ' seconds');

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
      const [inner, last] = [running.at(-1), running.findLast(({ step }) => step > 0)];
      if (inner?.end) inner.end(endless());
      else if (last) last.endless.add(last.step);
      else throw error;
      for (const { reset } of running) reset();
    }
  }
}
