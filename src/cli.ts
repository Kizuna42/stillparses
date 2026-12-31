#!/usr/bin/env node
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Tree } from './bundle.ts';
import { candidates, check, type Files, type Report, type Request } from './check.ts';
import type { Failure } from './child.ts';
import { changedConstants, type Constants } from './constants.ts';
import { Repository } from './git.ts';
import { entriesOf, install, projectOf, treeOf } from './packages.ts';
import { isAsked } from './pair.ts';
import { ignoring, isCompared, missed, toJson, toText } from './report.ts';
import { visible } from './show.ts';

const HELP = `Compares two versions of the Zod schemas in a project, and prints payloads that the new
version rejects or reads differently.

Usage
  stillparses --base main           your working tree against the commit where it branched off
  stillparses v1.0.0..v1.1.0        two commits
  stillparses ai@5.0.86 ai@5.0.93   two published versions of a package
  stillparses old.ts new.ts         two files or two directories
  stillparses --zod 4               the same code on the Zod that it uses now and on another one
  stillparses --zod 3.25.76..4      the same code on two versions of Zod

In a subdirectory it only looks at the schemas in there.

Options
  --only <name>       only schemas with this in their name or path (repeatable)
  --ignore <name>     leave out findings that are fine (repeatable). A name is User for a schema,
                      User:items[].price for one of its fields, src/user.ts#User to be exact,
                      or src/user.ts for all of a file
  --payloads <file>   also try these payloads, one JSON value per line. The output can contain
                      values from them
  --tests             also look at tests and examples
  --forward           also report data that only the new version accepts
  --max <number>      payloads per schema at most (default 20000)
  --json              print the result as JSON
  -h, --help          show this text
  -v, --version       show the version

Exit code
  0  nothing found. The list of what could not be checked may still be worth a look
  1  old data is no longer read the same way, or with --forward, only the new version accepts something
  2  nothing was compared, or something that changed could not be: a file or a schema failed, or took too long
`;

function read() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        base: { type: 'string' },
        zod: { type: 'string' },
        only: { type: 'string', multiple: true, default: [] },
        ignore: { type: 'string', multiple: true, default: [] },
        payloads: { type: 'string' },
        tests: { type: 'boolean', default: false },
        forward: { type: 'boolean', default: false },
        max: { type: 'string', default: '20000' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (error) {
    process.stderr.write((error as Error).message + '\n');
    process.exit(2);
  }
}

const { values: options, positionals } = read();

type Plan = Pick<Request, 'older' | 'newer' | 'files' | 'packaged' | 'sameCode' | 'renamed' | 'changed' | 'constants' | 'submodules'> & { title: string; twoFiles?: boolean };

