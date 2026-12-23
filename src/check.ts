import { stop } from 'esbuild';
import { lstatSync, realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { availableParallelism, totalmem } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle, zodRanges, type Bundle, type Tree, type Zod } from './bundle.ts';
import type { Failure, Foreign, Result } from './child.ts';
import { keyOf, type Name } from './pair.ts';
import { run, type Stuck } from './run.ts';

/** Files that may hold schemas. */
export interface Files {
  sources: string[];
  /** Tests and examples that are left out. */
  tests?: string[];
  /** Those of a kind that is not read. */
  unread?: string[];
  /** Those that are not on the disk, as in a sparse checkout. */
  absent?: string[];
}

export interface Request {
  older: Tree;
  newer: Tree;
  files: { older: Files; newer: Files };
  /** The modules are the entries of a built package. Its schemas can be in any file that these import. */
  packaged?: boolean;
  /** Both versions are the same code, and only Zod differs. */
  sameCode?: boolean;
  /** New file names to old ones. */
  renamed: Record<string, string>;
  /** Files that differ between the versions, or undefined if anything may have changed. */
  changed?: Set<string>;
  /** Constants on the lines that changed, by file. */
  constants: Record<string, unknown[]>;
  /** Submodules that changed. */
  submodules?: string[];
  recorded?: string[];
  /** Only schemas with one of these in their name or path. */
  only: string[];
  /** The most payloads for one schema. */
  most: number;
  /** An empty directory for compiled modules. */
  work: string;
  progress?: (text: string) => void;
}

export interface Checked extends Result {
  /** Changed files that this schema's module imports, if the module itself did not change. */
  through: string[];
}

export interface Report {
  /** See Request. */
  only: string[];
  /** Modules that may hold schemas, and how many of them changed or import something that did. */
  modules: number;
  affected: number;
  checked: Checked[];
  /** Modules that did not load. */
  failed: Failure[];
  /** Modules in which some statement failed. */
  lost: Failure[];
  gone: Name[];
  added: Name[];
  foreign: Foreign[];
  stuck: Stuck[];
  /** Where the schemas are that depend on values from the function around them. */
  local: string[];
  /** See Files. Only those that changed. */
  tests: string[];
  unread: string[];
  absent: string[];
  submodules: string[];
  /** Packages that are installed. */
  available: Set<string>;
  zod: { older: Zod[]; newer: Zod[] };
  /** Set if the project moved to another version of Zod, unless each version ran on its own. */
  ranges?: { older: string; newer: string };
}

/** Paths of tests and examples. Nobody has data that was written for their schemas. */
export const TEST = new RegExp([
  '(?:^|/)(?:__(?:tests|mocks|fixtures)__|(?:(?:e2e|unit|integration|functional|acceptance|browser|smoke|load|types?|api)-)?tests?|test-(?:utils|helpers|fixtures)|fixtures|e2e|cypress|examples?)/',
  '(?:\\.(?:(?:\\w+-)*(?:test|spec)(?:-d)?|stories|e2e|bench|d)|_test)\\.[cm]?[jt]sx?$',
].join('|'));

