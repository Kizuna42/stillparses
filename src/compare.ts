import { clock, misses } from './ask.ts';
import { constantsIn } from './constants.ts';
import { forget } from './doubt.ts';
import { hiding, type Hidden } from './hidden.ts';
import { agreed, isRandom, isSame, look, THREW, type Kind, type Look, type Note } from './look.ts';
import { Reader, type Model, type Schema } from './model.ts';
import { isNew, isSimpler, Payloads, SAME_CODE, type Hints, type Limits } from './payloads.ts';
import { children, equal, fingerprint, OF_ZOD } from './same.ts';
import { remade, show, showPath, showShort, visible } from './show.ts';
import { smaller } from './shrink.ts';
import { denied, touched } from './stand-in.ts';

export interface Finding {
  kind: Kind;
  /** Where in the payload, for example items[].price. Empty for the payload itself. */
  path: string;
  /** What the rejecting version says, or how the result changed. */
  reason: string;
  /** The values that are not one of the choices, or the types that are wrong. The first is the one in the payload. */
  values: string[];
  /** Which rule rejects it. Undefined if that is not known, as for a function. See ruleOf() in look.ts. Empty if the result changed. */
  rule?: string | undefined;
  /** What the payload has in that place. */
  there: string;
  /** The smallest payload that shows it. */
  payload: string;
  /** The same, but with long values written as an expression. */
  short: string;
  /** Packages that were loaded, but whose rules this one does without. See joined() in check.ts. */
  missing?: string[];
  /** See Note in look.ts. */
  where?: PropertyKey[] | undefined;
  open?: boolean | undefined;
}

export interface Comparison {
  /** The definitions are the same and hold no code, so there was nothing to try. The payloads that were given are left to count(). */
  same: boolean;
  /** Payloads tried on the schema or on a part of it. A part that several schemas share counts for the first one. */
  payloads: number;
  /** How many payloads for the whole schema the old version accepted. */
  accepted: number;
  /** The same for those that were given. */
  recorded: number;
  findings: Finding[];
  /** Packages that this schema uses but that were not loaded. */
  missing: string[];
  /** There were more payloads than the limits on number and time allow, or one took too long. */
  stopped: boolean;
  /** No value was found for a part of the schema that is not the same in both versions. */
  hollow: boolean;
  /** Where a rejection may hide other changes, as no old data gets past it. This only matters if somebody accepts it. */
  hidden: Hidden[];
  /** Which of the payloads to begin with both versions reject, or one of them does not answer in time. */
  rejected: string[];
  /** Limits in the schema that are too large to try. */
  beyond: number[];
  /** A rule may compare with a constant that was not tried, as there are too many of them. */
  cut: boolean;
}

export interface Options extends Hints, Limits {
  /** Payloads to try in addition to the ones made up here. */
  recorded?: unknown[];
  /** Payloads to begin with, as they made a difference before. */
  first?: unknown[];
  /** Tells for each side which version of Zod a schema is from. Zod 3 does not know its own. */
  zod?: [older: (schema: Schema) => string, newer: (schema: Schema) => string];
}

/** How many parts of a schema to look through. One that contains itself may have no end. */
const MOST = 5_000;

/** A payload, and what both versions have said about it. */
interface Confirmed {
  note: Note;
  payload: unknown;
}

interface Found extends Confirmed {
  text: string;
  values: Set<string>;
  recorded: boolean;
}

