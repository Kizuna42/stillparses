import { execFile } from 'node:child_process';
import { copyFile, mkdir, stat, utimes } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Tree } from './bundle.ts';
import { addConfigs } from './configs.ts';
import { constantsOfLines, type Constants } from './constants.ts';
import { tracked } from './processes.ts';

export interface Changes {
  /** Changed files by their new name. */
  changed: Set<string>;
  /** New name to old name. */
  renamed: Record<string, string>;
  /** Constants on the lines that were added or removed, by new file name. */
  constants: Record<string, Constants>;
  /** Submodules at another commit, or with changes in them. */
  submodules: string[];
}

/** How git writes that something is a link, or a submodule. */
const [LINK, SUBMODULE] = ['120000', '160000'];

/** Only these are needed to compile a schema. */
const NEEDED = /\.(?:[cm]?[jt]sx?|jsonc?|vue|svelte|astro)$|(?:^|\/)(?:pnpm-workspace\.yaml|\.yarnrc\.yml)$/;

export class Repository {
  readonly root: string;
  /** Where in the repository the command was started, "" or ending in a slash. */
  readonly prefix: string;

  private constructor(root: string, prefix: string) {
    this.root = root;
    this.prefix = prefix;
  }

  static async open(directory: string): Promise<Repository> {
    const [root, prefix] = (await git(directory, ['rev-parse', '--show-toplevel', '--show-prefix'])).split('\n');
    // On Windows, git writes C:/repository.
    return new Repository(resolve(root!), prefix ?? '');
  }

  /** The commit a branch started from, which is what a pull request is compared with. */
  async mergeBase(ref: string, other = 'HEAD'): Promise<string> {
    const commits = [await this.commit(ref), await this.commit(other)];
    const base = await git(this.root, ['merge-base', ...commits]).catch(() => '');
    if (!base) throw new Error('git knows no common ancestor of ' + ref + ' and ' + other + '. A shallow clone lacks the history: git fetch --unshallow');
    return base.trim();
  }

  async commit(ref: string): Promise<string> {
    const found = await git(this.root, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}']).catch(() => '');
    if (!found) throw new Error(ref + ' is not a commit in this repository. Has it been fetched?');
    return found.trim();
  }

  async workingTree(): Promise<Tree> {
    const list = async (...options: string[]) => (await git(this.root, ['ls-files', '-z', ...options])).split('\0').filter(Boolean);
    const deleted = new Set(await list('--deleted'));
    const files = (await list('--cached', '--others', '--exclude-standard')).filter((file) => NEEDED.test(file) && !deleted.has(file));
    return { root: this.root, files: [...new Set(files)], installed: this.root };
  }

