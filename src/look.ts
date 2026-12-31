import { ask, askLater, clock, TooSlow } from './ask.ts';
import { begin, isCopy, isMatched, isRaised, isStandIn, strictly, watchPardons, type Doubt, type Leave } from './doubt.ts';
import type { Issue, Model, Schema } from './model.ts';
import { children } from './same.ts';
import { ANY, EACH, show, showPath } from './show.ts';
import { blame, explained, standInLabel, standInLabels, touch } from './stand-in.ts';
import { isByChance, restart } from './steady.ts';
import { accepts, along, at, CHOICE, choicesOf, fit, isPlain, isWaiting, labelsWithin, own, placeOf, prune, ranked, set, STRANGER, unwrap } from './walk.ts';

/**
 * rejected: the old version accepts a payload that the new one rejects. Data written before the change is at risk.
 * accepted: the other way round. Code that still runs the old version is at risk.
 * changed: both accept the payload, but the result is not the same.
 */
export type Kind = 'rejected' | 'accepted' | 'changed';

/** One way in which the versions differ for a payload. */
export interface Note {
  kind: Kind;
  path: PropertyKey[];
  /** For a rejection, the same place in this very payload. */
  place?: PropertyKey[];
  /** For a changed result, where that is in it. */
  where?: PropertyKey[];
  /** What the payload has in that place. */
  there: unknown;
  /** What the rejecting version says, or how the result changed. */
  reason: string;
  /** The value, if it was one of the choices and is not any more. The type of the value, if that is wrong. */
  value: string | undefined;
  /** For a rejection, which rule it comes from. See ruleOf(). */
  rule?: () => string | undefined;
  /** What a function says, which can quote the payload, and the signature without that. */
  said?: { message: string; by: string } | undefined;
  /** The old version asked for a random number, so another look may show something else. */
  chance?: boolean | undefined;
  /** Both versions had to leave out a rule for this very value, which may not be fine with it. */
  open?: boolean | undefined;
}

export interface Look {
  /** Whether the old version accepts the payload. */
  accepted: boolean;
  /** Both versions accept it. */
  both?: true;
  /** Neither version accepts it. */
  rejected?: true;
  /** What differs, under a signature that is the same for every payload with the same trouble. */
  notes: Map<string, Note>;
  /** One version took too long or needs something that is out of reach, so nothing is known. */
  late?: true;
}

/**
 * "unsure" says that a schema only accepts the payload because it left out what it has to say against a stand-in. If that
 * was only about defaults, "guessed" has the places that they fill, and the rest counts.
 */
interface Hedge {
  unsure?: true;
  guessed?: PropertyKey[][];
}

type Outcome = ({ ok: true; value: unknown; chance: boolean } & Hedge) | { ok: false; issues: Issue[]; late?: true };

export interface Conditions {
  /** Shows what depends on random numbers. */
  seed?: number;
  /** The payload is not made up. So it is evidence, even with keys in it that no version knows. */
  recorded?: boolean;
  /** How long a text may be that gets all the time it takes. */
  most?: number;
}

/** Runs one payload through both versions and says what differs. */
export async function look(older: Model, newer: Model, payload: unknown, { seed = 1, recorded = false, most }: Conditions = {}): Promise<Look> {
  begin();
  const before = await run(older.schema, payload, seed, most);
  // Without an answer from one of them, there is no need to wait for the other.
  const after = !before.ok && before.late ? before : await run(newer.schema, payload, seed, most);
  return judge(older, newer, payload, before, after, recorded);
}

/** The same for schemas that answer at once. For the others the result is undefined. */
export function glance(older: Model, newer: Model, payload: unknown): Look | undefined {
  begin();
  const before = runNow(older.schema, payload, 1);
  const after = before && runNow(newer.schema, payload, 1);
  return after && judge(older, newer, payload, before, after, false);
}

