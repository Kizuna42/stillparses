import { isBuiltin } from 'node:module';
import { styleText } from 'node:util';
import type { Checked, Report } from './check.ts';
import type { Failure } from './child.ts';
import type { Finding } from './compare.ts';
import type { Kind } from './look.ts';
import { isAsked, isFileAsked, keyOf, type Name } from './pair.ts';
import { show, visible } from './show.ts';
import { STRANGER } from './walk.ts';

/** What one entry of the text is about: the same trouble in one or more places. */
interface Trouble extends Finding, Pick<Checked, 'schema' | 'through' | 'upgraded' | 'untouched'> {
  /** What the schema uses that was not loaded. The payload may break a rule that depends on it. */
  missing: string[];
  /** Other places in the same schema. */
  fields: string[];
  /** Other schemas, usually because they share a part. */
  also: Name[];
}

/** Puts together what takes one thought to deal with. The first of a group speaks for the others. */
export function troubles(checked: Checked[]): Trouble[] {
  const all = checked.flatMap(({ schema, through, upgraded, untouched, comparison: { findings, missing } }) => findings.map((finding): Trouble => ({ ...finding, schema, through, upgraded, untouched, missing: together(missing, finding), fields: [], also: [] })));
  // A change is easiest to understand in the file that has it, and in a short payload.
  all.sort((a, b) => +(a.through.length > 0) - +(b.through.length > 0) || a.short.length - b.short.length || (keyOf(a.schema) < keyOf(b.schema) ? -1 : 1));
  // The message does not always say which values are gone, or which rule it comes from. If the rule is not known, all that several
  // places have in common is what happens to this value.
  const causeOf = ({ values, rule, there, path, reason }: Trouble) => {
    // No data has undefined in a list or a record, so it is no difference that an optional field accepts it. An error is about all of the payload.
    const gone = values.filter((value) => value !== 'undefined' || !/(?:\[\d*\]|\*)$/.test(path)).sort();
    return JSON.stringify([gone, rule ?? { there: reason.startsWith('threw ') ? '' : there }]);
  };
  // The same value has the same trouble in a field of the same name, usually because schemas share a part.
  const shared = grouped(all, (one) => [one.kind, one.reason, /[^.[\]]*(?:\[\]|\.\*)*$/.exec(one.path)![0], one.there, causeOf(one)]);
  // Or it has it in several fields of a schema.
  return grouped(shared, (one) => [one.kind, causeOf(one), ...(isGeneral(one) ? [one.reason] : [one.reason.replace(/^(was dropped), is now .*/s, '$1'), one.reason.startsWith('was dropped') ? '' : one.there, keyOf(one.schema)])]);
}

/** What was left out for a finding. */
function together(missing: string[], finding: Finding): string[] {
  return [...new Set([...missing, ...(finding.missing ?? [])])];
}

/** Whether something is no matter of a single schema: they are all strict now, or another version of Zod does this to each of them. */
function isGeneral({ upgraded, untouched, there, reason }: Trouble): boolean {
  if (there === show(STRANGER)) return true;
  // That a key is required, gone or not known has to do with this very schema, unless nobody has touched it.
  return upgraded && (untouched || !(there === 'undefined' || /^(?:Unrecognized key|is now dropped)$|^was /.test(reason)));
}

function grouped(all: Trouble[], signOf: (one: Trouble) => string[]): Trouble[] {
  const groups = new Map<string, Trouble>();
  for (const one of all) {
    const sign = JSON.stringify(signOf(one));
    const first = groups.get(sign);
    if (!first) {
      groups.set(sign, { ...one, fields: [...one.fields], also: [...one.also] });
      continue;
    }
    if (keyOf(first.schema) === keyOf(one.schema)) for (const path of [one.path, ...one.fields]) if (path !== first.path && !first.fields.includes(path)) first.fields.push(path);
    for (const schema of [one.schema, ...one.also]) if (![first.schema, ...first.also].some((known) => keyOf(known) === keyOf(schema))) first.also.push(schema);
  }
  return [...groups.values()];
}

