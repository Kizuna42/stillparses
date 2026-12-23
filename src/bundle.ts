import { build, transform, type BuildOptions, type Message, type OnResolveArgs, type OnResolveResult, type Plugin, type PluginBuild } from 'esbuild';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { forgiving } from './forgiving.ts';
import { instrument, loaderFor } from './instrument.ts';

/** One version of a project. */
export interface Tree {
  root: string;
  /** Its own files, relative to the root. */
  files: string[];
  /** The directory whose node_modules to use. Both versions share the installed packages of the working tree. */
  installed: string;
  /** A directory with a node_modules/zod to use instead of the installed one. */
  zod?: string;
}

export interface Bundle {
  /** The compiled project, with a function for each entry that loads it. */
  main: string;
  entries: Set<string>;
  /** Compiled copies of Zod, by the name under which the project looks for them. */
  libraries: Record<string, string>;
  /** Own files that each own file imports. */
  imports: Map<string, Set<string>>;
  /** Files that could not be compiled, and why. */
  broken: Map<string, string>;
  /** Files that import a name from another file that does not have it. */
  loose: Map<string, Set<string>>;
  /** Files with the older kind of decorators, although no tsconfig.json that can be read says so. */
  decorated: Set<string>;
  /** The versions of Zod that were used. */
  zod: Map<string, Zod>;
  /** Packages that were replaced by a stand-in although they are installed. */
  available: Set<string>;
}

export interface Zod {
  version: string;
  /** If not, it is the copy that comes with stillparses. */
  installed: boolean;
}

/** Packages whose job is to make Zod schemas. They are always loaded for real if they are installed. */
const BUILDERS = /^(?:drizzle-zod|drizzle-orm|zod-[\w-]+|@asteasolutions\/zod-to-openapi|nestjs-zod|@typeschema\/zod)(?:\/|$)/;

const SOURCE = /\.[cm]?[jt]sx?$/;
const HERE = dirname(fileURLToPath(import.meta.url));

const OPTIONS = {
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  jsx: 'automatic',
  loader: { '.js': 'jsx', '.mjs': 'jsx', '.cjs': 'jsx', '.node': 'empty', '.wasm': 'empty', '.css': 'empty', '.scss': 'empty', '.svg': 'empty', '.png': 'empty' },
  // Comments go as well. Without them the code is all ASCII, and takes half the memory.
  minifyWhitespace: true,
  metafile: true,
  logLevel: 'silent',
  outExtension: { '.js': '.mjs' },
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  define: { 'import.meta.env': '{}', __dirname: '"/"', __filename: '"/index.js"' },
} as const satisfies BuildOptions;

/**
 * Compiles modules of one version into a directory. Its own files, Zod, and the packages in "real" are included. Every
 * other package is replaced by a stand-in, so nothing has to be installed and no database client or server starts.
 *
 * The entries hand over their schemas when they are loaded, or all files do if "everywhere" is set.
 */
export async function bundle(tree: Tree, entries: string[], outdir: string, real: ReadonlySet<string>, everywhere = false): Promise<Bundle> {
  const result: Bundle = { entries: new Set(entries), main: join(outdir, 'main.mjs'), libraries: {}, imports: new Map(), broken: new Map(), loose: new Map(), decorated: new Set(), zod: new Map(), available: new Set() };
  // One mistake would fail the whole build, so the build is repeated without the file or the import that has it.
  for (;;) {
    const before = result.broken.size;
    const errors = await attempt(tree, outdir, real, everywhere, result);
    const loose = new Map(result.loose);
    const news = errors.map((error) => isNews(tree, result, loose, error));
    if (result.broken.size > before || news.includes(true)) continue;
    if (!errors.length) return result;
    throw new Error('esbuild could not compile the project: ' + errors[0]!.text);
  }
}

