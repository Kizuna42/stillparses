/**
 * Runs in a process of its own, without the environment of the parent: it loads the modules of both versions and compares
 * their schemas. See run.ts for the other side.
 */
import { install, restart } from './steady.ts';

install();

import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import module, { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import type { Comparison } from './compare.ts';
import { compare } from './compare.ts';
import { constants } from './constants.ts';
import { apart, decider, made } from './decisions.ts';
import type { Entry } from './instrument.ts';
import { isSchema, zodOf, type Issue, type Schema } from './model.ts';
import { start } from './modules.ts';
import { isAsked, keyOf, pair, type Name, type Named } from './pair.ts';
import { remade, show, showPath } from './show.ts';
import { actual, aside, blame, deny, explained, messages, origins, standIn, standInLabel } from './stand-in.ts';
import { isPlain } from './walk.ts';

export interface Compiled {
  /** See Bundle in bundle.ts. */
  main: string;
  libraries: Record<string, string>;
  /** The source files to load. */
  files: string[];
}

export interface Job {
  older: Compiled;
  newer: Compiled;
  /** Old names of files that have been renamed. */
  renamed: Record<string, string>;
  /** Constants from the lines that changed, by file. */
  constants: Record<string, unknown[]>;
  /** The files whose schemas matter. Others may be loaded because these import them. */
  files?: string[];
  /** Only these schemas, as keyOf() writes them, and the payloads to begin with. */
  wanted?: Record<string, string[]>;
  /** Only schemas with one of these in their name or path. */
  only: string[];
  /** Files that an earlier process did not survive, and what happened. */
  avoid: Record<string, string>;
  /** Modules of packages that failed before, although the packages were to be left out since then. */
  hopeless: string[];
  /** Schemas that are done, or that took too long in an earlier attempt. */
  skip: string[];
  /** Which part of the work is for this process, for example the first of four. */
  share: [index: number, count: number];
  recorded?: string[];
  most: number;
  /** The versions of Zod in use. */
  zod: [older: string, newer: string];
}

export type Message =
  | { type: 'loading'; file: string }
  | { type: 'loaded'; schemas: Name[]; failed: Failure[]; lost: Failure[]; gone: Name[]; added: Name[]; foreign: Foreign[]; local: string[]; unfit: Failure[] }
  | { type: 'start'; schema: Name }
  | ({ type: 'result' } & Result)
  | { type: 'stuck'; schema: Name; reason: string }
  | { type: 'done' };

declare global {
  // What a compiled module looks for. See instrument.ts and bundle.ts.
  var __stillparses: ((file: string, entries: Entry[], local: number[]) => void) | undefined;
  var __standIn: typeof standIn;
  var __absent: (name: string) => unknown;
  var __messages: typeof messages;
  var __inherit: (target: object, module: unknown) => void;
  var __zod: Record<string, Record<string, any>>;
  var __zod_globalRegistry: unknown;
  var __lost: (file: string, error: unknown) => unknown;
  var __broken: (file: string, reason: string) => unknown;
}

export interface Failure {
  file: string;
  reason: string;
  /** Only the old version has this trouble. */
  older?: boolean;
  /** What such a file is called now, if it has been renamed. */
  now?: string;
}

export interface Result {
  schema: Name;
  comparison: Comparison;
  /** It runs on another version of Zod now. */
  upgraded: boolean;
  /** Its source is the same. */
  untouched: boolean;
}

/** Something that looks like a schema, but comes from a package that was not loaded, or from code that failed. */
export interface Foreign {
  schema: Name;
  /** The name of the package, or the path of the file. */
  from: string;
  /** Only one version of it does, so the change itself is what cannot be checked. */
  onesided?: boolean;
}

/** Milliseconds for the schemas of one process. Only a very large change needs more, and then each schema that is left gets a second. */
const TOTAL = 60_000;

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
  const [failedBefore, failed, lost] = [new Map<string, string>(), new Map<string, string>(), new Map<string, string>()];
  const older = await load(job.older, job.avoid, failedBefore, lost);
  const newer = await load(job.newer, job.avoid, failed, lost);
  globalThis.__absent = standIn;
  loaded = true;
  const unfit = [...[...older.unfit].map(([file, reason]) => ({ file, reason, older: true })), ...[...newer.unfit].map(([file, reason]) => ({ file, reason }))].filter(({ file }) => !job.hopeless.includes(file));
  const { pairs, gone, added } = pair(older.schemas, newer.schemas, job.renamed);

  const files = job.files && new Set(job.files);
  const wanted = job.wanted && new Map(Object.entries(job.wanted));
  const asked = (file: string, name?: string) => (!files || files.has(file)) && isAsked(job.only, file, name);
  const nameOf = ({ file, name, line, id }: Name): Name => ({ file, name, line, id });
  const some = pairs.filter(([, one]) => asked(one.file, one.name) && (!wanted || wanted.has(keyOf(one))));

  // What is a schema in one version may be out of reach in the other one. Then it is neither gone nor new.
  const before = (file: string) => job.renamed[file] ?? file;
  const names = new Map(Object.entries(job.renamed).map(([now, before]) => [before, now]));
  const [away, unknown] = [new Set(gone.map(({ file, name }) => file + '#' + name)), new Map(older.foreign.map(({ schema: { file, name }, from }) => [file + '#' + name, from]))];
  const foreign = newer.foreign.map((one) => ({ ...one, onesided: away.has(before(one.schema.file) + '#' + one.schema.name) }));
  const found = new Set(foreign.map(({ schema: { file, name } }) => before(file) + '#' + name));
  const fresh = added.filter((one) => {
    const from = unknown.get(before(one.file) + '#' + one.name);
    if (from !== undefined) foreign.push({ schema: nameOf(one), from, onesided: true });
    return from === undefined;
  });
  const failures = new Set([...failed.keys()].map(before));
  await tell({
    type: 'loaded',
    schemas: some.map(([, one]) => nameOf(one)),
    failed: [...[...failed].map(([file, reason]) => ({ file, reason })), ...[...failedBefore].filter(([file]) => !failed.has(file)).map(([file, reason]) => ({ file, reason, older: true, now: names.get(file) }))],
    lost: [...lost].map(([file, reason]) => ({ file, reason })),
    gone: gone.filter(({ file, name }) => isAsked(job.only, file, name) && !failures.has(file) && !found.has(file + '#' + name)).map(nameOf),
    added: fresh.filter(({ file, name }) => asked(file, name)).map(nameOf),
    foreign: foreign.filter(({ schema: { file, name } }) => asked(file, name) && !failed.has(file)),
    local: [...newer.local].flatMap(([file, lines]) => (asked(file) ? lines.map((line) => file + ':' + line) : [])),
    unfit,
  });
  // All of this is done again without them.
  if (unfit.length) return;

  const recorded = job.recorded?.map((line) => JSON.parse(line) as unknown);
  const sources = new Map([...older.schemas, ...newer.schemas].map((one) => [one.schema, one]));
  const known = new Map<Named, unknown[]>();
  const mentions = (schema: Schema) => {
    const one = sources.get(schema);
    return one ? known.get(one) ?? known.set(one, constantsOf(one)).get(one)! : [];
  };
  const [index, count] = job.share;
  const end = performance.now() + TOTAL;
  for (const [older, newer] of some.filter((_, at) => at % count === index)) {
    const schema = nameOf(newer);
    if (job.skip.includes(keyOf(schema))) continue;
    await tell({ type: 'start', schema });
    try {
      const comparison = await compare(older.schema, newer.schema, { recorded, first: wanted?.get(keyOf(schema))?.flatMap(remade), constants: job.constants[schema.file], mentions, most: job.most, time: Math.min(8_000, Math.max(1_000, (end - performance.now()) / 4)), zod: job.zod });
      const upgraded = zodOf(older.schema, job.zod[0]) !== zodOf(newer.schema, job.zod[1]);
      await tell({ type: 'result', schema, comparison, upgraded, untouched: older.hash === newer.hash });
    } catch (error) {
      await tell({ type: 'stuck', schema, reason: reasonOf(error) });
    }
  }
}

