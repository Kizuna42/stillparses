/**
 * Makes the clock and the random number generators repeat themselves, so that a default such as randomUUID() gives both
 * versions the same value. It has to run before any schema is loaded.
 */
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { breathe } from './stand-in.ts';

/** When the clock stands still: early today. A rule such as "not in the past" then says the same as it does outside. */
export const TODAY = Math.floor(Date.now() / 86_400_000) * 86_400_000;
/** The same for every seed. It stands still, so both versions see the same time, however often they ask for it. */
const NOW = TODAY + 1;
let state = 1;
let asked = false;

/** Starts the sequence again. Another seed gives other random numbers, which shows what depends on them. */
export function restart(seed = 1): void {
  state = seed;
  asked = false;
  breathe();
}

/** Whether anything has asked for a random number since then. */
export function isByChance(): boolean {
  return asked;
}

function random(): number {
  asked = true;
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state / 2 ** 32;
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
  return NOW;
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