/** Notes what is wrong for the next build, unless that is known. "before" is what this build has been told about loose imports. */
function isNews(tree: Tree, { broken, loose, decorated }: Bundle, before: Bundle['loose'], { location, text }: Message): boolean {
  const wrapped = /^loose:(.*)\?$/.exec(location?.file ?? '')?.[1];
  if (wrapped !== undefined) {
    for (const [file, others] of loose) if (others.has(wrapped)) broken.set(file, text);
    return false;
  }
  const file = location ? own(tree, resolve(tree.root, location.file)) : undefined;
  if (file === undefined || broken.has(file)) return false;
  // The setting is often in a package of the workspace, and it takes an installation to find that by its name.
  if (/experimental decorators/.test(text) && !decorated.has(file)) {
    decorated.add(file);
    return true;
  }
  const from = /^No matching export in "(.+?)"/.exec(text)?.[1];
  const other = from && own(tree, resolve(tree.root, from));
  if (!other || !isFile(join(tree.root, other)) || before.get(file)?.has(other)) broken.set(file, text);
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
    // Of the packages, and of what this file adds, nothing is expected to fail.
    const isOwn = (path: string) => !/^[\w-]{2,}:|^<|node_modules\//.test(path) && !result.broken.has(path);
    await writeFile(result.main, forgiving(outputFiles[0]!.text, isOwn));
    // Zod is compiled on its own, so that it can be prepared before anything uses it.
    if (libraries.size) {
      const entryPoints = Object.fromEntries([...libraries].map(([path, name]) => [name, path]));
      const { outputFiles } = await build({ ...OPTIONS, write: false, absWorkingDir: tree.root, entryPoints, outdir, splitting: true });
      await Promise.all(outputFiles.map(({ path, contents }) => writeFile(path, contents)));
    }
    result.libraries = Object.fromEntries([...libraries.values()].map((name) => [name, join(outdir, name + '.mjs')]));
    const nameOf = (path: string) => own(tree, resolve(tree.root, path.replace(/^(?:broken|loose):(.*)\?$/, '$1')));
    for (const [path, input] of Object.entries(metafile.inputs)) {
      const file = nameOf(path);
      if (file === undefined) continue;
      const known = result.imports.get(file) ?? new Set();
      for (const one of input.imports.map(({ path }) => nameOf(path))) if (one !== undefined && one !== file) known.add(one);
      result.imports.set(file, known);
    }
    return [];
  } catch (error) {
    const errors = (error as { errors?: Message[] }).errors;
    if (!errors?.length) throw error;
    return errors;
  }
}

/** The path of a file relative to the project, or undefined if it belongs to a package or to nobody. */
function own(tree: Tree, path: string): string | undefined {
  const file = relative(tree.root, path);
  // On Windows, the way to another drive is an absolute path.
  return file.startsWith('..') || isAbsolute(file) || file.includes('node_modules' + sep) || resolve(tree.root, file) !== path ? undefined : file.split(sep).join('/');
}

