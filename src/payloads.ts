import { hash } from 'node:crypto';
import { ask, clock, LONG, longest, miss, misses } from './ask.ts';
import { constantsIn, toTry } from './constants.ts';
import { remembered } from './doubt.ts';
import { fileValues } from './files.ts';
import { declares, glance, look } from './look.ts';
import type { Issue, Model, Schema } from './model.ts';
import { asTexts } from './numbers.ts';
import { rowOf, type Row } from './rows.ts';
import { equal, fingerprint } from './same.ts';
import { EACH, isJson, made, show } from './show.ts';
import { touched } from './stand-in.ts';
import { HUGE, LONGEST, plainText, REALISTIC, resized } from './strings.ts';
import { takeTurns } from './turns.ts';
import { accepts, along, at, complaints, facing, hasToWait, ignores, inside, isPlain, keeps, learn, like, opposite, prune, set, STRANGER, unanswered, unwrap } from './walk.ts';

/** Tried in every position, whatever the schema asks for. In an object, undefined means that the key is left out. */
const WRONG: unknown[] = [undefined, null, true, 0, '', 'a', '1', [], {}];

/** For schemas that want an instance of some class. */
const instances = once((): unknown[] => [
  made('Buffer.from("a")', () => Buffer.from('a')),
  made('new ArrayBuffer(1)', () => new ArrayBuffer(1)),
  ...fileValues([], []).slice(0, 1),
  made('new URL("https://example.com")', () => new URL('https://example.com')),
  made('new Error("a")', () => new Error('a')),
  made('() => {}', () => () => {}),
  made('new FormData()', () => new FormData()),
  made('new Headers()', () => new Headers()),
  made('new Request("https://example.com")', () => new Request('https://example.com')),
  made('new Response("a")', () => new Response('a')),
  made('new ReadableStream()', () => new ReadableStream()),
  made('new AbortController().signal', () => new AbortController().signal),
  new Date('2025-01-02T03:04:05Z'), new Map(), new Set(), 1n,
]);

/** The counterpart of a field that is gone from an object that keeps the keys it does not declare: everything stays as it is. */
const AS_IS: Model = {
  schema: { safeParse: (data) => ({ success: true, data }), safeParseAsync: async (data) => ({ success: true, data }) },
  functions: [], rules: 'as it is', code: false, doubts: [], guesses: [], kind: 'anything',
};

/** Pairs of fields are only tried while there are fewer than this. */
const MOST_PAIRS = 2_000;

/** How many values one search asks about at once if the answers do not come at once, and how often it does so. */
const [MOST_UNSURE, MOST_ROUNDS] = [200, 10];

/** How many values from the code of a rule each field gets in these pairs. */
const MOST_CONSTANTS = 12;

/** How many keys of a list a record gets, and how many if it is not accepted without the others. */
const [FEW_KEYS, ALL_KEYS] = [50, 1_000];

/** Characters in an ordinary record. It is in every payload for what is around it, and records in records multiply. */
const LARGEST_RECORD = 200_000;

/** The share of the time that the search for ordinary values may take, which comes before everything else. */
const PREPARATION = 3 / 8;

/** Milliseconds for a schema that is defined the same way, code included. The code may use something that changed. */
export const SAME_CODE = 1_000;

/** A part of a schema and its counterpart in the other version, once they have been tried on their own. */
interface Part {
  /** Values that show a difference, the simplest one for each. */
  telling: Map<string, { value: unknown; text: string }>;
  /** How many payloads the old version accepted. */
  accepted: number;
  /** It has code that does not answer at once, so it can only be tried as part of the whole. */
  waits: boolean;
  /** There was more to try, or a version took too long. */
  stopped: boolean;
  /** See Payloads. */
  hollow: boolean;
  /** Packages it used that were not loaded. */
  touched: string[];
  /** Limits that were too large to try. */
  beyond: Set<number>;
  /** For a part that contains itself: how far out the outermost unfinished part is that this one leans on. */
  level: number;
  /** Parts that lean on this one, and that have to be tried again when it is finished. */
  leaning: string[];
  /** When half of the time is over. */
  half: number;
  until: number;
  most: number;
}

/** Schemas have many parts in common, such as an address, and each one has to be tried only once. */
const parts = new Map<string, Part>();

/** Schemas for which there is an object in old data that both versions accept, as the prints of the two, with every rule around it. */
const met = new Set<string>();

/** An ordinary value for each part. */
const ordinaries = new Map<string, Ordinary>();

/** "late" means that there may be a better one, for which a version took too long. */
type Ordinary = { small?: unknown; full?: unknown; late?: true };

interface Place {
  /** The models around this one, to notice when a schema contains itself. */
  around: Model[];
  /** Constants from the refinements of this schema and the ones around it. */
  constants: unknown[];
  /** The same from the definitions around this one, for when there is a refinement inside. */
  mentioned: unknown[];
  /** Whether a refinement may look at several fields at once. */
  refined: boolean;
  /** Whether a function further out gets to see this value, so that it cannot be tried on its own. */
  watched: boolean;
  /** Whether this is only about finding a value that both versions accept. */
  searching: boolean;
  /** Whether the schema at hand is from the new version, and its counterpart from the old one. */
  flipped: boolean;
  /** Whether this is about what a function made of the payload, and not about the payload. */
  made: boolean;
  /** What comes after everything else, so that nothing is lost for it if the time runs out. */
  later: Generator<unknown>[];
  /** What is around this value: an ordinary value for each schema, and the keys on the way. */
  trail: unknown[];
  /** Huge texts and lists that were tried, along with their trails. The other version often has the same numbers and values. Without this, none are made. */
  tried: Set<string> | undefined;
  /** The outermost schema with a function that sees this value, and an ordinary value for it. */
  judge?: { model: Model; value: unknown };
  /** The outermost schema with a function in both versions, what is in this place of an ordinary value for it, and how to put something else here. */
  spot?: Spot | undefined;
}

interface Spot {
  models: Model[];
  value: unknown;
  make: (value: unknown) => unknown[];
}

/** Values about which a schema has to be asked that does not answer at once. */
interface Question {
  models: Model[];
  values: unknown[];
  /** Whether a value has to be accepted by all of the models, or by one of them. */
  by: 'all' | 'one';
  /** After this many of such values, the others do not matter. */
  enough: number;
  until: number;
}

interface Field {
  key: string;
  model: Model;
  other: Model | undefined;
  /** Some values that the schema accepts, to combine with those of other fields. */
  few: unknown[];
}

export interface Hints {
  /** Constants from outside the schemas, such as those on the lines that changed. */
  constants?: unknown[];
  /** There are more of these, too many to try. */
  cut?: boolean;
  /** Constants that belong to one schema, because its definition uses them. */
  mentions?: (schema: Schema) => unknown[];
  /** What else its definition uses, as it is written, if that is too much to try. */
  untried?: (schema: Schema) => string[];
}

export interface Limits {
  most?: number;
  /** In milliseconds. */
  time?: number;
}

/**
 * Writes payloads for a schema: ordinary ones first, then the same payloads with one thing changed at a time.
 *
 * Every field and every item is first tried on its own, with thousands of values. Only those that make a difference
 * there are tried in the schema around it. Where a function such as a refinement looks at the whole, all of them are.
 *
 * "other" is always the same position in the other version. An ordinary value is one that both versions accept, if there
 * is one, so that a difference in one field does not hide a difference in the next.
 */