/**
 * Leaves out what somebody has accepted. An entry names a schema, or one of its fields, as in User or User:items[].price,
 * and can begin with the file, as in src/user.ts#User. The file alone stands for everything in it, and also for that it
 * does not load. What would not have been shown anyway is left out, too, but not counted.
 */
export function ignoring(report: Report, entries: string[], forward: boolean): { report: Report; ignored: number; useless: string[] } {
  const used = new Set<string>();
  let ignored = 0;
  const matters = (names: string[], isShown = true) => {
    const fitting = entries.filter((entry) => names.includes(entry));
    for (const entry of fitting) used.add(entry);
    if (fitting.length && isShown) ignored++;
    return !fitting.length;
  };
  const namesOf = ({ file, name }: Name) => [name, file + '#' + name];
  const checked = report.checked.map((one) => {
    const names = namesOf(one.schema);
    const findings = one.comparison.findings.filter(({ path, kind }) => matters([one.schema.file, ...names, ...names.map((name) => name + ':' + path)], forward || kind !== 'accepted'));
    const onesided = one.onesided.length && matters([one.schema.file, ...names]) ? one.onesided : [];
    const isAll = [one.schema.file, ...names].some((name) => entries.includes(name));
    const hidden = isAll ? [] : one.comparison.hidden.filter(({ behind }) => behind.every((path) => names.some((name) => entries.includes(name + ':' + path))));
    return { ...one, onesided, comparison: { ...one.comparison, findings, hidden } };
  });
  const [stuck, foreign] = [report.stuck.filter(({ schema }) => matters([schema.file, ...namesOf(schema)])), report.foreign.filter(({ schema }) => matters([schema.file, ...namesOf(schema)]))];
  const [gone, failed] = [report.gone.filter((schema) => matters([schema.file, ...namesOf(schema)])), report.failed.filter(({ file }) => matters([file]))];
  const local = report.local.filter((place) => matters([place.replace(/:\d+$/, '')]));
  return { report: { ...report, checked, stuck, foreign, gone, failed, local }, ignored, useless: entries.filter((entry) => !used.has(entry)) };
}

/** Whether there is anything to say about a schema. Without a payload that the old version accepts there is not. */
export function isCompared({ comparison }: Checked): boolean {
  return comparison.same || comparison.accepted > 0;
}

/** How many schemas were seen but not compared. */
export function missed(report: Report): number {
  return report.checked.length - report.checked.filter(isCompared).length + report.stuck.length + report.foreign.length + report.local.length;
}

const HEADINGS: Record<Kind, string> = {
  rejected: 'Accepted before, rejected now',
  changed: 'Accepted before and now, with a different result',
  accepted: 'Rejected before, accepted now (a risk for code that still runs the old version)',
};

export interface TextOptions {
  title: string;
  forward: boolean;
  milliseconds: number;
  ignored: number;
  /** Entries of --ignore that fit nothing. */
  useless: string[];
  /** This ends with exit code 2: something that changed could not be checked, or nothing was compared. */
  unknown: boolean;
  /** Only two files were compared, and nothing that they import. */
  files?: boolean;
  /** How many payloads came from a file. */
  recorded?: number;
}

// What comes from the project, such as the name of a file, does not get to control the terminal.
const bold = (text: string) => styleText('bold', visible(text));
const dim = (text: string) => styleText('dim', visible(text));

/** How many findings of a kind the text has, and how much of a payload. Nobody reads more. */
const MOST = 50;
const LONGEST = 3_000;