function modules(tree: Tree, real: ReadonlySet<string>, everywhere: boolean, result: Bundle, libraries: Map<string, string>): Plugin {
  const workspace = new Workspace(tree);
  const files = new Set(tree.files);
  const known = new Map<string, Promise<OnResolveResult | undefined>>();

  return {
    name: 'stillparses',
    setup(esbuild) {
      esbuild.onResolve({ filter: /.*/ }, (request) => {
        if (request.pluginData === PASS || request.namespace === 'zod') return undefined;
        // Files next to each other tend to import the same things.
        const importer = own(tree, request.importer) ?? '';
        const key = [request.path, request.resolveDir, request.kind, result.loose.has(importer) ? importer : ''].join('\0');
        if (!known.has(key)) known.set(key, find(esbuild, request));
        return known.get(key);
      });

      esbuild.onLoad({ filter: SOURCE }, async ({ path }) => {
        const file = own(tree, path);
        if (file === undefined) return undefined;
        const [isEntry, isDecorated] = [everywhere || result.entries.has(file), result.decorated.has(file)];
        if ((isEntry || isDecorated) && !result.broken.has(file)) {
          try {
            const source = await readFile(path, 'utf8');
            const contents = isEntry ? await instrument(source, path, file) : source;
            if (isDecorated) return { contents: (await transform(contents, { loader: loaderFor(path), jsx: 'automatic', logLevel: 'silent', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } })).code, loader: 'js' };
            return { contents, loader: /\.[cm]?js$/.test(path) ? 'jsx' : 'default' };
          } catch (error) {
            result.broken.set(file, problemOf(error as Error & { errors?: Message[] }));
          }
        }
        // Whether it is broken is only known now, so this round of the build is lost.
        return result.broken.has(file) ? { contents: '', loader: 'js' } : undefined;
      });

      // These are looked up while the program runs. A static import would fail for the whole project if a name is missing.
      const lookup = (namespace: string, code: (path: string) => string) =>
        esbuild.onLoad({ filter: /.*/, namespace }, ({ path }) => ({ contents: 'module.exports = ' + code(JSON.stringify(path.replace(HIDDEN, ''))) + ';', loader: 'js', resolveDir: tree.root }));
      lookup('stand-in', (path) => 'globalThis.__standIn(' + path + ')');
      lookup('loose', (path) => 'require(' + JSON.stringify(join(tree.root, JSON.parse(path) as string)) + ')');
      lookup('zod', (path) => 'globalThis.__zod[' + path + ']');
      lookup('builtin', (path) => 'process.getBuiltinModule(' + path + ')');

      // Of a broken file it still matters what it imports, because that tells whether a change concerns it.
      esbuild.onLoad({ filter: /.*/, namespace: 'broken' }, async ({ path }) => {
        const file = path.replace(HIDDEN, '');
        const source = await readFile(join(tree.root, file), 'utf8');
        const imports = [...source.matchAll(IMPORT)].map(([, , from]) => '() => require(' + JSON.stringify(from) + ');\n');
        return { contents: 'module.exports = globalThis.__broken(' + JSON.stringify(file) + ', ' + JSON.stringify(result.broken.get(file)) + ');\n' + imports.join(''), loader: 'js', resolveDir: dirname(join(tree.root, file)) };
      });

      // This package is Zod itself with a method added. What else it has comes from the stand-in.
      lookup('hono', (path) => "Object.setPrototypeOf({ ...require('zod') }, globalThis.__standIn(" + path + '))');
    },
  };

  async function find(esbuild: PluginBuild, { path, importer, resolveDir, kind }: OnResolveArgs): Promise<OnResolveResult | undefined> {
    const packaged = importer.includes(sep + 'node_modules' + sep);
    if (packaged && path.startsWith('.')) return undefined;
    if (/^(?:data|https?):/.test(path)) return standIn(path);
    // The network is out of bounds, and so is everything else that reaches out of the process.
    if (isBuiltin(path)) return OUTSIDE.test(path) ? standIn(path) : { path, namespace: 'builtin' };
    if (/^(?:zod|@zod\/mini)(?:\/|$)/.test(path)) return zod(esbuild, path, resolveDir);
    if (/^(?:server-only|client-only)$/.test(path)) return standIn(path);
    if (path === '@hono/zod-openapi') return { path, namespace: 'hono' };

    const imported = { resolveDir, kind, pluginData: PASS };
    const found = await esbuild.resolve(path, imported);
    // A package that is loaded for real brings its own dependencies along. So does a package that is the project itself.
    if (packaged) return found.errors.length ? standIn(path) : found;
    const source = (file: string) => SOURCE.test(file) || file.endsWith('.json');
    const inside = /^\.\.?(?:\/|$)/.test(path) ? undefined : workspace.alias(path, resolveDir) ?? workspace.resolve(path, resolveDir);
    // To what esbuild finds itself, it applies the tsconfig.json, for example the kind of decorators in use. But in a
    // workspace that has been built it finds the output of the build, which may be old, and which only one version has.
    const file = found.errors.length || found.external ? undefined : own(tree, found.path);
    if (file && !(inside && (OUTPUT.test(file) || !files.has(file)))) return special(importer, file) ?? (source(file) ? undefined : standIn(path));
    if (inside) return special(importer, own(tree, inside)) ?? { path: inside };
    const installed = await esbuild.resolve(path, { ...imported, resolveDir: mirrored(resolveDir) });
    const name = packageOf(path);
    if (installed.errors.length || installed.external) return standIn(name);
    // Generated code is often not under version control, and only there in the working tree. Both versions use that.
    if (own({ ...tree, root: tree.installed }, installed.path)) return source(installed.path) ? installed : standIn(path);
    if (real.has(name) || BUILDERS.test(path)) return installed;
    result.available.add(name);
    return standIn(name);
  }

  function standIn(path: string): OnResolveResult {
    return { path: path + HIDDEN, namespace: 'stand-in' };
  }

  /** Files that did not make it through an earlier build the way they are. */
  function special(importer: string, file = ''): OnResolveResult | undefined {
    const namespace = result.broken.has(file) ? 'broken' : result.loose.get(own(tree, importer) ?? '')?.has(file) ? 'loose' : undefined;
    return namespace && { path: file + HIDDEN, namespace };
  }

  /** The same directory in the tree that has the packages installed. */
  function mirrored(directory: string): string {
    const inside = relative(tree.root, directory);
    return inside.startsWith('..') || isAbsolute(inside) ? directory : join(tree.installed, inside);
  }

  async function zod(esbuild: PluginBuild, path: string, resolveDir: string): Promise<OnResolveResult> {
    const options = { kind: 'import-statement', pluginData: PASS } as const;
    const places = tree.zod ? [tree.zod] : [mirrored(resolveDir), HERE];
    for (const place of places) {
      // Without an installed Zod, a project that asks for version 3 gets the copy that version 4 carries.
      const three = place === HERE && path === 'zod' && workspace.wantsZod3(resolveDir);
      const found = await esbuild.resolve(three ? 'zod/v3' : path, { ...options, resolveDir: place });
      if (found.errors.length) continue;
      const name = version(found.path, three);
      if (place !== HERE || !result.zod.has(name)) result.zod.set(name, { version: name, installed: place !== HERE });
      if (!libraries.has(found.path)) libraries.set(found.path, 'zod' + libraries.size);
      return { path: libraries.get(found.path)!, namespace: 'zod' };
    }
    throw new Error('Zod has no module called ' + path);
  }
}

