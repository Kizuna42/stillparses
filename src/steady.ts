/**
 * Makes the clock and the random number generators repeat themselves, so that a default such as randomUUID() gives both
 * versions the same value. It has to run before any schema is loaded.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { breathe } from './stand-in.ts';

/** When the clock stands still: early today. A rule such as "not in the past" then says the same as it does outside. */
export const TODAY = Math.floor(Date.now() / 86_400_000) * 86_400_000;

/** What the clock says, and where the sequence of random numbers is. */
interface Moment {
  /** The same for every seed. It stands still, so both versions see the same time, however often they ask for it. */
  time: number;
  state: number;
}

/** Where a module is while it loads. */
interface Place {
  moment: Moment;
  version: Version;
  /** The path of the module, or what it was called before. Undefined outside of all modules. */
  module?: string;
}

/** What is known of the random numbers that the modules of one version take while they load. */
interface Version {
  /** Old names of files that have been renamed. */
  renamed: Record<string, string>;
  /** See beginVersion(). */
  seed: number | undefined;
  /** The sequence of each module, if they have their own. */
  moments: Map<string, Moment>;
  /** A sum of the numbers that each module has taken. */
  taken: Map<string, number>;
}

/**
 * Modules load a while before the first payload comes, and with other random numbers. So a value that is taken once is not
 * the same as one that is taken each time. Nobody adds this very number of milliseconds to the time.
 */
const LOADING: Moment = { time: TODAY + 1, state: 1_732_050_807 };
const now: Moment = { time: LOADING.time + 61_803, state: 1 };

/** The moment for a module that loads. What it does after it has waited still belongs there, whatever runs in the meantime. */
const loading = new AsyncLocalStorage<Place>();
let version: Version = { renamed: {}, seed: undefined, moments: new Map(), taken: new Map() };
let asked = false;

/**
 * Says that the modules of another version come next. They share a sequence with those that import them. So a constant can
 * move from one file to another and stays the same, but one more module that takes a number changes those that come after it.
 * With a seed each module has a sequence of its own, and then it is the other way round. Returns what they take, by module.
 */
export function beginVersion(renamed: Record<string, string>, seed?: number): ReadonlyMap<string, number> {
  version = { renamed, seed, moments: new Map(), taken: new Map() };
  return version.taken;
}

/** Does something that belongs to the loading of modules, with a sequence of its own. */
export function whileLoading<T>(run: () => T): T {
  breathe();
  return loading.run({ moment: { ...LOADING, state: startOf('', version.seed) }, version }, run);
}

/** Runs a module. */
export function within<T>(path: string, run: () => T): T {
  const place = loading.getStore();
  if (!place) return run();
  const { renamed, seed, moments } = place.version;
  const module = Object.hasOwn(renamed, path) ? renamed[path]! : path;
  let { moment } = place;
  if (seed !== undefined) {
    // One that runs again goes on with its sequence.
    moment = moments.get(module) ?? { ...LOADING, state: startOf(module, seed) };
    moments.set(module, moment);
  }
  return loading.run({ ...place, moment, module }, run);
}

/** Where a sequence begins. */
function startOf(module: string, seed: number | undefined): number {
  if (seed === undefined) return LOADING.state;
  let state = Math.imul(seed, 2_164_173_191) ^ LOADING.state;
  for (let i = 0; i < module.length; i++) state = Math.imul(state ^ module.charCodeAt(i), 16_777_619);
  return (state ^ (state >>> 15)) >>> 0;
}

/** Starts the sequence again. Another seed gives other random numbers, which shows what depends on them. */
export function restart(seed = 1): void {
  now.state = seed;
  asked = false;
  breathe();
}

/** Whether anything has asked for a random number since then. */
export function isByChance(): boolean {
  return asked;
}

function random(): number {
  asked = true;
  const place = loading.getStore();
  const moment = place?.moment ?? now;
  moment.state = (Math.imul(moment.state, 1664525) + 1013904223) >>> 0;
  if (place?.module !== undefined) {
    const { taken } = place.version;
    taken.set(place.module, Math.imul((taken.get(place.module) ?? 0) ^ moment.state, 16_777_619));
  }
  return moment.state / 2 ** 32;
}

function fill<T extends ArrayBufferView>(view: T): T {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  for (let i = 0; i < bytes.length; i++) bytes[i] = random() * 256;
  return view;
}

function uuid(): crypto.UUID {
  const hex = Buffer.from(fill(new Uint8Array(16))).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), '4' + hex.slice(13, 16), 'a' + hex.slice(17, 20), hex.slice(20)].join('-') as crypto.UUID;
}

function time(): number {
  return (loading.getStore()?.moment ?? now).time;
}

export function install(): void {
  const Real = Date;
  globalThis.Date = new Proxy(Real, {
    // The class that was called may be one that extends Date, and it has methods of its own.
    construct: (target, args, called) => Reflect.construct(target, args.length ? args : [time()], called),
    apply: () => new Real(time()).toString(),
    get: (target, key) => (key === 'now' ? time : Reflect.get(target, key)),
  });
  Math.random = random;
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: uuid });
  Object.defineProperty(globalThis.crypto, 'getRandomValues', { value: fill });
  Object.assign(crypto, {
    randomUUID: uuid,
    randomBytes: (size: number) => Buffer.from(fill(new Uint8Array(size))),
    randomInt: (from: number, to?: number) => (to === undefined ? Math.floor(random() * from) : from + Math.floor(random() * (to - from))),
  });
  syncBuiltinESMExports();
}
