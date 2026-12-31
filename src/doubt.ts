import { describe } from './same.ts';
import { blame, caller, standIn, standInLabel, touch, within, type Call } from './stand-in.ts';
import { at, labelsWithin, labelWithin, placeOf } from './walk.ts';

/**
 * A rule that needs something that was not loaded can only guess. So its verdict does not count, and the rest of the
 * schema is compared without it. What it lets through is not known to be accepted, which is what a doubt is for. A
 * function that makes a value cannot be left out, but then what it makes is a guess as well.
 */
export interface Doubt {
  /** The last look at a payload in which there was reason for it. */
  last: number;
  /** The function that decides, if the rule is one, or that makes the value. */
  rule: Function | undefined;
  /** How the rule is defined. This is missing if it is a part of the schema that is not known, or something that makes the value. */
  definition?: Definition | undefined;
  /** The same as a text, once somebody has asked for it. */
  text?: string;
  /** What the issues of the rule have as theirs. */
  number?: number;
  /** The last look at a payload in which the rule was asked. */
  asked?: number;
  /** Whether it was called a second time, to see if it asks for the same things again. */
  isTried?: boolean;
  /** If it does not, what it has asked for the first time. */
  remembers?: Set<string>;
  /** Whether it has ever answered with a promise. */
  waits?: boolean;
}

/** For a rule that is not known to begin with. */
export const ALWAYS = Infinity;

let look = 0;

/** Says that another payload is looked at. */
export function begin(): void {
  look++;
}

export function isRaised({ last }: Doubt): boolean {
  return last >= look;
}

/**
 * Whether the other version leaves out a rule as well for each one that is left out here. Then these rules are no reason for
 * a difference. If there is one less, it may have been replaced by the very rule that makes the difference. "culprit" is the
 * number of that rule. It may have been left out for another value in the payload, but not for this one.
 */
export function isMatched(ours: Doubt[], theirs: Doubt[], culprit?: unknown): boolean {
  const raised = ours.filter(isRaised);
  if (!raised.length) return true;
  if (raised.some(({ definition }) => !definition)) return false;
  const rest = theirs.filter((one) => one.definition && (culprit === undefined || one.number !== culprit) && (isRaised(one) || one.asked !== look));
  // A value of another type does not get as far as the rules, so all there is to go by is what they look like.
  const isLike = (one: Doubt, other: Doubt) => (isRaised(other) ? kindOf(one) === kindOf(other) : textOf(one) === textOf(other));
  return raised.every((one) => {
    const fitting = rest.filter((other) => isLike(one, other));
    const match = fitting.find((other) => !isRaised(other)) ?? fitting[0];
    if (match) rest.splice(rest.indexOf(match), 1);
    return !!match;
  });
}

/** Tells a limit from a function, and one limit from another. */
function kindOf({ definition }: Doubt): string {
  return String(definition!.check ?? definition!.kind ?? definition!.type ?? Object.keys(definition!)[0]);
}

/** The definition of a rule as a text. What was compiled can have name2 where the other version has name. */
function textOf(doubt: Doubt): string {
  return (doubt.text ??= describe([doubt.definition!]).rules.replace(/(?<=[A-Za-z_$])\d+\b/g, ''));
}

type Definition = Record<string, any>;

const doubts = new WeakMap<object, Doubt>();

/** Functions that took the place of others. */
const originals = new WeakMap<Function, Function>();

/** The function that was there before this one, if there was another. */
export function originalOf(fn: Function): Function {
  return originals.get(fn) ?? fn;
}

function replace(owner: Definition, name: string, by: (...input: any[]) => unknown): void {
  originals.set(by, owner[name]);
  owner[name] = by;
}

/** Takes the _zod property of a check of Zod 4. If its definition has a stand-in in it, then it is not known. */
export function watchCheck(check: Definition, isKnown: boolean, isCode: boolean): Doubt {
  const number = ++last;
  const definition = check.def.check === 'overwrite' ? undefined : check.def;
  return watch(check, 'check', { definition, number }, isKnown, isCode, (rule, payload: { issues: Definition[] }) => {
    const before = payload.issues.length;
    return [() => rule(payload), (counts) => (counts ? payload.issues.slice(before).forEach((issue) => (issue.rule = number)) : (payload.issues.length = before))];
  });
}

/** Two rules can say the same. The number tells their issues apart. */
let last = 0;

