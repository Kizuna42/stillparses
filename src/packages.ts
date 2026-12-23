import { exec, execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { exported, type Tree } from './bundle.ts';
import { TEST } from './check.ts';
import { tracked } from './processes.ts';

/** Installs a package into a new directory, without running anything that comes with it. Everything is in node_modules there. */
export async function install(directory: string, spec: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"private":true}\n');
  // npm looks at the settings of the directory that it runs in, and these are in the project.
  await writeFile(join(directory, '.npmrc'), await (registries ??= readRegistries()));
  const options = ['--ignore-scripts', '--allow-git=none', '--no-audit', '--no-fund', '--loglevel=error'];
  try {
    await npm(directory, 'install', '--package-lock-only', ...options, spec);
    // npm 10 knows no --allow-git, and it runs the scripts of a package from git whatever it is told. So it only gets to make a plan.
    const { packages } = JSON.parse(await readFile(join(directory, 'package-lock.json'), 'utf8')) as { packages: Record<string, { resolved?: string }> };
    const [place] = Object.entries(packages).find(([, { resolved }]) => resolved?.startsWith('git')) ?? [];
    if (place) throw new Error(place.replace(/^.*node_modules\//, '') + ' comes from a git repository, which is not supported');
    await npm(directory, 'ci', ...options);
  } catch (error) {
    throw new Error('npm could not install ' + spec + '\n' + (error as Error).message);
  }
  return directory;
}

let registries: Promise<string> | undefined;

/** Where npm would get packages from in the current directory. Private ones often have a registry of their own. */
async function readRegistries(): Promise<string> {
  const settings = await npm(process.cwd(), 'config', 'list', '--json', '--no-workspaces').catch(() => '{}');
  const some = Object.entries(JSON.parse(settings) as Record<string, unknown>).filter(([key]) => /^(?:@[^:]+:)?registry$/.test(key));
  return some.map(([key, value]) => key + '=' + String(value) + '\n').join('');
}

function npm(directory: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const options = { cwd: directory, maxBuffer: 2 ** 26, encoding: 'utf8' } as const;
    const done = (error: Error | null, stdout: string, stderr: string) => (error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout));
    // On Windows it is a script for the shell. Of the arguments, only a version is not from here, and that has no special characters.
    tracked(process.platform === 'win32' ? exec(['npm', ...args].join(' '), options, done) : execFile('npm', args, options, done));
  });
}

/** The project around a file. It can be large, so only the file itself is listed. */
export async function projectOf(path: string): Promise<{ tree: Tree; file: string }> {
  const full = await realpath(resolve(path));
  let root = dirname(full);
  for (let here = root; here !== dirname(here); here = dirname(here)) {
    if (!existsSync(join(here, 'package.json'))) continue;
    root = here;
    break;
  }
  const file = relative(root, full).split(sep).join('/');
  return { tree: { root, files: [file], installed: root }, file };
}

export async function treeOf(root: string): Promise<Tree> {
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    // A directory that may not be read cannot be imported from either.
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(?:[cm]?[jt]sx?|json|vue|svelte|astro)$/.test(entry.name)) files.push(relative(root, path).split(sep).join('/'));
    }
  };
  await walk(root);
  return { root, files, installed: root };
}

/** The modules that a package lets others import, or undefined if this is not a built package. */
export function entriesOf(tree: Tree): string[] | undefined {
  const path = join(tree.root, 'package.json');
  if (!existsSync(path)) return undefined;
  let manifest: Partial<Record<'exports' | 'module' | 'main', unknown>>;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8')) ?? {};
  } catch (error) {
    throw new Error(path + ': ' + (error as Error).message);
  }
  const found = new Set<string>();
  const add = (target: unknown): boolean => {
    if (!target || typeof target !== 'string') return false;
    for (const candidate of [target, target + '.js', target + '/index.js']) {
      const file = candidate.replace(/^\.\//, '');
      if (!/\.(?:[cm]?js)$/.test(file) || !existsSync(join(tree.root, file)) || !statSync(join(tree.root, file)).isFile()) continue;
      found.add(file);
      return true;
    }
    return false;
  };
  if (manifest.exports === undefined) add(manifest.module) || add(manifest.main) || add('index.js');
  else {
    const keys = typeof manifest.exports === 'object' && manifest.exports !== null ? Object.keys(manifest.exports) : [];
    for (const key of keys.some((one) => one.startsWith('.')) ? keys : ['.']) {
      const targets = importable([...exported(manifest.exports, key)], manifest.exports, key);
      if (!key.includes('*')) targets.some(add);
      else for (const target of targets) if (addAll(target)) break;
    }
  }
  return found.size ? [...found] : undefined;

  function addAll(target: string): boolean {
    const [before, after] = target.replace(/^\.\//, '').split('*');
    const matching = tree.files.filter((file) => file.startsWith(before!) && file.endsWith(after ?? '') && /\.(?:[cm]?js)$/.test(file) && !TEST.test(file));
    for (const file of matching) found.add(file);
    return matching.length > 0;
  }
}

/** Puts what "import" would load before what "require" would, since only one of them is needed. */
function importable(targets: string[], exports: unknown, key: string): string[] {
  const entry = (exports as Record<string, unknown>)[key] ?? exports;
  const preferred: string[] = [];
  const pick = (value: unknown): void => {
    if (typeof value === 'string') preferred.push(value);
    else if (value && typeof value === 'object') {
      for (const condition of ['node', 'import', 'module', 'default']) if (condition in value) pick((value as Record<string, unknown>)[condition]);
    }
  };
  pick(entry);
  return [...new Set([...preferred, ...targets])];
}