export function toText(report: Report, options: TextOptions): string {
  const lines: string[] = [];
  const all = troubles(report.checked);
  for (const kind of ['rejected', 'changed', 'accepted'] as const) {
    const some = [...Map.groupBy(all.filter((one) => one.kind === kind), ({ schema, payload }) => keyOf(schema) + ' ' + payload).values()];
    if (!some.length || (kind === 'accepted' && !options.forward)) continue;
    lines.push(styleText(kind === 'rejected' ? 'red' : 'yellow', HEADINGS[kind]), '', ...some.slice(0, MOST).flatMap((one) => [...entry(one), '']));
    if (some.length > MOST) lines.push('  ' + (some.length - MOST).toLocaleString('en') + ' more are in the output of --json', '');
  }
  lines.push(bold(options.title), ...summary(report, options));
  const gaps = unchecked(report, options.recorded);
  if (gaps.length) lines.push('', dim('Not checked'), ...gaps.map((gap) => dim('  ' + gap)));
  // GitHub Actions would take a line that begins with two colons for a command.
  return lines.map((line) => line.replace(/^(\s*):(?=:)/, '$1\\x3a') + '\n').join('');
}

export function toJson(report: Report, { version, forward, ignored, recorded }: Pick<TextOptions, 'forward' | 'ignored' | 'recorded'> & { version: string }): string {
  const findings = report.checked.flatMap(({ schema, through, comparison: { findings, missing } }) =>
    findings.filter(({ kind }) => forward || kind !== 'accepted').map((finding) => {
      const { kind, path, reason, values, payload, short } = finding;
      return { kind, schema: schema.name, file: schema.file, line: schema.line, path, reason, values, payload: parsed(payload), code: short, through, missing: together(missing, finding) };
    }));
  const payloads = report.checked.reduce((sum, { comparison }) => sum + comparison.payloads, 0);
  const { older, newer } = report.zod;
  return JSON.stringify({ version, zod: { older, newer }, compared: report.checked.filter(isCompared).length, notCompared: missed(report), payloads, ignored, findings, notChecked: unchecked(report, recorded) }, null, 2) + '\n';
}