/** The same for an effect of Zod 3, which is how it stores a refinement. */
export function watchEffect(effect: Definition, isKnown: boolean): Doubt {
  const number = ++last;
  return watch(effect, 'refinement', { definition: effect, number }, isKnown, true, (rule, value: unknown, context: { addIssue(issue: Definition): void }) => {
    const issues: Definition[] = [];
    return [() => rule(value, { ...context, addIssue: (issue: Definition) => issues.push(issue) }), (counts) => counts && issues.forEach((issue) => context.addIssue({ ...issue, rule: number }))];
  });
}

/** Turns one call of a rule into what has to run, and what to do once it is clear whether that counts. */
type Trial = (rule: Function, ...input: any[]) => [run: () => unknown, settle: (counts: boolean) => void];

function watch(owner: Definition, name: string, more: Pick<Doubt, 'definition' | 'number'>, isKnown: boolean, isCode: boolean, trial: Trial): Doubt {
  const known = doubts.get(owner);
  if (known) return known;
  const rule: Function = owner[name];
  const doubt: Doubt = { last: isKnown ? -1 : ALWAYS, rule, ...more };
  doubts.set(owner, doubt);
  if (!isKnown) replace(owner, name, () => {});
  else if (isCode) {
    replace(owner, name, (...input) => {
      const [run, settle] = trial(rule, ...input);
      return observe(doubt, run, (missing, _, error) => {
        if (missing === undefined && error) throw error[0];
        settle(missing === undefined);
      });
    });
  }
  return doubt;
}

/** Takes what has a function that makes a value: the definition of a transform or of a codec, or an effect of Zod 3. */
export function watchTransform(owner: Definition): Doubt {
  return watchMaker(owner, 'transform');
}

/** The same for a definition with another one, such as a default. For Zod 4, that is a property which calls it. */
export function watchMaker(owner: Definition, name: string): Doubt {
  const known = doubts.get(owner);
  if (known) return known;
  const { get, value } = Object.getOwnPropertyDescriptor(owner, name) ?? {};
  const make: unknown = get ?? value;
  const doubt: Doubt = { last: -1, rule: undefined };
  doubts.set(owner, doubt);
  // With a rule on top of it, the first versions of Zod 4 only keep what a default was.
  if (typeof make !== 'function') return doubt;
  doubt.rule = make;
  // Which schema something is does not depend on the rules. They are called later.
  const isSchema = name === 'getter';
  const isPlain = !!owner.isPlain || PLAIN.test(Function.prototype.toString.call(make));
  const by = (...input: unknown[]) => observe(doubt, () => make(...input), (missing, result, error) => {
    if (missing === undefined && error) throw error[0];
    // Whether it would have failed is not known either, nor which schema it would have been. The rest can do without.
    return missing !== undefined && (error || isSchema) ? standIn(missing) : result;
  }, isSchema || isPlain);
  if (get) Object.defineProperty(owner, name, { get: by, enumerable: true, configurable: true });
  else replace(owner, name, by);
  return doubt;
}

/** What Zod makes of a plain value where a function could be. */
const PLAIN = /^\(\)=>[\w.]+$/;

/** What the functions of a schema have asked for that remember what they got instead. The others may well make use of that. */
export const remembered = new Set<string>();

/** Says that another schema is looked at. */
export function forget(): void {
  remembered.clear();
}

/**
 * Calls a function that belongs to a schema, and raises the doubt if it asks for something that is not there. Then it
 * says what that is. What was thrown comes in a list, since that can be anything.
 */
function observe(doubt: Doubt, run: () => unknown, settle: (missing: string | undefined, result: unknown, error?: [unknown]) => unknown, isApart = false): unknown {
  const at = look;
  doubt.asked = at;
  return follow(doubt, run, (call, result, error) => {
    if (doubt.remembers) for (const label of doubt.remembers) remembered.add(label);
    // It may go by what was asked for earlier, and then that has to be listed for this schema as well.
    const earlier = isApart ? doubt.remembers : remembered;
    if (!call.used && earlier) for (const label of earlier) within(call, false, () => touch(label));
    if (!call.used) return settle(undefined, result, error);
    const [missing] = call.used;
    doubt.last = Math.max(doubt.last, at);
    if (!call.denied || doubt.isTried) return settle(missing, result, error);
    // One that remembers what it got instead does not ask for that again. Then all that it says from now on is a guess.
    doubt.isTried = true;
    return follow(doubt, run, ({ denied }) => {
      if (denied < call.denied) for (const label of (doubt.remembers = call.used!)) remembered.add(label);
      return settle(missing, result, error);
    });
  });
}

