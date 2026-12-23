const LABEL = Symbol.for('stillparses.stand-in');

/** Labels of the stand-ins that have been used since the set was last cleared. */
export const touched = new Set<string>();

let count = 0;

/** Goes up whenever a stand-in is used. */
export function uses(): number {
  return count;
}

/** How often stand-ins can be used, and awaited, by one piece of code. Only a loop that waits for a real answer needs more. */
const PATIENCE = { used: 1_000_000, awaited: 10_000 };

let since = 0;
let awaited = 0;

/** Says that another piece of code begins. */
export function breathe(): void {
  since = count;
  awaited = 0;
}

function touch(label: string): void {
  touched.add(label);
  if (++count - since > PATIENCE.used) throw new Error('it does not come to an end');
}

/** What a stand-in turns into where a text is needed. */
const TEXT = 'stand-in:';
const IN_TEXT = /stand-in:([^\s"'`|,]+)/;

/** What Zod 4 asks of a schema. In the place of one, a stand-in accepts everything, so that the rest can be checked. */
const ANY = { def: { type: 'any' }, traits: new Set(['$ZodType', '$ZodAny']), optin: 'optional', optout: 'optional', run: (payload: unknown) => payload, parse: (payload: unknown) => payload };

/**
 * Takes the place of a package that is not loaded. It can be called, constructed and read without end, and does
 * nothing. Most packages a schema module imports have no influence on its schemas; `touched` and `standInLabel`
 * reveal the ones that do.
 */
export function standIn(label: string): unknown {
  const text = TEXT + label;
  const answer = (key: PropertyKey): unknown => {
    if (key === LABEL) return label;
    // These mark things that a stand-in is not. Whoever awaits it goes on at once, until it looks like an endless loop.
    if (key === 'then' && ++awaited > PATIENCE.awaited) return () => {};
    if (key === 'then' || key === '__esModule' || key === '_def') return undefined;
    if (key === '_zod') return ANY;
    touch(label);
    if (key === Symbol.toPrimitive || key === 'toString' || key === 'toJSON' || key === 'valueOf') return () => text;
    if (key === Symbol.iterator) return function* () {};
    if (key === 'length' || key === 'size') return 0;
    return self;
  };
  const use = () => {
    touch(label);
    return self;
  };
  const target = function () {};
  // esbuild reads named imports of a CommonJS module through its prototype, so the prototype has to answer too.
  const prototype = new Proxy({}, { get: (_, key) => answer(key), has: () => true });
  const self: any = new Proxy(target, {
    get: (fn, key) => (key === 'prototype' ? fn.prototype : answer(key)),
    getPrototypeOf: () => prototype,
    // Whoever copies it or lists what is in it ends up with a stand-in too.
    ownKeys: () => ['prototype', text],
    getOwnPropertyDescriptor: (fn, key) => (key === text ? { value: self, enumerable: true, configurable: true, writable: true } : key === 'prototype' ? Object.getOwnPropertyDescriptor(fn, key) : undefined),
    apply: use,
    construct: use,
    set: () => true,
    defineProperty: () => true,
    deleteProperty: () => true,
  });
  return self;
}

/** Says what the stand-ins in a message are. */
export function explained(message: string): string {
  return message.replace(new RegExp(IN_TEXT, 'g'), '(something from $1)');
}

/** The package a stand-in replaces, also if it ended up in a text or in a regular expression. Undefined for every other value. */
export function standInLabel(value: unknown): string | undefined {
  if (typeof value === 'string') return IN_TEXT.exec(value)?.[1];
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined;
  if (value instanceof RegExp) return IN_TEXT.exec(value.source)?.[1];
  try {
    const label = (value as Record<PropertyKey, unknown>)[LABEL];
    return typeof label === 'string' ? label : undefined;
  } catch {
    return undefined;
  }
}
