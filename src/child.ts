/**
 * Runs in a process of its own, without the environment of the parent: it loads the modules of both versions and compares
 * their schemas. See run.ts for the other side.
 */
import { beginVersion, install, whileLoading } from './steady.ts';

install();

import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import module, { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import type { Comparison, Finding } from './compare.ts';
import { agreeOn, compare, count } from './compare.ts';
import { constants, toTry, type Constants } from './constants.ts';
import { actual, apart, decider, end as endLoading, made, resume, undecided } from './decisions.ts';
import type { Entry, Line } from './instrument.ts';
import { isSchema, Reader, zodOf, type Issue, type Schema } from './model.ts';
import { start, without, type Endless } from './modules.ts';
import { isAsked, keyOf, namesAround, onesided, pair, type Loss, type Losses, type Name, type Named } from './pair.ts';
import { isAlike } from './same.ts';
import { remade, show, showPath } from './show.ts';
import { aside, blame, both, deny, explained, labelFor, labelsIn, messages, nameIn, origins, standIn, standInLabel } from './stand-in.ts';
import { isPlain } from './walk.ts';

export interface Compiled {
  /** See Bundle in bundle.ts. */
  main: string;
  libraries: Record<string, string>;
  versions: Record<string, string>;
  /** The source files to load. */
  files: string[];
}

export interface Job {
  older: Compiled;
  newer: Compiled;
  /** Old names of files that have been renamed. */
  renamed: Record<string, string>;
  /** Constants from the lines that changed, by file. */
  constants: Record<string, Constants>;
  /** The files whose schemas matter. Others may be loaded because these import them. */
  files?: string[];
  /** Only these schemas, as keyOf() writes them, and the payloads to begin with. Also all in an object, as namesAround() writes it. */
  wanted?: Record<string, string[]>;
  /** Only schemas with one of these in their name or path. */
  only: string[];
  /** Files that an earlier process did not survive, and what happened. */
  avoid: Record<string, string>;
  /** Modules of packages that failed before, although the packages were to be left out since then. */
  hopeless: string[];
  /** Schemas that are done, or that took too long in an earlier attempt. */
  skip: string[];
  /** Schemas that an earlier attempt found to be the same, but for which it did not get to count the recorded payloads. */
  uncounted: string[];
  /** The changed results that an earlier attempt found, but did not get to look at again. See settle(). */
  unsettled: Record<string, Finding[]>;
  /** Which part of the work is for this process, for example the first of four. */
  share: [index: number, count: number];
  recorded?: string[];
  most: number;
}

export type Message =
  | { type: 'loading'; file: string }
  | { type: 'loaded'; schemas: Name[]; failed: Failure[]; lost: Failure[]; gone: Name[]; added: Name[]; foreign: Foreign[]; local: string[]; covered: Name[]; unfit: Failure[] }
  | { type: 'start'; schema: Name }
  | ({ type: 'result' } & Result)
  | { type: 'stuck'; schema: Name; reason: string }
  | { type: 'counting' }
  | ({ type: 'counted'; schema: Name } & Pick<Comparison, 'recorded' | 'stopped'>)
  | { type: 'settling' }
  /** Which of the changed results of a schema are none. */
  | { type: 'settled'; schema: Name; gone: number[] }
  | { type: 'done' };

declare global {
  // What a compiled module looks for. See instrument.ts and bundle.ts.
  var __stillparses: ((file: string, entries: Entry[], local: Line[]) => void) | undefined;
  var __standIn: typeof standIn;
  var __absent: (name: string) => unknown;
  var __messages: typeof messages;
  var __inherit: (target: object, module: unknown) => void;
  var __zod: Record<string, Record<string, any>>;
  var __zod_globalRegistry: unknown;
  var __lost: (file: string, error: unknown, name?: string, code?: string) => unknown;
  var __declared: [file: string, names: string[]][];
  var __broken: (file: string, reason: string) => unknown;
}

export interface Failure {
  file: string;
  reason: string;
  /** The package that had decided something in this statement. With another answer, it may not have failed. */
  by?: string;
  /** Only the old version has this trouble. */
  older?: boolean;
  /** What such a file is called now, if it has been renamed. */
  now?: string;
  /** What the other version has in a file that did not load, and what is not compared elsewhere. Undefined if that did not load either. */
  names?: string[];
}

export interface Result {
  schema: Name;
  comparison: Comparison;
  /** The file that had it before. */
  before: string;
  /** It runs on another version of Zod now. */
  upgraded: boolean;
  /** Its source is the same. */
  untouched: boolean;
  /** Files with a statement that it needs, and that failed in one of the versions but not in the other one. */
  onesided: string[];
}

/** Something that looks like a schema, but comes from a package that was not loaded, or from code that failed. */
export interface Foreign {
  schema: Name;
  /** The name of the package, or the path of the file. */
  from: string;
  /** For an object that a package has decided about, the schemas that are in it now. */
  parts?: string[];
  /** Only one version of it does, so the change itself is what cannot be checked. */
  onesided?: boolean;
}

/** Milliseconds for the schemas of one process. Only a very large change needs more, and then each schema that is left gets a second. */
const TOTAL = 60_000;

/** The same for counting the recorded payloads that the schemas accept which are the same in both versions. */
const COUNTING = 8_000;

/** The same for loading the modules with other random numbers. */
const SETTLING = 10_000;

/** For as many other sequences. If one of two ways leads to a value that did change, it is missed if all of these go the other way. */
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];