/** Keeps what the modules do to themselves. The permissions of this process cover files and other programs, but not everything else. */
function isolate(): void {
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const) console[method] = () => {};
  process.on('unhandledRejection', () => {});
  process.on('uncaughtException', () => {});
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

async function load({ main, libraries, files }: Compiled, avoid: Job['avoid'], failed: Map<string, string>, lost: Map<string, string>): Promise<{ schemas: Named[]; foreign: Foreign[]; local: Map<string, number[]>; unfit: Map<string, string> }> {
  // A module gets here before it has given a value to anything, so its schemas have to wait.
  const found = new Map<string, { place: number; entries: Entry[]; lines: number[] }>();
  const places = new Map(files.map((file, index) => [file, index]));
  let place = 0;
  globalThis.__stillparses = (file, entries, lines) => void found.set(file, { place: places.get(file) ?? place, entries, lines });
  const unfit = new Map<string, string>();
  // See forgiving.ts.
  globalThis.__lost = (file, error) => {
    const origin = origins.get(error as object);
    if (origin) unfit.set(origin, reasonOf(error));
    // After another answer it may well not have failed.
    const label = decider();
    if (label === undefined && !lost.has(file)) lost.set(file, reasonOf(error));
    return standIn(label ?? file);
  };
  // Files that esbuild could not compile.
  globalThis.__broken = (file, reason) => {
    failed.set(file, reason);
    return standIn(file);
  };
  // Each version gets a registry of its own, as it would have in its own process.
  delete globalThis.__zod_globalRegistry;
  globalThis.__zod = {};
  for (const [name, path] of Object.entries(libraries)) {
    const library = await import(pathToFileURL(path).href);
    prepare(library);
    // A language comes as the default export of a module. A CommonJS module, as which it is imported, would be that itself.
    globalThis.__zod[name] = typeof library.default === 'function' ? Object.assign((...args: unknown[]) => library.default(...args), library) : library;
  }
  const { modules } = (await import(pathToFileURL(main).href)) as { modules: Record<string, () => unknown> };
  const late = new Map<string, Promise<void>>();
  for (const file of files) {
    place = places.get(file)!;
    if (Object.hasOwn(avoid, file)) {
      failed.set(file, avoid[file]!);
      continue;
    }
    void tell({ type: 'loading', file });
    restart();
    const done = start(modules[file]!).then(() => {}, (error) => void failed.set(file, reasonOf(error)));
    // A script that waits for something, say for a server, does not hold up the others.
    if (!(await settles(done, 100))) late.set(file, done);
  }
  const end = performance.now() + 5_000;
  const unfinished = new Set<string>();
  for (const [file, done] of late) {
    if (await settles(done, end - performance.now())) continue;
    // One that has begun may well have some of its schemas already.
    if (found.has(file)) unfinished.add(file);
    const troubles = found.has(file) ? lost : failed;
    if (!troubles.has(file)) troubles.set(file, 'it did not finish loading');
  }

  const schemas: Named[] = [];
  const foreign: Foreign[] = [];
  const local = new Map<string, number[]>();
  // Which module is ready first can differ from one process to the next, but the first name of a schema is the one it gets.
  for (const [file, { entries, lines }] of [...found].sort(([, a], [, b]) => a.place - b.place)) {
    const names = Map.groupBy(entries, ([name]) => name);
    const parts = new Map<string, Named>();
    for (const [name, line, hash, likely, get, code] of entries) {
      // What stands in an object has been taken along with the object. This only knows better where.
      const part = names.get(name)!.length === 1 ? parts.get(name) : undefined;
      if (part) {
        Object.assign(part, { line, hash, code });
        continue;
      }
      const before = schemas.length;
      const from = collect({ file, name, line, hash, code }, () => get() ?? (unfinished.has(file) ? standIn(file) : undefined), schemas);
      // Of one that a package has decided about, the parts may still be known where they stand.
      for (const one of schemas.slice(before)) if (one.name !== name && one.from === undefined) parts.set(one.name, one);
      if (from !== undefined && likely && schemas.length === before) foreign.push({ schema: { file, name, line, id: hash }, from });
    }
    local.set(file, lines);
  }
  // Two on one line can have the same name, and even the same source. What they were before can still differ.
  for (const some of Map.groupBy(schemas, (one) => keyOf({ ...one, id: one.hash })).values()) some.forEach((one, index) => (one.id = one.hash + (index ? '-' + index : '')));
  const known = schemas.filter(({ from }) => from === undefined);
  const [names, listed] = [new Set(known.map(({ file, name }) => file + '#' + name)), new Set<Schema>()];
  for (const { file, name, line, id, schema, from, isPart } of schemas) {
    if (from === undefined || listed.has(schema) || (isPart && names.has(file + '#' + name))) continue;
    listed.add(schema);
    foreign.push({ schema: { file, name, line, id }, from });
  }
  return { schemas: known, foreign, local, unfit };
}

