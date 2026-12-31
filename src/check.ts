import { stop } from 'esbuild';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { availableParallelism, totalmem } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle, packageName, rerouted, zodFor, zodRangeFor, zodRanges, type Bundle, type Tree, type Zod } from './bundle.ts';
import type { Failure, Foreign, Result } from './child.ts';
import type { Finding } from './compare.ts';
import { together, type Constants } from './constants.ts';
import { DERIVE, OTHERS, VAGUE } from './instrument.ts';
import { keyOf, namesAround, type Name } from './pair.ts';
import { run, type Stuck } from './run.ts';
import { remade } from './show.ts';
import { mentioned } from './stand-in.ts';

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
  constants: Record<string, Constants>;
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
  /** Changed files that this schema's module imports, or that decide what it imports, if the module itself did not change. */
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
  /** Set if the project moved to another version of Zod, unless each version of the files that this concerns ran on its own. */
  ranges?: { older: string; newer: string };
}

/** Paths of tests and examples. Nobody has data that was written for their schemas. */
export const TEST = new RegExp([
  '(?:^|/)(?:__(?:tests|mocks|fixtures)__|(?:(?:e2e|unit|integration|functional|acceptance|browser|smoke|load|types?|api)-)?tests?|test-(?:utils|helpers|fixtures)|fixtures|e2e|cypress|examples?)/',
  '(?:\\.(?:(?:\\w+-)*(?:test|spec)(?:-d)?|stories|e2e|bench|d)|_test)\\.[cm]?[jt]sx?$',
].join('|'));