const { exit, send } = process;
const tell = (message: Message) => new Promise<void>((resolve) => send!.call(process, message, () => resolve()));

// Without the parent there is nobody left to tell.
process.once('disconnect', () => exit(1));

process.once('message', async (job: Job) => {
  try {
    await work(job);
    await tell({ type: 'done' });
    exit(0);
  } catch (error) {
    process.stderr.write(String((error as Error)?.stack ?? error), () => exit(1));
  }
});

/** Whether all modules are loaded, so that only the rules are left to ask for something. */
let loaded = false;

async function work(job: Job): Promise<void> {
  isolate();
  const [failedBefore, failed, lost] = [new Map<string, string>(), new Map<string, string>(), new Map<string, Failure>()];
  const absent = globalThis.__absent;
  const [endlessBefore, endless]: [Endless, Endless] = [new Map(), new Map()];
  const older = await load(job.older, job.avoid, failedBefore, lost, { endless: endlessBefore, renamed: {} });
  const newer = await load(job.newer, job.avoid, failed, lost, { endless, renamed: job.renamed });
  const losses = onesided(older, newer, job.renamed);
  globalThis.__absent = standIn;
  loaded = true;
  endLoading();
  const unfit = [...[...older.unfit].map(([file, reason]) => ({ file, reason, older: true })), ...[...newer.unfit].map(([file, reason]) => ({ file, reason }))].filter(({ file }) => !job.hopeless.includes(file));
  const before = (file: string) => job.renamed[file] ?? file;
  const unknown = new Map(older.foreign.map(({ schema: { file, name }, from }) => [file + '#' + name, from]));
  const found = new Set(newer.foreign.map(({ schema: { file, name } }) => before(file) + '#' + name));
  const files = job.files && new Set(job.files);
  const wanted = job.wanted && new Map(Object.entries(job.wanted));
  const asked = (file: string, name?: string) => (!files || files.has(file)) && isAsked(job.only, file, name);
  const nameOf = ({ file, name, line, id }: Name): Name => ({ file, name, line, id });
  const versions = [older.versionOf, newer.versionOf] as const;
  const { pairs, gone, added } = await pair(older.schemas, newer.schemas, job.renamed, new Set([...unknown.keys(), ...found]), async (one, two) => {
    if (!asked(two.file, two.name) || job.skip.includes(keyOf(two))) return true;
    // To read a schema can run code in it, such as a default, and this process may not survive that.
    await tell({ type: 'start', schema: nameOf(two) });
    try {
      return isAlike(new Reader().read(one.schema), new Reader().read(two.schema));
    } catch {
      // To compare them says what is wrong.
      return true;
    }
  });

  const some = pairs.filter(([, one]) => asked(one.file, one.name) && (!wanted || [keyOf(one), ...namesAround(one.file, one.name)].some((name) => wanted.has(name))));

  // What is a schema in one version may be out of reach in the other one. Then it is neither gone nor new.
  const names = new Map(Object.entries(job.renamed).map(([now, before]) => [before, now]));
  const away = new Set(gone.flatMap(({ file, name }) => namesAround(file, name)));
  const foreign = newer.foreign.map((one) => {
    const name = before(one.schema.file) + '#' + one.schema.name;
    return { ...one, onesided: away.has(name) && !unknown.has(name) };
  });
  const fresh = added.filter((one) => {
    const around = namesAround(before(one.file), one.name);
    const from = around.map((name) => unknown.get(name)).find((label) => label !== undefined);
    if (from === undefined) return true;
    if (!around.some((name) => found.has(name))) foreign.push({ schema: nameOf(one), from, onesided: true });
    found.add(around.at(-1)!);
    return false;
  });
  const failures = new Set([...failed.keys()].map(before));
  // A schema that has moved to a file that does load is compared there, if that one is asked for.
  const compared = new Set(pairs.filter(([, one]) => asked(one.file, one.name)).flat().map(({ schema }) => schema));
  const namesIn = ({ schemas, foreign }: typeof older, file: string) => [
    ...schemas.filter((one) => one.file === file && !compared.has(one.schema)).map(({ name }) => name),
    ...foreign.filter(({ schema }) => schema.file === file).flatMap(({ schema: { name }, parts = [] }) => [name, ...parts]),
  ];
  await tell({
    type: 'loaded',
    schemas: some.map(([, one]) => nameOf(one)),
    failed: [
      ...[...failed].map(([file, reason]) => ({ file, reason, names: failedBefore.has(before(file)) ? undefined : namesIn(older, before(file)) })),
      ...[...failedBefore].filter(([file]) => !failed.has(file)).map(([file, reason]) => {
        const now = names.get(file);
        return { file, reason, older: true, now, names: now !== undefined && failed.has(now) ? undefined : namesIn(newer, now ?? file) };
      }),
    ],
    lost: [...lost.values()],
    gone: gone.filter(({ file, name }) => isAsked(job.only, file, name) && !failures.has(file) && !namesAround(file, name).some((one) => found.has(one))).map(nameOf),
    added: fresh.filter(({ file, name }) => asked(file, name)).map(nameOf),
    foreign: foreign.filter(({ schema: { file, name }, parts = [] }) => [name, ...parts].some((one) => asked(file, one)) && !failed.has(file)),
    local: [...newer.local].flatMap(([file, lines]) => (asked(file) ? lines.map((line) => file + ':' + line) : [])),
    covered: newer.covered,
    unfit,
  });
  // All of this is done again without them.
  if (unfit.length) return;

  const recorded = job.recorded?.map((line) => JSON.parse(line) as unknown);
  const sources = new Map([...older.schemas, ...newer.schemas].filter(({ code }) => code !== null).map((one) => [one.schema, one]));
  const known = new Map<Named, Mentioned>();
  const mentioned = (schema: Schema) => {
    const one = sources.get(schema);
    return one ? known.get(one) ?? known.set(one, constantsOf(one)).get(one)! : NOTHING;
  };
  const mentions = (schema: Schema) => mentioned(schema).values;
  const untried = (schema: Schema) => mentioned(schema).rest;
  const [index, processes] = job.share;
  const end = performance.now() + TOTAL;
  const mine = some.filter((_, at) => at % processes === index);
  const uncounted = new Set(job.uncounted);
  const unsettled = { ...job.unsettled };
  for (const [older, newer] of mine) {
    const schema = nameOf(newer);
    if (job.skip.includes(keyOf(schema))) continue;
    await tell({ type: 'start', schema });
    const changed = job.constants[schema.file];
    try {
      const comparison = await compare(older.schema, newer.schema, { recorded, first: wanted?.get(keyOf(schema))?.flatMap(remade), constants: changed && toTry(changed), cut: changed?.cut, mentions, untried, most: job.most, time: Math.min(8_000, Math.max(1_000, (end - performance.now()) / 4)), zod: [...versions] });
      const needed = losses.filter(({ label }) => comparison.missing.includes(label));
      comparison.missing = [...new Set(comparison.missing.map(nameIn))];
      const upgraded = zodOf(older.schema, versions[0](older.schema)) !== zodOf(newer.schema, versions[1](newer.schema));
      if (comparison.same && comparison.stopped) uncounted.add(keyOf(schema));
      unsettled[keyOf(schema)] = comparison.findings.filter(({ kind }) => kind === 'changed');
      await tell({ type: 'result', schema, before: older.file, comparison, upgraded, untouched: older.hash === newer.hash, onesided: [...new Set(needed.map(({ file }) => file))] });
    } catch (error) {
      await tell({ type: 'stuck', schema, reason: reasonOf(error) });
    }
  }
  if (recorded && uncounted.size) await countAll(recorded);
  const isShifted = [...newer.taken].some(([module, sum]) => (older.taken.get(module) ?? sum) !== sum);
  if (isShifted) await settle();

  async function countAll(recorded: unknown[]): Promise<void> {
    // This only says which schema the payloads are for, so it takes no time from the search.
    await tell({ type: 'counting' });
    const until = performance.now() + COUNTING;
    for (const [older, newer] of mine) {
      const schema = nameOf(newer);
      if (uncounted.has(keyOf(schema))) await tell({ type: 'counted', schema, ...(await count(older.schema, recorded, until, versions[0])) });
    }
  }

  /**
   * Finds the results that only changed because another module took a random number first. Then both versions agree as soon
   * as each module has numbers of its own, and what they agree on is something else with each seed. If a value comes a second
   * time, it is a choice between a few, or no choice at all, and what the other ones are may have changed.
   */
  async function settle(): Promise<void> {
    let doubtful = mine.flatMap(([one, two]) => (unsettled[keyOf(two)] ?? []).map((finding, index) => ({ one, two, finding, index, values: new Set<string>() })));
    if (!doubtful.length) return;
    await tell({ type: 'settling' });
    const until = performance.now() + SETTLING;
    const only = (compiled: Compiled, some: string[]) => (some.every((file) => compiled.files.includes(file)) ? { ...compiled, files: compiled.files.filter((file) => some.includes(file)) } : compiled);
    for (const seed of SEEDS) {
      if (performance.now() > until) return;
      loaded = false;
      globalThis.__absent = absent;
      resume();
      const [before, after] = [
        await load(only(job.older, doubtful.map(({ one }) => one.file)), job.avoid, new Map(), new Map(), { endless: endlessBefore, renamed: {}, seed, unfinished: older.unfinished }),
        await load(only(job.newer, doubtful.map(({ two }) => two.file)), job.avoid, new Map(), new Map(), { endless, renamed: job.renamed, seed, unfinished: newer.unfinished }),
      ];
      globalThis.__absent = standIn;
      loaded = true;
      endLoading();
      const next: typeof doubtful = [];
      for (const each of doubtful) {
        const [one, two] = [before.schemas.find((one) => keyOf(one) === keyOf(each.one)), after.schemas.find((one) => keyOf(one) === keyOf(each.two))];
        const value = one && two && (await agreeOn(each.finding, one.schema, two.schema, [before.versionOf, after.versionOf]).catch(() => undefined));
        if (value === undefined || each.values.has(value)) continue;
        each.values.add(value);
        next.push(each);
      }
      doubtful = next;
      if (!doubtful.length) return;
    }
    for (const some of Map.groupBy(doubtful, ({ two }) => two).values()) await tell({ type: 'settled', schema: nameOf(some[0]!.two), gone: some.map(({ index }) => index) });
  }
}

