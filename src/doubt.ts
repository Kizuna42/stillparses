import { standInLabel, uses } from './stand-in.ts';

/**
 * A rule that needs something that was not loaded can only guess. So its verdict does not count, and the rest of the
 * schema is compared without it. What it lets through is not known to be accepted, which is what a doubt is for.
 */
export interface Doubt {
  raised: boolean;
  /** The function that decides, if the rule is one. */
  rule: Function | undefined;
}

type Definition = Record<string, any>;

const doubts = new WeakMap<object, Doubt>();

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
  const doubt: Doubt = { raised: !isKnown, rule };
  doubts.set(owner, doubt);
  if (!isKnown) owner[name] = () => {};
  else if (isCode) {
    owner[name] = (...input: unknown[]) => {
      const before = uses();
      const [run, settle] = trial(rule, ...input);
      const finish = (error?: unknown) => {
        const counts = uses() === before;
        if (!counts) doubt.raised = true;
        else if (error) throw error;
        settle(counts);
      };
      try {
        const result = run();
        if (result instanceof Promise) return result.then(() => finish(), finish);
      } catch (error) {
        return finish(error);
      }
      finish();
    };
  }
  return doubt;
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
