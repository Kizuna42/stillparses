import { build, transform, type BuildOptions, type Message, type OnResolveArgs, type OnResolveResult, type Plugin, type PluginBuild, type ResolveOptions, type ResolveResult, type TsconfigRaw } from 'esbuild';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { forgiving } from './forgiving.ts';
import { instrument, loaderFor } from './instrument.ts';

/** One version of a project. */
export interface Tree {
  root: string;
  /** Its own files, relative to the root. */
  files: string[];
  /** The other ones of a commit. They are of a kind that is not read, so they are not on the disk. */
  unread?: ReadonlySet<string>;
  /** The directory whose node_modules to use. Both versions share the installed packages of the working tree. */
  installed: string;
  /** Where to find the installed packages and generated files of directories that moved. */
  moved?: ReadonlyMap<string, string>;
  /** A directory with a node_modules/zod to use instead of the installed one. */
  zod?: string;
  /** For a version without the files that git ignores: whether a file of the working tree is one of these. */
  isIgnored?: (file: string) => Promise<boolean>;
  /** The other version, for the Zod that is installed there if there is none around this one. */
  lender?: Tree;
}

export interface Bundle {
  /** The compiled project, with a function for each entry that loads it. */
  main: string;
  entries: Set<string>;
  /** Compiled copies of Zod, by the name under which the project looks for them. */
  libraries: Record<string, string>;
  /** The version of the package that each of these is from. */
  versions: Record<string, string>;
  /** What each file imports, with those of packages, and with Zod as in zod:zod0@4.6.0. */
  links: Map<string, Set<string>>;
  /** Own files that each own file imports. */
  imports: Map<string, Set<string>>;
  /** By which names it asks for what it imports, whatever that is. */
  names: Map<string, Set<string>>;
  /** Files that could not be compiled, and why. */
  broken: Map<string, string>;
  /** Files that import a name from another file that does not have it. */
  loose: Map<string, Set<string>>;
  /** Files of packages that are of no use here, and why. Some do not compile, others fail when they are loaded. */
  unfit: Map<string, string>;
  /** What the project would have imported from these, by the name that it asks for, and why it is of no use. */
  refused: Map<string, string>;
  /** Files with the older kind of decorators, although no tsconfig.json that can be read says so. */
  decorated: Set<string>;
  /** Files with an import() of a path that is only known when it runs, and that stands for files which nobody can read. */
  vague: Set<string>;
  /** The versions of Zod that were used. */
  zod: Map<string, Zod>;
  /** Packages that were replaced by a stand-in although they are installed. */
  available: Set<string>;
  /** What leads to a file of the project of a kind that is not read, such as query.graphql, the way it is imported. */
  present: Set<string>;
  /** What leads nowhere. In a monorepo, one name can be a file here and a package that is not installed there. */
  missing: Set<string>;
}

export interface Zod {
  version: string;
  /** If not, it is the copy that comes with stillparses. */
  installed: boolean;
}

/** Packages whose job is to make Zod schemas. They are always loaded for real if they are installed. */
const BUILDERS = /^(?:drizzle-zod|drizzle-orm|zod-[\w-]+|@asteasolutions\/zod-to-openapi|nestjs-zod|@typeschema\/zod)(?:\/|$)/;

const SOURCE = /\.[cm]?[jt]sx?$/;

/** Types without code. Neither esbuild nor whoever asks for a package gets anything out of them. */
const DECLARATION = /\.d\.[cm]?ts$/;

/** What a child process may not load. */
const NATIVE = /\.(?:node|wasm)$/;
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Where each file believes to be. Both versions are told the same place, and not the one where the compiled code is. It has
 * some folders above it, so that "../data" does not lead to the same place as "data". The child process may not look there:
 * a file that is missing here may well be there in the project.
 */
const FILE = (process.platform === 'win32' ? 'C:' : '') + ['', 'path', 'to', 'the', 'project', 'packages', 'app', 'src', 'index.js'].join(sep);
const META = { url: pathToFileURL(FILE).href, dirname: dirname(FILE), filename: FILE };

const OPTIONS = {
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  jsx: 'automatic',
  loader: { '.js': 'jsx', '.mjs': 'jsx', '.cjs': 'jsx', '.css': 'empty', '.scss': 'empty', '.svg': 'empty', '.png': 'empty' },
  // Comments go as well. Without them the code is all ASCII, and takes half the memory.
  minifyWhitespace: true,
  metafile: true,
  logLevel: 'silent',
  outExtension: { '.js': '.mjs' },
  // Where a file of a package is, only matters once somebody reads it, and that is not possible.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url), __resolve = require.resolve; require.resolve = Object.assign((path, options) => (path[0] === '.' ? path : __resolve(path, options)), __resolve);"
    // Most code asks for one of these by its name, which "define" takes care of. This is for the rest, such as const { url } = import.meta.
    + ' { const { resolve } = import.meta; Object.assign(import.meta, ' + JSON.stringify(META) + ", { resolve: (path) => (/^(?:\\.{0,2}\\/|\\.\\.?$)/.test(path) ? new URL(path, import.meta.url).href : resolve(path)) }); }" },
  define: {
    'import.meta.env': '{}', 'import.meta.glob': 'globalThis.__standIn',
    'import.meta.url': JSON.stringify(META.url), 'import.meta.dirname': JSON.stringify(META.dirname), 'import.meta.filename': JSON.stringify(META.filename),
    __dirname: JSON.stringify(META.dirname), __filename: JSON.stringify(META.filename),
  },
} as const satisfies BuildOptions;

/**
 * Compiles modules of one version into a directory. Its own files, Zod, and the packages in "real" are included. Every
 * other package is replaced by a stand-in, so nothing has to be installed and no database client or server starts.
 *
 * The entries hand over their schemas when they are loaded, or all files do if "everywhere" is set.
 */
export async function bundle(tree: Tree, entries: string[], outdir: string, real: ReadonlySet<string>, unfit: Map<string, string>, everywhere = false): Promise<Bundle> {
  const result: Bundle = { entries: new Set(entries), main: join(outdir, 'main.mjs'), libraries: {}, versions: {}, links: new Map(), imports: new Map(), names: new Map(), broken: new Map(), loose: new Map(), unfit, refused: new Map(), decorated: new Set(), vague: new Set(), zod: new Map(), available: new Set(), present: new Set(), missing: new Set() };
  // One mistake would fail the whole build, so the build is repeated without the file or the import that has it.
  for (;;) {
    const before = { ...result, broken: new Map(result.broken), loose: new Map(result.loose), decorated: new Set(result.decorated), vague: new Set(result.vague) };
    const errors = await attempt(tree, outdir, real, everywhere, result);
    const news = errors.map((error) => isNews(tree, result, before, error));
    if (result.broken.size > before.broken.size || news.includes(true)) continue;
    if (!errors.length) return result;
    const [{ text, location }] = errors as [Message];
    throw new Error('esbuild could not compile the project: ' + (location ? location.file + ': ' : '') + text);
  }
}