/** Keeps what the modules do to themselves. The permissions of this process cover files and other programs, but not everything else. */
function isolate(): void {
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const) console[method] = () => {};
  // An error that nobody caught does no harm here. What a module does about it, such as to end the process, would.
  const { emit } = process;
  const uncaught = ['uncaughtException', 'uncaughtExceptionMonitor', 'unhandledRejection'];
  Object.assign(process, {
    emit: (...input: unknown[]) => uncaught.includes(input[0] as string) || Reflect.apply(emit, process, input),
    setUncaughtExceptionCaptureCallback: () => {},
  });
  // Some packages end the process themselves if nobody listens.
  for (const name of uncaught) process.on(name, () => {});
  // The last one starts the debugger in another process, with which one can do anything there.
  for (const name of ['exit', 'abort', 'kill', '_debugProcess']) {
    Object.assign(process, {
      [name]: () => {
        throw new Error('process.' + name + '() was called');
      },
    });
  }
  // Workers talk to the process that started them. This one started for another reason.
  process.send = undefined;
  const refuse = (permission: string) => {
    throw Object.assign(new Error('There is no access to ' + permission), { code: 'ERR_ACCESS_DENIED', permission });
  };
  // For Node.js, a permission for the network exists only since version 25.
  const unplugged = () => refuse('the network');
  for (const one of [net.Socket.prototype, net.Server.prototype, dgram.Socket.prototype, dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of Object.getOwnPropertyNames(one)) if (/^(?:connect|listen|bind|send|sendto|lookup|lookupService|reverse|resolve\w*)$/.test(name)) Object.defineProperty(one, name, { value: unplugged });
  }
  // A rule that looks at a file finds something else here than elsewhere, even if it is prepared to find nothing. What it
  // writes to the console makes no difference to it.
  const { existsSync } = fs;
  const apply = (fn: Function, self: unknown, input: unknown[]) => {
    const [file] = input;
    if (file !== 1 && file !== 2) deny('node:fs');
    // This is a file that is open, such as the line to the parent. To read that would take for ever.
    if (loaded && (file as number) > 2) refuse('open files');
    return Reflect.apply(fn, self, input);
  };
  for (const files of [fs, fs.promises] as unknown as Record<string, unknown>[]) {
    for (const [name, value] of Object.entries(files)) {
      if (typeof value !== 'function' || !/^[a-z]/.test(name)) continue;
      // This one has another one in it.
      if ('native' in value) value.native = new Proxy(value.native as Function, { apply });
      files[name] = new Proxy(value, { apply });
    }
  }
  // This is the way to find out whether there is a file. It is not expected to fail, not even without the permission to know.
  fs.existsSync = (path) => {
    deny('node:fs');
    try {
      return existsSync(path);
    } catch {
      return false;
    }
  };
  // These read files without node:fs.
  Object.assign(process, { loadEnvFile: new Proxy(process.loadEnvFile as Function, { apply }) });
  const attempt = (fn: Function, self: unknown, input: unknown[]) => {
    try {
      return Reflect.apply(fn, self, input);
    } catch (error) {
      blame(error);
      throw error;
    }
  };
  const { createRequire } = module;
  Object.assign(module, {
    createRequire(from: string) {
      const require = createRequire(from);
      return new Proxy(Object.assign(require, { resolve: new Proxy(require.resolve as Function, { apply: attempt }) }) as Function, { apply: attempt });
    },
  });
  syncBuiltinESMExports();
  // This is import.meta.glob() as well, which can be given a list.
  globalThis.__standIn = (label) => standIn(String(label));
  // What one package needs from another that is not there. It may well know what to do without, but not what to do with a
  // stand-in, from which it could take something that nobody recognizes later. Once a rule asks, that is no danger any more.
  globalThis.__absent = (name) => {
    throw Object.assign(new Error("Cannot find module '" + name + "'"), { code: 'MODULE_NOT_FOUND', resource: name });
  };
  globalThis.__messages = messages;
  globalThis.__inherit = (target, module) => {
    if (standInLabel(module) !== undefined) Object.setPrototypeOf(target, module as object);
  };
  for (const name of ['fetch', 'WebSocket', 'EventSource']) {
    Object.defineProperty(globalThis, name, { value: standIn(name), configurable: true, writable: true });
  }
  // Some scripts ask whether they are the main module.
  Object.assign(globalThis, { module: { exports: {} } });
  // Decorators rely on these. The package that adds them to Reflect is a stand-in, too.
  for (const name of ['metadata', 'defineMetadata', 'getMetadata', 'getMetadataKeys', 'getOwnMetadata', 'getOwnMetadataKeys', 'hasMetadata', 'hasOwnMetadata']) {
    Object.defineProperty(Reflect, name, { value: standIn('reflect-metadata'), configurable: true, writable: true });
  }
}