/** An import of Zod, something that is called on it, and methods that hardly anything else has. */
const LIKELY = /from\s*['"](?:zod|@zod\/mini|@hono\/zod-openapi|zod-openapi|drizzle-zod)['"/]|require\(\s*['"]zod|\b[zZ](?:od)?\s*\.\s*\w+\s*\(|\.(?:extend|safeExtend|merge|pick|omit|partial|deepPartial|superRefine|safeParse|strictObject)\s*\(/;

/** Other methods that make a schema out of the one that they are called on. Anything may have methods of these names. */
const DERIVING = '\\.\\s*(?:refine|check|transform|pipe|and|or|array|optional|nullable|nullish|default|prefault|brand|readonly|required|strict|strip|loose|passthrough|catchall|unwrap|extract|exclude|keyof|min|max|length|nonempty|regex)\\s*\\(';
const DERIVED = new RegExp('(?<!\\bMath)' + DERIVING);
const ROOT = new RegExp('(?<![\\w$.])([A-Za-z_$][\\w$]*)(?:\\s*\\.\\s*[\\w$]+(?:\\(\\s*\\))?)*?\\s*' + DERIVING, 'g');
const IMPORTED = /\bimport\b([^'"();]*?)\bfrom\b|\b(?:const|let|var)\b([^=;]*?)=\s*(?:await\s+import|require)\s*\(/g;

/** Whether a file seems to hold schemas. One that only builds on what it imports does not have to mention Zod. */
function isLikely(text: string): boolean {
  if (LIKELY.test(text)) return true;
  if (!DERIVED.test(text)) return false;
  const imported = new Set([...text.matchAll(IMPORTED)].flatMap(([, one, two]) => (one ?? two ?? '').match(/[\w$]+/g) ?? []));
  return imported.size > 0 && [...text.matchAll(ROOT)].some(([, name]) => imported.has(name!));
}

/** Files that seem to contain schemas. */
export async function candidates(tree: Tree, { prefix = '', withTests = false } = {}): Promise<Files> {
  const found: Required<Files> = { sources: [], tests: [], unread: [], absent: [] };
  const files = tree.files.filter((file) => file.startsWith(prefix) && /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/.test(file) && !/\.d\.[cm]?ts$/.test(file));
  for (let index = 0; index < files.length; index += 200) {
    const batch = files.slice(index, index + 200);
    const texts = await Promise.all(batch.map((file) => readFile(join(tree.root, file), 'utf8').catch(() => undefined)));
    for (const [at, file] of batch.entries()) {
      const text = texts[at];
      if (text === undefined) found.absent.push(file);
      if (text === undefined || !isLikely(text)) continue;
      if (/\.(?:vue|svelte|astro)$/.test(file)) found.unread.push(file);
      else if (!withTests && TEST.test(file.slice(prefix.length))) found.tests.push(file);
      else found.sources.push(file);
    }
  }
  return found;
}

/** What a file is called where a link leads to it. esbuild and git only know that name. */
function target(tree: Tree, file: string): string {
  const path = join(tree.root, file);
  if (!lstatSync(path).isSymbolicLink()) return file;
  const real = relative(realpathSync(tree.root), realpathSync(path));
  return real.startsWith('..') || isAbsolute(real) ? file : real.split(sep).join('/');
}

export async function check(request: Request): Promise<Report> {
  const { older, newer, renamed } = request;
  const targets = (tree: Tree, some: string[]) => [...new Set(some.map((file) => target(tree, file)))];
  const files = { older: targets(older, request.files.older.sources), newer: targets(newer, request.files.newer.sources) };
  // A link that leads somewhere else now has changed, whether or not the file there has.
  const changed = request.changed && new Set([...request.changed, ...targets(newer, request.files.newer.sources.filter((file) => request.changed!.has(file)))]);
  const { tests = [], unread = [], absent = [] } = request.files.newer;
  const say = request.progress ?? (() => {});
  const nothing: ReadonlySet<string> = new Set();
  const compile = (tree: Tree, some: string[], name: string, real: ReadonlySet<string>) => bundle(tree, some, join(request.work, name), real, request.packaged);

  say('Compiling the new version');
  const first = await compile(newer, files.newer, 'newer', nothing);
  // Only a module that changed, or that imports one that did, can hold a schema that behaves differently.
  const reach = new Map(files.newer.map((file) => [file, closure(first.imports, file)]));
  const some = files.newer.filter((file) => !changed || [...reach.get(file)!].some((one) => changed.has(one)));
  const existing = new Set(older.files);
  const kept = new Set([...files.newer, ...absent].map((file) => renamed[file] ?? file));
  const counterparts = request.packaged ? files.older : [
    ...some.map((file) => renamed[file] ?? file).filter((file) => existing.has(file)),
    // Without schemas now, or without the whole file. The schemas may have moved to another one, or else they are gone.
    ...files.older.filter((file) => !kept.has(file)),
  ];
  const isNews = (file: string) => !changed || changed.has(file);
  const report: Report = {
    only: request.only, modules: files.newer.length, affected: some.length, tests: tests.filter(isNews), unread: unread.filter(isNews), absent: absent.filter(isNews), submodules: request.submodules ?? [],
    checked: [], failed: [], lost: [], gone: [], added: [], foreign: [], stuck: [], local: [], available: first.available, zod: { older: [], newer: [...first.zod.values()] }, ranges: upgrade(older, newer),
  };
  if (!counterparts.length) return report;

  say('Compiling the old version');
  const second = await compile(older, counterparts, 'older', nothing);
  report.zod.older = [...second.zod.values()];
  report.available = new Set([...first.available, ...second.available]);
  if (versions(first) !== versions(second)) delete report.ranges;
  else if (request.sameCode) throw new Error('Both versions of the code would run on Zod ' + versions(first) + ', so there is nothing to compare. Name both, as in --zod 3.25.76..4');

  // Child processes may read the compiled modules and stillparses itself, and nothing else.
  const tool = join(dirname(fileURLToPath(import.meta.url)), '..');
  const readable = await Promise.all([request.work, tool].map((path) => realpath(path)));
  const resources = { ...(await room([first, second], some.length)), readable };
  const nearby = Object.fromEntries(some.map((file) => [file, [...reach.get(file)!].flatMap((one) => request.constants[one] ?? []).slice(0, 100)]));
  const pass = (one: Bundle, two: Bundle, wanted?: string[]) =>
    run(
      {
        older: { main: one.main, libraries: one.libraries, files: inOrder(counterparts, one.imports) },
        newer: { main: two.main, libraries: two.libraries, files: inOrder(some, two.imports) },
        files: request.packaged ? undefined : some,
        constants: nearby,
        renamed,
        only: request.only,
        recorded: request.recorded,
        most: request.most,
        zod: [versions(one), versions(two)],
        wanted,
      },
      resources,
      (done, total) => say('Comparing schemas: ' + done + ' of ' + total),
    );

  say('Loading the schemas');
  // The next build starts it again. Until then its memory is worth more than the time that takes.
  await stop();
  const outcome = await pass(second, first);
  const { failed, lost, gone, added, foreign, stuck, local } = outcome;
  Object.assign(report, { failed, lost, gone, added, foreign, stuck, local });
  const results = new Map(outcome.results.map((result) => [keyOf(result.schema), result]));

  // Some schemas do depend on a package. Load those for real if they are installed.
  const needs = [...report.foreign, ...[...results.values()].flatMap(({ schema, comparison }) => comparison.missing.map((from) => ({ schema, from })))];
  const needy = needs.filter(({ from }) => report.available.has(from));
  if (needy.length) {
    const real = new Set(needy.map(({ from }) => from));
    say('Loading ' + [...real].join(', '));
    try {
      const complete = [await compile(older, counterparts, 'older-real', real), await compile(newer, some, 'newer-real', real)] as const;
      const again = await pass(...complete, [...new Set(needy.map(({ schema }) => keyOf(schema)))]);
      for (const result of again.results) results.set(keyOf(result.schema), result);
      report.foreign = report.foreign.filter(({ schema }) => !results.has(keyOf(schema)));
    } catch (error) {
      // What is known without them still counts.
      report.failed.push({ file: [...real].join(', '), reason: (error as Error).message.split('\n')[0]! });
    }
  }

  const through = (file: string) => (changed && !changed.has(file) ? [...reach.get(file) ?? []].filter((one) => changed.has(one)) : []);
  report.checked = [...results.values()].map((result) => ({ ...result, through: through(result.schema.file) }));
  return report;
}

/** How many processes to use, and the megabytes for each. All of them load all of the code, which takes many times its size. */
async function room(bundles: Bundle[], modules: number): Promise<{ processes: number; memory: number }> {
  const sizes = await Promise.all(bundles.map(async ({ main }) => (await stat(main)).size));
  const needed = 300 + (15 * sizes.reduce((sum, size) => sum + size, 0)) / 1e6;
  const free = (0.6 * Math.min(totalmem(), process.constrainedMemory() || Infinity)) / 1e6;
  const processes = Math.max(1, Math.min(4, availableParallelism(), Math.ceil(modules / 8), Math.floor(free / needed)));
  return { processes, memory: Math.round(Math.min(4096, Math.max(needed, free / processes))) };
}

function versions({ zod }: Bundle): string {
  return [...zod.keys()].sort().join(' ');
}

/** What the first package that asks for another version of Zod than before had, and what it has now. */
function upgrade(older: Tree, newer: Tree): Report['ranges'] {
  const before = zodRanges(older);
  for (const [directory, range] of zodRanges(newer)) {
    const old = before.get(directory);
    if (range && old && range !== old) return { older: old, newer: range };
  }
  return undefined;
}

/** Puts modules behind those that they import, which is how they run. So the first one to have a schema is the one that defines it. */
function inOrder(files: string[], imports: Bundle['imports']): string[] {
  const [begun, done] = [new Set<string>(), new Set<string>()];
  const waiting = [...files].reverse();
  while (waiting.length) {
    const file = waiting.at(-1)!;
    if (begun.has(file)) {
      done.add(file);
      waiting.pop();
      continue;
    }
    begun.add(file);
    for (const next of [...(imports.get(file) ?? [])].reverse()) if (!begun.has(next)) waiting.push(next);
  }
  const wanted = new Set(files);
  return [...done].filter((file) => wanted.has(file));
}

/** A module and everything it imports, directly or not. */
function closure(imports: Map<string, Set<string>>, file: string): Set<string> {
  const found = new Set([file]);
  for (const one of found) for (const next of imports.get(one) ?? []) found.add(next);
  return found;
}