async function plan(work: string): Promise<Plan> {
  const [first, second, ...rest] = positionals;
  if (rest.length) throw new Usage('Too many arguments');
  if (options.base && first !== undefined) throw new Usage('--base takes no other versions');
  const plain = { renamed: {}, constants: {} };

  if (first !== undefined && second !== undefined) {
    const kinds = [await kindOf(first, second), await kindOf(second, first)];
    if (kinds[0] !== kinds[1]) throw new Usage(first + ' is a ' + kinds[0] + ', but ' + second + ' is a ' + kinds[1]);
    const title = first + ' and ' + second;
    if (kinds[0] === 'file') {
      const [{ tree: older, file: before }, { tree: newer, file: after }] = [await projectOf(first), await projectOf(second)];
      share(older, newer);
      const constants = { [after]: changedConstants(readFileSync(first, 'utf8'), readFileSync(second, 'utf8')) };
      // As if the file had been renamed, so that the schemas in it find each other.
      return { title, older, newer, files: { older: { sources: [before] }, newer: { sources: [after] } }, renamed: before === after ? {} : { [after]: before }, constants, twoFiles: true };
    }
    const roots = kinds[0] === 'directory' ? [resolve(first), resolve(second)] : await fetched(work, first, second);
    const [older, newer] = (await Promise.all(roots.map(async (path) => treeOf(await realpath(path))))) as [Tree, Tree];
    if (kinds[0] === 'directory') share(older, newer);
    const [before, after] = [entriesOf(older), entriesOf(newer)];
    const isPackage = before !== undefined && after !== undefined;
    if (isPackage && kinds[0] === 'package') return { ...plain, title, older, newer, files: { older: { sources: before }, newer: { sources: after } }, packaged: true };
    const files = { older: await candidates(older, looking), newer: await candidates(newer, looking) };
    // A directory with a package.json is not always a built package. It can be a project, with more than its entry leads to, or with a build that is older than the source.
    if (isPackage) Object.assign(files, { older: joining(before, files.older), newer: joining(after, files.newer) });
    return { title, older, newer, files, renamed: {}, constants: await differing(older, newer), packaged: isPackage };
  }

  const repository = await Repository.open(process.cwd());
  const within = { ...looking, prefix: repository.prefix };
  if (first !== undefined) {
    const [, from, dots, to] = /^(.+?)(\.{2,3})(.*)$/.exec(first) ?? [];
    if (!from) throw new Usage('Expected two versions, or two commits as in v1..v2. To compare your working tree with a commit, use --base ' + first);
    const last = to || 'HEAD';
    const commits = [dots === '...' ? await repository.mergeBase(from, last) : await repository.commit(from), await repository.commit(last)] as const;
    const changes = await repository.changes(...commits);
    const older = await repository.export(commits[0], join(work, 'old-tree'));
    const newer = await repository.export(commits[1], join(work, 'new-tree'));
    const files = { older: await candidates(older, within), newer: await candidates(newer, within) };
    return { ...changes, title: brief(from) + ' and ' + brief(last), older, newer, files };
  }
  const newer = await repository.workingTree();
  const files = await candidates(newer, within);
  if (options.base) {
    const base = await repository.mergeBase(options.base);
    const changes = await repository.changes(base, { work });
    const older = await repository.export(base, join(work, 'old-tree'));
    const title = 'The working tree and ' + brief(base) + (base === (await repository.commit(options.base)) ? ' (' + brief(options.base) + ')' : ', where it branched off ' + options.base);
    return { ...changes, title, older, newer, files: { older: await candidates(older, within), newer: files }, changed: options.zod ? undefined : changes.changed };
  }
  if (options.zod) return { ...plain, title: 'The working tree on two versions of Zod', older: { ...newer }, newer, files: { older: files, newer: files }, sameCode: true };
  throw new Usage('Nothing to compare');
}

/** One of two versions is often a copy outside of the project, with nothing installed around it. Its other packages are still listed as missing. */
function share(older: Tree, newer: Tree): void {
  older.lender = newer;
  newer.lender = older;
}

/** The entries of a package, and the other files in its directory that may hold schemas. */
function joining(entries: string[], { sources, tests = [], ...rest }: Files): Files {
  return { ...rest, sources: [...new Set([...entries, ...sources])], tests: tests.filter((file) => !entries.includes(file)) };
}

const looking = { withTests: options.tests };

const PACKAGE = /^(?:@[\w.-]+\/)?[\w.-]+@[\w.+-]+$/;

/** What an argument stands for, next to the other one. */
async function kindOf(name: string, other: string): Promise<'directory' | 'file' | 'package'> {
  if (existsSync(name)) return statSync(name).isDirectory() ? 'directory' : 'file';
  if (PACKAGE.test(name)) return 'package';
  const repository = await Repository.open(process.cwd()).catch(() => undefined);
  const commits = repository && (await Promise.all([name, other].map((ref) => repository.commit(ref))).catch(() => undefined));
  throw new Usage(commits ? 'To compare two commits, put dots between them: ' + positionals.join('..') : name + ' does not exist. A package needs a version, as in ai@5.0.86');
}

/** Constants on the lines that differ, by file. */
async function differing(older: Tree, newer: Tree): Promise<Record<string, Constants>> {
  const found: Record<string, Constants> = {};
  const existing = new Set(older.files);
  for (const file of newer.files) {
    if (!existing.has(file) || !/\.[cm]?[jt]sx?$/.test(file)) continue;
    const [one, two] = await Promise.all([older, newer].map(({ root }) => readFile(join(root, file), 'utf8').catch(() => '')));
    if (one !== two) found[file] = changedConstants(one!, two!);
  }
  return found;
}

/** A full hash of a commit says no more than its first characters. */
function brief(commit: string): string {
  return /^[0-9a-f]{40}$/.test(commit) ? commit.slice(0, 9) : commit;
}

/** Installs two packages, apart from each other, since one may need Zod 3 and the other one Zod 4. Returns where they are. */
function fetched(work: string, ...specs: [string, string]): Promise<string[]> {
  progress('Installing ' + specs.join(' and '));
  return Promise.all(specs.map(async (spec, index) => join(await install(join(work, 'package-' + index), spec), 'node_modules', spec.slice(0, spec.lastIndexOf('@')))));
}