export class Payloads {
  /** Payloads tried on parts, not counting what all() returns. */
  tried = 0;
  /** Of these, how many the old version of the whole schema accepted. */
  accepted = 0;
  /** There was more to try than the limits on number and time allow. */
  stopped = false;
  /** No value was found for a part of the schema, although it is not the same in both versions. Nobody knows what else differs there. */
  hollow = false;
  /** Limits in the schemas that were too large to try. */
  readonly beyond = new Set<number>();
  readonly #constants: unknown[];
  readonly #mentions: (schema: Schema) => unknown[];
  readonly #most: number;
  readonly #until: number;
  readonly #ready: number;
  readonly #used = new Map<Model, unknown[]>();
  readonly #same = new Map<Model, Map<Model, boolean>>();
  readonly #busy: Part[] = [];
  /** Ordinary values that are only good enough for this schema, because the search for them was cut short. */
  readonly #makeshift = new Map<string, Ordinary>();
  readonly #rows = new Map<Model, { other: Model | undefined; length: number; row: Row }[]>();
  #cuts = 0;
  /** Characters that are left for what is large and only made because some code mentions a number. */
  #room = ROOM;
  /** What all() has to find out before it goes on. */
  #questions: Question[] = [];
  /** Whether the answers have come in time so far. */
  #isPatient = true;

  constructor({ constants = [], mentions = () => [], most = 20_000, time = Infinity }: Limits & Hints = {}) {
    this.#constants = constants;
    this.#mentions = mentions;
    this.#most = most;
    this.#until = clock() + time;
    this.#ready = clock() + time * PREPARATION;
  }

  /** The payloads that are worth trying on the whole schema. */
  async *all(older: Model, newer: Model): AsyncGenerator<unknown> {
    for (const size of ['full', 'small'] as const) yield* [this.ordinary(older, newer, size, start(false)), this.ordinary(newer, older, size, start(true))];
    const part = this.#part(older, newer, []);
    this.accepted = part.accepted;
    this.hollow = part.hollow;
    for (const { value } of part.telling.values()) yield value;
    if (!part.waits) return;
    await this.#answer();
    let left = this.#most;
    const tried = new Set<string>();
    for (const value of takeTurns([this.values(older, newer, false, [], tried), this.values(newer, older, true, [], tried)])) {
      if (left-- <= 0 || clock() > this.#until) {
        this.stopped = true;
        return;
      }
      yield value;
      yield* pruned(older, newer, value);
      await this.#answer();
    }
  }

  /** Gets the answers to all open questions. What was found without them is looked for again. */
  async #answer(): Promise<void> {
    if (!this.#questions.length) return;
    for (const question of this.#questions.splice(0)) if (this.#isPatient) await this.#settle(question);
    this.#makeshift.clear();
  }

  async #settle({ models, values, by, enough, until }: Question): Promise<void> {
    let left = enough;
    for (const value of values) {
      let isFit = false;
      for (const model of models) {
        if (clock() > until || !(await learn(model, value))) {
          this.#isPatient = false;
          this.stopped = true;
          return;
        }
        isFit = accepts(model, value);
        if (isFit === (by === 'one')) break;
      }
      if (isFit && --left <= 0) return;
    }
  }