/** Takes a schema, or those in an object of schemas. If it is a stand-in instead, this returns for what. */
function collect(entry: Omit<Named, 'schema'>, get: () => unknown, schemas: Named[]): string | undefined {
  const add = (value: unknown, name: string, depth: number, from = standInLabel(value)) => {
    const item = actual(value);
    if (isSchema(item)) schemas.push({ ...entry, name, schema: item, from, isPart: depth > 0 });
    else if (depth < 3 && isPlain(item)) {
      for (const key of Object.keys(item)) {
        try {
          add(item[key], name + '.' + key, depth + 1, from);
        } catch {
          // A getter that only works later.
        }
      }
    }
  };
  let value: unknown;
  // What stands in the middle of something is only worked out now.
  apart(() => {
    try {
      add((value = made(get())), entry.name, 0);
    } catch (error) {
      value = globalThis.__lost(entry.file, error);
    }
  });
  return standInLabel(value);
}

/** Values worth trying because the code in a schema mentions them, or uses something that does. */
function constantsOf({ code }: Named): unknown[] {
  try {
    return aside(() => constants('(' + (code?.() ?? []).map(literal).join(', ') + ')'));
  } catch {
    return [];
  }
}

function literal(value: unknown): string {
  if (standInLabel(value) !== undefined) return '';
  if (typeof value === 'function') return Function.prototype.toString.call(value);
  const items = Array.isArray(value) || value instanceof Set ? [...value] : value instanceof Map ? [...value.keys()] : isPlain(value) ? Object.entries(value).flat() : [value];
  return items.filter((item) => /^(?:string|number|bigint)$/.test(typeof item) || item instanceof RegExp).slice(0, 50).map((item) => show(item)).join(', ');
}