/** Calls a function, waits for it if need be, and then says what it has used. */
function follow(doubt: Doubt, run: () => unknown, then: (call: Call, result: unknown, error?: [unknown]) => unknown): unknown {
  const call: Call = { denied: 0, outer: caller() };
  const fail = (error: unknown) => {
    within(call, false, () => blame(error));
    return then(call, undefined, [error]);
  };
  const { waits = true } = doubt;
  let result: unknown;
  try {
    result = within(call, waits, run);
  } catch (error) {
    return fail(error);
  }
  doubt.waits = result instanceof Promise || !!doubt.waits;
  if (!(result instanceof Promise)) return then(call, result);
  if (waits) return result.then((value) => then(call, value), fail);
  // This is the first time that it waits, and nobody has kept track of it.
  result.catch(() => {});
  return follow(doubt, run, then);
}

type Condition = (value: unknown) => boolean;

const open = new WeakMap<object, Set<Condition>>();

/** Makes a schema accept some values without a look at them. */
export function accept(schema: Definition, condition: Condition): void {
  if (isStandIn(schema)) return;
  const conditions = open.get(schema);
  if (conditions) return void conditions.add(condition);
  const all = new Set([condition]);
  open.set(schema, all);
  const passes = (value: unknown) => [...all].some((one) => one(value));
  if (schema._zod) {
    const { run } = schema._zod;
    schema._zod.run = (payload: { value: unknown }, context: unknown) => {
      if (!passes(payload.value)) return run(payload, context);
      payload.value = unread(payload.value);
      return payload;
    };
  } else {
    const parse = schema._parse;
    schema._parse = (input: { data: unknown }) => (passes(input.data) ? { status: 'valid', value: unread(input.data) } : parse.call(schema, input));
  }
}

/** What the schema would have made of the rest of a list or of an object with a stand-in in it is not known either. */
function unread(value: unknown): unknown {
  const label = isStandIn(value) ? undefined : labelWithin(value);
  return label === undefined ? value : standIn(label);
}

/** Schemas that leave out what they have to say against a stand-in. */
const lenient = new WeakSet<object>();

/** How often something was let through although a schema would have had something to say against it, and how often a default was. */
const pardons = { values: 0, defaults: 0 };

/** What schemas may leave out for now. A default can be left out on its own, as most of them fit their schema. */
export type Leave = 'all' | 'defaults' | 'nothing';

let leave: Leave = 'all';

/** What a schema let through while it was asked. The next question tells whether it would accept the value without that. */
export function watchPardons(): () => { values: boolean; defaults: boolean } {
  const { values, defaults } = pardons;
  return () => ({ values: pardons.values > values, defaults: pardons.defaults > defaults });
}

/** Asks a schema for what it has to say, also against a stand-in. */
export function strictly<T>(most: Leave, ask: () => T): T {
  leave = most;
  let result: T | undefined;
  try {
    result = ask();
  } finally {
    if (!(result instanceof Promise)) leave = 'all';
  }
  return result instanceof Promise ? (result.finally(() => (leave = 'all')) as T) : result;
}

interface Issue {
  code?: string;
  path?: PropertyKey[] | null;
  keys?: string[];
  /** What it is about. Only Zod 4 says that, and its path does not lead to an item of a Set. */
  input?: unknown;
}

/** Makes a schema accept a stand-in without a look at it, and what has one in it unless there is something wrong with the rest. */
export function acceptWithin(schema: Definition): void {
  accept(schema, isStandIn);
  forgive(schema);
}

/**
 * Makes a schema leave out what it has to say against a stand-in somewhere in a value. One that goes on without a part that
 * fails, such as a union, needs this for each of these parts.
 */
