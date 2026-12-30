/**
 * Compares two commits of public repositories, without installing anything, and prints a table of how much was read.
 *
 *   node bench/lab.ts <directory> <list> [results]
 *
 * The list has a repository, an old commit and a new commit on each line. Clones are kept in the directory, and the
 * findings go to the results, one line of JSON for each repository.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { candidates, check, type Report } from '../src/check.ts';
import { Repository } from '../src/git.ts';
import { isCompared, missed, troubles } from '../src/report.ts';

const [directory, list, results = 'lab.jsonl'] = process.argv.slice(2);
if (!directory || !list) throw new Error('Usage: node bench/lab.ts <directory> <list> [results]');

console.log('| Repository | Modules | Did not load | Schemas | Compared | With all rules | Payloads | Seconds |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
const sums = [0, 0, 0, 0, 0, 0, 0];
for (const line of readFileSync(list, 'utf8').split('\n')) {
  const [name, from, to] = line.trim().split(/\s+/);
  if (!name || !from || !to) continue;
  const root = resolve(directory, name.replace('/', '__'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  if (!existsSync(root)) {
    mkdirSync(root, { recursive: true });
    git('init', '-q');
    git('fetch', '-q', '--depth', '1', 'https://github.com/' + name, to);
    git('fetch', '-q', '--depth', '1', 'https://github.com/' + name, from);
  }
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'lab-')));
  const started = performance.now();
  try {
    const repository = await Repository.open(root);
    const older = await repository.export(from, join(work, 'older'));
    const newer = await repository.export(to, join(work, 'newer'));
    const { renamed, constants } = await repository.changes(from, to);
    const files = { older: await candidates(older), newer: await candidates(newer) };
    mkdirSync(join(work, 'modules'));
    // Every module, not only those that the changes can reach: this is about how much can be read at all.
    const report = await check({ older, newer, files, renamed, constants, only: [], most: 20_000, work: join(work, 'modules') });
    const seconds = (performance.now() - started) / 1000;
    const row = numbers(report, seconds);
    row.forEach((value, index) => (sums[index]! += value));
    print(name, row);
    appendFileSync(results, JSON.stringify({ name, from, to, seconds: Math.round(seconds * 10) / 10, files: newer.files.length, ...details(report) }) + '\n');
  } catch (error) {
    console.log('| ' + name + ' | ' + String(error).slice(0, 500) + ' |');
  }
  rmSync(work, { recursive: true, force: true });
}
print('**Total**', sums);

/** Schemas that were found, those that were compared, and those of which no rule had to be left out. */
function numbers(report: Report, seconds: number): number[] {
  const { modules, failed, checked } = report;
  const compared = checked.filter(isCompared);
  const whole = compared.filter(({ comparison }) => !comparison.missing.length).length;
  return [modules, failed.length, compared.length + missed(report), compared.length, whole, checked.reduce((sum, { comparison }) => sum + comparison.payloads, 0), seconds];
}

function print(name: string, [modules, failed, found, compared, whole, payloads, seconds]: number[]): void {
  const share = (some: number) => some.toLocaleString('en') + ' (' + (found ? Math.floor((1000 * some) / found) / 10 : 100) + '%)';
  console.log('| ' + [name, ...[modules!, failed!, found!].map((one) => one.toLocaleString('en')), share(compared!), share(whole!), payloads!.toLocaleString('en'), Math.round(seconds!)].join(' | ') + ' |');
}

function details(report: Report) {
  const { checked } = report;
  const affected = (kind: string) => checked.filter(({ comparison }) => comparison.findings.some((one) => one.kind === kind)).length;
  const names = (some: typeof checked) => some.map(({ schema }) => schema.name);
  return {
    modules: report.modules,
    failed: report.failed,
    lost: report.lost,
    foreign: report.foreign.map(({ schema, from }) => from + ': ' + schema.name),
    schemas: checked.filter(isCompared).length,
    same: checked.filter(({ comparison }) => comparison.same).length,
    payloads: checked.reduce((sum, { comparison }) => sum + comparison.payloads, 0),
    rejected: affected('rejected'),
    changed: affected('changed'),
    accepted: affected('accepted'),
    old: checked.filter(({ comparison }) => comparison.findings.some((one) => one.kind !== 'accepted')).length,
    local: report.local.length,
    gone: report.gone.length,
    stuck: report.stuck.map(({ schema, reason }) => schema.name + ': ' + reason),
    stopped: names(checked.filter(({ comparison }) => comparison.stopped)),
    hollow: names(checked.filter(({ comparison }) => comparison.hollow)),
    barren: names(checked.filter(({ comparison }) => !comparison.same && !comparison.accepted)),
    missing: [...new Set(checked.flatMap(({ comparison }) => comparison.missing))],
    partly: names(checked.filter(({ comparison }) => comparison.missing.length)),
    every: checked.flatMap(({ schema, comparison: { findings, missing } }) => findings.map(({ kind, path, reason, short }) => ({ kind, schema: schema.name, file: schema.file, line: schema.line, path, reason: reason.slice(0, 150), payload: short.slice(0, 300), missing }))),
    found: troubles(checked).map(({ kind, schema, path, reason, short, also }) => ({ kind, schema: schema.name, file: schema.file, path, reason: reason.slice(0, 200), payload: short.slice(0, 400), also: also.length })),
  };
}
