import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const HOME = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(HOME, 'src');
const BUILD = join(HOME, 'dist', 'cli.js');
const modified = (path: string) => statSync(path).mtimeMs;
/** The build starts faster. The source takes its place as soon as something in it is newer. The folder itself, '', is newer after a file was deleted or renamed. */
export const CLI = existsSync(BUILD) && ['', ...readdirSync(SOURCE, { encoding: 'utf8', recursive: true })].every((name) => modified(join(SOURCE, name)) < modified(BUILD)) ? BUILD : join(SOURCE, 'cli.ts');

const directories: string[] = [];
after(() => directories.forEach((directory) => rmSync(directory, { recursive: true, force: true, maxRetries: 3 })));

export type Files = Record<string, string | null>;

/** Writes files into a new directory. null deletes one. */
export function put(files: Files, root = realpathSync(mkdtempSync(join(tmpdir(), 'stillparses-test-')))): string {
  if (!directories.includes(root)) directories.push(root);
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    if (text === null) rmSync(path);
    else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  }
  return root;
}

export function installZod(root: string): string {
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  symlinkSync(join(HOME, 'node_modules', 'zod'), join(root, 'node_modules', 'zod'), 'junction');
  return root;
}

/** Version 3.25.76, whose code also comes with version 4. */
export function installZod3(root: string): void {
  put({ 'package.json': '{"name":"zod","version":"3.25.76","type":"module","main":"index.js"}', 'index.js': "export * from './v3/index.js';\n" }, join(root, 'node_modules/zod'));
  cpSync(join(HOME, 'node_modules/zod/v3'), join(root, 'node_modules/zod/v3'), { recursive: true });
}

export function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });
}

/** A repository with the older files on main, and the newer ones in the working tree of a branch. */
export function repository(older: Files, newer: Files): string {
  const root = installZod(put({ '.gitignore': 'node_modules\n', 'package.json': '{"name":"app","type":"module"}', ...older }));
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'one');
  git(root, 'switch', '-qc', 'change');
  put(newer, root);
  return root;
}

export function run(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', NO_COLOR: '1', SECRET_TOKEN: 'do-not-tell' }, timeout: 120_000 });
  return { code: status, out: stdout, err: stderr };
}

export interface Json {
  findings: { kind: string; schema: string; file: string; line: number; path: string; reason: string; payload?: unknown; code: string; through: string[]; missing: string[] }[];
  compared: number;
  notCompared: number;
  ignored: number;
  notChecked: string[];
  zod: Record<'older' | 'newer', { version: string; installed: boolean }[]>;
}

export function json(cwd: string, ...args: string[]): Json {
  const { out, err } = run(cwd, ...args, '--json');
  assert.equal(err, '');
  return JSON.parse(out) as Json;
}

export const brief = ({ findings }: Json) => findings.map(({ kind, schema, file, line, path, code }) => [kind, schema, file + ':' + line, path, code].join(' ')).sort();

export function prefixed(directory: string, files: Files): Files {
  return Object.fromEntries(Object.entries(files).map(([name, text]) => [directory + '/' + name, text]));
}