export async function compare(older: Schema, newer: Schema, { recorded = [], first = [], zod = [() => '', () => ''], time = 8_000, ...options }: Options = {}): Promise<Comparison> {
  forget();
  const readers = zod.map((version) => new Reader(version)) as [Reader, Reader];
  const versions = [readers[0].read(older), readers[1].read(newer)] as const;
  if (equal(...versions, 'no code')) return { same: true, payloads: 0, accepted: 0, recorded: 0, findings: [], missing: [], stopped: recorded.length > 0, hollow: false, hidden: [], rejected: [], beyond: [], cut: false };
  // Reading a definition sets a watch on its rules, so all of it comes before the first payload.
  versions.forEach((model) => fingerprint(model));
  const cut = isCut(...versions, options);
  touched.clear();

  const found = new Map<string, Found>();
  const seen = new Set<string>();
  /** A payload for each set of reasons to reject one. */
  const rejections = new Map<string, { payload: unknown; notes: Note[] }>();
  /** Some payloads that both versions accept. */
  const shared: unknown[] = [];
  let accepted = 0;
  const missed = misses();
  const attempt = async (payload: unknown, recorded = false) => {
    const text = show(payload);
    if (!isNew(seen, text)) return undefined;
    const result = await look(...versions, payload, { recorded });
    if (result.accepted) accepted++;
    if (result.both && shared.length < 1_000) shared.push(payload);
    if (result.accepted && !result.both && result.notes.size) {
      const reasons = [...result.notes.keys()].sort().join('\n');
      if (!rejections.has(reasons)) rejections.set(reasons, { payload, notes: [...result.notes.values()] });
    }
    for (const [signature, note] of result.notes) {
      const known = found.get(signature) ?? { note, payload, text, values: new Set(), recorded };
      if (note.value !== undefined) known.values.add(note.value);
      found.set(signature, isSimpler(text, known.text) ? { ...known, note, payload, text, recorded } : known);
    }
    return result;
  };
  for (const payload of recorded) await attempt(payload, true);
  const [extra, given] = [seen.size, accepted];
  const rejected: string[] = [];
  for (const payload of first) {
    const result = await attempt(payload);
    if (result?.rejected || result?.late) rejected.push(visible(show(payload)));
  }
  const payloads = new Payloads({ ...options, time: equal(...versions, 'same code') ? Math.min(time, SAME_CODE) : time });
  for await (const payload of payloads.all(...versions)) await attempt(payload);

  // A payload can have a word in common with a message by chance, which makes that look like another one.
  for (const [signature, one] of found) {
    if ([...found.values()].some((other) => isSame(one.note, other.note, [one.payload, other.payload]) && isSimpler(other.text, one.text))) found.delete(signature);
  }

  let findings: Finding[] = [];
  const until = clock() + 3_000;
  const budget = { left: 1_000 };
  // A record with a thousand new keys has as many findings, and all of them have the same payload.
  let latest: { text: string; looks: Map<number, Look> } | undefined;
  for (const [signature, known] of found) {
    const { values, recorded } = known;
    const shows = async (payload: unknown) => (await look(...versions, payload, { recorded, most: SHORT })).notes.get(signature);
    const { payload, note } = await shrink(known, shows, until);
    const text = show(payload) + recorded;
    if (latest?.text !== text) latest = { text, looks: new Map() };
    const { looks } = latest;
    // Both versions have confirmed this. That one of them takes too long now is no reason to drop it.
    const isGone = async (seed: number) => {
      if (!looks.has(seed)) looks.set(seed, await look(...versions, payload, { seed, recorded }));
      const { late, notes } = looks.get(seed)!;
      return !late && !notes.has(signature);
    };
    if ((await isGone(1)) || (await isGone(2)) || (await isRandom(...versions, payload, note, budget))) continue;
    findings.push({
      kind: note.kind,
      path: visible(showPath(note.path)),
      reason: visible(note.kind === 'changed' ? note.reason : onOneLine(note.reason)),
      values: [...new Set([note.value, ...values])].filter((value) => value !== undefined).map(visible),
      rule: note.rule ? note.rule() : '',
      there: show(note.there),
      payload: visible(show(payload)),
      short: visible(showShort(payload)),
      ...(note.where && { where: note.where }),
      ...(note.open && { open: true }),
    });
  }
  const missing = [...new Set([...readers[0].standIns, ...readers[1].standIns, ...touched])];
  // A package that is missing may well be the reason for an error. If a rule fails for want of a file, it says so.
  if (missing.some((label) => !denied.has(label))) findings = findings.filter(({ reason }) => !reason.startsWith(THREW));
  const stopped = payloads.stopped || misses() !== missed;
  const known = new Set(findings.filter(({ kind }) => kind === 'rejected').map(({ path }) => path));
  return {
    same: false,
    payloads: extra + Math.max(payloads.tried, seen.size - extra),
    accepted: Math.max(payloads.accepted, accepted),
    recorded: given,
    findings,
    missing,
    stopped,
    hollow: payloads.hollow,
    hidden: await hiding(...versions, [...rejections.values()], shared, known, payloads),
    rejected,
    beyond: [...payloads.beyond],
    cut,
  };
}