/** --zod 4 stands for "from the installed one to 4", --zod 3.23.8..4.1.0 names both. */
async function useZod(work: string, { older, newer }: Plan): Promise<void> {
  const versions = options.zod!.split('..');
  if (versions.length === 1) versions.unshift('');
  for (const [index, tree] of [older, newer].entries()) {
    if (!versions[index]) continue;
    if (!/^[\w.+-]+$/.test(versions[index])) throw new Usage(versions[index] + ' is not a version of Zod');
    progress('Installing Zod ' + versions[index]);
    tree.zod = await install(join(work, 'zod-' + index), 'zod@' + versions[index]);
  }
}

class Usage extends Error {}

function progress(text: string): void {
  if (!options.json && process.stderr.isTTY) process.stderr.write('\r\x1b[2K' + visible(text));
}

async function main(): Promise<number> {
  if (options.help) return print(HELP, 0);
  if (options.version) return print(version() + '\n', 0);
  const most = Number(options.max);
  if (!(most > 0)) throw new Usage('--max takes a number');

  const started = performance.now();
  const work = await realpath(await mkdtemp(join(tmpdir(), 'stillparses-')));
  process.once('exit', () => rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => process.exit(128 + constants.signals[signal]));
  // Without this esbuild would go on to look for one in the directories above, which have nothing to do with the project.
  await writeFile(join(work, 'tsconfig.json'), '{}\n');
  const planned = await plan(work);
  if (options.zod) {
    // The same tree is about to be used with two versions of Zod.
    planned.older = { ...planned.older };
    planned.newer = { ...planned.newer };
    await useZod(work, planned);
  }
  // Some editors begin a file with a mark that is not part of its text.
  const lines = options.payloads === undefined ? undefined : (await readFile(options.payloads, 'utf8')).replace(/^\uFEFF/, '').split('\n');
  const recorded = lines?.filter((line, index) => {
    if (!line.trim()) return false;
    try {
      JSON.parse(line);
    } catch {
      throw new Usage(options.payloads + ':' + (index + 1) + ' is not JSON');
    }
    return true;
  });
  await mkdir(join(work, 'modules'));
  const { title, twoFiles, ...request } = planned;
  const { report, ignored, useless } = ignoring(await check({ ...request, only: options.only, recorded, most, work: join(work, 'modules'), progress }), options.ignore, options.forward);
  progress('');

  const found = report.checked.some(({ comparison }) => comparison.findings.some(({ kind }) => kind !== 'accepted' || options.forward));
  const unknown = !found && isUnknown(report, planned);
  const shared = { forward: options.forward, ignored, recorded: recorded?.length };
  const text = options.json ? toJson(report, { ...shared, version: version() }) : toText(report, { ...shared, title, useless, unknown, files: twoFiles, milliseconds: performance.now() - started });
  return print(text, found ? 1 : unknown ? 2 : 0);
}

/** Whether there is neither good news nor bad news about something that changed, or about anything at all. */
function isUnknown(report: Report, { newer, packaged, constants, changed = new Set(Object.keys(constants)), twoFiles }: Plan): boolean {
  // Whatever was in a file that is gone, nothing takes its place. In a package, that may well have another name.
  const isGone = ({ file, now = file, older }: Failure) => !!older && !packaged && !newer.files.includes(now);
  const failed = report.failed.filter((one) => !isGone(one) && [one.file, one.now ?? one.file].some((name) => isAsked(options.only, name)));
  if (report.stuck.length || report.foreign.some(({ onesided }) => onesided) || report.checked.some(({ onesided }) => onesided.length) || failed.some(({ file, now = file }) => changed.has(now))) return true;
  if (report.checked.some(isCompared)) return false;
  // There was something to compare, or something that may be the same schema under another name.
  if (missed(report) || failed.length || (report.gone.length && report.added.length) || twoFiles) return true;
  // Every schema was looked at, and none has the name that was asked for.
  return options.only.length > 0 && report.affected === report.modules;
}

function print(text: string, code: number): number {
  process.stdout.write(text);
  return code;
}

function version(): string {
  return (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')) as { version: string }).version;
}

// Windows looks for programs in the current directory first, which is somebody's repository.
process.env.NoDefaultCurrentDirectoryInExePath = '1';

// Exit code 1 is for findings.
process.on('uncaughtException', (error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exit(2);
});

// "stillparses | head" closes the output early. That is not worth a stack trace.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
});

main().then(
  (code) => (process.exitCode = code),
  (error: Error) => {
    progress('');
    process.stderr.write(error.message.split('\n').map(visible).join('\n') + (error instanceof Usage ? '\nTry stillparses --help' : '') + '\n');
    process.exitCode = 2;
  },
);