function reasonOf(error: unknown): string {
  const { code, resource, permission, issues } = (error ?? {}) as { code?: string; resource?: string; permission?: string; issues?: Issue[] };
  const access = { FileSystemRead: 'to read ', FileSystemWrite: 'to write ' }[permission ?? ''] ?? '';
  if (code === 'ERR_ACCESS_DENIED' || (code === 'MODULE_NOT_FOUND' && resource)) return 'it needs ' + (resource ? access + resource.replace(/^\\\\\?\\/, '') : permission);
  if (Array.isArray(issues) && issues[0]) return (issues[0].path.length ? showPath(issues[0].path) + ': ' : '') + issues[0].message;
  // An error can name the code that it comes from. The calls in there are from questions.ts.
  return explained(String((error as Error)?.message ?? error).split('\n')[0]!).replace(/(')?\b__(?:look|lookIn|part)\(\.\.\.\)\1/g, 'it').slice(0, 200);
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
  // This is how z.record() of Zod 3 tells a schema for the values from options. Zod 4 asks for a property.
  if ('_parseSync' in ZodType.prototype) {
    Object.defineProperty(ZodType, Symbol.hasInstance, {
      value(this: Function, value: unknown) {
        return (this === ZodType && typeof value === 'function' && standInLabel(value) !== undefined) || Function.prototype[Symbol.hasInstance].call(this, value);
      },
    });
  }
}