/** Whether a rule may compare with a constant that is not tried. What both versions have in common makes no difference. */
function isCut(older: Model, newer: Model, { constants = [], cut = false, mentions = () => [], untried = () => [] }: Hints): boolean {
  let coded = false;
  const schemas = new Set<Schema>();
  const [one, two] = [older, newer].map((model) => {
    const all = new Set([model]);
    const rest = new Set<string>();
    for (const model of all) {
      for (const fn of model.functions) if (constantsIn(fn).cut) rest.add(Function.prototype.toString.call(fn));
      for (const text of untried(model.schema)) rest.add(text);
      schemas.add(model.schema);
      if (model.functions.some((fn) => !OF_ZOD.test(Function.prototype.toString.call(fn)))) coded = true;
      for (const [, child] of children(model)) if (all.size < MOST) all.add(child());
    }
    // There may be a rule in what is left.
    if (all.size >= MOST) coded = true;
    return rest;
  }) as [Set<string>, Set<string>];
  if (cut && coded) return true;
  const news = [...one, ...two].filter((text) => one.has(text) !== two.has(text));
  if (!news.length) return false;
  // What is among the first items of a list in one version is tried on both.
  const tried = new Set([...constants, ...[...schemas].flatMap(mentions)].map((value) => show(value)));
  return news.some((text) => !tried.has(text));
}

/**
 * How many recorded payloads a schema accepts. For one that is the same in both versions, there is nothing else to find out
 * about them. The end of the time is one of performance.now().
 */
export async function count(schema: Schema, payloads: unknown[], until: number, zod: string | ((schema: Schema) => string) = ''): Promise<Pick<Comparison, 'recorded' | 'stopped'>> {
  forget();
  const model = new Reader(zod).read(schema);
  const [seen, missed] = [new Set<string>(), misses()];
  let [recorded, stopped] = [0, false];
  for (const payload of payloads) {
    if (performance.now() > until) return { recorded, stopped: true };
    try {
      if (isNew(seen, show(payload)) && (await look(model, model, payload, { recorded: true })).accepted) recorded++;
    } catch {
      // One with thousands of lists in each other is too much for the stack.
      stopped = true;
    }
  }
  return { recorded, stopped: stopped || misses() !== missed };
}

/**
 * What both versions have where a finding says that the result changed, for schemas that were made with other random numbers.
 * Undefined if they still differ there, or if nobody can tell.
 */
export async function agreeOn({ path, payload, where }: Finding, older: Schema, newer: Schema, zod: NonNullable<Options['zod']>): Promise<string | undefined> {
  const [value] = remade(payload);
  if (value === undefined && payload !== 'undefined') return undefined;
  forget();
  return where && (await agreed(new Reader(zod[0]).read(older), new Reader(zod[1]).read(newer), value, path, where));
}

/** Puts a message on one line. Other spaces stay, as they may be in a value that it quotes. */
function onOneLine(message: string): string {
  return message.replace(/[ \t\n\v\f\r\u2028\u2029]+/g, (space) => (/[^ ]/.test(space) ? ' ' : space));
}

/** A text that is cut may no longer match, and there are expressions that take ever longer to say so for each character above about this many. */
const SHORT = 20;

/** Makes a payload smaller for as long as it still shows the same. */
async function shrink({ payload, note }: Confirmed, shows: (payload: unknown) => Promise<Note | undefined>, until: number): Promise<Confirmed> {
  let best = { payload, note };
  let left = 500;
  for (let progress = true; progress && left > 0; ) {
    progress = false;
    for (const candidate of smaller(best.payload)) {
      if (left-- <= 0 || clock() > until) return best;
      const note = await shows(candidate);
      if (!note) continue;
      best = { payload: candidate, note };
      progress = true;
      break;
    }
  }
  return best;
}