function judge(older: Model, newer: Model, payload: unknown, before: Outcome, after: Outcome, recorded: boolean): Look {
  const notes = new Map<string, Note>();
  if ([before, after].some((one) => !one.ok && one.late)) return { accepted: false, notes, late: true };
  if (!before.ok && !after.ok) return { accepted: false, notes, rejected: true };
  if (before.ok && after.ok) {
    const found = [...differences(before.value, after.value)].flatMap((one) => apart(one, older, payload)).filter((one) => isChange(one, older, payload) && !isGuessed(before, one.path) && !isGuessed(after, one.path));
    if (!found.length || before.unsure || after.unsure || !(recorded || declares(older, payload))) return { accepted: !before.unsure, both: true, notes };
    for (const difference of found) {
      const steps = along(older, difference.path, payload);
      const path = general(difference.path, steps);
      const named = general(difference.path, steps, payload);
      const sides: [Side, Side] = [[older, steps], [newer, along(newer, difference.path, payload)]];
      if (isDoubtful(...sides) || isDoubtful(sides[1], sides[0]) || sides.some((side) => isAlong(...side, isGuess) || isAlong(...side, isCaught))) continue;
      if (isMistaken(...sides, difference.path, payload) || isMistaken(sides[1], sides[0], difference.path, payload)) continue;
      const how = !('after' in difference) ? 'dropped' : !('before' in difference) ? 'added' : 'changed';
      const there = at(payload, difference.path);
      const strange = path.at(-1) === STRANGER && how !== 'changed' && !sides.some(([, steps]) => isEmptied(steps.at(-1)!.inner, there));
      const reason = how === 'added' ? (there === undefined ? 'was missing' : 'was dropped') + ', is now ' + show(difference.after, true)
        : how === 'changed' ? show(difference.before, true) + ' is now ' + show(difference.after, true)
        : there === undefined ? 'was ' + show(difference.before, true) + ', is now missing' : 'is now dropped';
      const end = strange ? path.length - 1 : path.length;
      notes.set(['changed', how, strange, ...sides.map(([, steps]) => optionsOf(steps)), ...path.slice(0, end).map(String)].join('|'), {
        kind: 'changed',
        path: named.slice(0, end),
        where: difference.path,
        there: strange ? STRANGER : there,
        reason: strange ? (how === 'dropped' ? 'undeclared keys are now dropped' : 'undeclared keys are now kept') : reason,
        value: undefined,
        chance: before.chance,
        open: sides.some(isOpen),
      });
    }
  } else if (before.ok !== after.ok) {
    // The value of the package may break the same rule.
    if ((before.ok && before.unsure) || (after.ok && after.unsure)) return { accepted: false, notes, rejected: true };
    const kind = before.ok ? 'rejected' : 'accepted';
    const [writer, reader] = before.ok ? [older, newer] : [newer, older];
    if (!recorded && !declares(writer, payload)) return { accepted: before.ok, notes };
    const writing: Hedge = before.ok ? before : (after as Hedge);
    const { issues } = (before.ok ? after : before) as { issues: Issue[] };
    const known = issues.filter(({ path }) => !isGuessed(writing, placeOf(payload, path ?? [])));
    if (!known.length) return { accepted: false, notes, rejected: true };
    for (const issue of known.flatMap((one) => explain({ ...one, message: String(one.message) }, reader, payload))) {
      const place = placeOf(payload, issue.path);
      const [written, steps] = [along(writer, place, payload), along(reader, place, payload)];
      // The writer only accepted this if a guess was right, or the reader rejects what may have been a wrong one.
      if (isDoubtful([writer, written], [reader, steps], issue.rule) || isAlong(writer, written, isJudged) || isAlong(reader, steps, isGuess)) continue;
      if (isMistaken([writer, written], [reader, steps], place, payload)) continue;
      // The name of a field may come from a package, and be this one.
      if (steps.some(({ inner }, index) => inner && isMissing(inner) && place[index] !== STRANGER) || isUncertain(place.at(-1), at(payload, place), issue, written.at(-1), steps.at(-1))) continue;
      const path = general(place, steps).map((key, index) => {
        const name = place[index]!;
        return key === ANY && isOneSided(written[index], steps[index], name) ? (typeof name === 'number' ? String(name) : name) : key;
      });
      const there = issue.there ?? at(payload, place);
      const limit = issue.minimum ?? issue.maximum ?? issue.format ?? issue.validation ?? issue.expected ?? '';
      const code = String(issue.code);
      // Several rules can say the same, such as two patterns, or two refinements without a message.
      const rule = issue.rule ?? issue.pattern ?? (issue.validation === 'regex' ? issue.message : '');
      // The option that rejects a key does not have it, so the one that had it has to do.
      const option = optionsOf((code === 'unrecognized_keys' ? written : steps).slice(0, steps.length - tagOf(issue)));
      const by = [kind, code, rule, typeof limit === 'object' ? show(limit) : limit, option, ...path.map(String)].join('|');
      const isSaid = code === 'custom';
      // A payload can hold JSON as a text, in which there are no places.
      const isPlace = !place.length || typeof (at(payload, place.slice(0, -1)) ?? '') === 'object';
      notes.set(isSaid ? by + '|' + template(issue.message, payload) : by, {
        kind,
        path,
        place,
        there,
        reason: explained(issue.message),
        value: CHOICE.test(code) ? (isListed(written.length ? written.at(-1)!.inner : writer) ? show(there, true) : undefined) : code === 'invalid_type' && isPlace ? typeOf(there) : undefined,
        rule: () => ruleOf(issue),
        open: isOpen([writer, written]) || (isAboutKey(place.at(-1), at(payload, place), steps.at(-1)) && doubtsOf(keysOf(written.at(-1))).some(isRaised)),
        said: isSaid ? { message: issue.message, by } : undefined,
      });
    }
  }
  return { accepted: before.ok && !before.unsure, ...(before.ok && after.ok && { both: true }), notes };
}

/** Whether a schema makes undefined of a value. The key is gone then because of this value, and another one may stay. */
function isEmptied(model: Model | undefined, value: unknown): boolean {
  const result = model && runNow(model.schema, value, 1);
  return !!result?.ok && result.value === undefined;
}

/** What an issue has that depends on the payload, or that is given elsewhere. */
const NOT_RULE = new Set('path message input received keys there fatal unionErrors errors issues tag'.split(' '));

/** Issues of Zod 3 that do not have everything the rule goes by, such as the pattern or the version of an address. */
const VAGUE = /^(?:regex|ip|cidr|datetime|time|jwt)$/;

/**
 * Describes the rule behind an issue, so that two of them can be told apart even if their messages are the same. There is
 * no description if the issue does not say everything about the rule, or if only a function knows what it wants.
 */
function ruleOf(issue: Issue): string | undefined {
  try {
    return described(issue);
  } catch {
    // A transform can add an issue of any shape.
    return undefined;
  }
}