  /** Writes the files of a commit to a directory, without touching the repository's own index or working tree. */
  async export(commit: string, directory: string): Promise<Tree> {
    await mkdir(directory, { recursive: true });
    const entries = (await git(this.root, ['ls-tree', '-r', '-z', commit])).split('\0').filter(Boolean).map((line) => /^(\d+)[^\t]*\t([^]*)$/.exec(line)!);
    // A link can lead to a directory, so its name does not tell what it is for.
    const names = entries.filter(([, mode, file]) => mode === LINK || NEEDED.test(file!)).map(([, , file]) => file!);
    const written = new Set(names);
    const unread = new Set(entries.map(([, , file]) => file!).filter((file) => !written.has(file)));
    const env = { GIT_INDEX_FILE: join(directory, '.stillparses-index'), GIT_LFS_SKIP_SMUDGE: '1' };
    await git(this.root, ['read-tree', commit], { env });
    await git(this.root, ['checkout-index', '-z', '--stdin', '--force', '--prefix=' + directory + '/'], { env, input: names.map((name) => name + '\0').join('') });
    const tree = { root: directory, files: names, unread, installed: this.root, isIgnored: (file: string) => this.#isIgnored(file) };
    addConfigs(tree);
    return tree;
  }

  /** Whether git has nothing to do with a file of the working tree. A new one that it would add is not meant. */
  async #isIgnored(file: string): Promise<boolean> {
    return !(await git(this.root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ':(top,literal)' + file]));
  }

  /** What changed between two commits, or between a commit and the working tree. The latter needs an empty directory. */
  async changes(from: string, to: string | { work: string }): Promise<Changes> {
    const range = typeof to === 'string' ? [from, to] : [from];
    const env = typeof to === 'string' ? {} : await this.#withNewFiles(to.work, from.length);
    const status = (await this.#diff(env, '--raw', '-z', ...range, '--')).split('\0');
    const changed = new Set<string>();
    const submodules: string[] = [];
    const renamed: Record<string, string> = {};
    for (let index = 0; status[index]; ) {
      // :100644 100644 5f2a08e 0c1d2b3 M
      const [before, after, , , code] = status[index++]!.slice(1).split(' ') as [string, string, string, string, string];
      const first = status[index++]!;
      const file = /^[RC]/.test(code) ? status[index++]! : first;
      if (code.startsWith('R')) renamed[file] = first;
      if ([before, after].includes(SUBMODULE!)) submodules.push(file);
      else changed.add(file);
    }

    const lines = await this.#diff(env, '--no-color', '-U0', ...range, '--', '*.ts', '*.tsx', '*.mts', '*.cts', '*.js', '*.jsx', '*.mjs', '*.cjs');
    const constants: Record<string, Constants> = {};
    for (const part of lines.split(/^diff --git /m).slice(1)) {
      // After a name with a space in it, git writes a tab.
      const name = /^\+\+\+ "?b\/(.*?)"?\t?$/m.exec(part)?.[1];
      if (name) constants[name] = constantsOfLines(part.split('\n').filter((line) => /^[+-](?![+-]{2} )/.test(line)).map((line) => line.slice(1)));
    }
    return { changed, renamed, constants, submodules };
  }

  /**
   * An index that has the new files as well, whether they have been added or not. Otherwise a file that was moved would
   * look like one that is gone. The index of the repository stays as it is.
   */
  async #withNewFiles(work: string, hash: number): Promise<Record<string, string>> {
    const env = { GIT_INDEX_FILE: join(work, 'index') };
    const index = resolve(this.root, (await git(this.root, ['rev-parse', '--git-path', 'index'])).trim());
    try {
      await copyFile(index, env.GIT_INDEX_FILE);
      // git looks again at files that are as new as the index. With the time of the copy it would not see a change that was
      // made right after a commit.
      const time = (await stat(index)).mtimeMs / 1000 - 1;
      await utimes(env.GIT_INDEX_FILE, time, time);
    } catch {
      await git(this.root, ['read-tree', 'HEAD'], { env });
    }
    const added = (await git(this.root, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean);
    // git reads a file itself if what the index says about it cannot be right.
    if (added.length) await git(this.root, ['update-index', '-z', '--index-info'], { env, input: added.map((file) => '100644 ' + 'f'.repeat(hash) + ' 0\t' + file + '\0').join('') });
    return env;
  }

  /** A diff that does not depend on what this user has set up for reading them. */
  #diff(env: Record<string, string>, ...args: string[]): Promise<string> {
    return git(this.root, ['diff', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-M', ...args], { env });
  }
}

function git(directory: string, args: string[], options: { env?: Record<string, string>; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = tracked(
      execFile(
        'git',
        ['-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false', '-c', 'core.longPaths=true', ...args],
        { cwd: directory, env: { ...process.env, ...options.env }, maxBuffer: 2 ** 30, encoding: 'utf8' },
        (error, stdout, stderr) => (error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout)),
      ),
    );
    // If git gives up before it has read everything, the callback above says why.
    if (options.input !== undefined) child.stdin!.on('error', () => {}).end(options.input);
  });
}