interface Loading {
  endless: Endless;
  renamed: Job['renamed'];
  /** Loads the modules again, and with other random numbers. See beginVersion() in steady.ts. */
  seed?: number;
  /** Modules that did not finish loading the first time. */
  unfinished?: ReadonlySet<string>;
}

async function load({ main, libraries, versions, files }: Compiled, avoid: Job['avoid'], failed: Map<string, string>, lost: Map<string, Failure>, { endless, renamed, seed, unfinished: hopeless }: Loading): Promise<{ schemas: Named[]; foreign: Foreign[]; local: Map<string, number[]>; covered: Name[]; unfit: Map<string, string>; versionOf: (schema: Schema) => string; taken: ReadonlyMap<string, number>; unfinished: ReadonlySet<string> } & Losses> {
  const taken = beginVersion(renamed, seed);
  without(endless);
  // A module gets here before it has given a value to anything, so its schemas have to wait.
  const found = new Map<string, { place: number; entries: Entry[]; lines: Line[] }>();
  const places = new Map(files.map((file, index) => [file, index]));
  let place = 0;
  globalThis.__stillparses = (file, entries, lines) => void found.set(file, { place: places.get(file) ?? place, entries, lines });
  const unfit = new Map<string, string>();
  // A module can run more than once. See modules.ts.
  const losses = new Map<string, Loss>();
  /** Takes note of what fails first in a file, or first without a package that had decided something. */
  const lose = (one: Failure) => {
    const before = lost.get(one.file);
    if (!before || (before.by !== undefined && one.by === undefined)) lost.set(one.file, one);
  };
  // See forgiving.ts.
  globalThis.__lost = (file, error, name, code = '') => {
    const [origin, first, reason] = [origins.get(error as object), decider(), reasonOf(error)];
    const by = first === undefined ? undefined : nameIn(labelsIn(first)[0]!);
    if (origin) unfit.set(origin, reason);
    lose({ file, reason, by });
    if (name === undefined) return standIn(first ?? file);
    const label = labelFor(by ?? file, file + '#' + name);
    losses.set(file + '#' + name, { file, name, code, label });
    // With another answer it may not have failed, so it is up to those as well.
    return standIn(both(label, undecided() ?? label));
  };
  // Files that esbuild could not compile.
  globalThis.__broken = (file, reason) => {
    failed.set(file, reason);
    return standIn(file);
  };
  // Each version gets a registry of its own, as it would have in its own process.
  delete globalThis.__zod_globalRegistry;
  globalThis.__zod = {};
  const classes: [ZodType: { prototype: object }, version: string][] = [];
  for (const [name, path] of Object.entries(libraries)) {
    const library = await import(pathToFileURL(path).href);
    prepare(library);
    if (library.ZodType) classes.push([library.ZodType, versions[name]!]);
    // A language comes as the default export of a module. A CommonJS module, as which it is imported, would be that itself.
    globalThis.__zod[name] = typeof library.default === 'function' ? Object.assign((...args: unknown[]) => library.default(...args), library) : library;
  }
  const { modules } = (await import(pathToFileURL(main).href + (seed === undefined ? '' : '?' + seed))) as { modules: Record<string, () => unknown> };
  const declared = new Map(globalThis.__declared.map(([file, names]) => [file, new Set(names)]));
  const late = new Map<string, Promise<void>>();
  for (const file of files) {
    place = places.get(file)!;
    if (Object.hasOwn(avoid, file)) {
      failed.set(file, avoid[file]!);
      continue;
    }
    if (seed === undefined) void tell({ type: 'loading', file });
    const done = whileLoading(() => start(modules[file]!)).then(() => {}, (error) => void failed.set(file, reasonOf(error)));
    // A script that waits for something, say for a server, does not hold up the others.
    if (!(await settles(done, 100))) late.set(file, done);
  }
  const end = performance.now() + 5_000;
  const unfinished = new Set<string>();
  for (const [file, done] of late) {
    if (!hopeless?.has(file) && (await settles(done, end - performance.now()))) continue;
    const reason = 'it did not finish loading';
    if (found.has(file)) {
      // One that has begun may well have some of its schemas already.
      unfinished.add(file);
      lose({ file, reason });
    } else if (!failed.has(file)) failed.set(file, reason);
  }

  const schemas: Named[] = [];
  const foreign: Foreign[] = [];
  const covered: Name[] = [];
  const local = new Map<string, number[]>();
  // Which module is ready first can differ from one process to the next, but the first name of a schema is the one it gets.
  for (const [file, { entries, lines }] of [...found].sort(([, a], [, b]) => a.place - b.place)) {
    /** Whether something is a schema. Undefined if that cannot be told without a package, or because something failed. */
    const holds = (base: () => unknown) => isBegun(() => base() ?? (unfinished.has(file) ? standIn(file) : undefined));
    const some = entries.filter(([name, line, id, , , , , base, within = []]) => {
      const isPart = within.some(holds);
      if (isPart) covered.push({ file, name, line, id });
      return !isPart && !(base && holds(base) === false);
    });
    const names = Map.groupBy(some, ([name]) => name);
    const parts = new Map<string, Named | Name>();
    for (const [name, line, hash, likely, own, get, code] of some) {
      // What stands in an object has been taken along with the object. This only knows better where.
      const part = names.get(name)!.length === 1 ? parts.get(name) : undefined;
      if (part) {
        Object.assign(part, 'schema' in part ? { line, hash, code } : { line, id: hash });
        continue;
      }
      const [known, unknown] = whileLoading(() => collect({ file, name, line, hash, own, code }, likely, () => get() ?? (unfinished.has(file) ? standIn(file) : undefined)));
      schemas.push(...known);
      foreign.push(...unknown);
      for (const one of [...known, ...unknown.map(({ schema }) => schema)]) if (one.name !== name) parts.set(one.name, one);
    }
    // Only what is a schema for sure has a line here. If a package has to say so, the list is not the place to guess.
    local.set(file, lines.flatMap((one) => {
      if (typeof one === 'number') return one;
      const [line, base, within] = one;
      return (base && !holds(base)) || within.some(holds) ? [] : line;
    }));
  }
  // Two on one line can have the same name, and even the same source. What they were before can still differ.
  for (const some of Map.groupBy(schemas, (one) => keyOf({ ...one, id: one.hash })).values()) some.forEach((one, index) => (one.id = one.hash + (index ? '-' + index : '')));
  // A package can have a copy of Zod in its own code, and nobody knows the version of that.
  const versionOf = (schema: Schema) => classes.find(([{ prototype }]) => Object.prototype.isPrototypeOf.call(prototype, schema))?.[1] ?? '';
  return { schemas, foreign, local, covered, unfit, versionOf, taken: new Map(taken), unfinished: new Set([...late.keys()].filter((file) => unfinished.has(file) || failed.has(file))), losses: [...losses.values()], declared };
}

