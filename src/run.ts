import { fork, type ForkOptions } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Failure, Foreign, Job, Message, Result } from './child.ts';
import { keyOf, type Name } from './pair.ts';
import { stopAll, tracked } from './processes.ts';

export interface Outcome {
  /** Modules that did not load. */
  failed: Failure[];
  /** Modules in which some statement failed. */
  lost: Failure[];
  /** Schemas that only the old version has, and those that only the new one has. */
  gone: Name[];
  added: Name[];
  /** Schemas from packages that were not loaded. */
  foreign: Foreign[];
  /** Where the schemas are that depend on values from the function around them. */
  local: string[];
  /** Schemas that are a part of another one, which was compared as a whole. */
  covered: Name[];
  results: Result[];
  stuck: Stuck[];
  /** Modules of packages that failed. If there are any, nothing has been compared yet. */
  unfit: Failure[];
  /** A module took other random numbers while it loaded than in the old version. */
  shifted: boolean;
}

/** A schema that could not be compared. */
export interface Stuck {
  schema: Name;
  reason: string;
}

/** How long one schema may take before its process is stopped, how long one module, and how long it may count recorded payloads. A pathological regular expression can take for ever. */
const PATIENCE = { schema: 30_000, module: 60_000, counting: 12_000 };

/** How often a process may fail before there is a schema to blame. */
const ATTEMPTS = 10;

export interface Resources {
  processes: number;
  /** Megabytes for each process. */
  memory: number;
  /** Everything that the processes may read. */
  readable: string[];
}

/** Compares the schemas of two compiled versions in some child processes. */
export async function run(job: Omit<Job, 'share' | 'avoid' | 'skip' | 'uncounted'>, resources: Resources, report: (done: number, total: number) => void = () => {}): Promise<Outcome> {
  const outcome: Outcome = { failed: [], lost: [], gone: [], added: [], foreign: [], local: [], covered: [], results: [], stuck: [], unfit: [], shifted: false };
  const seen = new Map<string, Name>();
  const left = () => {
    const done = new Set([...outcome.results, ...outcome.stuck].map(({ schema }) => keyOf(schema)));
    return [...seen.values()].filter((schema) => !done.has(keyOf(schema)));
  };
  const avoid = {};
  const { processes } = resources;
  try {
    await Promise.all(Array.from({ length: processes }, (_, index) => part({ ...job, share: [index, processes], avoid, skip: [], uncounted: [] }, resources, outcome, seen, report)));
    if (outcome.unfit.length) return outcome;
    // Every process finds out by itself which schemas there are. If a slow module was ready in time for only some of them,
    // they did not divide the work evenly, and one may have relied on another that did not know the schema.
    if (left().length) await part({ ...job, wanted: Object.fromEntries(left().map((schema) => [keyOf(schema), job.wanted?.[keyOf(schema)] ?? []])), share: [0, 1], avoid, skip: [], uncounted: [] }, resources, outcome, seen, report);
  } finally {
    // If one of them fails, the others have nothing to do any more.
    stopAll();
  }
  for (const schema of left()) outcome.stuck.push({ schema, reason: 'its module did not finish loading' });
  return outcome;
}

async function part(job: Job, { memory, readable }: Resources, outcome: Outcome, seen: Map<string, Name>, report: (done: number, total: number) => void): Promise<void> {
  let failures = 0;
  for (let finished = false; !finished; ) {
    const program = join(dirname(fileURLToPath(import.meta.url)), 'child' + (import.meta.url.endsWith('.ts') ? '.ts' : '.js'));
    const options: ForkOptions = {
      // Whatever the modules do on import, they do not get the credentials of this shell. And a time means the same everywhere.
      env: { TZ: 'UTC' },
      execArgv: ['--permission', ...readable.map((path) => '--allow-fs-read=' + path), '--no-warnings', '--max-old-space-size=' + memory],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    };
    const child = tracked(fork(program, options));
    let output = '';
    child.stderr!.on('data', (data: Buffer) => (output = (output + data).slice(0, 5000)));

    finished = await new Promise<boolean>((resolve, reject) => {
      let module: string | undefined;
      let current: Name | undefined;
      let timer: NodeJS.Timeout | undefined;
      let late = false;
      let counting = false;
      const watch = (time: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => (late = child.kill('SIGKILL')), time);
      };
      watch(PATIENCE.module);
      child.on('message', (message: Message) => {
        if (message.type === 'loading') {
          module = message.file;
          watch(PATIENCE.module);
        } else if (message.type === 'loaded') {
          const { type: _, schemas, unfit, shifted, ...rest } = message;
          outcome.unfit.push(...unfit);
          outcome.shifted ||= shifted;
          // The one that got furthest knows best.
          if (schemas.length >= seen.size) Object.assign(outcome, rest);
          for (const schema of schemas) seen.set(keyOf(schema), schema);
        } else if (message.type === 'start') {
          current = message.schema;
          watch(PATIENCE.schema);
        } else if (message.type === 'result') {
          const { type: _, ...result } = message;
          outcome.results.push(result);
          job.skip.push(keyOf(message.schema));
          if (result.comparison.same && result.comparison.stopped) job.uncounted.push(keyOf(message.schema));
          report(outcome.results.length, seen.size);
        } else if (message.type === 'counting') {
          counting = true;
          watch(PATIENCE.counting);
        } else if (message.type === 'counted') {
          const { type: _, schema, ...counted } = message;
          Object.assign(outcome.results.find((one) => keyOf(one.schema) === keyOf(schema))!.comparison, counted);
        } else if (message.type === 'stuck') {
          outcome.stuck.push({ schema: message.schema, reason: message.reason });
          job.skip.push(keyOf(message.schema));
        } else if (message.type === 'done') {
          clearTimeout(timer);
          resolve(true);
        }
      });
      child.on('error', reject);
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        // All schemas are compared by then. For those that are left, the result already says that not every payload was tried.
        if (counting) return resolve(true);
        const how = signal ?? 'code ' + code;
        // Another process goes on without the module, or with the next schema.
        if (!current) {
          if (!module) return reject(new Error('The process that loads the schemas stopped early, with ' + how + '. ' + (output.split('\n').find((line) => /error/i.test(line)) ?? '')));
          job.avoid[module] ??= late ? 'it did not finish loading' : 'its process ended with ' + how;
          if (++failures > ATTEMPTS) return reject(new Error('The process that loads the schemas stopped more than ' + ATTEMPTS + ' times, at ' + Object.keys(job.avoid).join(', ')));
        } else if (!job.skip.includes(keyOf(current))) {
          // Before the work is divided, several processes can come across the same one.
          const key = keyOf(current);
          if (!outcome.stuck.some(({ schema }) => keyOf(schema) === key)) outcome.stuck.push({ schema: current, reason: late ? 'it took too long' : 'its process ran out of memory or crashed' });
          job.skip.push(key);
        }
        resolve(false);
      });
      child.send(job);
    });
  }
}
