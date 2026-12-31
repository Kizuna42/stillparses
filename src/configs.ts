import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { exported, isFile, packagesOf, parse, type Tree } from './bundle.ts';

/**
 * Adds to the files of a commit what its tsconfig.json files ask for and git does not have: packages, and files that a tool
 * has generated. Without these, nobody knows the aliases in them. What the commit has itself is taken from there.
 */
export function addConfigs(tree: Tree): void {
  const { root, files, installed } = tree;
  let packages: Map<string, string> | undefined;
  // This grows on the way.
  const configs = new Set(files.filter((file) => /(?:^|\/)[jt]sconfig\.json$/.test(file)));
  const seen = new Set<string>();
  for (const file of configs) {
    if (!existsSync(join(root, file))) continue;
    // Links can give a file any number of names.
    const real = realpathSync.native(join(root, file));
    if (seen.has(real)) continue;
    seen.add(real);
    const config = read<{ extends?: unknown; references?: unknown }>(join(root, file));
    const directory = dirname(file);
    for (const path of texts(config?.extends)) {
      if (isAbsolute(path)) continue;
      const [, modules, inside] = /^((?:.*\/)?node_modules)\/(.+)$/.exec(slashed(join(directory, path))) ?? [];
      if (!/^\.\.?(?:\/|$)/.test(path)) addPackage(closest(directory, nameOf(path)), path);
      else if (modules) addPackage(modules, inside!);
      else addFile(directory, path, path + '.json');
    }
    for (const one of [config?.references].flat()) {
      for (const path of texts((one as { path?: unknown } | null | undefined)?.path)) addFile(directory, path, path + '/tsconfig.json');
    }
  }

  /** Makes sure that the first of these files that exists is there. */
  function addFile(directory: string, ...paths: string[]): void {
    const names = paths.map((path) => slashed(join(directory, path)));
    const found = names.find((name) => isFile(join(root, name))) ?? names.find((name) => isFile(join(installed, name)));
    if (!found || found.startsWith('../')) return;
    put(found, (place) => copyFileSync(join(installed, found), place, constants.COPYFILE_EXCL));
    configs.add(found);
  }

  /** Makes sure that a package is in a node_modules. */
  function addPackage(modules: string, path: string): void {
    const name = nameOf(path);
    const source = join(installed, modules, name);
    // On Windows, a link may use the short name of a directory, as in RUNNER~1.
    const real = existsSync(source) ? realpathSync.native(source) : undefined;
    const own = real === undefined ? undefined : slashed(relative(realpathSync.native(installed), real));
    const isForeign = own !== undefined && /^\.\.(?:\/|$)|(?:^|\/)node_modules\/|^\w:/.test(own);
    // A package of the workspace can have been somewhere else in this version. It can also be linked under another name than its own.
    const isThere = own !== undefined && existsSync(join(root, own));
    const directory = isForeign ? undefined : isThere && manifestOf(own)?.name === name ? own : (packages ??= packagesOf(tree)).get(name) ?? (isThere ? own : undefined);
    const target = directory === undefined ? real : join(root, directory);
    if (target !== undefined) put(join(modules, name), (place) => symlinkSync(target, place, 'junction'));
    if (directory === undefined) return;
    const sub = path.slice(name.length + 1);
    for (const one of [sub, ...exported(manifestOf(directory)?.exports, sub ? './' + sub : '.')]) addFile(directory, one, one + '.json', one + '/tsconfig.json');
  }

  function manifestOf(directory: string): { name?: string; exports?: unknown } | undefined {
    return read(join(root, directory, 'package.json'));
  }

  /** The node_modules that has a package for a directory. */
  function closest(directory: string, name: string): string {
    let here = directory;
    while (here !== '.' && !existsSync(join(installed, here, 'node_modules', name))) here = dirname(here);
    return join(here, 'node_modules');
  }

  /** Makes something where nothing is. A link in the commit can lead out of it, for example into the working tree, and nothing is written there. */
  function put(path: string, make: (place: string) => void): void {
    const place = resolve(root, path);
    const isFree = (path: string) => !lstatSync(path, { throwIfNoEntry: false });
    let around = dirname(place);
    while (isFree(around)) around = dirname(around);
    try {
      const way = relative(realpathSync.native(root), realpathSync.native(around));
      if (/^\.\.(?:[\\/]|$)/.test(way) || isAbsolute(way) || !isFree(place)) return;
      mkdirSync(dirname(place), { recursive: true });
      make(place);
    } catch {
      // There is a link to nowhere on the way. Then the aliases stay unknown.
    }
  }
}

function read<T>(path: string): T | undefined {
  try {
    return parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function texts(value: unknown): string[] {
  return [value].flat().filter((one): one is string => typeof one === 'string' && one !== '');
}

/** The name of the package that a path such as @acme/tsconfig/base.json begins with. */
function nameOf(path: string): string {
  return path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/');
}

function slashed(path: string): string {
  return path.split(sep).join('/');
}