function problemOf({ errors, message }: Error & { errors?: Message[] }): string {
  const { text, location } = errors?.[0] ?? {};
  return text ? text + (location ? ' in line ' + location.line : '') : message.split('\n')[0]!;
}

const OUTSIDE = /^(?:node:)?(?:net|tls|https?|http2|dns|dgram|child_process|cluster|worker_threads|inspector|repl)(?:\/|$)/;

/** What a file imports, as far as one can tell without understanding it. */
const IMPORT = /\b(?:from|import|require)\b\s*\(?\s*(['"])([^'"\n]+)\1/g;

/** Where a build puts its output. */
const OUTPUT = /(?:^|\/)(?:dist|build|lib|out)\//;

const PASS = Symbol('Leave this one to esbuild');

/** Keeps esbuild from seeing an ending such as .mjs, which would tell it that module.exports is of no use there. */
const HIDDEN = '?';

function version(path: string, three: boolean): string {
  const root = path.slice(0, path.lastIndexOf(join('node_modules', 'zod')) + join('node_modules', 'zod').length);
  return three ? '3' : (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
}

/** The name of the package that an import asks for. Aliases such as @/lib/db and relative paths stay as they are. */
function packageOf(path: string): string {
  return /^(?:@[\w.-]+\/)?[\w-][\w.-]*(?=\/|$)/.exec(path)?.[0] ?? path;
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

interface Manifest {
  name?: string;
  exports?: unknown;
  imports?: unknown;
  source?: string;
  module?: string;
  main?: string;
  types?: string;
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

/** Finds the packages of a monorepo by name, and their sources instead of the build output they point to. */
class Workspace {
  readonly #packages = new Map<string, Package>();
  readonly #known = new Map<string, unknown>();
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
      : sub ? [...exported(manifest.exports, './' + sub), sub, 'src/' + sub]
      : [...exported(manifest.exports, '.'), ...[manifest.source, manifest.module, manifest.main, manifest.types].filter((one) => one !== undefined), 'src/index', 'index'];
    let output: string | undefined;
    for (const target of targets) {
      // What is built from src/index.ts may be dist/index.js, dist/esm/index.js or dist/src/index.js.
      const built = target.replace(/^(?:\.\/)?(?:dist|build|lib|out)\//, '');
      for (const candidate of [target, 'src/' + built.replace(/^(?:esm|cjs|types)\//, ''), built]) {
        const file = sourceFile(join(directory, candidate));
        // One that is not under version control has been built, some time ago, from one that is.
        if (file && this.#files.has(own(this.#tree, file) ?? '')) return file;
        output ??= file;
      }
    }
    return output;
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
        const { base, paths } = this.#aliases(join(here, other, other.endsWith('.json') ? '' : 'tsconfig.json'));
        for (const [pattern, targets] of Object.entries(paths).sort(([a], [b]) => b.length - a.length)) {
          const fill = matching(pattern, path);
          const file = fill && targets.map((target) => sourceFile(join(base, fill(target)))).find((one) => one);
          if (file) return file;
        }
      }
      return undefined;
    }
    return undefined;
  }

  /** The aliases in a configuration file, or in the one that it extends. */
  #aliases(file: string): { base: string; paths: Record<string, string[]> } {
    const { extends: others = [], compilerOptions: { baseUrl = '.', paths } = {} } = this.#read<Config>(file) ?? {};
    if (paths) return { base: join(dirname(file), baseUrl), paths };
    const other = [others].flat().find((one) => one.startsWith('.') && !file.endsWith(one));
    return other ? this.#aliases(join(dirname(file), other.replace(/(?:\.json)?$/, '.json'))) : { base: '', paths: {} };
  }

  /** Whether an installation would give the code in a directory version 3 of Zod. */
  wantsZod3(directory: string): boolean {
    return isZod3(this.#zodRange(directory) || (this.#usual ??= this.#usualRange()));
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

  /** Reads a JSON file, which can have comments and commas where TypeScript allows them. */
  #read<T = Manifest>(path: string): T | undefined {
    if (!this.#known.has(path)) {
      let content: unknown;
      try {
        // Some editors put a byte order mark at the start, which trim() removes.
        const text = readFileSync(path, 'utf8').trim().replace(/("(?:[^"\\]|\\.)*")|\/\/.*|\/\*[^]*?\*\//g, '$1');
        content = JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, '$1'));
      } catch {
        // It is not there, or it is not JSON.
      }
      this.#known.set(path, content);
    }
    return this.#known.get(path) as T | undefined;
  }
}

/** The versions of Zod that each package of a project asks for, or an empty string. */
export function zodRanges(tree: Tree): Map<string, string> {
  return new Workspace(tree).zodRanges();
}

function isZod3(range: string): boolean {
  return range.split('||').every((one) => /^\D*3/.test(one));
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

function sourceFile(path: string): string | undefined {
  const bare = path.replace(/(?:\.d)?\.[cm]?[jt]sx?$/, '');
  const candidates = [path, ...['.ts', '.tsx', '.mts', '/index.ts', '/index.tsx', '.js', '.mjs', '/index.js'].map((end) => bare + end)];
  return candidates.find((file) => SOURCE.test(file) && !/\.d\.[cm]?ts$/.test(file) && isFile(file));
}