/** The value of a payload, unless it is too long to be of use there, or something that JSON does not have. */
function parsed(payload: string): unknown {
  if (payload.length > 100_000) return undefined;
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

/** All that a payload shows for a schema. */
function entry(some: Trouble[]): string[] {
  const { schema, short: whole, through, missing } = some[0]!;
  const short = whole.length > LONGEST ? whole.slice(0, LONGEST) + '… (' + count(whole.length, 'character') + ', all of them in the output of --json)' : whole;
  const lines = ['  ' + bold(schema.name) + '  ' + dim(schema.file + ':' + schema.line), '    ' + short];
  for (const { kind, path, reason, values, rule, fields, also } of some) {
    lines.push('    ' + (path ? path + ': ' : '') + brief(reason));
    const others = values.slice(1).filter((value) => !value.includes('…'));
    if (others.length) lines.push(dim('    also ' + list(others, 4)));
    const same = rule === undefined ? 'also ' + kind : 'the same';
    if (fields.length) lines.push(dim('    ' + same + ' for ' + list(fields, 5)));
    if (also.length) lines.push(dim('    ' + same + ' in ' + list(also.map((one) => (one.name === schema.name ? one.file : one.name)), 5)));
  }
  if (through.length) lines.push(dim('    ' + schema.file.split('/').at(-1) + ' did not change, but ' + list(through, 2) + ' did'));
  if (missing.length) lines.push(dim('    leaving out rules that use ' + list(missing, 3)));
  return lines;
}

function summary(report: Report, options: TextOptions): string[] {
  const { milliseconds, forward, ignored, useless, unknown, files, recorded } = options;
  const compared = report.checked.filter(isCompared);
  const affected = (kinds: Kind[]) => compared.filter(({ comparison }) => comparison.findings.some(({ kind }) => kinds.includes(kind))).length;
  const [broken, wider, rest] = [affected(['rejected', 'changed']), affected(['accepted']), missed(report)];
  const lines: string[] = [];
  if (broken) lines.push((compared.length === 1 ? 'The one schema that was compared' : broken.toLocaleString('en') + ' of ' + count(compared.length, 'schema')) + ' no longer read' + (broken === 1 ? 's' : '') + ' old data the same way.');
  else if (compared.length) lines.push('No ' + (ignored ? 'other ' : '') + 'difference found in ' + count(compared.length, 'schema') + ' for data that the old version accepts.');
  else if (rest) lines.push(rest === 1 ? 'The one schema that was found could not be checked.' : 'None of the ' + count(rest, 'schema') + ' that were found could be checked.');
  else if (report.only.length && report.affected) lines.push('No schema ' + (report.affected < report.modules ? 'that may have changed ' : '') + 'has ' + list(report.only.map((one) => JSON.stringify(one)), 3) + ' in its name or path.');
  else if (files && !report.gone.length) lines.push('These files define no schemas. To compare those that they only pass on, name two directories.');
  else if (report.gone.length) lines.push(count(report.gone.length, 'schema') + (report.gone.length === 1 ? ' has' : ' have') + ' no counterpart in the new version.');
  else if (report.affected) lines.push('No schema to compare in the ' + count(report.affected, 'module') + ' that changed.');
  else if (report.modules === 1) lines.push('The one module with schemas did not change, and neither did anything that it imports.');
  else if (report.modules) lines.push('None of the ' + count(report.modules, 'module') + ' with schemas changed, and neither did anything that they import.');
  else lines.push('No module with Zod schemas was found.');
  if (rest && compared.length) lines[0] += ' ' + rest.toLocaleString('en') + ' more could not be checked.';
  if (unknown) lines.push((compared.length ? 'Something that changed could not be checked' : 'Nothing was compared') + ', so this ends with exit code 2.');
  if (wider) lines.push(count(wider, 'schema') + ' accept' + (wider === 1 ? 's' : '') + ' data that the old version rejects.' + (forward ? '' : ' --forward shows ' + (wider === 1 ? 'it.' : 'them.')));
  if (ignored) lines.push(count(ignored, 'finding') + ' ignored.');
  if (useless.length) lines.push('--ignore ' + list(useless, 5) + ' fits no finding.');
  const known = report.checked.filter(({ comparison }) => comparison.recorded).sort((a, b) => b.comparison.recorded - a.comparison.recorded);
  if (known.length) lines.push('Of the ' + count(recorded ?? 0, 'recorded payload') + ', the old version accepts ' + list(known.map(({ schema, comparison }) => comparison.recorded.toLocaleString('en') + ' as ' + schema.name), 5) + '.');

  if (compared.length) {
    const same = compared.filter(({ comparison }) => comparison.same).length;
    const payloads = report.checked.reduce((sum, { comparison }) => sum + comparison.payloads, 0);
    const effort = same === compared.length ? 'Both versions define ' + (same === 1 ? 'it' : 'them') + ' the same way'
      : count(payloads, 'payload') + (same ? ' for ' + count(compared.length - same, 'schema') + ', ' + same.toLocaleString('en') + ' more ' + (same === 1 ? 'is' : 'are') + ' defined the same way' : '');
    lines.push(dim(effort + '. ' + (milliseconds / 1000).toFixed(1) + ' s, Zod ' + versions(report) + '. This is a search and not a proof.'));
  }
  return lines;
}

function versions({ zod }: Report): string {
  const [older, newer] = [zod.older, zod.newer].map((all) => [...new Set(all.map(({ version }) => version))].sort().join(' and '));
  return older === newer ? newer! : older + ' before, ' + newer + ' now';
}

/** Everything a reader might otherwise take for checked. */
export function unchecked(report: Report, recorded = 0): string[] {
  const gaps: string[] = [];
  const { checked, ranges, zod } = report;
  // Whoever asks for some schemas, and gets them, does not want to know what failed elsewhere.
  const matters = (one: Failure) => !checked.length || isFileAsked(report.only, one);
  const names = (some: Checked[]) => list(some.map(({ schema }) => schema.name), 5);

  if (ranges) {
    const [from, to] = [ranges.older, ranges.newer].map((range) => /\d[\w.+-]*/.exec(range)?.[0]);
    const ran = versions(report);
    // What is installed can be from before the upgrade, from after it, or for another package.
    const there = zod.newer.filter(({ installed, version }) => installed && fits(ranges.newer, version)).map(({ version }) => version).sort(order).at(-1) ?? to;
    gaps.push('The upgrade of Zod from ' + ranges.older + ' to ' + ranges.newer + (!zod.older.length ? '' : ran.includes(' before, ') ? ', in the files that were not compared on both' : ', as both versions ran on ' + ran) + (from && there ? '. To compare them: --zod ' + from + '..' + there : ''));
  }
  const failed = report.failed.filter(matters);
  for (const { file, reason, older } of failed.slice(0, 10)) gaps.push(file + ' did not load' + (older ? ' in the old version: ' : ': ') + reason);
  if (failed.length > 10) gaps.push('and ' + (failed.length - 10) + ' more files that did not load');

  // A stand-in has the name of a package, or of a file in which something failed.
  const reasons = new Map(report.lost.map(({ file, reason }) => [file, reason]));
  const unloaded = new Map(report.failed.map((one) => [one.file, one]));
  const why = (from: string) => {
    if (reasons.has(from)) return 'where something failed (' + reasons.get(from) + ')';
    // A file in the root of the project looks like a package such as decimal.js.
    if (unloaded.has(from)) return 'which did not load' + (unloaded.get(from)!.older ? ' in the old version' : '');
    if (isBuiltin(from) || from in globalThis) return 'which is out of reach here';
    return /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(from) && !report.available.has(from) && !report.present.has(from) ? 'which is not installed' : 'which was not loaded';
  };
  const rules = checked.flatMap(({ schema, comparison }) => comparison.missing.map((from) => ({ schema, from })));
  for (const [what, all] of [['Schemas from ', report.foreign], ['Rules that use ', rules]] as const) {
    for (const [from, some] of Map.groupBy(all, ({ from }) => from)) gaps.push(what + from + ', ' + why(from) + ': ' + list(some.map(({ schema }) => schema.name), 3));
  }
  const used = new Set([...report.foreign, ...rules].map(({ from }) => from));
  const partly = report.lost.filter((one) => !used.has(one.by ?? one.file) && matters(one)).map(({ file, reason }) => file + ' (' + reason + ')');
  if (partly.length) gaps.push('Statements that failed, as there are no environment variables and no network here, but that no schema seems to need: ' + list(partly, 3));

  const barren = checked.filter((one) => !isCompared(one));
  if (barren.length) gaps.push('Schemas for which no payload was found that the old version accepts: ' + names(barren));
  const hollow = checked.filter((one) => one.comparison.hollow && isCompared(one) && !one.comparison.missing.length && !one.comparison.stopped);
  if (hollow.length) gaps.push('Schemas with a part that accepts nothing that was tried: ' + names(hollow));
  const hidden = checked.flatMap(({ schema, comparison }) => [...new Set(comparison.hidden.map(({ path }) => schema.name + (path && ':' + path)))]);
  if (hidden.length) gaps.push('Other changes in an object that the new version always rejects because of what is ignored: ' + list(hidden, 5));
  const stopped = checked.filter(({ comparison }) => comparison.stopped);
  if (stopped.length) gaps.push('Schemas with too many payloads to try them all, or with one that takes too long: ' + names(stopped));
  const cut = checked.filter(({ comparison }) => comparison.cut);
  if (cut.length) gaps.push('Schemas with a rule that may compare with a value that was not tried, as there are too many: ' + names(cut));
  const beyond = checked.filter(({ comparison }) => comparison.beyond.length);
  if (beyond.length) gaps.push('Limits that are too large to try: ' + list(beyond.map(({ schema, comparison }) => schema.name + ' (' + comparison.beyond.map((limit) => limit.toLocaleString('en')).join(', ') + ')'), 5));
  for (const [reason, some] of Map.groupBy(report.stuck, ({ reason }) => reason)) gaps.push('Schemas that could not be compared, because ' + reason + ': ' + list(some.map(({ schema }) => schema.name), 5));
  if (report.gone.length) gaps.push('Schemas that were removed' + (report.added.length ? ' or renamed' : '') + ': ' + list([...new Set(report.gone.map((schema) => schema.name))], 5));
  if (report.local.length) gaps.push('Schemas inside functions that depend on their local values: ' + list(report.local, 3));
  const tests = report.tests.filter((file) => isAsked(report.only, file));
  if (tests.length) gaps.push('Tests and examples, unless --tests is given: ' + list(tests, 3));
  if (report.unread.length) gaps.push('Files of a kind that is not read: ' + list(report.unread, 3));
  if (report.absent.length) gaps.push('Files that are not on the disk, as in a sparse checkout: ' + list(report.absent, 3));
  if (report.submodules.length) gaps.push('Submodules that changed, unless stillparses is run in there: ' + list(report.submodules, 3));
  // If there was no time for all of them, the list of those schemas says so.
  const isKnown = ({ comparison: { recorded, same, stopped } }: Checked) => recorded > 0 || (same && stopped);
  if (recorded && checked.length && !checked.some(isKnown)) gaps.push('The recorded payloads, as no schema that was compared accepts any of them in the old version');
  const shipped = [...new Set([...zod.older, ...zod.newer].filter(({ installed }) => !installed).map(({ version }) => version))];
  if (shipped.length) gaps.push('Zod is not installed here, so this ran on the copy that comes with stillparses, version ' + shipped.join(' and '));
  return gaps;
}

/** Whether npm would take a version for a range. A range without a number, such as a tag, could stand for any version. */
function fits(range: string, version: string): boolean {
  const [release, early] = version.split(/-(.*)/);
  return range.split('||').some((part) => {
    const limits = [...part.replace(/(\S+)\s+-\s+(\S+)/, '>=$1 <=$2').matchAll(/(?<![\w.+-])(?:([<>]=?|[~^=])\s*)?v?((\d+)(?:\.(\d+))?(\.\d+(?:-[\w.-]+)?)?)/g)];
    if (early && limits.length && !part.includes(release + '-')) return false;
    return limits.every(([, sign, limit, major, minor, patch]) => {
      const from = order(version, limit!);
      const [isNextMajor, isNextMinor] = [order(version, +major! + 1 + '') >= 0, order(version, minor === undefined ? +major! + 1 + '' : major + '.' + (+minor + 1)) >= 0];
      // 4.1 stands for every 4.1.x, so what comes after it is 4.2.
      const isAfter = patch === undefined ? isNextMinor : from > 0;
      if (sign === '<') return from < 0;
      if (sign === '<=') return !isAfter;
      if (sign === '>') return isAfter;
      return from >= 0 && (sign === '>=' || !(sign === '^' ? isNextMajor : sign === '~' ? isNextMinor : isAfter));
    });
  });
}

/** Which of two versions comes first. Those from before a release, such as 4.0.0-beta.1, do so. */
function order(a: string, b: string): number {
  const [[one, early], [two, other]] = [a.split(/-(.*)/), b.split(/-(.*)/)] as [[string, string?], [string, string?]];
  const [left, right] = [one, two].map((release) => release.split('.').map((part) => parseInt(part) || 0)) as [number[], number[]];
  for (const index of [0, 1, 2]) if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) - (right[index] ?? 0);
  return +!early - +!other || (early ?? '').localeCompare(other ?? '', 'en', { numeric: true });
}

/** A long message is mostly a list of choices, so it is cut between two of them. */
function brief(text: string): string {
  if (text.length <= 160) return text;
  const start = text.slice(0, 120);
  const end = start.lastIndexOf('|');
  return (end > 60 ? start.slice(0, end + 1) : start) + '…';
}

function list(items: string[], most: number): string {
  const shown = items.slice(0, most).map(visible).join(', ');
  return items.length > most ? shown + ' and ' + (items.length - most) + ' more' : shown;
}

function count(amount: number, noun: string): string {
  return amount.toLocaleString('en') + ' ' + noun + (amount === 1 ? '' : 's');
}