/** Whether a copied chain begins with a schema. Undefined if a package has decided about that, or if it is out of reach. */
function isBegun(base: () => unknown): boolean | undefined {
  return apart(() => {
    try {
      const value = base();
      const item = actual(value);
      if (standInLabel(value) === undefined) return isSchema(value);
      return item === value || isSchema(item) ? undefined : false;
    } catch {
      return undefined;
    }
  });
}

/** Takes a schema, or those in an object of schemas. What a package has decided about, or something that failed, counts as foreign. */
function collect(entry: Omit<Named, 'schema'>, isLikely: boolean, get: () => unknown): [known: Named[], foreign: Foreign[]] {
  const [known, foreign]: [Named[], Foreign[]] = [[], []];
  const { file, line, hash: id } = entry;
  const add = (value: unknown, name: string, depth = 0): boolean => {
    const label = standInLabel(value);
    if (label === undefined) return isSchema(value) ? !known.push({ ...entry, name, schema: value }) : true;
    const parts: string[] = [];
    explore(actual(value), name, (one, name) => (isSchema(actual(one)) ? !parts.push(name) : true));
    if (parts.length || (!depth && isLikely)) foreign.push({ schema: { file, name, line, id }, from: nameIn(labelsIn(label)[0]!), parts });
    return false;
  };
  // What stands in the middle of something is only worked out now.
  apart(() => {
    try {
      explore(made(get()), entry.name, add);
    } catch (error) {
      add(globalThis.__lost(file, error), entry.name);
    }
  });
  return [known, foreign];
}