function described(issue: Issue): string | undefined {
  const { code, path, rule, validation, unionErrors, errors, issues } = issue;
  if (rule !== undefined || code === 'custom' || code === 'threw' || VAGUE.test(String(validation))) return undefined;
  // Zod 4 says which format it is, but only a pattern, a prefix or a suffix says all about it.
  if (code === 'invalid_format' && (issue.includes !== undefined || !(issue.pattern ?? issue.prefix ?? issue.suffix))) return undefined;
  // What the options of a union say, or the key of a record. In Zod 3, their paths begin at the payload.
  const nested = [
    ...((unionErrors as { issues: Issue[] }[] | undefined)?.map((one) => one.issues.map((inner) => ({ ...inner, path: inner.path.slice(path.length) }))) ?? []),
    ...((errors as Issue[][] | undefined) ?? []),
    ...(issues ? [issues as Issue[]] : []),
  ].map((some) => some.map((one) => [one.path.map(String), described(one)] as const));
  if ((code === 'invalid_union' && !nested.length) || nested.flat().some(([, one]) => one === undefined)) return undefined;
  const own = Object.entries(issue).filter(([key, value]) => !NOT_RULE.has(key) && value !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return show([Object.fromEntries(own), nested]);
}

/** Whether a schema gives all the values that it accepts. */
function isListed(model: Model | undefined): boolean {
  return listOf(model) !== undefined;
}

/** All the values that a schema accepts, if it gives them. A rule may still be against some. A union can be an option of itself. */
function listOf(model: Model | undefined, seen = new Set<Model>()): unknown[] | undefined {
  const inner = model && unwrap(model);
  if (inner?.kind === 'leaf') return inner.complete ? inner.values : undefined;
  if (inner?.kind !== 'union') return undefined;
  if (seen.has(inner)) return [];
  seen.add(inner);
  const lists: unknown[][] = [];
  for (const option of inner.options) {
    const list = listOf(option(), seen);
    if (!list) return undefined;
    lists.push(list);
  }
  return lists.flat();
}

/**
 * Whether two records list their keys, and only one of them has this one. It is a change of its own then, like a field of an
 * object. If one of them takes any key, all those that the other one lists would be.
 */
function isOneSided(one: Steps[number] | undefined, two: Steps[number] | undefined, key: PropertyKey): boolean {
  const [ours, theirs] = [namesOf(one), namesOf(two)];
  return !!ours && !!theirs && ours.has(String(key)) !== theirs.has(String(key));
}

const names = new WeakMap<Model, Set<string> | undefined>();

/** The keys of a record, if it lists them. A number is a text once it is a key. */
function namesOf(step: Steps[number] | undefined): Set<string> | undefined {
  if (step?.outer?.kind !== 'record') return undefined;
  const keys = step.outer.key();
  if (!names.has(keys)) names.set(keys, listOf(keys) && new Set(listOf(keys)!.filter((value) => accepts(keys, value)).map(String)));
  return names.get(keys);
}

function typeOf(value: unknown): string {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : value instanceof Date ? 'date' : typeof value;
}

/** Whether two notes are about the same rule, as their messages only differ in words that the payloads have. */
export function isSame(one: Note, two: Note, payloads: unknown[]): boolean {
  return !!one.said && one.said.by === two.said?.by && template(one.said.message, payloads) === template(two.said.message, payloads);
}

/** A message without what it quotes from the payload, so that the same rule has the same signature each time. */
function template(message: string, payload: unknown): string {
  const quotes = new Set([...quoted(show(payload))].map((quote) => JSON.parse(quote) as string));
  let text = message;
  for (const quote of [...quotes].sort((a, b) => b.length - a.length)) {
    // Single letters follow below. A key such as id must not be cut out of the word invalid.
    if (quote.length > 100) text = text.replaceAll(quote, '…');
    else if (!/^\w?$/.test(quote)) text = text.replace(new RegExp((/^\w/.test(quote) ? '\\b' : '') + quote.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') + (/\w$/.test(quote) ? '\\b' : ''), 'g'), '…');
  }
  return text.replace(/\b\w\b|\d+/g, '…').replace(/[\s…]+/g, ' ').replace(/(["'`])\1/g, '$1 $1');
}

/** Every text in quotes. A regular expression runs out of stack for one with millions of characters. */
function* quoted(text: string): Generator<string> {
  for (let start = text.indexOf('"'); start >= 0; ) {
    let end = start;
    let slashes: number;
    do {
      end = text.indexOf('"', end + 1);
      if (end < 0) return;
      for (slashes = 0; text[end - 1 - slashes] === '\\'; ) slashes++;
    } while (slashes % 2);
    yield text.slice(start, end + 1);
    start = text.indexOf('"', end + 1);
  }
}

/** Schemas that have asked to be waited for. */
const waits = new WeakSet<Schema>();

function runNow(schema: Schema, payload: unknown, seed: number, most?: number): Outcome | undefined {
  if (waits.has(schema)) return undefined;
  const make = () => {
    restart(seed);
    return copy(payload);
  };
  const pardoned = watchPardons();
  try {
    const result = outcome(ask(schema, make, most));
    if (!result.ok) return result;
    const questions = hedge(payload, pardoned());
    let next = questions.next();
    while (!next.done) next = questions.next(issuesNow(next.value, () => ask(schema, make, most)));
    return { ...result, ...next.value };
  } catch (error) {
    if (!isWaiting(error)) return threw(error);
    waits.add(schema);
    return undefined;
  }
}

/** Asks a schema that accepted a payload again, with less that it may leave out, and gets what it says then. */
function* hedge(payload: unknown, pardoned: { values: boolean; defaults: boolean }): Generator<Leave, Hedge, Issue[] | undefined> {
  if (pardoned.values) {
    const issues = yield 'defaults';
    if (!issues || issues.length) return { unsure: true };
  }
  const issues = pardoned.defaults ? yield 'nothing' : undefined;
  return issues?.length ? { guessed: issues.map(({ path }) => gapOf(payload, path ?? [])) } : {};
}

/** Where a payload has nothing on the way to a place. That is what a default fills. */
function gapOf(payload: unknown, path: PropertyKey[]): PropertyKey[] {
  if (payload === undefined) return [];
  const place = placeOf(payload, path);
  const end = place.findIndex((_, index) => at(payload, place.slice(0, index + 1)) === undefined);
  return end < 0 ? place : place.slice(0, end + 1);
}

/** Whether what a schema made of a place goes by a default that may not fit. */
function isGuessed({ guessed = [] }: Hedge, place: PropertyKey[]): boolean {
  return guessed.some((gap) => gap.slice(0, place.length).every((key, index) => key === place[index]));
}

/** The issues of a schema that leaves out less. None if it accepts the payload, and undefined if it fails. */
function issuesNow(leave: Leave, again: () => ReturnType<Schema['safeParse']>): Issue[] | undefined {
  try {
    return issuesOf(strictly(leave, again));
  } catch (error) {
    // Only another option may have to be waited for.
    if (isWaiting(error)) throw error;
    return undefined;
  }
}

function issuesOf(result: ReturnType<Schema['safeParse']>): Issue[] {
  return result.success ? [] : result.error.issues;
}

/**
 * What two versions have in a place of their results, if they agree there and in every other place with the same name.
 * Undefined if they do not, or if there is nothing.
 */
export async function agreed(older: Model, newer: Model, payload: unknown, path: string, where: PropertyKey[]): Promise<string | undefined> {
  const { notes } = await look(older, newer, payload, { recorded: true });
  if ([...notes.values()].some((note) => showPath(note.path) === path)) return undefined;
  const [before, after] = [await run(older.schema, payload, 1), await run(newer.schema, payload, 1)];
  if (!before.ok || !after.ok) return undefined;
  const [one, two] = [at(before.value, where), at(after.value, where)];
  return one === undefined || two === undefined || [...differences(one, two)].length ? undefined : show(one);
}

async function run(schema: Schema, payload: unknown, seed: number, most?: number): Promise<Outcome> {
  const now = runNow(schema, payload, seed, most);
  if (now) return now;
  restart(seed);
  const pardoned = watchPardons();
  try {
    const result = outcome(await askLater(schema, copy(payload)));
    if (!result.ok) return result;
    const questions = hedge(payload, pardoned());
    let next = questions.next();
    while (!next.done) {
      restart(seed);
      next = questions.next(await strictly(next.value, () => askLater(schema, copy(payload))).then(issuesOf, () => undefined));
    }
    return { ...result, ...next.value };
  } catch (error) {
    return threw(error);
  }
}

/** What the message begins with if a schema does not even answer. */
export const THREW = 'threw ';

function threw(error: unknown): Outcome {
  if (error instanceof TooSlow || blame(error)) return { ok: false, issues: [], late: true };
  return { ok: false, issues: [{ code: 'threw', path: [], message: THREW + String(error).split('\n')[0] }] };
}

function outcome(result: ReturnType<Schema['safeParse']>): Outcome {
  return result.success ? { ok: true, value: result.data, chance: isByChance() } : { ok: false, issues: result.error.issues };
}

/**
 * Takes an issue apart. A failed union only says that no option matched, where the option that was meant says why. The
 * path of the issue begins at the value, and so do those of the result.
 */
function explain(issue: Issue, model: Model | undefined, value: unknown): Issue[] {
  const { path } = issue;
  if (issue.code === 'unrecognized_keys') return (issue.keys as string[]).map((key) => (key === STRANGER ? { ...issue, message: 'undeclared keys are rejected', there: STRANGER } : { ...issue, path: [...path, key], message: 'Unrecognized key' }));
  if (issue.code !== 'invalid_union') return [issue];
  if (issue.discriminator && Array.isArray(issue.options)) return [{ ...choose(path, issue.options), tag: 1 }];
  // Zod 3 gives nested issues their full path, Zod 4 a path from the union on.
  const nested = (issue.unionErrors as { issues: Issue[] }[] | undefined)?.map(({ issues }) => issues.map((one) => cut(one, path.length)));
  const all = (issue.errors as Issue[][] | undefined) ?? nested ?? [];
  if (!all.length || all.some((issues) => !issues.length)) return [issue];
  const here = at(value, path);
  const outer = model && (path.length ? along(model, path, value).at(-1)!.inner : model);
  const union = outer && unwrap(outer);
  const options = union?.kind === 'union' && union.options.length === all.length ? union.options.map((option) => option()) : [];
  const reasons = all.map((issues, index) => issues.flatMap((one) => explain(one, options[index], here)));

  // Every option wants another value in the same place, say another type of event. None of them was meant.
  const choices = reasons.map((issues) => issues.filter((one) => CHOICE.test(String(one.code)) && one.path.length <= 1));
  const isAt = (key: PropertyKey | undefined) => (one: Issue) => one.path[0] === key;
  const shared = choices[0]!.find((one) => choices.every((some) => some.some(isAt(one.path[0]))));
  if (shared) return [{ ...choose([...path, ...shared.path], choices.flatMap((some) => some.filter(isAt(shared.path[0])).flatMap(choicesOf))), tag: shared.path.length }];

  // An option that does not even want this type of value says nothing about it.
  const [closest] = ranked(reasons, options, here).filter((index) => reasons[index]!.some((one) => one.path.length));
  return closest === undefined ? [issue] : reasons[closest]!.map((one) => ({ ...one, path: [...path, ...one.path] }));
}

/**
 * An issue of Zod 3 with a path that begins later, and so do those in a union inside it. If their paths do not go on from
 * that of the issue, a function has passed it on from another schema, and they begin there already.
 */
function cut(issue: Issue, length: number): Issue {
  const { path } = issue;
  const shorter = { ...issue, path: path.slice(length) };
  // Only a function makes this one fatal.
  if (issue.code !== 'invalid_union' || !issue.unionErrors || issue.fatal) return shorter;
  const unionErrors = (issue.unionErrors as { issues: Issue[] }[]).map(({ issues }) => ({
    issues: issues.map((one) => (path.every((key, index) => one.path[index] === key) ? cut(one, length) : one)),
  }));
  return { ...shorter, unionErrors };
}

function choose(path: PropertyKey[], choices: unknown[]): Issue {
  const values = [...new Set(choices)];
  return { code: 'invalid_value', path, values, message: (values.length === 1 ? 'Invalid input: expected ' : 'Invalid option: expected one of ') + values.map((value) => show(value)).join('|') };
}

/**
 * Seeds to compare the first one with. A choice of three can come out the same for two of them, so there are more. They are
 * far apart, as the first number after a seed is close to the one after the next seed.
 */
const SEEDS = [2, ...Array.from({ length: 8 }, (_, index) => Math.imul(index + 1, 2_164_173_191) >>> 0)];

/**
 * Whether a difference comes and goes with the random numbers, in which case it says nothing about the schema. If one of the
 * versions has the same value each time, the difference is there whatever the numbers are. "budget" is the time in
 * milliseconds for more than two of them. Several differences share it, as a function can be slow. Once the old version is
 * known to vary, the new one is asked with all of them, since the same value twice would look like one that never changes.
 */
export async function isRandom(older: Model, newer: Model, payload: unknown, note: Note, budget: { left: number }): Promise<boolean> {
  if (note.kind !== 'changed') return false;
  const before = await varies(older, older, payload, note, budget);
  const after = before && (await varies(newer, older, payload, note));
  return !!after && (before === 'nearby' ? after === 'always' : after !== 'nearby' || before === 'always');
}

/**
 * How often a version has another value with other random numbers, in the place that the note is about. If the value is only
 * there in one version, this is about whether it is there at all. Its key may be random, and then that is never there again,
 * and the other version never has it. All that can be seen in that one is that another key next to it comes and goes. Places
 * have their names from the old version, like the one in the note.
 */
async function varies(version: Model, older: Model, payload: unknown, note: Note, budget = { left: Infinity }): Promise<'always' | 'sometimes' | 'nearby' | undefined> {
  const isOneSided = note.reason.startsWith('was ') || note.reason === 'is now dropped';
  const [place, parent] = [showPath(note.path), showPath(note.path.slice(0, -1))];
  let [isNearby, isOther, isAgain] = [false, false, false];
  const one = await run(version.schema, payload, 1);
  for (const seed of SEEDS) {
    if (seed !== SEEDS[0] && budget.left <= 0) break;
    const start = clock();
    const two = await run(version.schema, payload, seed);
    if (seed !== SEEDS[0]) budget.left -= clock() - start;
    // Without an answer in time nobody knows. It can only be chance if there was some in the first place.
    if ([one, two].some((each) => !each.ok && each.late)) return note.chance ? 'always' : undefined;
    if (one.ok !== two.ok) return 'always';
    if (!one.ok || !two.ok) return undefined;
    const found = [...differences(one.value, two.value)].flatMap((each) => apart(each, older, payload)).filter((each) => !(isOneSided && 'before' in each && 'after' in each)).map(({ path }) => general(path, along(older, path, payload), payload));
    if (found.some((path) => showPath(path) === place)) isOther = true;
    else isAgain = true;
    if (isOneSided && found.some((path) => path.length === note.path.length && showPath(path.slice(0, -1)) === parent)) isNearby = true;
    if (isOther && (isAgain || !isOneSided)) return 'sometimes';
    if (!one.chance && !two.chance) break;
  }
  return isOther ? 'always' : isNearby ? 'nearby' : undefined;
}

/** Whether a payload could have been written with this version in mind: every key in it is one that the version knows. */
export function declares(model: Model, value: unknown): boolean {
  if (typeof value === 'string') return declaresText(model, value);
  const inner = unwrap(model);
  switch (inner.kind) {
    case 'object':
      return !isPlain(value) || Object.entries(value).every(([key, item]) => {
        const own = inner.keys.get(key);
        return own ? declares(own(), item) : key === STRANGER || typeof inner.others === 'function';
      });
    case 'both':
      return !isPlain(value) || Object.entries(value).every(([key, item]) => inner.sides.some((side) => declares(side(), { [key]: item })));
    case 'union':
      return meant(inner.options, value).some((option) => declares(option, value));
    case 'array':
      return !Array.isArray(value) || value.every((item) => declares(inner.item(), item));
    case 'tuple':
      return !Array.isArray(value) || value.every((item, index) => declares(inner.items[index]?.() ?? inner, item));
    case 'record':
      return !isPlain(value) || Object.values(value).every((item) => declares(inner.value(), item));
    case 'map':
      return !(value instanceof Map) || [...value].every(([key, item]) => declares(inner.key(), key) && declares(inner.value(), item));
    case 'set':
      return !(value instanceof Set) || [...value].every((item) => declares(inner.item(), item));
    default:
      return true;
  }
}

/**
 * The same for a text. If it is JSON, what is in there has to be known to the schema that comes after the function, or else to
 * the function. "above" is where this has been with the same text, as a schema can contain itself.
 */
function declaresText(model: Model, text: string, above: Model[] = []): boolean {
  if (above.includes(model)) return true;
  const further = (inner: Model) => declaresText(inner, text, [...above, model]);
  switch (model.kind) {
    case 'wrap':
      return further(model.inner());
    case 'union':
      return meant(model.options, text).some(further);
    case 'pipe': {
      const to = model.to();
      if (!further(model.from()) || !further(to)) return false;
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return true;
      }
      return declares(to, value) || reads(model, to, text, value);
    }
    default:
      return true;
  }
}

/** Whether a function makes use of a key in some JSON that the schema after it does not declare, as the result is another one without it. */
function reads(model: Model, to: Model, text: string, value: unknown): boolean {
  const known = prune(to, value);
  // Not every kind of schema can be asked to leave a key out. If this one would not even take the value, the function has changed it.
  if (known === value) return !accepts(to, value);
  const [all, some] = [text, JSON.stringify(known)].map((one) => runNow(model.schema, one, 1));
  if (!all?.ok || !some?.ok) return true;
  // One that keeps every key has them in the result as well.
  return !differences(prune(to, all.value), some.value).next().done;
}

/** The options of a union that accept a value, or all of them if none does. */
function meant(all: (() => Model)[], value: unknown): Model[] {
  const options = all.map((option) => option());
  const fitting = options.filter((option) => accepts(option, value));
  return fitting.length ? fitting : options;
}

/**
 * Whether a schema only accepts what is in this place because something it needs was not loaded. See doubt.ts. A rule that
 * the other one has to leave out as well does not count, as it is no part of what differs. "culprit" is the number of the
 * rule that makes the difference, if it is one with a function.
 */
function isDoubtful([model, steps]: Side, [other, others]: Side, culprit?: unknown): boolean {
  const models = [model, ...steps.map(({ inner }) => inner)];
  // Everything further in passes as it is, too.
  if (models.slice(0, -1).some((one) => one && isAny(one, isMissing))) return true;
  return !isMatched(doubtsOf(models.at(-1)), doubtsOf(others.length ? others.at(-1)!.inner : other), culprit);
}

/** Whether a rule was left out for what is in this place. */
function isOpen([model, steps]: Side): boolean {
  return doubtsOf(steps.length ? steps.at(-1)!.inner : model).some(isRaised);
}

/** What may have been left out of the rules for a value. */
function doubtsOf(model: Model | undefined): Doubt[] {
  const found = new Set<Doubt>();
  if (model) isAny(model, ({ doubts }) => (doubts.forEach((one) => found.add(one)), false));
  return [...found];
}

type Steps = ReturnType<typeof along>;

const numbers = new WeakMap<Model, number>();
let last = 0;

/** Tells apart the options of a union that have the same place. Each may have changed in its own way. */
function optionsOf(steps: Steps): string {
  return steps.map(({ outer }) => (outer ? (numbers.get(outer) ?? (numbers.set(outer, ++last), last)) : 0)).join();
}

/** How many steps at the end of the path are about the tag that no option of a union has. That is no matter of one of them. */
function tagOf({ code, tag, discriminator }: Issue): number {
  return code === 'invalid_value' && typeof tag === 'number' ? tag : code === 'invalid_union_discriminator' || discriminator ? 1 : 0;
}

/** A version, and what it has for each step to a place in the payload. */
type Side = [Model, Steps];

/**
 * Whether one side may have taken the wrong option of a discriminated union. That is so if it only has this tag where one was
 * not loaded, and the other side knows it, or takes it for another one that was not loaded. What else is in this option then
 * says nothing about the one that is meant.
 */
function isMistaken([model, steps]: Side, [other, others]: Side, path: PropertyKey[], payload: unknown): boolean {
  return [model, ...steps.map(({ inner }) => inner)].some((one, index) => {
    const here = at(payload, path.slice(0, index));
    if (!isPlain(here)) return false;
    const guessed = tagsFor(one, here).filter(({ open }) => open.length);
    if (!guessed.length) return false;
    const theirs = tagsFor(index ? others[index - 1]!.inner : other, here);
    return guessed.some(({ key, open }) => theirs.some((tag) => tag.key === key && !tag.open.some((name) => open.includes(name))));
  });
}

/**
 * The tags by which a value gets to an option, or that an object asks for. If one is not known, "open" has the names of
 * those that were not loaded in the option that was taken.
 */
function tagsFor(model: Model | undefined, here: Record<string, unknown>, depth = 0): { key: string; open: string[] }[] {
  const inner = model && unwrap(model);
  if (!inner || depth > 20) return [];
  const further = (next: Model | undefined) => tagsFor(next, here, depth + 1);
  if (inner.kind === 'both') return inner.sides.flatMap((side) => further(side()));
  if (inner.kind === 'object') return [...inner.keys].filter(([key, choice]) => isListed(choice()) && accepts(choice(), own(here, key))).map(([key]) => ({ key, open: [] }));
  if (inner.kind !== 'union') return [];
  const options = inner.options.map((option) => option());
  const tags = inner.tag?.of() ?? [];
  const known = tags.findIndex((some) => some.includes(own(here, inner.tag!.key)));
  const taken = options[known] ?? options.find((option) => accepts(option, here)) ?? fit(here)(options)[0];
  const open = known < 0 ? (tags[options.indexOf(taken!)] ?? []).filter(isStandIn).flatMap((tag) => (typeof tag === 'string' ? tag : standInLabels(tag))) : [];
  return [...(known >= 0 || open.length ? [{ key: inner.tag!.key, open }] : []), ...further(taken)];
}

/**
 * The same for a key of a record or of a map, and the value that it has there. An issue does not say which of the two it is
 * about. Without a value, the key is one that the reader wants, and that the writer may want as well.
 */
function isUncertain(key: unknown, value: unknown, { code, there, rule, issues }: Issue, written: Steps[number] | undefined, step: Steps[number] | undefined): boolean {
  // This one is about something in the value.
  if (there === STRANGER) return false;
  const [ours, theirs] = [keysOf(written), keysOf(step)];
  const isUnsure = (model: Model | undefined) => doubtsOf(model).some(isRaised);
  // The schema for the keys takes any if a stand-in is one of them. But then Zod still looks for the others in a list.
  if (code === 'unrecognized_keys') return isUnsure(ours) || isUnsure(theirs);
  // Zod 4 has one issue for the key, with those of its rules inside. One rule that is known to differ is enough.
  const culprits = code === 'invalid_key' && Array.isArray(issues) && issues.length ? (issues as Issue[]).map((one) => one.rule) : [rule];
  return !culprits.some((culprit) => isMatched(doubtsOf(ours), doubtsOf(theirs), culprit)) && isAboutKey(key, value, step);
}

/** Whether an issue is about the key and not about the value, as far as anybody can tell. */
function isAboutKey(key: unknown, value: unknown, step: Steps[number] | undefined): boolean {
  const keys = keysOf(step);
  return value === undefined || (!!keys && !accepts(keys, key));
}

/** The schema for the keys, if this is a step into a record or into a map. */
function keysOf(step: Steps[number] | undefined): Model | undefined {
  return step?.outer?.kind === 'record' || step?.outer?.kind === 'map' ? step.outer.key() : undefined;
}

function isMissing(model: Model): boolean {
  return model.kind === 'unknown' && model.doubts.some(isRaised);
}

/** Whether something is true of what a schema has for a place, or for one that this is in. */
function isAlong(model: Model, steps: Steps, condition: (model: Model) => boolean): boolean {
  return [model, ...steps.map(({ inner }) => inner)].some((one) => one && isAny(one, condition));
}

/** Whether a function made this value with the help of something that was not loaded. */
function isGuess({ guesses }: Model): boolean {
  return guesses.some(isRaised);
}

/** Whether there are rules for what it made. */
function isJudged(model: Model): boolean {
  return model.kind === 'pipe' && isAny(model.from(), isGuess);
}

/** Whether another value may be there, or may not, because a rule was left out. */
function isCaught(model: Model): boolean {
  return model.kind === 'wrap' && !!model.catches && isWithin(model.inner(), (one) => one.doubts.some(isRaised) || isGuess(one));
}

function isWithin(model: Model, condition: (model: Model) => boolean, seen = new Set<Model>()): boolean {
  if (seen.has(model) || seen.size > 1_000) return false;
  seen.add(model);
  return condition(model) || children(model).some(([, inner]) => isWithin(inner(), condition, seen));
}

/** Whether something is true of a schema, or of one that decides about the same value. */
function isAny(model: Model, condition: (model: Model) => boolean, depth = 0): boolean {
  if (condition(model)) return true;
  if (depth > 20) return false;
  const next = model.kind === 'wrap' ? [model.inner] : model.kind === 'pipe' ? [model.from, model.to] : model.kind === 'both' ? model.sides : model.kind === 'union' ? model.options : [];
  return next.some((inner) => isAny(inner(), condition, depth + 1));
}

/**
 * Replaces positions in lists and keys of records, so that the same trouble has the same path everywhere. With a payload,
 * a key that is not in there keeps its name: it was not made up, but comes from a default or a function.
 */
function general(path: PropertyKey[], steps: Steps, payload?: unknown): PropertyKey[] {
  return path.map((key, index) => {
    const { outer } = steps[index]!;
    if (outer?.kind === 'record' || outer?.kind === 'map') return payload === undefined || at(payload, path.slice(0, index + 1)) !== undefined ? ANY : key;
    return typeof key === 'number' && outer?.kind !== 'tuple' ? EACH : key;
  });
}

interface Difference {
  path: PropertyKey[];
  before?: unknown;
  after?: unknown;
  /** What differs in a Map, a Set or an instance of a class. These are shown as a whole. */
  within?: Part[];
}

/** One key or item of a Map or a Set, or all fields of an instance. The paths of the differences begin there. */
interface Part {
  place: 'key' | 'item' | 'fields';
  index: number;
  differences: Difference[];
}

/** A key that is new in the result is an addition, not a change. */
function isChange({ path, within, ...sides }: Difference, model: Model | undefined, payload: unknown): boolean {
  if (!within && 'before' in sides) return true;
  const steps = model ? along(model, path, payload) : [];
  if (!within) return !!model && (general(path, steps).at(-1) === STRANGER || steps.every(({ outer, inner }) => inner && outer?.kind !== 'anything'));
  const inner = path.length ? steps.at(-1)?.inner : model;
  const there = at(payload, path);
  return within.some(({ place, index, differences }) => {
    if (place === 'fields') return differences.some((one) => isChange(one, inner, there));
    const step = inner && along(inner, [index], there)[0];
    const outer = step?.outer;
    const next = place === 'item' ? step?.inner : outer?.kind === 'map' || outer?.kind === 'record' ? outer.key() : undefined;
    const items = there instanceof Map ? [...(place === 'key' ? there.keys() : there.values())] : there instanceof Set || Array.isArray(there) ? [...there] : [];
    return differences.some((one) => isChange(one, next, items[index]));
  });
}

/**
 * Takes a Map apart if the payload has the same keys and the schema treats them alike, so that a path says where the change is.
 * If a function made the keys, each of them would be a finding of its own.
 */
function apart(difference: Difference, model: Model, payload: unknown): Difference[] {
  const { path, before, within } = difference;
  if (!(before instanceof Map) || !within) return [difference];
  const keys = [...before.keys()] as PropertyKey[];
  const isKnown = ({ place, index }: Part) => {
    const inner = [...path, keys[index]!];
    return place === 'item' && /^(?:string|number)$/.test(typeof keys[index]) && at(payload, inner) !== undefined && /^(?:map|record)$/.test(along(model, inner, payload).at(-1)!.outer?.kind ?? '');
  };
  if (!within.every(isKnown)) return [difference];
  return within.flatMap(({ index, differences }) => differences.flatMap((one) => apart({ ...one, path: [...path, keys[index]!, ...one.path] }, model, payload)));
}

/** Where two results differ. A key that holds undefined counts as missing. */
export function* differences(before: unknown, after: unknown, path: PropertyKey[] = []): Generator<Difference> {
  if (before === after || (Number.isNaN(before) && Number.isNaN(after))) return;
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    for (const [index, item] of before.entries()) yield* differences(item, after[index], [...path, index]);
  } else if (isPlain(before) && isPlain(after)) {
    const [isOlderCopy, isNewerCopy] = [isCopy(before), isCopy(after)];
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const [one, two] = [own(before, key), own(after, key)];
      if (((one === undefined && isOlderCopy) || (two === undefined && isNewerCopy)) && standInLabel(key) === undefined) continue;
      yield* differences(one, two, [...path, key]);
    }
  } else if (before instanceof Map && after instanceof Map && before.size === after.size) {
    yield* whole(before, after, path, [...parts('key', [...before.keys()], [...after.keys()]), ...parts('item', [...before.values()], [...after.values()])]);
  } else if (before instanceof Set && after instanceof Set && before.size === after.size) {
    yield* whole(before, after, path, parts('item', [...before], [...after]));
  } else if (isInstance(before) && isInstance(after) && nameOf(before) === nameOf(after)) {
    yield* whole(before, after, path, [{ place: 'fields', index: 0, differences: [...differences({ ...before }, { ...after })] }]);
  } else {
    // What a package would have made of the value is not known without the package, nor how many items it would have added to a list.
    const labels = new Set([...labelsWithin(before), ...labelsWithin(after)]);
    if (labels.size) for (const label of labels) touch(label, true);
    else if (before === undefined) yield { path, after };
    else if (after === undefined) yield { path, before };
    else if (typeof before === 'function' && typeof after === 'function') return;
    else if (show(before, false, false) !== show(after, false, false)) yield { path, before, after };
  }
}

function* whole(before: unknown, after: unknown, path: PropertyKey[], all: Part[]): Generator<Difference> {
  const within = all.filter((part) => part.differences.length);
  if (within.length) yield { path, before, after, within };
}

/** In a Map or a Set, undefined is an item like any other. */
function parts(place: Part['place'], before: unknown[], after: unknown[]): Part[] {
  return before.map((one, index) => {
    const two = after[index];
    return { place, index, differences: (one === undefined) !== (two === undefined) ? [{ path: [], before: one, after: two }] : [...differences(one, two)] };
  });
}

/** Whether the fields of an object say what it is. A URL has none, those of a buffer are its bytes, and a kind of Date also has a time. */
function isInstance(value: unknown): value is object {
  if (typeof value !== 'object' || value === null || isPlain(value) || Array.isArray(value) || ArrayBuffer.isView(value)) return false;
  return ![Date, Map, Set, RegExp].some((one) => value instanceof one) && Object.keys(value).length > 0;
}

/** The name of its class, without the number that show() leaves out as well. */
function nameOf({ constructor }: object): unknown {
  const name: unknown = constructor?.name;
  return typeof name === 'string' ? name.replace(/\d+$/, '') : name;
}

/** structuredClone would make dates that belong to another Date. */
function copy(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(copy);
  if (value instanceof Date) return new Date(+value);
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [copy(key), copy(item)]));
  if (value instanceof Set) return new Set([...value].map(copy));
  if (!isPlain(value)) return value;
  const result = {};
  for (const key of Object.keys(value)) set(result, key, copy(value[key]));
  return result;
}