export function forgive(schema: Definition): void {
  if (!schema || isStandIn(schema) || lenient.has(schema)) return;
  lenient.add(schema);
  // Most values have none in them, and a union asks many options, so only an issue is a reason to look for one.
  if (schema._zod) {
    const { run } = schema._zod;
    schema._zod.run = (payload: Payload, context: unknown) => {
      const { value, issues } = payload;
      const before = issues.length;
      const settle = (result: Payload) => {
        // The first ones are from what came before this schema. One that gives another payload does not have them.
        const label = pardon(result.issues, value, result.issues === issues ? before : 0);
        if (label !== undefined) Object.assign(result, { value: standIn(label), aborted: false });
        return result;
      };
      // An intersection throws if its two results do not fit together, and that of a side that left something out never does.
      const recover = (error: unknown) => {
        if (!/^Unmergable intersection/.test((error as Error)?.message) || !hasStandIn(value)) throw error;
        return settle({ value, issues: [{ code: 'invalid_intersection_types' }] });
      };
      try {
        const result = run(payload, context);
        return result instanceof Promise ? result.then(settle, recover) : settle(result);
      } catch (error) {
        return recover(error);
      }
    };
  } else {
    const parse = schema._parse;
    schema._parse = (input: { data: unknown; path: PropertyKey[]; parent?: { common?: { issues: Issue[] } } }, ...more: unknown[]) => {
      const common = input.parent?.common;
      // Versions before 3.14.1 keep their issues elsewhere, and the first ones are given the value on its own.
      if (!common?.issues) return parse.call(schema, input, ...more);
      // The path is a getter of a class, so a copy of the input would not have it.
      const { data, path, parent } = input;
      // Others may add theirs to the same list while this one waits.
      const issues: Issue[] = [];
      const settle = (result: unknown) => {
        const label = pardon(issues, data, 0, path.length);
        common.issues.push(...issues);
        return label === undefined ? result : { status: 'valid', value: standIn(label) };
      };
      const result = parse.call(schema, { data, path, parent: { ...parent, common: { ...common, issues } } });
      return result instanceof Promise ? result.then(settle) : settle(result);
    };
  }
}

interface Payload {
  value: unknown;
  issues: Issue[];
}

/** Takes the issues out that may only be there because of a stand-in, from a position on. If there was nothing else against the value, it gives the label of one. */
function pardon(issues: Issue[], value: unknown, from: number, depth = 0): string | undefined {
  if (leave !== 'all' || issues.length === from) return undefined;
  const [rest, open]: [Issue[], Issue[]] = [issues.slice(0, from), []];
  for (const issue of issues.slice(from)) (isUnsure(issue, value, depth) ? open : rest).push(issue);
  if (!open.length) return undefined;
  pardons.values++;
  // A function in the schema may have made what the issue is about, and then it is not in the value.
  const labels = [...labelsWithin([value, open.map(({ path, keys, input }) => [path, keys, input])])];
  for (const label of labels) touch(label, true);
  issues.splice(0, issues.length, ...rest);
  return rest.length === from ? labels[0] : undefined;
}

/** Whether an issue may only be there because a value has a stand-in in it. "depth" is how much of its path leads to the value. */
function isUnsure({ code, path, keys = [], input }: Issue, value: unknown, depth: number): boolean {
  let here = value;
  for (const key of path && path.length > depth ? placeOf(value, path.slice(depth)) : []) {
    // It may have this key as well, or the key may be another one.
    if (isStandIn(here) || hasStandIn(key) || (at(here, [key]) === undefined && isCopy(here))) return true;
    if (here instanceof Set) {
      const items = [...here];
      // In Zod 4, the path begins at the item, and nobody knows which one that is.
      if (!Object.hasOwn(items, key)) return hasStandIn(input ?? here);
      here = items[key as number];
    } else here = at(here, [key]);
  }
  if (isStandIn(here) || isStandIn(input)) return true;
  if (code === 'unrecognized_keys') return keys.some(isStandIn);
  // Nobody knows how many items there are if some of them come from a package. An issue about a key of a Map does not say which, and two results only fit together if both are known.
  return /^(?:too_small|too_big|invalid_key|invalid_element|invalid_intersection_types)$/.test(code ?? '') && hasStandIn(input ?? here);
}

/** Whether everything in a package that was not loaded has been copied into an object. Then it can have any other key as well. */
export function isCopy(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.keys(value).some(isStandIn);
}

/** A stand-in is the result of a function that was not loaded, so nobody knows whether the real one would fit. */
export const isStandIn: Condition = (value) => standInLabel(value) !== undefined;

/** The same for a list, an object, a Map or a Set with one in it. */
const hasStandIn: Condition = (value) => labelWithin(value) !== undefined;

/** The same for the schema of a default, which may not even look at it. */
export const isDefault: Condition = (value) => {
  if (isStandIn(value)) return true;
  if (leave === 'nothing' || !hasStandIn(value)) return false;
  pardons.defaults++;
  return true;
};

/** For a schema that has parts of which nobody knows what they are. */
export const isAnything: Condition = () => true;

/** A choice from a list of which something is missing. */
export const isChoice: Condition = (value) => typeof value === 'string' || typeof value === 'number';