/** Goes through a value, and through what is in there if it is an object. "visit" says whether to go on from here. */
function explore(value: unknown, name: string, visit: (value: unknown, name: string, depth: number) => boolean, depth = 0): void {
  const item = actual(value);
  if (!visit(value, name, depth) || depth === 3 || !isPlain(item)) return;
  for (const key of Object.keys(item)) {
    try {
      explore(item[key], name + '.' + key, visit, depth + 1);
    } catch {
      // A getter that only works later.
    }
  }
}

interface Mentioned {
  values: unknown[];
  /** What else there is, as it is written. This is not tried. */
  rest: string[];
}

const NOTHING: Mentioned = { values: [], rest: [] };

/** How many items of a list to try. */
const ITEMS = 50;

/** Values worth trying because the code in a schema mentions them, or uses something that does. */
function constantsOf({ code }: Named): Mentioned {
  try {
    return aside(() => {
      const all = (code?.() ?? []).map(literals);
      const source = '(' + all.map((items) => items.slice(0, ITEMS).join(', ')).join(', ') + ')';
      const found = constants(source);
      return { values: toTry(found), rest: [...all.flatMap((items) => items.slice(ITEMS)), ...(found.cut ? [source] : [])] };
    });
  } catch {
    return NOTHING;
  }
}