  /** The same as ordinary(), but once the answers are there that it takes. Until then it gives out what there is, so that all() can get them. */
  *#known(model: Model, other: Model | undefined, size: 'small' | 'full', place: Place): Generator<unknown, unknown> {
    let value = this.ordinary(model, other, size, place);
    for (let round = 0; this.#questions.length && !this.#busy.length && !place.searching && round < MOST_ROUNDS; round++) {
      yield value;
      value = this.ordinary(model, other, size, place);
    }
    return value;
  }

  /** All payloads for one version of a schema. */
  *values(model: Model, other?: Model, flipped = false, mentioned: unknown[] = [], tried?: Set<string>): Generator<unknown> {
    const place = start(flipped, mentioned, tried);
    yield* this.#vary(model, other, place);
    yield* takeTurns(place.later);
  }

  /**
   * Whether there is old data for an object that both versions accept. "older" and "newer" are all that has a say in this
   * place, such as a union, and "one" and "two" are the objects in there.
   */
  async meet(older: Model, newer: Model, one: Model, two: Model): Promise<boolean> {
    // What a union accepts may have been for another option.
    if (unwrap(older) === one && met.has(pairOf(older, newer))) return true;
    const ordinary = (['full', 'small'] as const).flatMap((size) => [this.ordinary(one, two, size, start(false)), this.ordinary(two, one, size, start(true))]);
    for (const value of ordinary.flatMap((value) => [value, prune(one, value)])) {
      if (!isPlain(value) || !declares(one, value)) continue;
      const missed = misses();
      const isFit = [older, newer].every((model) => accepts(model, value));
      // Without an answer in time nobody knows, and the report has the schema in another list.
      if (misses() !== missed) return true;
      // This also asks the rules that have to be waited for.
      const { both, late } = isFit ? await look(older, newer, value) : {};
      if (both || late) return true;
    }
    return false;
  }

  #part(older: Model, newer: Model, mentioned: unknown[]): Part {
    const outer = this.#busy.at(-1);
    const level = this.#busy.length;
    const key = this.#key(older, newer, mentioned);
    let part = parts.get(key);
    if (!part) {
      // A part gets half of what is left, so that something remains for the ones after it. It gets less if only code from
      // elsewhere can make a difference, or only a conversion.
      const now = clock();
      const until = outer ? Math.min((now + outer.until) / 2, newer === AS_IS || equal(older, newer, 'same code') ? now + SAME_CODE : Infinity) : this.#until;
      const most = outer ? (this.tried + outer.most) / 2 : this.#most;
      part = { telling: new Map(), accepted: 0, waits: false, stopped: false, hollow: false, touched: [], beyond: new Set(), level, leaning: [], half: (now + until) / 2, until, most };
      parts.set(key, part);
      this.#busy.push(part);
      const { hollow } = this;
      this.hollow = false;
      const missed = misses();
      try {
        this.#try(part, older, newer, mentioned);
        part.hollow = this.hollow;
        if (misses() !== missed) part.stopped = true;
      } catch (error) {
        parts.delete(key);
        throw error;
      } finally {
        this.#busy.pop();
        this.hollow = hollow;
      }
      if (part.level < level) this.#busy[part.level]!.leaning.push(key, ...part.leaning);
      else {
        part.level = Infinity;
        for (const one of part.leaning) parts.delete(one);
      }
    }
    if (outer) outer.level = Math.min(outer.level, part.level);
    if (part.stopped) (outer ?? this).stopped = this.stopped = true;
    for (const label of part.touched) touched.add(label);
    for (const limit of part.beyond) (outer ?? this).beyond.add(limit);
    return part;
  }

  #try(part: Part, older: Model, newer: Model, mentioned: unknown[]): void {
    const before = [...touched];
    touched.clear();
    const seen = new Set<string>();
    const pair = pairOf(older, newer);
    const tried = new Set<string>();
    for (const value of takeTurns([this.values(older, newer, false, mentioned, tried), this.values(newer, older, true, mentioned, tried)])) {
      if (this.tried >= part.most || clock() > part.until) {
        part.stopped = true;
        break;
      }
      for (const payload of [value, ...pruned(older, newer, value)]) {
        const isHuge = longest(payload) > HUGE;
        const written = isHuge ? '' : show(payload);
        if (!isNew(seen, isHuge ? sketched(payload) : written)) continue;
        this.tried++;
        const result = glance(older, newer, payload);
        if (!result) {
          part.waits = true;
          for (const label of before) touched.add(label);
          return;
        }
        if (result.accepted) part.accepted++;
        if (result.both && !met.has(pair) && isPlain(payload) && declares(older, payload)) met.add(pair);
        const text = isHuge && result.notes.size ? show(payload) : written;
        for (const [signature, note] of result.notes) {
          const sign = signature + note.value;
          if (isSimpler(text, part.telling.get(sign)?.text)) part.telling.set(sign, { value: payload, text });
        }
      }
    }
    part.touched = [...touched];
    for (const label of before) touched.add(label);
  }

  /** Values for a part of a schema that are worth trying in the whole. */
  *#explore(inner: Model, other: Model | undefined, place: Place): Generator<unknown> {
    const part = other && !place.searching ? this.#part(...inOrder(inner, other, place), place.mentioned) : undefined;
    if (part?.hollow && !place.made) this.hollow = true;
    if (part && !this.#busy.includes(part)) for (const { value } of part.telling.values()) yield value;
    if (place.watched || !part || part.waits) yield* this.#vary(inner, other, place);
  }

  #key(model: Model, other: Model | undefined, mentioned: unknown[]): string {
    // The constants only matter to schemas with code in them.
    const plain = this.#settled(model, model) && (!other || this.#settled(other, other));
    // Next to a rule that remembers something, others are left out that count elsewhere.
    return [fingerprint(model), other ? fingerprint(other) : '', ...remembered, ...(plain ? [] : [this.#constants, mentioned].map(textOf))].join();
  }

  /** A value that both versions accept, if one can be found. */
  ordinary(model: Model, other: Model | undefined, size: 'small' | 'full', place: Place): unknown {
    const key = this.#key(model, other, place.mentioned);
    const shared = ordinaries.get(key) ?? ordinaries.set(key, {}).get(key)!;
    if (size in shared) {
      if (shared.late) miss();
      return shared[size];
    }
    const makeshift = this.#makeshift.get(key) ?? this.#makeshift.set(key, {}).get(key)!;
    if (size in makeshift) {
      this.#cuts++;
      if (makeshift.late) miss();
      return makeshift[size];
    }

    const [cuts, began, missed, open] = [this.#cuts, clock(), misses(), unanswered()];
    makeshift[size] = undefined;
    const { value, good } = this.#search(model, other, size, place);
    // It may only be this deep inside a schema that contains itself, or out of time, that there is nothing better.
    const now = clock();
    const late = misses() !== missed;
    if (late) makeshift.late = true;
    // Another schema with the same part may get an answer in time.
    const isKnown = unanswered() === open;
    if (isKnown && (good || (cuts === this.#cuts && (now < this.#ready || now - began > 1_000)))) {
      shared[size] = value;
      if (late) shared.late = true;
    }
    return (makeshift[size] = value);
  }

  #search(model: Model, other: Model | undefined, size: 'small' | 'full', place: Place): { value: unknown; good: boolean } {
    let best: { value: unknown; own: boolean } | undefined;
    const unsure: unknown[] = [];
    for (const value of this.#candidates(model, other, size, place)) {
      if (unsure.length && (unsure.length >= MOST_UNSURE || isLong(value))) break;
      const open = unanswered();
      const own = accepts(model, value);
      const good = own && (!other || accepts(other, value));
      if (good && this.#isPatient && unanswered() !== open) unsure.push(value);
      else if (good) return { value, good: true };
      if (!best || (own && !best.own)) best = { value, own };
    }
    if (unsure.length) {
      this.#ask(model, other, unsure);
      return { value: unsure[0], good: false };
    }
    // Where this only passes a value on, there is nothing to repair that has not been tried further in.
    if (!best || (['wrap', 'union'].includes(model.kind) && !model.functions.length)) return { value: best?.value, good: false };
    const value = this.#repair(model, other, best.value, { ...this.#within(model, other, place), watched: true, searching: true, spot: undefined });
    const own = accepts(model, value);
    return own || !best.own ? { value, good: own && (!other || accepts(other, value)) } : { value: best.value, good: false };
  }

  /** The most obvious values: they have the right shape, but may break a rule. */
  *#candidates(model: Model, other: Model | undefined, size: 'small' | 'full', outer: Place): Generator<unknown> {
    if (repeats(model, outer)) {
      this.#cuts++;
      return;
    }
    const place = this.#within(model, other, outer);
    const child = (inner: Model, key?: string | number | typeof EACH) => this.ordinary(inner, key === undefined ? other : inside(other, key, like(model)), size, place);

    switch (model.kind) {
      case 'leaf': {
        // It becomes part of many payloads, so a long text is only for where nothing shorter will do.
        yield* model.values.filter((value) => !isLong(value));
        yield* this.#fitting([...place.constants, ...written(place), ...REALISTIC], model, other);
        yield* model.values.filter(isLong);
        yield* model.huge?.() ?? [];
        return;
      }
      case 'object': {
        const value: Record<string, unknown> = {};
        for (const [key, inner] of model.keys) {
          const item = size === 'small' && accepts(inner(), undefined) ? undefined : child(inner(), key);
          if (item !== undefined) set(value, key, item);
        }
        yield value;
        if (other) yield prune(other, value);
        return;
      }
      case 'array':
      case 'set': {
        const item = child(model.item(), EACH);
        const lengths = item === undefined ? [0] : [1, ...model.sizes, ...model.sizes.map((limit) => limit + 1), 0, 2];
        for (const length of lengths) if (length >= 0 && isPossible(length, item)) yield this.#list(model, item, length, place);
        return;
      }
      case 'tuple':
        yield model.items.map((inner, index) => child(inner(), index));
        return;
      case 'record':
      case 'map': {
        const item = child(model.value(), EACH);
        const [few, all] = [FEW_KEYS, ALL_KEYS].map((most) => this.#keys(model.key(), place, most)) as [unknown[], unknown[]];
        const each = show(item).length;
        const fits = (keys: unknown[]) => keys.length * each <= LARGEST_RECORD;
        // Every payload gets longer with all of the keys, so they are only for a record that needs them.
        const more = all.length > few.length && fits(all) ? [all] : [];
        const less = [few.slice(0, 1), []];
        for (const some of fits(few) ? [few, ...more, ...less] : [...less, few]) yield collect(model.kind, some.map((key) => [key, item]));
        return;
      }
      case 'union':
        for (const option of model.options) yield child(option());
        return;
      case 'both': {
        const [left, right] = model.sides.map((side) => child(side()));
        yield isPlain(left) && isPlain(right) ? { ...left, ...right } : left;
        yield right;
        return;
      }
      case 'wrap':
        if (size === 'small') yield* model.extra;
        yield child(model.inner());
        yield* model.extra;
        // On its own the inner schema is happy with anything, so the rules on top of it have to choose.
        if (model.functions.length && model.inner().kind === 'anything') yield* this.#candidates(model.inner(), undefined, size, place);
        return;
      case 'pipe': {
        const [first, last] = [child(model.from()), child(model.to())];
        const results = [last, ...asTexts(last)];
        yield* model.from().kind === 'anything' ? [...results, first] : [first, ...results];
        return;
      }
      case 'anything':
        yield* ['a', 1, {}, ...place.constants, ...WRONG, ...REALISTIC];
        yield* instances();
        return;
    }
  }

  /** Changes a value where a version complains about it, until both are content or nothing helps. */
  #repair(model: Model, other: Model | undefined, start: unknown, place: Place): unknown {
    const against = (value: unknown) => {
      const own = complaints(model, value);
      return own.length || !other ? own : complaints(other, value);
    };
    // If a part is at fault on its own, there was no better value for it.
    const isLost = (value: unknown, [first]: Issue[]) => !!first && [model, other].some((one) => one && this.#isAtFault(one, value, first.path));
    const tried = new Set([show(start)]);
    const unsure: unknown[] = [];
    let value = start;
    let issues = against(value);
    let left = 500;
    search: while (issues.length && !isLost(value, issues)) {
      const [first] = issues;
      for (const candidate of this.#near(model, other, value, first!.path, place)) {
        if (left-- <= 0 || clock() > this.#ready) break search;
        if (!isNew(tried, show(candidate))) continue;
        const open = unanswered();
        const after = against(candidate);
        if (!after.length && this.#isPatient && unanswered() !== open) {
          unsure.push(candidate);
          continue;
        }
        // A value of the wrong type is no progress: the rules come after the types, and would only keep quiet.
        if (after.some((one) => one.message === first!.message) || basic(after) > basic(issues) || isLost(candidate, after)) continue;
        [value, issues] = [candidate, after];
        continue search;
      }
      break;
    }
    if (issues.length && unsure.length) this.#ask(model, other, unsure);
    return value;
  }

  /** Asks for the first of some values that both versions accept. */
  #ask(model: Model, other: Model | undefined, values: unknown[]): void {
    this.#questions.push({ models: other ? [model, other] : [model], values, by: 'all', enough: 1, until: this.#ready });
  }

  /** Whether one of the parts on the way to the place of a complaint does not even accept its own value. */
  #isAtFault(model: Model, value: unknown, path: PropertyKey[]): boolean {
    return along(model, path, value).some(({ inner }, index) => inner && complaints(inner, at(value, path.slice(0, index + 1))).length > 0);
  }

  /** The same value with something else in the place that a complaint is about, or else further out. */
  *#near(model: Model, other: Model | undefined, value: unknown, path: PropertyKey[], place: Place): Generator<unknown> {
    for (let depth = path.length; depth >= 0; depth--) {
      const some = path.slice(0, depth) as (string | number)[];
      const [here, there] = [model, other].map((outer) => outer && (depth ? along(outer, some, value).at(-1)!.inner : outer));
      if (!here) continue;
      const [item, inner] = [at(value, some), unwrap(here)];
      if (inner.kind === 'object' && isPlain(item)) {
        for (const next of repeated(item)) yield put(value, some, next);
        for (const next of this.#objects(inner, there, item, place)) yield put(value, some, next);
      }
      if (inner.kind === 'array' && Array.isArray(item) && item.length) {
        for (const next of this.#vary(inner.item(), inside(there, EACH, like(inner)), place)) yield put(value, some, item.with(0, next));
      }
      // What is nearby may be what is asked for: a password has to be repeated.
      if (depth) for (const next of [undefined, ...Object.values(at(value, some.slice(0, -1)) ?? {})]) yield put(value, some, next);
      for (const next of this.#vary(here, there, place)) yield put(value, some, next);
    }
  }

  *#vary(model: Model, other: Model | undefined, outer: Place): Generator<unknown> {
    if (repeats(model, outer)) return;
    const place = this.#within(model, other, outer);
    const full = yield* this.#known(model, other, 'full', outer);
    if (other && !place.searching && !place.made && !accepts(model, full) && isNews(model, other)) this.hollow = true;
    if (model.functions.length) {
      place.judge ??= { model, value: full };
      if (!place.searching) place.spot ??= spotOf(model, other, full);
    }
    place.trail = [...place.trail, full];
    yield full;
    if (!outer.watched && this.#settled(model, other)) return;

    switch (model.kind) {
      case 'leaf': {
        const others = [...place.constants, ...written(place), ...(place.searching ? REALISTIC : [])];
        // A rule can take its time for a long text, so what the short ones show is found first.
        for (const long of [false, true]) {
          yield* model.values.filter((value) => isLong(value) === long);
          if (long && place.tried) yield* model.huge?.() ?? [];
          if (long) this.#skipped(model.beyond ?? []);
          yield* this.#fitting(others.filter((value) => isLong(value) === long), model, other);
        }
        if (model.lengths) yield* this.#huge(model, other, place);
        break;
      }
      case 'object': {
        const small = yield* this.#known(model, other, 'small', outer);
        yield small;
        if (isPlain(small)) {
          yield { ...small, [STRANGER]: 1 };
          if (typeof model.others === 'function') {
            yield* this.#each(model.others(), inside(other, EACH, like(model)), place, STRANGER, (value) => ({ ...small, [STRANGER]: value }));
          }
        }
        const last: Generator<unknown>[] = [];
        if (isPlain(full)) last.push(this.#telling(yield* this.#objects(model, other, full, place), full, place));
        // Only the outermost object is worth trying both ways: deeper down the number of payloads would double each time.
        // It can have a rule, a transform, another option or the like around it.
        const isOutermost = !place.searching && outer.around.every(({ kind }) => ['wrap', 'pipe', 'both', 'union'].includes(kind));
        if (isOutermost && isPlain(small) && show(small) !== show(full)) last.unshift(this.#objects(model, other, small, place));
        // These are many, so they are not to take the time from what is next to this object.
        if (isOutermost) place.later.push(chained(last));
        else if (!place.searching) yield* chained(last);
        break;
      }
      case 'array':
      case 'set': {
        const its = inside(other, EACH, like(model));
        const item = this.ordinary(model.item(), its, 'full', place);
        const lengths = [0, 1, 2, ...model.sizes.flatMap((limit) => [limit - 1, limit, limit + 1]), ...counts(place, MANY)];
        const more = this.#more(model, other, place, item);
        let longest = 0;
        for (const length of lengths) {
          if (length < 0 || !isPossible(length, item)) continue;
          const list = this.#list(model, item, length, place);
          longest = Math.max(longest, list instanceof Set ? list.size : length);
          yield list;
        }
        this.#skipped(model.sizes.filter((limit) => !isPossible(limit + 1, item)));
        // A rule may not want to see the same item twice. The lists for that come last if they are long, as they take their time.
        const size = show(item).length + 100;
        const [soon, late] = [[0, SOON], [SOON, LATE]].map(([from, to]) => [...lengths, ...more].filter((length) => length > 1 && length * size > from! && length * size <= to!));
        if (place.watched) yield* this.#differing(model, its, item, soon!);
        const rest = full instanceof Set || Array.isArray(full) ? [...full].slice(1) : [];
        const make = (value: unknown) => model.kind === 'set' ? new Set([value, ...rest]) : [value, ...rest];
        for (const value of this.#explore(model.item(), its, further(place, 0, (value) => [make(value)]))) {
          yield make(value);
          // A rule for the list may compare its items, say to see whether they are in order.
          if (place.refined && model.kind === 'array') yield* [[value, item], [item, value]];
        }
        for (const length of more) yield this.#list(model, item, length, place);
        if (place.watched) yield* this.#differing(model, its, item, late!);
        if (other && !place.searching) {
          const known = sizesIn(other, model.kind);
          const isTried = (limit: number) => {
            if (longest <= limit && !this.#row(model.item(), its, item, 2).finite) return false;
            const { judge } = place;
            if (!judge) return true;
            // If the rule has nothing against the other lists, they are enough.
            const whole = swapped(judge.value, full, this.#list(model, item, limit, place));
            if (whole !== judge.value && isSure(judge.model, whole)) return true;
            return (limit + 1) * size <= LATE && this.#row(model.item(), its, item, limit + 1).reach > limit;
          };
          this.#skipped(model.sizes.filter((limit) => !known.includes(limit) && isPossible(limit + 1, item) && !isTried(limit)));
        }
        break;
      }
      case 'tuple': {
        if (!Array.isArray(full)) break;
        yield full.slice(0, -1);
        yield [...full, 'a'];
        for (const [index, inner] of model.items.entries()) {
          if (index < full.length) yield* this.#each(inner(), inside(other, index, like(model)), place, index, (value) => full.with(index, value));
        }
        if (model.rest) {
          const its = inside(other, model.items.length, like(model));
          const more = this.ordinary(model.rest(), its, 'full', place);
          yield* [[...full, more], [...full, more, more]];
          yield* this.#each(model.rest(), its, place, full.length, (value) => [...full, value]);
        }
        break;
      }
      case 'record':
      case 'map': {
        const kind = model.kind;
        const few = this.#keys(model.key(), place, FEW_KEYS);
        const keys = kind === 'record' && isPlain(full) && Object.keys(full).length > few.length ? Object.keys(full) : few;
        const its = inside(other, EACH, like(model));
        const item = this.ordinary(model.value(), its, 'full', place);
        yield collect(kind, []);
        const withKeys = (length: number) => collect(kind, this.#distinct(model.key(), keys, length, place, kind === 'map' ? undefined : isKey).map((key) => [key, item]));
        for (const length of [...model.sizes.flatMap((limit) => [limit - 1, limit, limit + 1]), ...counts(place, MANY)]) {
          if (length > 0 && isPossible(length, item)) yield withKeys(length);
        }
        for (const left of keys.slice(0, few.length)) yield collect(kind, keys.filter((key) => key !== left).map((key) => [key, item]));
        yield* this.#each(model.value(), its, place, keys[0], (value) => collect(kind, keys.map((key, index) => [key, index === 0 ? value : item])));
        for (const key of this.#vary(model.key(), undefined, { ...place, spot: undefined })) {
          if (isKey(key) || kind === 'map') yield collect(kind, [[key, item]]);
        }
        for (const length of this.#more(model, other, place, item)) yield withKeys(length);
        break;
      }
      case 'union':
        yield* takeTurns(model.options.map((option) => this.#vary(option(), other, place)));
        break;
      case 'both': {
        const its = other && opposite(model, other);
        for (const side of model.sides) {
          yield* this.#through(side(), its ?? (other && facing(side(), other)), place, (value) => [isPlain(value) && isPlain(full) ? joined(full, side(), value) : value]);
        }
        break;
      }
      case 'wrap':
        yield* model.extra;
        // A schema and its optional() have most of their trouble in common.
        if (!place.watched && other?.kind === 'wrap' && other.rules === model.rules) yield* this.#explore(model.inner(), other.inner(), place);
        else yield* this.#vary(model.inner(), other, place);
        break;
      case 'pipe': {
        // What a function further in makes of a value has to pass here, so the limits are worth trying there, too.
        const passed = place.watched || isMade(model.from()) ? [...mentionedIn(model.to())] : [];
        // See unwrap(): this is what z.preprocess() makes.
        const isPrepared = model.from().kind === 'anything';
        yield* this.#vary(model.from(), other, { ...place, made: place.made || isPrepared, constants: [...new Set([...place.constants, ...passed])] });
        yield* this.#through(model.to(), other, { ...place, made: place.made || !isPrepared, spot: isPrepared ? place.spot : undefined }, (value) => [value, ...asTexts(value)]);
        break;
      }
      case 'anything':
        yield* [...place.constants, ...written(place)];
        // What a function makes is mostly no text, and one that takes a huge text for an object makes a key of each character.
        if (!place.made) yield* this.#huge(model, other, place);
        if (full instanceof File) yield* fileValues(place.constants, place.constants);
        break;
    }
    yield* WRONG;
    // Where something around this is the same text to a rule, it has been done there.
    const outermost = outer.around.at(-1);
    if (outermost && unwrap(outermost) === unwrap(model)) return;
    if (isMade(model)) yield* this.#lengths(model, full, spotOf(model, other, full), place.searching, place);
    // Asking a large object about each of its texts takes the time from what comes after it, so that is only for those that changed.
    if (outer.spot && !(other && equal(model, other, 'same code'))) yield* this.#lengths(model, full, outer.spot, place.searching);
  }

  /** Texts that are only that long because some code mentions the number. They come last, as most numbers are no length. */
  *#huge(model: Model, other: Model | undefined, place: Place): Generator<string> {
    const huge = place.searching || !place.tried ? [] : between(place, HUGE, LONGEST);
    const fits = (length: number) => this.#fitting([plainText(length)], model, other).length > 0;
    // Each of these takes its time, so shorter ones tell whether there is any use in it.
    if (!huge.length || ![PROBE, ...(model.kind === 'leaf' ? model.lengths ?? [] : []), ...counts(place, HUGE)].some((length) => length <= HUGE && fits(length))) return;
    const isNews = this.#isFirst(model, other, place);
    for (const { length, limit } of huge) if (fits(length) && isNews(length) && this.#hasRoom(length, limit)) yield plainText(length);
  }

  /** The same for the number of items in a list. */
  #more(model: Model, other: Model | undefined, place: Place, item: unknown): number[] {
    const more = place.searching || !place.tried ? [] : between(place, MANY, MOST_ITEMS);
    if (!more.length) return [];
    const isNews = this.#isFirst(model, other, place);
    const size = show(item).length * 40 + ITEM;
    return more.filter(({ length, limit }) => isNews(length) && this.#hasRoom(isPossible(length, item) ? length * size : Infinity, limit)).map(({ length }) => length);
  }

  /** Whether to put a huge text into several fields at once. Once for all of them is enough, whichever field it is for. */
  #isWorth(keys: string[], base: Record<string, unknown>, text: string, model: Model, other: Model | undefined, { trail, tried }: Place): boolean {
    const size = text.length * keys.length;
    // The last one is the key of this field.
    if (!this.#isFirst(model, other, { tried, trail: [...trail.slice(0, -1), [...keys].sort(), sketched(text)] })(text.length)) return false;
    if (size > AT_ONCE) {
      const inner = unwrap(along(model, [keys[0]!], base)[0]?.inner ?? model);
      if (inner.kind === 'leaf') this.#skipped((inner.lengths ?? []).filter((limit) => Math.abs(limit - text.length) <= 1));
      return false;
    }
    // Without room, it is only for a rule that does not let a single one through, such as one for a new password.
    return this.#hasRoom(size, text.length) || !this.#fitting([replace(base, keys[0]!, text)], model, other).length;
  }

  /** Whether a length is tried for the first time in some place. */
  #isFirst(model: Model, other: Model | undefined, { trail, tried }: Pick<Place, 'trail' | 'tried'>): (length: number) => boolean {
    const print = hash('sha1', [...[model, other].map((one) => (one ? fingerprint(one) : '')).sort(), ...trail.map((value) => show(value, true))].join('\n'));
    return (length) => !!tried && tried.size < tried.add(print + length).size;
  }

  /** Whether there is still room for something with so many characters, and time for what comes after it. If not, the number is listed. */
  #hasRoom(size: number, limit: number): boolean {
    const fits = size <= this.#room && clock() < (this.#busy.at(-1)?.half ?? Infinity);
    if (fits) this.#room -= size;
    else this.#skipped([limit]);
    return fits;
  }

  /**
   * A rule in code, here or around this, may only let a certain kind of text through. So the limits on its length are tried
   * with texts that it lets through. "mentions" is the place with the numbers of the rule, if they are to be tried as well.
   */
  *#lengths(model: Model, full: unknown, { models, value, make }: Spot, isSearching: boolean, mentions?: Place): Generator<unknown> {
    const inner = unwrap(model);
    if (inner.kind !== 'leaf' || !inner.lengths) return;
    const own = inner.lengths.flatMap((limit) => [limit, limit + 1, limit - 1]);
    // See #huge(). A limit of the schema itself is always worth it.
    const huge = new Map(isSearching || !mentions?.tried ? [] : between(mentions, HUGE, LONGEST).map(({ length, limit }) => [length, limit]));
    const lengths = new Set([...own, ...(mentions ? counts(mentions, LONGEST_TEXT) : []), ...huge.keys()]);
    const outer = this.#busy.at(-1);
    // A rule that takes its time may reject all of these, and then nobody else gets to look at the clock.
    const isLate = () => clock() > (outer?.until ?? this.#until) && ((outer ?? this).stopped = true);
    const fits = (text: string) => !isLate() && make(text).some((whole) => models.some((one) => accepts(one, whole)));
    const usual = typeof value === 'string' ? value : full;
    const canMake = (length: number) => length > 0 && (length <= (isSearching ? HUGE : LONGEST) || huge.has(length));
    // The answers are there when this goes on, see all().
    const ask = function* (this: Payloads, values: unknown[], enough: number): Generator<unknown> {
      if (!models.some(hasToWait) || !this.#isPatient) return;
      this.#questions.push({ models, values: values.flatMap(make), by: 'one', enough: enough * make(full).length, until: this.#until });
      yield full;
    }.bind(this);
    // If the rule lets aaaa through, that has been tried with all of these lengths.
    if (typeof usual === 'string' && /^a+$/.test(usual)) {
      const plain = inner.lengths.filter(canMake).map(plainText);
      yield* ask(plain, Infinity);
      if (plain.every(fits)) return;
    }
    const texts: string[] = [];
    const some = [...new Set([usual, full, ...REALISTIC])];
    yield* ask(some, 3);
    for (const text of some) if (texts.length < 3 && typeof text === 'string' && text && fits(text)) texts.push(text);
    const inOrder = [...lengths].filter(canMake).sort((a, b) => a - b);
    const made = new Set<number>();
    const isWorth = (length: number) => !made.has(length) && (own.includes(length) || this.#hasRoom(length, huge.get(length)!));
    // What is allowed goes from the length of the text to a limit, so after a few that are not, the next ones will not be either.
    const resize = function* (text: string, some: number[]): Generator<unknown> {
      let missed = 0;
      for (const length of some) {
        if (missed === MOST_MISSED || isLate()) return;
        if (length > HUGE) {
          // As in #huge(), a shorter one tells whether the text can get any longer.
          const shorter = text.length < PROBE ? resized(text, PROBE) : [];
          yield* ask(shorter, 1);
          if (shorter.length && !shorter.some(fits)) return;
          if (!isWorth(length)) continue;
        }
        const ways = resized(text, length);
        yield* ask(ways, 1);
        const next = ways.find(fits);
        missed = next === undefined ? missed + 1 : 0;
        if (next === undefined) continue;
        if (length > HUGE) made.add(length);
        yield next;
      }
    };
    yield* takeTurns(texts.flatMap((text) => [
      resize(text, inOrder.filter((length) => length < text.length).reverse()),
      resize(text, inOrder.filter((length) => length >= text.length)),
    ]));
  }

  /** The values of what is under a key, in the value around it. */
  *#each(inner: Model, other: Model | undefined, place: Place, key: unknown, make: (value: unknown) => unknown): Generator<unknown> {
    const here = { ...place, trail: [...place.trail, key] };
    for (const value of this.#explore(inner, other, further(here, key, (value) => [make(value)]))) yield make(value);
  }

  /** The values of a part, and what to try for each of them. That goes for those that come later, too. */
  *#through(model: Model, other: Model | undefined, place: Place, make: (value: unknown) => unknown[]): Generator<unknown> {
    const each = function* (values: Iterable<unknown>) {
      for (const value of values) yield* make(value);
    };
    const later: Generator<unknown>[] = [];
    yield* each(this.#vary(model, other, { ...further(place, undefined, make), later }));
    place.later.push(...later.map(each));
  }

  /** The same object with one key changed, or two if a refinement may compare them. Returns the fields. */
  *#objects(model: Model & { kind: 'object' }, other: Model | undefined, base: Record<string, unknown>, place: Place): Generator<unknown, Field[]> {
    const all: Field[] = [...model.keys].map(([key, inner]) => ({ key, model: inner(), other: inside(other, key, like(model)), few: [undefined] }));
    const same = (field: Field) => field.other !== undefined && equal(field.model, field.other, 'same code');
    // Fields that changed come first, in case the time runs out.
    const fields = all.filter((field) => place.watched || !this.#settled(field.model, field.other)).sort((a, b) => +same(a) - +same(b));
    for (const { key } of fields) yield replace(base, key, undefined);

    const values = fields.map((field) => this.#field(field, base, model, other, place));
    if (!place.refined) {
      yield* takeTurns(values);
      if (other) yield* this.#gone(fields.filter((field) => !field.other && ignores(other, field.key) && keeps(other, field.key)), base, place);
      return fields;
    }
    // Pairs come after the first values of every field, but do not wait for the last ones.
    yield* takeTurns(values, 30);
    yield* this.#pairs(fields, base);
    yield* takeTurns(values);
    return fields;
  }

  /** The same object with two fields changed, each to one of the first values that it accepts. */
  *#pairs(fields: Field[], base: Record<string, unknown>): Generator<unknown> {
    let left = MOST_PAIRS;
    for (const [index, one] of fields.entries()) {
      for (const two of fields.slice(index + 1)) {
        for (const first of one.few) {
          for (const second of two.few) {
            if (left-- <= 0) return;
            yield replace(replace(base, one.key, first), two.key, second);
          }
        }
      }
    }
  }

  /**
   * The same with at least one value from the code of a rule, such as 101 for "at most 100 if it is a percentage". All pairs
   * of fields take turns, and begin with what the rule mentions first, so that the last fields of a large object get theirs.
   */
  *#telling(fields: Field[], base: Record<string, unknown>, place: Place): Generator<unknown> {
    if (!place.refined) return;
    // The rule may be hidden in a function of Zod, and then only the definition says what it mentions.
    const mentioned = [...new Set(takeTurns([place.constants.values(), place.mentioned.values()]))];
    const its = { ...place, constants: mentioned };
    const lengths = counts(its, LONG).map((length) => 'a'.repeat(length));
    const constants = [...new Set(takeTurns<unknown>([mentioned.values(), lengths.values(), written(its).values()]))].filter((value) => !isLong(value));
    const each = fields.map(({ key, model, few }) => {
      const own: unknown[] = [];
      for (const value of constants) {
        if (own.length === MOST_CONSTANTS) break;
        if (accepts(model, value)) own.push(value);
      }
      const texts = new Set(own.map((value) => show(value)));
      return { key, own: own.length, values: [...own, ...few.filter((value) => !texts.has(show(value)))] };
    });
    const both = function* (one: (typeof each)[number], two: (typeof each)[number]): Generator<unknown> {
      for (let sum = 0; sum < one.values.length + two.values.length - 1; sum++) {
        for (let first = Math.max(0, sum - two.values.length + 1); first <= sum && first < one.values.length; first++) {
          const second = sum - first;
          if (first < one.own || second < two.own) yield replace(replace(base, one.key, one.values[first]), two.key, two.values[second]);
        }
      }
    };
    let left = MOST_PAIRS;
    for (const value of takeTurns(each.flatMap((one, index) => each.slice(index + 1).map((two) => both(one, two))))) {
      if (left-- <= 0) return;
      yield value;
    }
  }

  /**
   * The same object with other values in fields that are gone, but that the new version keeps as they are. Whether they had a
   * conversion comes after everything else, and in little time. A new field makes no such difference, as nobody wrote it for
   * the old version. See declares().
   */
  *#gone(fields: Field[], base: Record<string, unknown>, place: Place): Generator<unknown> {
    if (place.watched || place.flipped) return;
    const outer = this.#busy.at(-1);
    const now = clock();
    const until = Math.min((now + (outer?.until ?? this.#until)) / 2, now + SAME_CODE);
    const most = (this.tried + (outer?.most ?? this.#most)) / 2;
    for (const { key, model } of fields) {
      if (clock() > until || this.tried >= most) {
        (outer ?? this).stopped = true;
        return;
      }
      for (const value of this.#explore(model, AS_IS, place)) yield replace(base, key, value);
    }
  }

  *#field(field: Field, base: Record<string, unknown>, outer: Model, other: Model | undefined, place: Place): Generator<unknown> {
    const { key, few } = field;
    const here = { ...place, trail: [...place.trail, base, key] };
    // A rule may ask for the same value twice, say for a new password.
    const twins = place.refined && typeof base[key] === 'string' ? Object.keys(base).filter((one) => one !== key && base[one] === base[key]) : [];
    // If the other version drops or rejects the key anyway, one value is enough. For one that keeps it, see #gone().
    const pointless = !place.watched && !field.other && ignores(other, key);
    const twice = (value: unknown) => [key, ...twins].reduce((copy, one) => replace(copy, one, value), base);
    const make = (value: unknown) => [replace(base, key, value), ...(twins.length ? [twice(value)] : [])];
    for (const value of pointless ? [this.ordinary(field.model, undefined, 'full', place)] : this.#explore(field.model, field.other, further(here, key, make))) {
      yield replace(base, key, value);
      const isHuge = typeof value === 'string' && value.length > HUGE;
      if (twins.length && (!isHuge || this.#isWorth([key, ...twins], base, value, outer, other, here))) yield twice(value);
      if (place.refined && few.length < 6 && accepts(field.model, value) && !few.some((one) => show(one) === show(value))) few.push(value);
    }
  }

  #within(model: Model, other: Model | undefined, outer: Place): Place {
    const around = [...outer.around, model];
    const nested = outer.refined && ['wrap', 'both', 'pipe'].includes(outer.around.at(-1)?.kind ?? '');
    // What the other version does here may be a function or something unknown, for which any value inside can matter.
    const opaque = other?.kind === 'unknown' || (other?.kind === 'anything' && other.functions.length > 0);
    const more = (other ? inOrder(model, other, outer) : [model]).flatMap(({ schema }) => this.#mentions(schema));
    const mentioned = more.length ? [...new Set([...outer.mentioned, ...more])] : outer.mentioned;
    if (!model.functions.length) return { ...outer, around, mentioned, refined: nested, watched: outer.watched || opaque };
    let used = this.#used.get(model);
    if (!used) {
      used = [...model.functions.flatMap((fn) => toTry(constantsIn(fn))), ...this.#constants];
      this.#used.set(model, used);
    }
    return { ...outer, around, mentioned, constants: [...new Set([...outer.constants, ...used, ...mentioned])], refined: true, watched: true };
  }

  /** Values that at least one version accepts here. The others would be rejected everywhere, and tell nothing. */
  #fitting(values: unknown[], model: Model, other: Model | undefined): unknown[] {
    return values.filter((value) => accepts(model, value) || (other && accepts(other, value)));
  }

  #skipped(limits: number[]): void {
    for (const limit of limits) (this.#busy.at(-1) ?? this).beyond.add(limit);
  }

  /** Whether the two cannot but behave the same, so that one ordinary value is enough. */
  #settled(model: Model, other: Model | undefined): boolean {
    if (!other) return false;
    let known = this.#same.get(model);
    if (!known) this.#same.set(model, (known = new Map()));
    if (!known.has(other)) known.set(other, equal(model, other, 'no code'));
    return known.get(other)!;
  }

  #list(model: Model & { kind: 'array' | 'set' }, item: unknown, length: number, place: Place): unknown {
    return model.kind === 'array' ? Array.from({ length }, () => item) : new Set(this.#distinct(model.item(), [item], length, place));
  }

  /** Lists in which all items differ, for a function that may compare them. */
  *#differing(model: Model & { kind: 'array' | 'set' }, its: Model | undefined, item: unknown, lengths: number[]): Generator<unknown> {
    if (!lengths.length) return;
    // What does for the longest list does for the others.
    this.#row(model.item(), its, item, Math.max(...lengths));
    for (const length of lengths) {
      const { values } = this.#row(model.item(), its, item, length);
      if (length <= values.length) yield model.kind === 'set' ? new Set(values.slice(0, length)) : values.slice(0, length);
    }
  }

  #row(model: Model, other: Model | undefined, item: unknown, length: number): Row {
    const known = this.#rows.get(model) ?? this.#rows.set(model, []).get(model)!;
    let found = known.find((one) => one.other === other && (one.length === length || (one.length > length && one.row.reach >= length)));
    if (!found) {
      const [now, until] = [clock(), this.#busy.at(-1)?.until ?? this.#until];
      const row = rowOf(other ? [model, other] : [model], item, length, now + Math.min((until - now) / 8, LONGEST_WAIT));
      known.push((found = { other, length, row }));
    }
    return found.row;
  }

  /** Some values that all differ, as the items of a set and the keys of a record have to. */
  #distinct(model: Model, first: unknown[], length: number, place: Place, isFit = (_: unknown): boolean => true): unknown[] {
    const values = new Map(first.map((value) => [show(value), value]));
    const most = first.some((value) => longest(value) > LONG) ? Infinity : LONG;
    const numbered = Array.from({ length: values.size < length ? length : 0 }, (_, index) => ['a' + index, index]).flat();
    for (const some of [this.#vary(model, undefined, { ...place, spot: undefined, tried: most === LONG ? undefined : new Set() }), numbered]) {
      for (const value of some) {
        if (values.size >= length) break;
        // A payload with a long text only gets so much time, and one like that would be in all of them. So it has to be necessary.
        if (longest(value) <= most && isFit(value) && accepts(model, value)) values.set(show(value), value);
      }
    }
    if (values.size < length && first.length && length * (show(first[0]).length + 100) <= LATE) {
      for (const value of this.#row(model, undefined, first[0], length).values) if (isFit(value)) values.set(show(value), value);
    }
    return [...values.values()].slice(0, length);
  }

  /** Keys for a record: those that the schema lists, up to a number for each list, otherwise one. */
  #keys(model: Model, place: Place, most: number): unknown[] {
    const key = unwrap(model);
    if (key.kind === 'leaf' && key.complete) return key.values.filter((value) => accepts(key, value)).slice(0, most);
    if (key.kind === 'union') return key.options.flatMap((option) => this.#keys(option(), place, most));
    return [this.ordinary(model, undefined, 'full', place)];
  }
}

function pairOf(older: Model, newer: Model): string {
  return fingerprint(older) + ' ' + fingerprint(newer);
}

function* chained<T>(generators: Generator<T>[]): Generator<T> {
  for (const generator of generators) yield* generator;
}

function start(flipped: boolean, mentioned: unknown[] = [], tried = new Set<string>()): Place {
  return { around: [], constants: [], mentioned, refined: false, watched: false, searching: false, flipped, made: false, later: [], trail: [], tried };
}

function isLong(value: unknown): boolean {
  return typeof value === 'string' && value.length > LONG;
}

/** Types of Zod for what no data has. */
const NO_DATA = /^(?:Zod)?(?:Function|Promise|Symbol)$/i;

/** Whether something in a schema may differ from the other version, apart from what is around it, and data could have a value for it. */
function isNews(model: Model, other: Model): boolean {
  const [one, two] = [unwrap(model), unwrap(other)];
  if (one.kind === 'nothing' || (one.kind === 'unknown' && NO_DATA.test(one.what))) return false;
  const all = two.kind === 'union' ? two.options : two.kind === 'both' ? two.sides : [];
  return ![two, ...all.map((each) => unwrap(each()))].some((each) => equal(one, each, 'same code'));
}

/** The old version first. */
function inOrder(model: Model, other: Model, { flipped }: Place): [Model, Model] {
  return flipped ? [other, model] : [model, other];
}

const texts = new WeakMap<unknown[], string>();

function textOf(values: unknown[]): string {
  return texts.get(values) ?? texts.set(values, values.length ? hash('sha1', values.map((value) => show(value)).join()) : '').get(values)!;
}

/** The same payload as each version would have written it, without the keys that only the other one knows. */
export function pruned(older: Model, newer: Model, payload: unknown): unknown[] {
  return [older, newer].map((model) => prune(model, payload)).filter((result) => result !== payload);
}

/** Remembers a payload by its text, and says whether it is a new one. Thousands of long texts would fill the memory. */
export function isNew(seen: Set<string>, text: string): boolean {
  const id = text.length > 100 ? hash('sha1', text) : text;
  return seen.size < seen.add(id).size;
}

/** The text of a payload, but with only the ends of what is huge. To write all of it takes longer than to try it. */
function sketched(payload: unknown): string {
  if (!isJson(payload)) return show(payload);
  return JSON.stringify(payload, (_, value: unknown) => (typeof value === 'string' && value.length > HUGE ? [value.length, value.slice(0, 50), value.slice(-50)] : value));
}

/** Which of two payloads is easier to read: the shorter one, or the one with fewer different characters, as in aaaa and true, and fewer capital letters. */
export function isSimpler(one: string, two: string | undefined): boolean {
  if (two === undefined || one === two) return two === undefined;
  const size = (text: string) => {
    const start = text.slice(0, 200);
    return text.length + new Set(start.replaceAll('a', '')).size + start.replace(/[^A-Z]/g, '').length;
  };
  const plain = (text: string) => text.replaceAll('a', ' ');
  return size(one) - size(two) < 0 || (size(one) === size(two) && plain(one) < plain(two));
}

function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

function repeats(model: Model, { around }: Place): boolean {
  if (around.length > 40 || around.filter((one) => one === model).length > 1) return true;
  if (model.kind !== 'object') return false;
  // A function can make a new schema of the same kind each time that it is asked for what is inside.
  const keys = [...model.keys.keys()].join();
  return around.filter((one) => one.kind === 'object' && one.rules === model.rules && [...one.keys.keys()].join() === keys).length > 2;
}

function spotOf(model: Model, other: Model | undefined, value: unknown): Spot {
  return { models: other ? [model, other] : [model], value, make: (value) => [value] };
}

/** The place of what is under a key, or of a part that shares its place. "make" puts something else there. */
function further(place: Place, key: unknown, make: (value: unknown) => unknown[]): Place {
  const { spot } = place;
  if (!spot) return place;
  const around = spot.value instanceof Set ? [...spot.value] : spot.value;
  return { ...place, spot: { ...spot, value: key === undefined ? around : at(around, [key as PropertyKey]), make: (value) => make(value).flatMap(spot.make) } };
}

/** Whole numbers that a rule mentions. They may stand for the length of something. */
function counts({ constants }: Place, most: number): number[] {
  return constants.filter((one): one is number => Number.isInteger(one) && (one as number) > 2 && (one as number) <= most);
}

/** What the constants come to in a text: a number or a date in it, or its length. If a rule takes the text apart, the number of parts. */
function written(place: Place): string[] {
  const marks = place.constants.filter((one): one is string => typeof one === 'string' && /^[^\w]$/.test(one)).slice(0, 3);
  return [
    ...place.constants.filter((one) => typeof one !== 'string').flatMap(asTexts),
    ...counts(place, LONGEST_TEXT).map((length) => 'a'.repeat(length)),
    ...counts(place, MANY).flatMap((parts) => marks.map((mark) => Array(parts).fill('a').join(mark))),
  ];
}

/**
 * The same above some number, with the limit that each one is for. Of 1,999,999 and 2,000,000 and 2,000,001, the first says
 * nothing about a limit that the others do not say.
 */
function between(place: Place, least: number, most: number): { length: number; limit: number }[] {
  const all = new Set(counts(place, most + 1));
  // With 2,000,002 next to them there is another limit, and then each of them counts.
  const isMiddle = (one: number) => [-1, 0, 1].every((step) => all.has(one + step)) && ![-2, 2].some((step) => all.has(one + step));
  const some = [...all].filter((one) => one > least && !isMiddle(one + 1));
  return some.map((length) => ({ length, limit: isMiddle(length - 1) ? length - 1 : length }));
}

/** The longest text and the longest list to make for every number in some code, and the longest list to make for a few. */
const LONGEST_TEXT = HUGE;
const MANY = 1_000;
const MOST_ITEMS = 10_000;

/** See #room. This many take about two seconds. */
const ROOM = 1_000_000_000;

/** Characters in a payload with a huge text in several fields. */
const AT_ONCE = 200_000_000;

/** An item of a list takes as long as this many characters of a text, and each character in it as long as forty. */
const ITEM = 300;

/** A length that many rules let through, also if they ask for a multiple of something. */
const PROBE = 1_000;

/** How many lengths in a row a rule may reject before a text is not made any longer or shorter. */
const MOST_MISSED = 5;

/** How large a list may be in which all items differ, in characters and with something for each item: to be tried before other things, and at all. */
const SOON = 20_000;
const LATE = 500_000;

/** Milliseconds to look for the items of such a list. */
const LONGEST_WAIT = 500;

/** Whether a list is small enough to be made: a million plain values, or fewer items if they are larger. */
function isPossible(length: number, item: unknown): boolean {
  return length <= 1_000_001 && length * show(item).length <= (length > 10_000 ? 20_000_000 : 100_000_000);
}

/** Whether a value is the result of a function. */
function isMade(model: Model, depth = 0): boolean {
  if (model.functions.length || depth > 20) return model.functions.length > 0;
  const further = model.kind === 'pipe' ? [model.from, model.to] : model.kind === 'wrap' ? [model.inner] : [];
  return further.some((inner) => isMade(inner(), depth + 1));
}

/** The limits on the number of items in any part of a schema that takes such a list. */
function sizesIn(model: Model, kind: 'array' | 'set', depth = 0): number[] {
  const inner = unwrap(model);
  if (inner.kind === kind) return inner.sizes;
  const further = depth > 8 ? [] : inner.kind === 'union' ? inner.options : inner.kind === 'both' ? inner.sides : [];
  return further.flatMap((one) => sizesIn(one(), kind, depth + 1));
}

/** The same value with something else in the place of a part of it, or the value itself if the part is not there. */
function swapped(value: unknown, part: unknown, other: unknown): unknown {
  if (value === part) return other;
  if (!isPlain(value) && !Array.isArray(value)) return value;
  for (const [key, item] of Object.entries(value)) {
    const next = swapped(item, part, other);
    if (next !== item) return put(value, [Array.isArray(value) ? Number(key) : key], next);
  }
  return value;
}

/** Whether a schema accepts a value, and does not have to wait to say so. */
function isSure({ schema }: Model, value: unknown): boolean {
  try {
    return ask(schema, () => value).success;
  } catch {
    return false;
  }
}

/** What a schema tries for the plain values in it. */
function* mentionedIn(model: Model, depth = 0): Generator<unknown> {
  if (depth > 4) return;
  if (model.kind === 'leaf') yield* [...model.values, ...(model.huge?.() ?? [])];
  const further = model.kind === 'object' ? model.keys.values() : model.kind === 'wrap' ? [model.inner] : model.kind === 'array' ? [model.item] : model.kind === 'pipe' ? [model.from] : model.kind === 'union' ? model.options : [];
  for (const inner of further) yield* mentionedIn(inner(), depth + 1);
}

/** The same object with one text in the place of another, as a rule asks for that has to do with passwords. */
function* repeated(value: Record<string, unknown>): Generator<Record<string, unknown>> {
  const texts = Object.entries(value).filter(([, item]) => typeof item === 'string').slice(0, 12);
  for (const [one, text] of texts) for (const [two, item] of texts) if (one !== two && item !== text) yield replace(value, two, text);
}

function isKey(value: unknown): value is string | number {
  return typeof value === 'string' || typeof value === 'number';
}

function collect(kind: 'record' | 'map', entries: [unknown, unknown][]): unknown {
  return kind === 'map' ? new Map(entries) : Object.fromEntries(entries as [string, unknown][]);
}

/** A value for one side of an intersection, along with what the other side needs. */
function joined(full: Record<string, unknown>, side: Model, value: Record<string, unknown>): Record<string, unknown> {
  const own = new Set(keysOf(side));
  return { ...Object.fromEntries(Object.entries(full).filter(([key]) => !own.has(key))), ...value };
}

/** Every key that a schema for an object declares, in any of its options. */
function* keysOf(model: Model, depth = 0): Generator<string> {
  const inner = unwrap(model);
  if (inner.kind === 'object') yield* inner.keys.keys();
  const further = depth > 8 ? [] : inner.kind === 'union' ? inner.options : inner.kind === 'both' ? inner.sides : [];
  for (const one of further) yield* keysOf(one(), depth + 1);
}

/** How many complaints are about the type or the format of something, rather than from a rule in code. */
function basic(issues: Issue[]): number {
  return issues.filter((issue) => issue.code !== 'custom').length;
}

/** The same value with something else at a path. */
function put(value: unknown, [key, ...rest]: (string | number)[], item: unknown): unknown {
  if (key === undefined) return item;
  if (Array.isArray(value) && typeof key === 'number' && key < value.length) return value.with(key, put(value[key], rest, item));
  return isPlain(value) ? replace(value, String(key), put(value[key], rest, item)) : value;
}

function replace(base: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  const copy = { ...base };
  if (value === undefined) delete copy[key];
  else set(copy, key, value);
  return copy;
}