/** Notes what is wrong for the next build, unless that is known. "before" is what this build has been told. */
function isNews(tree: Tree, { broken, loose, unfit, decorated, vague }: Bundle, before: Bundle, { location, text }: Message): boolean {
  const wrapped = /^loose:(.*)\?$/.exec(location?.file ?? '')?.[1];
  if (wrapped !== undefined) {
    for (const [file, others] of loose) if (others.has(wrapped)) broken.set(file, text);
    return false;
  }
  const path = location && resolve(tree.root, location.file);
  const file = path ? own(tree, path) : undefined;
  if (file === undefined) {
    if (!path || unfit.has(path)) return false;
    unfit.set(path, foreignName(tree, path) + ': ' + text.replace(/(?<=["'\s])[^"':]*node_modules[\\/]/g, ''));
    return true;
  }
  if (broken.has(file)) return false;
  // The setting is often in a package of the workspace, and it takes an installation to find that by its name.
  if (/experimental decorators/.test(text) && !before.decorated.has(file)) {
    decorated.add(file);
    return true;
  }
  if (/^No loader is configured|^Could not resolve (?:import|require)\(/.test(text) && !before.vague.has(file)) {
    vague.add(file);
    return true;
  }
  const from = /^No matching export in "(.+?)"/.exec(text)?.[1];
  const other = from && own(tree, resolve(tree.root, from));
  if (!other || !isFile(join(tree.root, other)) || before.loose.get(file)?.has(other)) broken.set(file, text);
  // A name that is missing because its own file is broken will be there next time.
  else if (!broken.has(other)) loose.set(file, new Set(loose.get(file)).add(other));
  return !broken.has(other ?? '');
}

async function attempt(tree: Tree, outdir: string, real: ReadonlySet<string>, everywhere: boolean, result: Bundle): Promise<Message[]> {
  const libraries = new Map<string, string>();
  try {
    // Modules that are imported dynamically run on demand, in the order they would run in otherwise, and fail alone.
    const loaders = [...result.entries].map((file) => JSON.stringify(file) + ': () => import(' + JSON.stringify(join(tree.root, file)) + ')');
    const { metafile, outputFiles } = await build({
      ...OPTIONS,
      write: false,
      absWorkingDir: tree.root,
      stdin: { contents: 'export const modules = {\n' + loaders.join(',\n') + '\n};', resolveDir: tree.root },
      outfile: result.main,
      plugins: [modules(tree, real, everywhere, result, libraries)],
    });
    await mkdir(outdir, { recursive: true });
    // Of what this file adds, nothing is expected to fail. A package that does is of no use. Generated code can be from the working tree.
    const labelOf = (path: string) => (/^[\w-]{2,}:|^<|node_modules\//.test(path) || result.broken.has(path) ? undefined : own({ ...tree, root: tree.installed }, resolve(tree.root, path)) ?? path);
    await writeFile(result.main, forgiving(outputFiles[0]!.text, labelOf));
    // Zod is compiled on its own, so that it can be prepared before anything uses it.
    if (libraries.size) {
      const entryPoints = Object.fromEntries([...libraries].map(([path, name]) => [name, path]));
      const { outputFiles } = await build({ ...OPTIONS, write: false, absWorkingDir: tree.root, entryPoints, outdir, splitting: true });
      await Promise.all(outputFiles.map(({ path, text }) => writeFile(path, prepared(text))));
    }
    result.libraries = Object.fromEntries([...libraries.values()].map((name) => [name, join(outdir, name + '.mjs')]));
    const nameOf = (path: string) => own(tree, resolve(tree.root, path.replace(/^(?:broken|loose):(.*)\?$/, '$1')));
    for (const [path, input] of Object.entries(metafile.inputs)) {
      const file = nameOf(path);
      const links = result.links.get(file ?? path) ?? new Set();
      for (const { path } of input.imports) links.add(nameOf(path) ?? path);
      result.links.set(file ?? path, links);
      if (file === undefined) continue;
      const known = result.imports.get(file) ?? new Set();
      for (const one of input.imports.map(({ path }) => nameOf(path))) if (one !== undefined && one !== file) known.add(one);
      result.imports.set(file, known);
      result.names.set(file, new Set([...(result.names.get(file) ?? []), ...input.imports.flatMap(({ original }) => original ?? [])]));
    }
    return [];
  } catch (error) {
    const errors = (error as { errors?: Message[] }).errors;
    if (!errors?.length) throw error;
    return errors;
  }
}

/** What the tsconfig.json of a file says about how its code runs, if that is not the usual. esbuild knows, but not for a path that a plugin has found. */
async function settingsOf(path: string): Promise<CompilerOptions | undefined> {
  const contents = "import d from 'd';\n@a class B { c = 1 }";
  const example: Plugin = { name: 'example', setup: (esbuild) => esbuild.onLoad({ filter: /.*/ }, () => ({ contents, loader: 'ts' })) };
  // This fails if the tsconfig.json is not JSON.
  const result = await build({ entryPoints: [path], write: false, logLevel: 'silent', target: 'esnext', plugins: [example] }).catch(() => undefined);
  if (!result) return undefined;
  const { text } = result.outputFiles[0]!;
  const hasClass = /\bclass\b/.test(await readFile(path, 'utf8').catch(() => ''));
  const [isOlder, isAssigned, isVerbatim] = [hasClass && !text.includes('@a'), hasClass && text.includes('this.c'), /\bimport\b/.test(text)];
  return isOlder || isAssigned || isVerbatim ? { experimentalDecorators: isOlder, useDefineForClassFields: !isAssigned, verbatimModuleSyntax: isVerbatim } : undefined;
}

/** Makes both versions of Zod prepare the messages that they are given, and Zod 4 the fields. See messages() in stand-in.ts and fields() in decisions.ts. */
function prepared(zod: string): string {
  return zod
    .replace(/\b(?:normalizeParams|processCreateParams|cleanParams)\d*\((\w+)(?:,\w+)?\)\{|\brefine\(\w+,(message\d*)\)\{/g, (start, params, message) => start + (params ?? message) + '=globalThis.__messages(' + (params ?? message) + ');')
    .replace(/\.(errToObj|toString)=(message\d*)=>/g, '.$1=(given,$2=globalThis.__messages(given))=>')
    .replace(/\b(?:extend|safeExtend)\d*\(\w+,(\w+)\)\{(?=if\(!isPlainObject\d*\(\1\)\))/g, '$&$1=globalThis.__fields($1);')
    // A default of Zod 4 does not show whether a function makes it. See watchMaker() in doubt.ts.
    .replace(/\bget defaultValue\(\)\{return typeof (\w+)==="function"/g, 'isPlain:typeof $1!=="function",$&');
}

/** The path of a file relative to the project, or undefined if it belongs to a package or to nobody. */
function own(tree: Tree, path: string): string | undefined {
  const file = relative(tree.root, path);
  // On Windows, the way to another drive is an absolute path.
  return file.startsWith('..') || isAbsolute(file) || file.includes('node_modules' + sep) || resolve(tree.root, file) !== path ? undefined : file.split(sep).join('/');
}

function modules(tree: Tree, real: ReadonlySet<string>, everywhere: boolean, result: Bundle, libraries: Map<string, string>): Plugin {
  const workspace = new Workspace(tree);
  const lending = tree.lender && new Workspace(tree.lender);
  const files = new Set(tree.files);
  const damaged = new Set([...result.unfit.keys()].map(packageAt));
  const known = new Map<string, Promise<OnResolveResult | undefined>>();
  const settings = new Map<string, CompilerOptions | undefined>();

  return {
    name: 'stillparses',
    setup(esbuild) {
      esbuild.onResolve({ filter: /.*/ }, (request) => {
        if (request.pluginData === PASS || request.namespace === 'zod') return undefined;
        // Files next to each other tend to import the same things.
        const importer = own(tree, request.importer) ?? '';
        const key = [request.path, request.resolveDir, request.kind, request.namespace, result.loose.has(importer) ? importer : ''].join('\0');
        if (!known.has(key)) known.set(key, find(esbuild, request));
        return known.get(key);
      });

      // Nobody is asked about the files that a path with a gap stands for, which can be anything.
      if (damaged.size) {
        esbuild.onLoad({ filter: /.*/, namespace: 'file' }, ({ path }) => (result.unfit.has(path) ? { contents: 'module.exports = globalThis.__absent(' + JSON.stringify(packageName(path) ?? foreignName(tree, path)) + ');', loader: 'js' } : undefined));
      }

      esbuild.onLoad({ filter: SOURCE }, async ({ path }) => {
        const file = own(tree, path);
        if (file === undefined) return undefined;
        const [isEntry, isDecorated, isVague] = [everywhere || result.entries.has(file), result.decorated.has(file), result.vague.has(file)];
        const options = isDecorated ? { ...settings.get(file), experimentalDecorators: true } : settings.get(file);
        if ((isEntry || options || isVague) && !result.broken.has(file)) {
          try {
            const text = await readFile(path, 'utf8');
            const source = isVague ? text.replace(VAGUE, 'globalThis.__standIn(') : text;
            const contents = isEntry ? await instrument(source, path, file) : source;
            // What a file imports is next to the file itself, and not next to a link that leads to it.
            const resolveDir = dirname(realpathSync(path));
            if (options) return { contents: (await transform(contents, { loader: loaderFor(path), jsx: 'automatic', logLevel: 'silent', tsconfigRaw: { compilerOptions: options } })).code, loader: 'js', resolveDir };
            return { contents, loader: /\.[cm]?js$/.test(path) ? 'jsx' : 'default', resolveDir };
          } catch (error) {
            result.broken.set(file, problemOf(error as Error & { errors?: Message[] }));
          }
        }
        // Whether it is broken is only known now, so this round of the build is lost.
        return result.broken.has(file) ? { contents: '', loader: 'js' } : undefined;
      });

      // These are looked up while the program runs. A static import would fail for the whole project if a name is missing.
      const lookup = (namespace: string, code: (path: string) => string) =>
        esbuild.onLoad({ filter: /.*/, namespace }, ({ path }) => ({ contents: 'module.exports = ' + code(JSON.stringify(shown(path))) + ';', loader: 'js', resolveDir: tree.root }));
      lookup('stand-in', (path) => 'globalThis.__standIn(' + path + ')');
      lookup('absent', (path) => 'globalThis.__absent(' + path + ')');
      lookup('loose', (path) => 'require(' + JSON.stringify(join(tree.root, JSON.parse(path) as string)) + ')');
      lookup('zod', (path) => 'globalThis.__zod[' + path.replace(/@.*(?="$)/, '') + ']');
      lookup('builtin', (path) => 'process.getBuiltinModule(' + path + ')');

      // Of a broken file it still matters what it imports, because that tells whether a change concerns it.
      esbuild.onLoad({ filter: /.*/, namespace: 'broken' }, async ({ path }) => {
        const file = shown(path);
        const source = await readFile(join(tree.root, file), 'utf8').catch(() => '');
        const imports = [...source.matchAll(IMPORT)].map(([, , from]) => '() => require(' + JSON.stringify(from) + ');\n');
        return { contents: 'module.exports = globalThis.__broken(' + JSON.stringify(file) + ', ' + JSON.stringify(result.broken.get(file)) + ');\n' + imports.join(''), loader: 'js', resolveDir: dirname(join(tree.root, file)) };
      });

      // This package is Zod itself with a method added. What else it has comes from the stand-in.
      lookup('hono', (path) => "Object.setPrototypeOf({ ...require('zod') }, globalThis.__standIn(" + path + '))');
    },
  };

  async function find(esbuild: PluginBuild, { path, importer, namespace, resolveDir, kind }: OnResolveArgs): Promise<OnResolveResult | undefined> {
    const packaged = packageAt(importer);
    if (packaged && path.startsWith('.') && !damaged.has(packaged)) return undefined;
    const imported = { resolveDir, kind, pluginData: PASS };
    // A module that is to be compared is asked for by its path. Nothing takes its place, whatever that looks like and wherever a link leads.
    if (importer === '<stdin>') {
      const file = own(tree, path)!;
      if (!existsSync(path)) result.broken.set(file, 'it is a link to a file that is not there');
      const found = await esbuild.resolve(path, imported);
      return special(importer, file) ?? (!found.errors.length && own(tree, found.path) === file ? undefined : { path });
    }
    // Vite and webpack make something else out of a file if there is a question mark, for example a worker or a text.
    if (/^(?:data|https?):|\?/.test(path)) return standIn(path);
    // The network is out of bounds, and so is everything else that reaches out of the process.
    if (isBuiltin(path)) return OUTSIDE.test(path) ? standIn(path) : { path, namespace: 'builtin' };
    if (ZOD.test(path)) return (await zod(esbuild, path, resolveDir)) ?? (namespace === 'broken' ? standIn(path) : { errors: [{ text: 'Zod has no module called ' + path }] });
    if (/^(?:server-only|client-only)$/.test(path)) return standIn(path);
    if (path === '@hono/zod-openapi') return { path, namespace: 'hono' };

    const found = await esbuild.resolve(path, imported);
    const name = packageOf(path);
    const isUsable = (path: string) => !NATIVE.test(path) && !result.unfit.has(path);
    const unused = () => (result.available.add(name), standIn(name));
    // A package that is loaded for real brings its own dependencies along. So does a package that is the project itself.
    if (packaged) {
      if (!found.errors.length && isUsable(found.path)) return found;
      if (path.startsWith('.')) return { path: path + HIDDEN, namespace: 'absent' };
      if (!found.errors.length) result.available.add(name);
      return own(tree, importer) === undefined ? { path: name + HIDDEN, namespace: 'absent' } : standIn(name);
    }
    const source = (file: string) => SOURCE.test(file) || file.endsWith('.json');
    const unread = () => (result.present.add(path), standIn(path));
    const isNear = /^\.\.?(?:\/|$)/.test(path);
    // Only the working tree has what git ignores. An alias of this version can lead there first.
    const [ignored, other] = isNear || !tree.isIgnored ? [] : await Promise.all(workspace.aliased(path, resolveDir).map((places) => firstIgnored(esbuild, places, imported)));
    const inside = isNear || other ? undefined : workspace.alias(path, resolveDir) ?? workspace.resolve(path, resolveDir);
    // To what esbuild finds itself, it applies the tsconfig.json, for example the kind of decorators in use. But in a
    // workspace that has been built it finds the output of the build, which may be old, and which only one version has.
    // There is an error but also a path if a package.json or a tsconfig.json around the file is not JSON.
    const file = !found.path || found.external ? undefined : own(tree, found.path);
    // tsc without an outDir writes next to the source, which is what TypeScript means by the name of the output.
    const written = file && !inside ? writtenAs(files, file) : undefined;
    if (written) {
      const path = join(tree.root, written);
      settings.set(written, await settingsOf(path));
      return special(importer, written) ?? { path };
    }
    if (file && !ignored && !((inside || other) && (OUTPUT.test(file) || !files.has(file)))) return special(importer, file) ?? (!source(file) ? unread() : found.errors.length ? { path: found.path } : undefined);
    if (inside) return special(importer, own(tree, inside)) ?? { path: inside };
    const installed = other ?? ignored ?? (await esbuild.resolve(path, { ...imported, resolveDir: mirrored(resolveDir, !path.startsWith('.')) }));
    if (!installed.path || installed.external) {
      (workspace.isPresent(path, resolveDir) ? result.present : result.missing).add(name);
      return standIn(name);
    }
    const usable = { ...installed, errors: [] };
    // Generated code is often not under version control, and only there in the working tree. Both versions use that.
    const present = own({ ...tree, root: tree.installed }, installed.path);
    const generated = present && (writtenAs(files, present) ?? present);
    // If not even the tsconfig.json is under version control, only the working tree knows the aliases. The file is still that of this version.
    if (generated && files.has(generated)) return special(importer, generated) ?? (source(generated) ? { path: join(tree.root, generated) } : unread());
    if (result.unfit.has(installed.path)) result.refused.set(generated ?? name, result.unfit.get(installed.path)!);
    if (generated) return !source(installed.path) ? unread() : isUsable(installed.path) ? usable : standIn(generated);
    return isUsable(installed.path) && (real.has(name) || BUILDERS.test(path)) ? usable : unused();
  }

  /** What the first of these places that has a file leads to, if git ignores that file. A file that is only new belongs to the other version. */
  async function firstIgnored(esbuild: PluginBuild, places: string[], options: ResolveOptions): Promise<ResolveResult | undefined> {
    for (const place of places) {
      const inside = relative(tree.root, place);
      if (inside.startsWith('..') || isAbsolute(inside) || (await esbuild.resolve(place, options)).path) return undefined;
      const found = await esbuild.resolve(join(tree.installed, inside), options);
      if (!found.path) continue;
      const file = own({ ...tree, root: tree.installed }, found.path);
      if (file === undefined) return undefined;
      if (await tree.isIgnored!(file)) return found;
    }
    return undefined;
  }

  function standIn(path: string): OnResolveResult {
    return { path: path + HIDDEN, namespace: 'stand-in' };
  }

  /** Files that did not make it through an earlier build the way they are. */
  function special(importer: string, file = ''): OnResolveResult | undefined {
    const namespace = result.broken.has(file) ? 'broken' : result.loose.get(own(tree, importer) ?? '')?.has(file) ? 'loose' : undefined;
    return namespace && { path: file + HIDDEN, namespace };
  }

  /** The same directory in the tree that has the packages installed. If it is not there any more, the closest one around it has the same packages. */
  function mirrored(directory: string, isClosest = true): string {
    const inside = relative(tree.root, directory);
    if (inside.startsWith('..') || isAbsolute(inside)) return directory;
    let place = join(tree.installed, tree.moved?.get(inside) ?? inside);
    while (isClosest && place !== tree.installed && !existsSync(place)) place = dirname(place);
    return place;
  }

  /** Where the other version may have a Zod for a directory. What is imported from outside of the root needs the same one as the rest. */
  function lent(directory: string, { root }: Tree): string[] {
    let place = join(root, relative(tree.root, directory));
    while (!existsSync(place)) place = dirname(place);
    return [place, root];
  }

  async function zod(esbuild: PluginBuild, path: string, resolveDir: string): Promise<OnResolveResult | undefined> {
    const options = { kind: 'import-statement', pluginData: PASS } as const;
    const near = mirrored(resolveDir);
    const others = tree.lender ? lent(resolveDir, tree.lender).filter((place) => place !== near) : [];
    const places = tree.zod ? [tree.zod] : [near, ...others, HERE];
    for (const place of places) {
      // Without an installed Zod, a project that asks for version 3 gets the copy that version 4 carries.
      const three = place === HERE && path === 'zod' && workspace.wantsZod3(resolveDir);
      const found = await esbuild.resolve(three ? 'zod/v3' : path, { ...options, resolveDir: place });
      const name = found.path && version(found.path, three);
      if (!name) continue;
      // If the versions ask for different ones, that is a part of what is compared.
      const range = workspace.zodRange(resolveDir);
      if (others.includes(place) && range !== lending!.zodRange(place) && !allows(range, name)) continue;
      if (place !== HERE || !result.zod.has(name)) result.zod.set(name, { version: name, installed: place !== HERE });
      if (!libraries.has(found.path)) libraries.set(found.path, 'zod' + libraries.size);
      const library = libraries.get(found.path)!;
      result.versions[library] = version(found.path, false)!;
      return { path: library + '@' + name, namespace: 'zod' };
    }
    return undefined;
  }
}

function problemOf({ errors, message }: Error & { errors?: Message[] }): string {
  const { text, location } = errors?.[0] ?? {};
  return text ? text + (location ? ' in line ' + location.line : '') : message.split('\n')[0]!;
}

const ZOD = /^(?:zod|@zod\/mini)(?:\/|$)/;

const OUTSIDE = /^(?:node:)?(?:net|tls|https?|http2|dns|dgram|child_process|cluster|worker_threads|inspector|repl)(?:\/|$)|^node:sqlite$/;

/** What a file imports, as far as one can tell without understanding it. */
const IMPORT = /\b(?:from|import|require)\b\s*\(?\s*(['"])([^'"\n]+)\1/g;

/** An import of a path that is put together when it runs. */
const VAGUE = /\b(?:import|require)\s*\((?=\s*(?:`|(['"])[^'"\n]*\1\s*\+))/g;

/** Where a build puts its output. Below src, folders can have any name. */
const OUTPUT = /^(?:(?!src\/)[^/]+\/)*(?:dist|build|lib|out)\//;

type CompilerOptions = NonNullable<TsconfigRaw['compilerOptions']>;

const PASS = Symbol('Leave this one to esbuild');

/** Keeps esbuild from seeing an ending such as .mjs, which would tell it that module.exports is of no use there. */
const HIDDEN = '?';
const shown = (path: string) => (path.endsWith(HIDDEN) ? path.slice(0, -HIDDEN.length) : path);

/** Undefined if the installed one is damaged. */
function version(path: string, three: boolean): string | undefined {
  const root = path.slice(0, path.lastIndexOf(join('node_modules', 'zod')) + join('node_modules', 'zod').length);
  try {
    return three ? '3' : (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
  } catch {
    return undefined;
  }
}

/** The name of the package that an import asks for. Aliases such as @/lib/db and relative paths stay as they are. */
function packageOf(path: string): string {
  return /^(?:@[\w.-]+\/)?[\w-][\w.-]*(?=\/|$)/.exec(path)?.[0] ?? path;
}

/** The directory of the installed package that a file is part of, if it is part of one. */
function packageAt(path: string): string | undefined {
  return /^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/.exec(path)?.[0];
}

/** The name of that package. */
export function packageName(path: string): string | undefined {
  return packageAt(path)?.split(MODULES).at(-1)!.replace('\\', '/');
}

/** What to call a file that is none of the project's own. It is in a package, or somewhere else on this machine if there is a link to it. */
function foreignName({ installed }: Tree, path: string): string {
  // On Windows, a link may use the short name of a directory, as in RUNNER~1.
  return (MODULES.test(path) ? path.split(MODULES).at(-1)! : relative(installed, realpathSync.native(path))).replaceAll('\\', '/');
}

const MODULES = /[\\/]node_modules[\\/]/;

export function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/** Whether a relative path leads out of where it starts. On Windows, the way to another drive is an absolute path. */
function isOutside(way: string): boolean {
  return /^\.\.(?:[\\/]|$)/.test(way) || isAbsolute(way);
}

interface Manifest {
  name?: string;
  exports?: unknown;
  imports?: unknown;
  source?: string;
  module?: string;
  main?: string;
  types?: string;
  tsconfig?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
  resolutions?: Record<string, string>;
  pnpm?: { overrides?: Record<string, string> };
  catalog?: Record<string, string>;
  catalogs?: Record<string, Record<string, string>>;
  workspaces?: string[] | (Pick<Manifest, 'catalog' | 'catalogs'> & { packages?: string[] });
}

interface Package {
  directory: string;
  manifest: Manifest;
}

/** What a tsconfig.json says about imports. */
interface Config {
  extends?: string | string[];
  references?: { path: string }[];
  compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
}

/** What a tsconfig.json or a package.json says about the imports of a directory. */
interface Settings {
  /** The files that say so, relative to the root. */
  files: string[];
  /** All of it, to tell whether it is still the same. */
  whole: string;
  /** What it makes of a name. */
  leads: (name: string) => string;
}

/** What a configuration file and those that it extends say, and in which directory that is meant. */
interface Aliases {
  files: string[];
  baseUrl?: [directory: string, path: string];
  paths?: [directory: string, targets: Record<string, string[]>];
}

/** Where a configuration file looks for what is imported. See #aliases(). */
interface Route {
  files: string[];
  base?: string;
  whole: string;
  targets: (name: string) => string[][];
}

/** The one around a directory, and those that it refers to. */
interface Routes {
  main?: Route;
  others: Route[];
}

/** Finds the packages of a monorepo by name, and their sources instead of the build output they point to. */
class Workspace {
  readonly #packages = new Map<string, Package>();
  readonly #known = new Map<string, unknown>();
  readonly #listed = new Map<string, string[]>();
  readonly #routes = new Map<string, Routes>();
  readonly #tree: Tree;
  readonly #files: ReadonlySet<string>;
  readonly #root: string;
  #usual: string | undefined;

  constructor(tree: Tree) {
    this.#tree = tree;
    this.#files = new Set(tree.files);
    this.#root = tree.root;
    const others: Package[] = [];
    const isMember = members(this.#patterns());
    for (const file of tree.files) {
      if (!/(?:^|\/)package\.json$/.test(file)) continue;
      const manifest = this.#read(join(tree.root, file));
      if (!manifest?.name) continue;
      const found = { directory: dirname(join(tree.root, file)), manifest };
      if (!isMember(dirname(file))) others.push(found);
      else if (!this.#packages.has(manifest.name)) this.#packages.set(manifest.name, found);
    }
    // Examples and stubs can have the name of a package of the workspace, but they do not take its place.
    for (const one of others) if (!this.#packages.has(one.manifest.name!)) this.#packages.set(one.manifest.name!, one);
  }

  /** Where each package is, relative to the root. */
  places(): Map<string, string> {
    return new Map([...this.#packages].map(([name, { directory }]) => [name, relative(this.#root, directory).split(sep).join('/')]));
  }

  /** Which directories belong to the workspace, as npm, Yarn, Bun and pnpm write it. */
  #patterns(): string[] {
    const { workspaces } = this.#read(join(this.#root, 'package.json')) ?? {};
    const named = Array.isArray(workspaces) ? workspaces : workspaces?.packages ?? [];
    const listed = this.#section('pnpm-workspace.yaml', 'packages')?.matchAll(/^[ \t]*-\s*["']?([^"'\s#]+)/gm) ?? [];
    return [...named, ...Array.from(listed, ([, pattern]) => pattern!)];
  }

  /** Finds the source file for a package of the workspace, or for what the package around the importer calls by a name such as #db. */
  resolve(path: string, importer: string): string | undefined {
    const name = packageOf(path);
    const found = path.startsWith('#') ? this.#around(importer) : this.#packages.get(name);
    if (!found) return undefined;
    const { directory, manifest } = found;
    const sub = path.slice(name.length + 1);
    const targets = path.startsWith('#') ? [...exported(manifest.imports, path)].filter((target) => target.startsWith('.'))
      : sub ? [...exported(manifest.exports, './' + sub), sub]
      : [...exported(manifest.exports, '.'), ...[manifest.source, manifest.module, manifest.main, manifest.types].filter((one) => one !== undefined), 'src/index', 'index'];
    let output: string | undefined;
    for (const target of targets) {
      // What is built from src/index.ts may be dist/index.js, dist/esm/index.js or dist/src/index.js. But src/lib and
      // src/types can also be folders of their own.
      const built = target.replace(/^(?:\.\/)?(?:dist|build|lib|out)\//, '');
      for (const candidate of [target, 'src/' + target, 'src/' + built, 'src/' + built.replace(/^(?:esm|cjs|types)\//, ''), built]) {
        const file = this.#source(join(directory, candidate));
        // One that is not under version control has been built, some time ago, from one that is.
        if (file && this.#files.has(own(this.#tree, file) ?? '')) return file;
        output ??= file;
      }
    }
    return output;
  }

  /** The file that a path stands for. One that is not under version control may be an old build of one that is. */
  #source(path: string): string | undefined {
    const found = sourceFiles(path);
    return found.find((file) => this.#files.has(own(this.#tree, file) ?? '')) ?? found[0];
  }

  #around(directory: string): Package | undefined {
    for (let here = directory; here.startsWith(this.#root); here = dirname(here)) {
      const manifest = this.#read(join(here, 'package.json'));
      if (manifest) return { directory: here, manifest };
    }
    return undefined;
  }

  /** Finds a file by an alias. This is only about those that are in a second configuration file, as Vite has it. esbuild knows the others. */
  alias(path: string, directory: string): string | undefined {
    for (let here = directory; here.startsWith(this.#root); here = dirname(here)) {
      const config = this.#read<Config>(join(here, 'tsconfig.json'));
      if (!config) continue;
      for (const { path: other } of config.references ?? []) {
        const { targets } = this.#aliases(join(here, other, other.endsWith('.json') ? '' : 'tsconfig.json'));
        const file = targets(path).flat().map((one) => this.#source(one)).find((one) => one);
        if (file) return file;
      }
      return undefined;
    }
    return undefined;
  }

  /** Where the tsconfig.json around a directory looks for a name, in this order, and where those that it refers to do. See alias(). */
  aliased(name: string, directory: string): [string[], string[]] {
    const { main, others } = this.#routesFor(directory);
    const places = main ? [...(main.targets(name)[0] ?? []), ...(main.base ? [join(main.base, name)] : [])] : [];
    // esbuild takes no declarations for code either.
    const isPossible = (path: string) => !DECLARATION.test(path) && this.#has(path);
    return [places.filter(isPossible), others.flatMap(({ targets }) => targets(name).flat()).filter(isPossible)];
  }

  /** Whether a configuration file leads to a file by a name, also if that is of a kind that is not read. */
  isPresent(name: string, directory: string): boolean {
    const { main, others } = this.#routesFor(directory);
    const places = [main ?? [], others].flat().flatMap(({ base, targets }) => [...targets(name).flat(), ...(base ? [join(base, name)] : [])]);
    return places.some((path) => !DECLARATION.test(path) && (isFile(this.#present(path)) || this.#tree.unread?.has(this.#name(path))));
  }

  #routesFor(directory: string): Routes {
    if (!this.#routes.has(directory)) this.#routes.set(directory, this.#routesOf(directory));
    return this.#routes.get(directory)!;
  }

  /** The tsconfig.json around a directory, and those that it refers to. */
  #routesOf(directory: string): Routes {
    for (let here = directory; here.startsWith(this.#root); here = dirname(here)) {
      const file = ['tsconfig.json', 'jsconfig.json'].map((name) => join(here, name)).find((path) => this.#read(path));
      if (!file) continue;
      const others = [this.#read<Config>(file)?.references ?? []].flat().filter((one) => typeof one?.path === 'string');
      return { main: this.#aliases(file), others: others.map(({ path }) => this.#aliases(join(here, path, path.endsWith('.json') ? '' : 'tsconfig.json'))) };
    }
    return { others: [] };
  }

  /** Where a configuration file looks for a name: in the directory for all of them, and in those of each pattern that fits, the best one first. */
  #aliases(file: string): Route {
    const { files, baseUrl, paths } = this.#config(file);
    // What this stands for is the directory of the file that extends the others.
    const at = (directory: string, path: string) => this.#here(resolve(directory, path.replace(/^\$\{configDir\}/, () => dirname(file))));
    const base = baseUrl && at(...baseUrl);
    const all = Object.entries(paths?.[1] ?? {}).map(([pattern, targets]) => [pattern, [targets].flat().filter((one) => typeof one === 'string').map((one) => at(base ?? paths![0], one))] as const);
    const rank = (pattern: string) => (pattern.includes('*') ? pattern.indexOf('*') : Infinity);
    all.sort(([a], [b]) => (rank(a) === rank(b) ? b.length - a.length : rank(b) - rank(a)));
    const targets = (name: string) => all.flatMap(([pattern, some]) => {
      const fill = matching(pattern, name);
      return fill ? [some.map(fill)] : [];
    });
    return { files, base, whole: JSON.stringify([base && this.#name(base), all.map(([pattern, some]) => [pattern, some.map((one) => this.#name(one))])]), targets };
  }

  /** What the package.json and the tsconfig.json around a directory say about imports. */
  settings(directory: string): [Settings, Settings] {
    const place = join(this.#root, directory);
    const around = this.#around(place);
    const imports = Object.entries(around?.manifest.imports ?? {}).map(([pattern, target]) => [pattern, JSON.stringify([this.#name(around!.directory), target])] as const);
    const manifest: Settings = { files: around ? [this.#name(join(around.directory, 'package.json'))] : [], whole: JSON.stringify(imports), leads: (name) => imports.filter(([pattern]) => matching(pattern, name)).sort().join() };

    const { main, others } = this.#routesOf(place);
    if (!main) return [manifest, { files: [], whole: '', leads: () => '' }];
    const leads = (name: string) => [...(main.targets(name)[0] ?? []), ...(main.base ? [join(main.base, name)] : []), '', ...others.flatMap(({ targets }) => targets(name).flat())].filter((path) => !path || this.#has(path)).map((path) => path && this.#name(path)).join('\n');
    return [manifest, { files: [main, ...others].flatMap(({ files }) => files), whole: JSON.stringify([main, ...others].map(({ whole }) => whole)), leads }];
  }

  /** What a configuration file says, together with those that it extends. The last one counts. */
  #config(file: string, extending: string[] = []): Aliases {
    const [directory, config] = [dirname(file), this.#read<Config>(this.#present(file))];
    const all: Aliases = { files: [this.#name(file)] };
    for (const one of [config?.extends ?? []].flat()) {
      if (typeof one !== 'string') continue;
      const paths = one.startsWith('.') ? [one, one + '.json', one + '/tsconfig.json'].map((path) => [join(directory, path)]) : this.#packaged(one, directory);
      const [found, ...pointing] = paths.find(([path]) => isFile(this.#present(path!))) ?? [];
      const other = found && !one.startsWith('.') ? this.#unlinked(found) : found;
      if (!other || other === file || extending.includes(other)) continue;
      const { files, ...rest } = this.#config(other, [...extending, file]);
      all.files.push(...files, ...pointing.map((path) => this.#name(path)));
      Object.assign(all, rest);
    }
    const { baseUrl, paths } = config?.compilerOptions ?? {};
    if (typeof baseUrl === 'string') all.baseUrl = [directory, baseUrl];
    if (paths) all.paths = [directory, paths];
    return all;
  }

  /**
   * The configuration files that a path such as @acme/tsconfig/base.json can mean, in the order in which esbuild looks for
   * them. If only the package.json leads to one, the path of that comes with it.
   */
  #packaged(path: string, directory: string): string[][] {
    const name = packageOf(path);
    const inside = path.slice(name.length + 1);
    const places: string[] = [];
    // What is around the project is not the same for both versions. What is around a package from somewhere else is.
    const isEnd = (here: string) => (directory.startsWith(this.#root) ? !here.startsWith(this.#root) : here === dirname(here));
    for (let here = directory; !isEnd(here); here = dirname(here)) places.push(this.#unlinked(join(here, 'node_modules', name)));
    // Without an installation it can still be a package of the workspace.
    const own = this.#packages.get(name);
    if (own) places.push(own.directory);
    return places.flatMap((place) => {
      const file = join(place, 'package.json');
      const manifest = this.#read(this.#present(file));
      const usual = (inside ? [inside + '/tsconfig.json', inside, inside + '.json'] : ['tsconfig.json']).map((one) => join(place, one));
      const named = [...exported(manifest?.exports, inside ? './' + inside : '.'), ...(!inside && typeof manifest?.tsconfig === 'string' ? [manifest.tsconfig] : [])].map((one) => join(place, one));
      return [...named.map((one) => (usual.includes(one) ? [one] : [one, file])), ...usual.map((one) => [one])];
    });
  }

  /** Where a package, or a file in one, really is. An installed package gets the same place in both versions, although only the working tree has it. */
  #unlinked(path: string): string {
    const found = [path, this.#present(path)].find((one) => existsSync(one));
    if (!found) return path;
    return this.#here(realpathSync.native(found));
  }

  /** The place that something in the working tree has in this version. What is in neither of the two stays where it is. */
  #here(path: string): string {
    if (path.startsWith(this.#root + sep)) return path;
    const ways = [this.#root, this.#tree.installed].map((root) => relative(realpathSync.native(root), path));
    const way = ways.find((one) => !isOutside(one));
    return way === undefined ? path : join(this.#root, way);
  }

  /** Where to read a file. One that a tool has generated is often not under version control, and only there in the working tree. */
  #present(path: string): string {
    return isFile(path) ? path : join(this.#tree.installed, relative(this.#root, path));
  }

  /** Whether there is something that an import could mean by a path. */
  #has(path: string): boolean {
    const name = basename(path).replace(/\.[cm]?jsx?$/, '');
    return [path, join(this.#tree.installed, relative(this.#root, path))].map(dirname).some((directory) => {
      if (!this.#listed.has(directory)) this.#listed.set(directory, existsSync(directory) && statSync(directory).isDirectory() ? readdirSync(directory) : []);
      return this.#listed.get(directory)!.some((one) => one === name || one.startsWith(name + '.'));
    });
  }

  /** The same in both versions, also for what is outside of the project. */
  #name(path: string): string {
    const way = relative(this.#root, path);
    return (isOutside(way) ? path : way).split(sep).join('/');
  }

  /** Whether an installation would give the code in a directory version 3 of Zod. */
  wantsZod3(directory: string): boolean {
    return isZod3(this.zodRange(directory));
  }

  /** The versions of Zod that the code in a directory asks for, or "any". */
  zodRange(directory: string): string {
    return this.#zodRange(directory) || (this.#usual ??= this.#usualRange());
  }

  /** A package that uses Zod without asking for it gets what others have asked for. This is what most of them want. */
  #usualRange(): string {
    const ranges = [...this.#packages.values()].map(({ directory }) => this.#zodRange(directory)).filter((range) => range);
    const [three, four] = [ranges.filter(isZod3), ranges.filter((range) => !isZod3(range))];
    return (three.length > four.length ? three : four)[0] ?? 'any';
  }

  /** The range of versions that each package.json asks for, by its directory. */
  zodRanges(): Map<string, string> {
    const directories = new Set([this.#root, ...[...this.#packages.values()].map(({ directory }) => directory)]);
    return new Map([...directories].map((directory) => [relative(this.#root, directory), this.#zodRange(directory)]));
  }

  #zodRange(directory: string): string {
    const root = this.#read(join(this.#root, 'package.json'));
    const forced = root?.pnpm?.overrides?.zod ?? root?.overrides?.zod ?? root?.resolutions?.zod ?? this.#shared('overrides');
    // npm writes $zod for the version that the root itself asks for.
    if (typeof forced === 'string' && /\d/.test(forced)) return forced;
    for (let here = directory; here.startsWith(this.#root); here = dirname(here)) {
      const manifest = this.#read(join(here, 'package.json'));
      const range = manifest?.dependencies?.zod ?? manifest?.devDependencies?.zod ?? manifest?.peerDependencies?.zod;
      if (range?.startsWith('catalog:')) return this.#catalogued(range.slice('catalog:'.length).trim()) ?? '';
      if (range) return range;
    }
    return '';
  }

  /** The version in a list that a workspace has for all of its packages. There can be several of these, with names. */
  #catalogued(name: string): string | undefined {
    const root = this.#read(join(this.#root, 'package.json'));
    // Bun has them in package.json.
    for (const one of [Array.isArray(root?.workspaces) ? undefined : root?.workspaces, root]) {
      const range = !name || name === 'default' ? one?.catalog?.zod ?? one?.catalogs?.default?.zod : one?.catalogs?.[name]?.zod;
      if (range) return range;
    }
    return (!name || name === 'default' ? this.#shared('catalog') : undefined) ?? this.#shared('catalogs', name || 'default');
  }

  /** What the settings of the whole workspace say about Zod under a heading, and under another one below it. */
  #shared(heading: string, below?: string): string | undefined {
    for (const file of ['pnpm-workspace.yaml', '.yarnrc.yml']) {
      let text = this.#section(file, heading) ?? '';
      if (below) text = text.split(/^(?=[ \t]+["']?[\w.-]+["']?:[ \t]*(?:#.*)?$)/m).find((part) => /^\s+["']?([\w.-]+)/.exec(part)?.[1] === below) ?? '';
      const range = /^\s*["']?zod["']?\s*:\s*["']?([^"'\n]*\d[^"'\n]*)/m.exec(text)?.[1];
      if (range) return range;
    }
    return undefined;
  }

  /** The lines under a heading in a YAML file. */
  #section(file: string, heading: string): string | undefined {
    const path = join(this.#root, file);
    return isFile(path) ? new RegExp('^' + heading + ':.*(?:\\n(?:[ \\t#-].*)?)*', 'm').exec(readFileSync(path, 'utf8'))?.[0] : undefined;
  }

  #read<T = Manifest>(path: string): T | undefined {
    if (!this.#known.has(path)) {
      let content: unknown;
      try {
        content = parse(readFileSync(path, 'utf8'));
      } catch {
        // It is not there, or it is not JSON.
      }
      this.#known.set(path, content);
    }
    return this.#known.get(path) as T | undefined;
  }
}

/** The packages of a project itself by name, and where they are. */
export function packagesOf(tree: Tree): Map<string, string> {
  return new Workspace(tree).places();
}

/** Reads JSON, which can have comments and commas where TypeScript allows them. */
export function parse(json: string): unknown {
  // Some editors put a byte order mark at the start, which trim() removes.
  const text = json.trim().replace(/("(?:[^"\\]|\\.)*")|\/\/.*|\/\*[^]*?\*\//g, '$1');
  return JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, '$1'));
}

/** The versions of Zod that each package of a project asks for, or an empty string. */
export function zodRanges(tree: Tree): Map<string, string> {
  return new Workspace(tree).zodRanges();
}

/** Tells which versions of Zod the package around a file asks for. */
export function zodRangeFor(tree: Tree): (file: string) => string {
  const workspace = new Workspace(tree);
  return (file) => workspace.zodRange(dirname(join(tree.root, file)));
}

/** The versions of Zod that a file runs on: those that it imports itself, or else, or with "all", also those of what it imports. */
export function zodFor({ links }: Bundle, file: string, all = false): string[] {
  const versions = (some: Iterable<string>) => [...new Set([...some].flatMap((one) => /^zod:zod\d+@(.*)$/.exec(one)?.[1] ?? []))].sort();
  const own = versions(links.get(file) ?? []);
  if (own.length && !all) return own;
  const found = new Set([file]);
  for (const one of found) for (const next of links.get(one) ?? []) found.add(next);
  return versions(found);
}

/**
 * Tells which tsconfig.json or package.json gives a file something else than before for the names that it imports, although
 * the file is the same. What else these files say does not matter.
 */
export function rerouted(older: Tree, newer: Tree): (file: string, names: Iterable<string>) => string[] {
  const [before, after] = [new Workspace(older), new Workspace(newer)];
  const known = new Map<string, [Settings, Settings][]>();
  return (file, names) => {
    const directory = dirname(file);
    if (!known.has(directory)) {
      const now = after.settings(directory);
      known.set(directory, before.settings(directory).map((old, index): [Settings, Settings] => [old, now[index]!]).filter(([old, now]) => old.whole !== now.whole));
    }
    // Nobody is asked about these. See find().
    const some = [...names].filter((name) => !name.startsWith('.') && !ZOD.test(name) && !isBuiltin(name));
    return known.get(directory)!.flatMap(([old, now]) => (some.some((name) => old.leads(name) !== now.leads(name)) ? [...new Set([...now.files, ...old.files])] : []));
  };
}

function isZod3(range: string): boolean {
  return range.split('||').every((one) => /^\D*3/.test(one));
}

/** Whether a range has room for the major version of an installed Zod. */
function allows(range: string, version: string): boolean {
  const major = parseInt(version);
  return range.split('||').some((one) => {
    const [, sign, first] = /^\s*(>=?)?\D*(\d+)/.exec(one) ?? [];
    return !first || (sign ? major >= +first : major === +first);
  });
}

/** Tells by patterns such as packages/* whether a directory belongs to a workspace. The last one that fits decides. */
export function members(patterns: string[]): (directory: string) => boolean {
  const rules = patterns.map((pattern) => {
    const text = pattern.replace(/^!?(?:\.\/)?|\/$/g, '').replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*+/g, (stars) => (stars === '*' ? '[^/]*' : '.*'));
    return { member: !pattern.startsWith('!'), test: new RegExp('^' + text + '$') };
  });
  return (directory) => rules.findLast(({ test }) => test.test(directory))?.member ?? false;
}

/** Every file that a package.json "exports" could mean by a path, sources first. */
export function* exported(exports: unknown, path: string): Generator<string> {
  if (typeof exports === 'string') {
    if (path === '.') yield exports;
  } else if (exports && typeof exports === 'object') {
    const entries = Object.entries(exports);
    if (!entries.some(([key]) => /^[.#]/.test(key))) {
      if (path === '.') yield* targets(exports);
      return;
    }
    for (const [key, value] of entries) {
      const fill = matching(key, path);
      if (fill) for (const target of targets(value)) yield fill(target);
    }
  }
}

/** If a path fits a pattern such as @/*, this returns what puts the rest of it into the target. */
function matching(pattern: string, path: string): ((target: string) => string) | undefined {
  const [before, after] = pattern.split('*');
  if (after === undefined) return path === pattern ? (target) => target : undefined;
  if (!path.startsWith(before!) || !path.endsWith(after) || path.length < before!.length + after.length) return undefined;
  return (target) => target.replaceAll('*', () => path.slice(before!.length, path.length - after.length));
}

function* targets(value: unknown): Generator<string> {
  if (typeof value === 'string') yield value;
  else if (Array.isArray(value)) for (const one of value) yield* targets(one);
  else if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    const rank = ([key]: [string, unknown]) => (/source|development/.test(key) ? 0 : key === 'types' ? 2 : /^(?:browser|react-native|react-server|worker|workerd|edge-light|deno|electron)$/.test(key) ? 3 : 1);
    for (const [, one] of entries.sort((a, b) => rank(a) - rank(b))) yield* targets(one);
  }
}

/** The files that there are for a path, the best one first. */
function sourceFiles(path: string): string[] {
  const bare = path.replace(/(?:\.d)?\.[cm]?[jt]sx?$/, '');
  const candidates = [path, ...['.ts', '.tsx', '.mts', '.cts', '/index.ts', '/index.tsx', '.js', '.mjs', '/index.js'].map((end) => bare + end)];
  return candidates.filter((file) => SOURCE.test(file) && !/\.d\.[cm]?ts$/.test(file) && isFile(file));
}

/** The file under version control that one which is not was built from. Without the built one, esbuild would find the same. */
function writtenAs(files: ReadonlySet<string>, file: string): string | undefined {
  const [, start, kind] = /^(.*\.)([cm]?)jsx?$/.exec(file) ?? [];
  if (start === undefined || files.has(file)) return undefined;
  return (kind ? [kind + 'ts'] : ['ts', 'tsx']).map((end) => start + end).find((one) => files.has(one));
}