function literals(value: unknown): string[] {
  if (standInLabel(value) !== undefined) return [];
  if (typeof value === 'function') return [Function.prototype.toString.call(value)];
  const items = Array.isArray(value) || value instanceof Set ? [...value] : value instanceof Map ? [...value.keys()] : isPlain(value) ? Object.entries(value).flat() : [value];
  return items.filter((item) => /^(?:string|number|bigint)$/.test(typeof item) || item instanceof RegExp).map((item) => show(item));
}

function reasonOf(error: unknown): string {
  const { code, resource, permission, issues } = (error ?? {}) as { code?: string; resource?: string; permission?: string; issues?: Issue[] };
  const access = { FileSystemRead: 'to read ', FileSystemWrite: 'to write ' }[permission ?? ''] ?? '';
  if (code === 'ERR_ACCESS_DENIED' || (code === 'MODULE_NOT_FOUND' && resource)) return 'it needs ' + (resource ? access + resource.replace(/^\\\\\?\\/, '') : permission);
  if (Array.isArray(issues) && issues[0]) return (issues[0].path.length ? showPath(issues[0].path) + ': ' : '') + issues[0].message;
  // An error can name the code that it comes from. The calls in there are from questions.ts.
  return explained(String((error as Error)?.message ?? error).split('\n')[0]!).replace(/(')?\b__(?:all|count|items|look|lookIn|own|ownKeys|part|wait|waitEach|waitOwner)(?:\(\.\.\.\)\1| is not a function or its return value(?= is not iterable))/g, 'it').slice(0, 200);
}

function settles(promise: Promise<void>, time: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, time, false);
    void promise.then(() => (clearTimeout(timer), resolve(true)));
  });
}

function prepare({ ZodType }: Record<string, any>): void {
  if (!ZodType) return;
  // Several OpenAPI packages add this method to every schema. It only carries documentation.
  if (!('openapi' in ZodType.prototype)) {
    ZodType.prototype.openapi = function (this: unknown) {
      return this;
    };
  }
  // This is how z.record() of Zod 3 tells a schema for the values from options. Zod 4 asks for a property. In Zod 3.25, "zod"
  // and "zod/v3" have the same class, which is prepared already the second time. Every function inherits such a property.
  if ('_parseSync' in ZodType.prototype && !Object.hasOwn(ZodType, Symbol.hasInstance)) {
    Object.defineProperty(ZodType, Symbol.hasInstance, {
      value(this: Function, value: unknown) {
        return (this === ZodType && typeof value === 'function' && standInLabel(value) !== undefined) || Function.prototype[Symbol.hasInstance].call(this, value);
      },
    });
  }
}
