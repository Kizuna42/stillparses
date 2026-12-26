import { blame, calls, standIn, standInLabel, touched, type Call } from './stand-in.ts';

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
  /** Whether it was called a second time, to see if it asks for the same thing again. */
  isTried?: boolean;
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
  return watch(check, 'check', isKnown, isCode, (rule, payload: { issues: Definition[] }) => {
    const before = payload.issues.length;
    return [() => rule(payload), (counts) => (counts ? payload.issues.slice(before).forEach((issue) => (issue.rule = number)) : (payload.issues.length = before))];
  });
}

/** Two rules can say the same. The number tells their issues apart. */
let last = 0;

/** The same for an effect of Zod 3, which is how it stores a refinement. */
export function watchEffect(effect: Definition, isKnown: boolean): Doubt {
  const number = ++last;
  return watch(effect, 'refinement', isKnown, true, (rule, value: unknown, context: { addIssue(issue: Definition): void }) => {
    const issues: Definition[] = [];
    return [() => rule(value, { ...context, addIssue: (issue: Definition) => issues.push(issue) }), (counts) => counts && issues.forEach((issue) => context.addIssue({ ...issue, rule: number }))];
  });
}

/** Turns one call of a rule into what has to run, and what to do once it is clear whether that counts. */
type Trial = (rule: Function, ...input: any[]) => [run: () => unknown, settle: (counts: boolean) => void];

function watch(owner: Definition, name: string, isKnown: boolean, isCode: boolean, trial: Trial): Doubt {
  const known = doubts.get(owner);
  if (known) return known;
  const rule: Function = owner[name];
  const doubt: Doubt = { last: isKnown ? -1 : ALWAYS, rule };
  doubts.set(owner, doubt);
  if (!isKnown) replace(owner, name, () => {});
  else if (isCode) {
    replace(owner, name, (...input) => {
      const [run, settle] = trial(rule, ...input);
      return observe(doubt, run, (counts, _, error) => {
        if (counts && error) throw error[0];
        settle(counts);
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
  const { get } = Object.getOwnPropertyDescriptor(owner, name) ?? {};
  const make: Function = get ?? owner[name];
  const doubt: Doubt = { last: -1, rule: make };
  doubts.set(owner, doubt);
  const by = (...input: unknown[]) => observe(doubt, () => make(...input), (isSure, result, error) => {
    if (isSure && error) throw error[0];
    // Whether it would have failed is not known either, nor which schema it would have been. The rest can do without.
    return isSure || !(error || name === 'getter') ? result : standIn([...touched].at(-1)!);
  });
  if (get) Object.defineProperty(owner, name, { get: by, enumerable: true, configurable: true });
  else replace(owner, name, by);
  return doubt;
}

/**
 * Calls a function that belongs to a schema, and raises the doubt if it asks for something that is not there. What was
 * thrown comes in a list, since that can be anything.
 */
function observe(doubt: Doubt, run: () => unknown, settle: (isSure: boolean, result: unknown, error?: [unknown]) => unknown): unknown {
  const at = look;
  const call: Call = { used: false, denied: false, outer: calls.getStore() };
  const finish = (result: unknown, error?: [unknown]): unknown => {
    if (error && blame(error[0])) call.used = call.denied = true;
    if (!call.used && doubt.last !== ALWAYS) return settle(true, result, error);
    doubt.last = Math.max(doubt.last, at);
    if (!call.denied || doubt.isTried) return settle(false, result, error);
    // One that remembers what it got instead does not ask again. Then all that it says from now on is a guess.
    doubt.isTried = true;
    return observe(doubt, run, (isSure) => {
      if (isSure) doubt.last = ALWAYS;
      return settle(false, result, error);
    });
  };
  let result: unknown;
  try {
    result = calls.run(call, run);
  } catch (error) {
    return finish(undefined, [error]);
  }
  return result instanceof Promise ? result.then((value) => finish(value), (error) => finish(undefined, [error])) : finish(result);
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
    schema._zod.run = (payload: { value: unknown }, context: unknown) => (passes(payload.value) ? payload : run(payload, context));
  } else {
    const parse = schema._parse;
    schema._parse = (input: { data: unknown }) => (passes(input.data) ? { status: 'valid', value: input.data } : parse.call(schema, input));
  }
}

/** A stand-in is the result of a function that was not loaded, so nobody knows whether the real one would fit. */
export const isStandIn: Condition = (value) => standInLabel(value) !== undefined;

/** A choice from a list of which something is missing. */
export const isChoice: Condition = (value) => typeof value === 'string' || typeof value === 'number';