/** An import of Zod, something that is called on it, and methods that hardly anything else has. */
const LIKELY = /(?:from\s*|\b(?:require|import)\(\s*)['"](?:zod|@zod\/mini|@hono\/zod-openapi|zod-openapi|drizzle-zod)['"/]|\b(?:import_)?[zZ](?:od)?(?:_\d+)?\s*\.\s*(?:(?:default|coerce|iso)\s*\.\s*)*\w+(?:<[^]{0,2000}?(?<!=)>)?\s*\(|\.(?:extend|safeExtend|merge|pick|omit|partial|deepPartial|superRefine|safeParse|strictObject)\s*\(/;

/**
 * Other methods that make a schema out of the one that they are called on. Anything may have methods of these names, so they
 * only count on something that is imported. A list has includes() too, but there it is mostly asked about a variable. A
 * promise has catch(), and what a function returns may be one. Servers have register(), which leaves a schema as it is.
 */
const DERIVING = [...DERIVE].filter((name) => !VAGUE.test(name)).join('|');
const DERIVED = new RegExp('\\.\\s*(?:' + DERIVING + '|catch|includes|normalize)\\b');
// The limits keep a file with a very long line from taking forever.
const [NAME, DOT, FIELD] = ['(?<![\\w$.])([A-Za-z_$][\\w$]*)', '[\\s!?]*\\.\\s*', '\\s*(?:\\?\\.\\s*)?\\[[^\\]]{0,200}\\]'];
const ROOTS = [
  new RegExp(NAME + '(?:' + DOT + '[\\w$]+(?:\\(\\s*\\))?|' + FIELD + ')*?' + DOT + '(?:(?:' + DERIVING + ')(?:<[^]{0,2000}?(?<!=)>)?\\s*\\(|(?:includes|normalize)\\s*\\(\\s*[\'"`)])', 'g'),
  new RegExp(NAME + '(?:' + DOT + '[\\w$]+|' + FIELD + ')*?' + DOT + 'catch\\s*\\(', 'g'),
];
const IMPORTED = /\bimport\b([^'"();]*?)\bfrom\b(?:\s*['"]([^'"\n]*))?|\b(?:const|let|var)\b([^=;]*?)=\s*(?:await\s+import|require)\s*\((?:\s*['"]([^'"\n]*))?/g;

/** Comments, and strings, in which something can look like a comment. */
const COMMENT = /'[^'\\\n]*(?:\\[^][^'\\\n]*)*'|"[^"\\\n]*(?:\\[^][^"\\\n]*)*"|`[^`\\]*(?:\\[^][^`\\]*)*`|\/\*[^]*?\*\/|\/\/.*/g;

/** Whether a file seems to hold schemas. One that only builds on what it imports does not have to mention Zod. */
function isLikely(source: string): boolean {
  if (LIKELY.test(source)) return true;
  if (!DERIVED.test(source)) return false;
  // Nobody knows for sure what is a comment without understanding the rest, so the text counts as it is, too.
  return [source, source.replace(COMMENT, (one) => (one.startsWith('/') ? ' ' : one))].some((text) => {
    const names = [...text.matchAll(IMPORTED)].filter(([, , one, , two]) => !OTHERS.test(one ?? two ?? '') && !isBuiltin(one ?? two ?? ''));
    const imported = new Set(names.flatMap(([, one, , two]) => (one ?? two ?? '').match(/[\w$]+/g) ?? []));
    return imported.size > 0 && ROOTS.some((root) => [...text.matchAll(root)].some(([, name]) => imported.has(name!)));
  });
}

/**
 * The name that --only asks for, if a file mentions it. For routes.post, that is routes: what stands in an object can come
 * from another file. "part" can also be a path, or have one before the name.
 */
function nameWithin(part: string, text: string): string | undefined {
  const name = part.slice(part.indexOf('#') + 1);
  const first = /\.[cm]?[jt]sx?$/i.test(name) ? undefined : name.split('.').find(Boolean);
  return first !== undefined && text.toLowerCase().includes(first.toLowerCase()) ? name : undefined;
}

/** Files that seem to contain schemas. */
export async function candidates(tree: Tree, { prefix = '', withTests = false } = {}): Promise<Files> {
  const found: Required<Files> = { sources: [], tests: [], unread: [], absent: [] };
  const files = tree.files.filter((file) => file.startsWith(prefix) && /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/.test(file) && !/\.d\.[cm]?ts$|(?:^|\/)\.yarn\//.test(file));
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

/** What changed about a file: itself, a link on the way to it, or what a link leads to. */
function origin(tree: Tree, file: string, changed: ReadonlySet<string>): string | undefined {
  for (let here = file; here !== '.' && here !== dirname(here); here = dirname(here)) if (changed.has(here)) return here;
  const path = join(tree.root, file);
  const real = existsSync(path) ? relative(realpathSync(tree.root), realpathSync(path)).split(sep).join('/') : file;
  return changed.has(real) ? real : undefined;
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
  const [unfit, available] = [new Map<string, string>(), new Set<string>()];
  const compile = async (tree: Tree, some: string[], name: string, real: ReadonlySet<string>) => {
    const compiled = await bundle(tree, some, join(request.work, name), real, unfit, request.packaged);
    for (const name of compiled.available) available.add(name);
    return compiled;
  };

  say('Compiling the new version');
  const first = await compile(newer, files.newer, 'newer', nothing);
  const reach = new Map(files.newer.map((file) => [file, closure(first.imports, file)]));
  // Only a module that changed, or that imports one that did, can hold a schema that behaves differently. Or a file with
  // settings makes an import lead to another file, which may have been there before.
  const settings = [...changed ?? []].some((file) => !/\.[cm]?[jt]sx?$/.test(file)) ? rerouted(older, newer) : () => [];
  const causes = new Map<string, string[]>();
  const causesOf = (file: string) => {
    if (!causes.has(file)) {
      const deciding = settings(file, first.names.get(file) ?? []);
      const those = deciding.flatMap((one) => origin(newer, one, changed!) ?? []);
      causes.set(file, [...(changed!.has(file) ? [file] : []), ...(those.length ? those : deciding.slice(0, 1))]);
    }
    return causes.get(file)!;
  };
  const some = files.newer.filter((file) => !changed || [...reach.get(file)!].some((one) => causesOf(one).length));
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
    checked: [], failed: [], lost: [], gone: [], added: [], foreign: [], stuck: [], local: [], available, zod: { older: [], newer: [...first.zod.values()] }, ranges: upgrade(older, newer),
  };
  if (!counterparts.length) return report;

  say('Compiling the old version');
  const second = await compile(older, counterparts, 'older', nothing);
  if (request.sameCode && versions(first) === versions(second)) throw new Error('Both versions of the code would run on Zod ' + versions(first) + ', so there is nothing to compare. Name both, as in --zod 3.25.76..4');

  // Child processes may read the compiled modules and stillparses itself, and nothing else.
  const tool = join(dirname(fileURLToPath(import.meta.url)), '..');
  const readable = await Promise.all([request.work, tool].map((path) => realpath(path)));
  const resources = { ...(await room([first, second], some.length)), readable };
  const nearby = Object.fromEntries(some.map((file) => [file, together(request.constants[file], [...reach.get(file)!].flatMap((one) => (one !== file && request.constants[one]) || []))]));
  const hopeless: string[] = [];
  const pass = (one: Bundle, two: Bundle, wanted?: Record<string, string[]>, seed?: number) =>
    run(
      {
        older: { main: one.main, libraries: one.libraries, versions: one.versions, files: inOrder(counterparts, one.imports) },
        newer: { main: two.main, libraries: two.libraries, versions: two.versions, files: inOrder(some, two.imports) },
        files: request.packaged ? undefined : some,
        constants: nearby,
        renamed,
        only: request.only,
        recorded: request.recorded,
        // With a seed there are payloads to begin with, and these say most of it.
        most: seed === undefined ? request.most : Math.min(request.most, 500),
        wanted,
        hopeless,
        seed,
      },
      resources,
      (done, total) => say('Comparing schemas: ' + done + ' of ' + total),
    );

  /**
   * Leaves out the results that only changed because another module took a random number first: with numbers of its own for
   * each module, they are the same. A choice between a few values can also come out the same by chance, but hardly each time.
   * This is only for changed results. A rejection hides what else is different, so to leave that out would hide it for good.
   */
  const settled = async (one: Bundle, two: Bundle, results: Result[]): Promise<Result[]> => {
    let doubtful = new Map(results.map(({ schema, comparison }) => [keyOf(schema), comparison.findings.filter(({ kind }) => kind === 'changed')]));
    for (const seed of [1, 2, 3, 4]) {
      doubtful = new Map([...doubtful].filter(([, findings]) => findings.length));
      if (!doubtful.size) return results;
      const wanted = Object.fromEntries([...doubtful].map(([key, findings]) => [key, findings.map(({ payload }) => payload)]));
      // What is known without this still counts.
      const again = await pass(one, two, wanted, seed).catch(() => undefined);
      const comparisons = new Map(again?.results.map(({ schema, comparison }) => [keyOf(schema), comparison]));
      for (const [key, findings] of doubtful) {
        const comparison = comparisons.get(key);
        doubtful.set(key, findings.filter((finding) => comparison && isGone(finding, comparison)));
      }
    }
    return results.map((result) => {
      const gone = new Set(doubtful.get(keyOf(result.schema)));
      return gone.size ? { ...result, comparison: { ...result.comparison, findings: result.comparison.findings.filter((one) => !gone.has(one)) } } : result;
    });
  };

  /** Compiles and compares both versions, and does so again if a module of a package fails when it is loaded, but without that. */
  const compared = async (suffix: string, real: ReadonlySet<string>, wanted?: Record<string, string[]>, ready?: [Bundle, Bundle]) => {
    for (;;) {
      const [one, two] = ready ?? [await compile(older, counterparts, 'older' + suffix, real), await compile(newer, some, 'newer' + suffix, real)];
      ready = undefined;
      // The next build starts it again. Until then its memory is worth more than the time that takes.
      await stop();
      const outcome = await pass(one, two, wanted);
      if (!outcome.unfit.length) {
        // What is wrong with a package matters if a schema got a stand-in for it. What was found first is behind the rest.
        const wanted = new Set([...outcome.foreign.map(({ from }) => from), ...outcome.results.flatMap(({ comparison }) => comparison.missing)]);
        const troubles = new Map([...one.refused, ...two.refused, ...[...unfit].reverse().map(([path, reason]) => [packageName(path) ?? path, reason] as const)]);
        const results = outcome.shifted ? await settled(one, two, outcome.results) : outcome.results;
        return { ...outcome, results, lost: [...outcome.lost, ...[...troubles].filter(([name]) => wanted.has(name)).map(([file, reason]) => ({ file, reason }))] };
      }
      for (const { file, reason, older: isOlder } of outcome.unfit) {
        unfit.set(resolve((isOlder ? older : newer).root, file), reason);
        hopeless.push(file);
      }
    }
  };

  say('Loading the schemas');
  const outcome = await compared('', nothing, undefined, [second, first]);
  const { lost, gone, added, foreign, stuck, local } = outcome;
  // Nobody knows what is in a file that loads in neither version, but its text tells whether it may be what was asked for.
  const failed = await Promise.all(outcome.failed.map(async (one) => {
    if (one.names || !request.only.length) return one;
    const { file, now = file } = one;
    const texts = await Promise.all([join(older.root, one.older ? file : renamed[file] ?? file), join(newer.root, now)].map((path) => readFile(path, 'utf8').catch(() => '')));
    return { ...one, names: request.only.flatMap((part) => nameWithin(part, texts.join('\n')) ?? []) };
  }));
  Object.assign(report, { failed, lost, gone, added, foreign, stuck, local });
  const results = new Map(outcome.results.map((result) => [keyOf(result.schema), result]));

  // Some schemas do depend on a package, or on a statement that failed for the lack of one. Load those for real if they are
  // installed. With one of them loaded, a condition such as "one.flag && two.flag" can turn out to depend on another one.
  const real = new Set<string>();
  for (;;) {
    const needs = [
      ...report.foreign.map(({ schema: { file, name }, from }) => ({ name: file + '#' + name, from })),
      ...[...results.values()].flatMap(({ schema, comparison }) => comparison.missing.map((from) => ({ name: keyOf(schema), from }))),
    ];
    const causes = new Map(report.lost.map(({ file, reason }) => [file, mentioned(reason)]));
    const more = needs.flatMap(({ from }) => [from, ...(causes.get(from) ?? [])]).filter((from) => available.has(from) && !real.has(from));
    if (!more.length) break;
    for (const one of more) real.add(one);
    const needy = needs.filter(({ from }) => real.has(from) || causes.has(from));
    say('Loading ' + [...real].join(', '));
    try {
      // Real code can be slow, so begin with what is known already.
      const known = (key: string) => results.get(key)?.comparison.findings.map(({ payload }) => payload) ?? [];
      const again = await compared('-real', real, Object.fromEntries(needy.map(({ name }) => [name, known(name)])));
      for (const result of again.results) {
        const before = results.get(keyOf(result.schema));
        results.set(keyOf(result.schema), before ? joined(before, result, (from) => causes.get(from)?.filter((one) => real.has(one)) ?? [from]) : result);
      }
      // What was compared on its own as long as nobody knew that it stands in a longer schema, as in User.and(z.object({ … })).
      const whole = new Set(again.results.map(({ schema: { file, name } }) => file + '#' + name));
      for (const one of again.covered) if (namesAround(one.file, one.name).slice(0, -1).some((name) => whole.has(name))) results.delete(keyOf(one));
      // With all of their fields known, two schemas in different files may turn out to have only the name in common.
      const names = new Set(again.gone.map(({ name }) => name));
      for (const one of again.added) if (names.has(one.name)) results.delete(keyOf(one));
      // What a package makes is known now, and may be no schema of Zod. Of a file that fails with it, only the first look counts.
      const broken = new Set(again.failed.map(({ file }) => file));
      const latest = <One>(before: One[], after: One[], nameOf: (one: One) => Name) =>
        [...before.filter((one) => broken.has(nameOf(one).file)), ...after].filter((one) => !results.has(keyOf(nameOf(one))));
      report.foreign = latest(report.foreign, again.foreign, ({ schema }) => schema);
      report.gone = latest(report.gone, again.gone, (one) => one);
      report.added = latest(report.added, again.added, (one) => one);
      report.stuck.push(...again.stuck.filter(({ schema }) => !results.has(keyOf(schema)) && !report.stuck.some((one) => keyOf(one.schema) === keyOf(schema))));
      report.lost = again.lost;
    } catch (error) {
      // What is known without them still counts.
      report.failed.push({ file: [...real].join(', '), reason: (error as Error).message.split('\n')[0]! });
      break;
    }
  }

  const through = (file: string) => (changed && !changed.has(file) ? [...new Set([...reach.get(file) ?? []].flatMap(causesOf))] : []);
  // A file that is the same fails in both versions, also if one of them has no use for it.
  const news = changed && new Set([...changed, ...Object.values(renamed)]);
  const isSteady = (file: string) => !!news && ![first, second].some(({ imports }) => [...closure(imports, file)].some((one) => news.has(one) || causesOf(one).length));
  report.checked = [...results.values()].map((result) => ({ ...result, through: through(result.schema.file), onesided: result.onesided.filter((file) => !isSteady(file)) }));
  // Other files can be compiled along with those of the schemas, and run on versions of Zod that none of these has seen.
  const pairs = report.checked.map(({ before, schema: { file } }) => [before, file] as const);
  report.zod = {
    older: used(second, pairs.length ? pairs.map(([before]) => before) : counterparts),
    newer: used(first, pairs.length ? pairs.map(([, file]) => file) : some),
  };
  // Nothing is left to say about an upgrade if every file that it concerns ran on the version from before and on that from now.
  const known = new Set(counterparts);
  const upgraded = new Set([...some.map((file) => [renamed[file] ?? file, file] as const).filter(([before]) => known.has(before)), ...pairs].filter(([before, file]) => {
    const [then, now] = [zodFor(second, before), zodFor(first, file)];
    return then.length && now.length && then.join() !== now.join();
  }).map(([, file]) => file));
  if (report.ranges && upgraded.size) {
    const [then, now] = [zodRangeFor(older), zodRangeFor(newer)];
    const rest = files.newer.filter((file) => !upgraded.has(file) && existing.has(renamed[file] ?? file) && zodFor(first, file).length);
    report.ranges = rest.map((file) => ({ older: then(renamed[file] ?? file), newer: now(file) })).find(({ older, newer }) => older !== newer);
  }
  return report;
}

/** Whether another comparison, which began with the payload of a finding, does not have that any more. */
function isGone({ kind, path, payload }: Finding, { findings, rejected, stopped }: Result['comparison']): boolean {
  if (findings.some((one) => one.kind === kind && one.path === path)) return false;
  return !stopped || (remade(payload).length > 0 && !rejected.includes(payload));
}

/**
 * The result with the real packages. One of their rules can be such that no value was found for it, and then what is known
 * without the rule still counts, unless it is about the very value that was in doubt: that one is not accepted. "causeOf"
 * gives the packages that made something fail.
 */
function joined(before: Result, after: Result, causeOf: (from: string) => string[]): Result {
  const [without, comparison] = [before.comparison, after.comparison];
  if (comparison.same || (comparison.accepted && !comparison.hollow) || !without.accepted) return after;
  const signOf = ({ kind, path, reason }: Finding) => [kind, path, reason].join('|');
  const known = new Set(comparison.findings.map(signOf));
  const missing = [...new Set(without.missing.flatMap(causeOf))];
  const findings = without.findings.filter((one) => !one.open && comparison.rejected.includes(one.payload) && !known.has(signOf(one))).map((one) => ({ ...one, missing: [...new Set([...(one.missing ?? []), ...missing])] }));
  return { ...after, comparison: { ...comparison, accepted: without.accepted, findings: [...comparison.findings, ...findings], hollow: true } };
}

/** How many processes to use, and the megabytes for each. All of them load all of the code, which takes many times its size. */
async function room(bundles: Bundle[], modules: number): Promise<{ processes: number; memory: number }> {
  const sizes = await Promise.all(bundles.map(async ({ main }) => (await stat(main)).size));
  const needed = 300 + (15 * sizes.reduce((sum, size) => sum + size, 0)) / 1e6;
  const free = (0.6 * Math.min(totalmem(), process.constrainedMemory() || Infinity)) / 1e6;
  const processes = Math.max(1, Math.min(4, availableParallelism(), Math.ceil(modules / 8), Math.floor(free / needed)));
  return { processes, memory: Math.round(Math.min(4096, Math.max(needed, free / processes))) };
}

/** The versions of Zod that some files run on. If they have none, as with schemas from a package that is not loaded, all count. */
function used(bundle: Bundle, files: string[]): Zod[] {
  const names = new Set([...new Set(files)].flatMap((file) => zodFor(bundle, file, true)));
  const all = [...bundle.zod.values()];
  return names.size ? all.filter(({ version }) => names.has(version)) : all;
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
