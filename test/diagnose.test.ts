import { build } from 'esbuild';
import { mkdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { json, repository } from './project.ts';

// Only for one run on Windows. It goes again with the next commit.
test('how esbuild sees a tsconfig.json behind a junction', { skip: process.platform !== 'win32' && !process.env.DIAGNOSE }, async () => {
  const lines: string[] = [];
  for (const [name, place, target] of [['top, relative', 'node_modules/@acme/t', '../../app/src/limits.ts'], ['nested, relative', 'app/node_modules/@acme/t', '../../app/src/limits.ts'], ['nested, configDir', 'app/node_modules/@acme/t', '${configDir}/src/limits.ts']] as const) {
    const root = repository({
      'app/src/name.ts': "import { z } from 'zod';\nimport { most } from '#limits';\nexport const Name = z.string().max(most);\n", 'app/src/limits.ts': 'export const most = 9;\n',
      'app/tsconfig.json': '{"extends":"@acme/t/base.json"}', 'packages/t/package.json': '{"name":"@acme/t"}', 'packages/t/base.json': JSON.stringify({ compilerOptions: { paths: { '#limits': [target] } } }),
    }, { 'app/src/limits.ts': 'export const most = 5;\n' });
    const link = join(root, place);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(root, 'packages/t'), link, 'junction');
    lines.push('== ' + name, 'root ' + root, 'native ' + realpathSync.native(root), 'readlink ' + readlinkSync(link), 'realpath ' + realpathSync(link));
    for (const base of [root, realpathSync.native(root)]) {
      const found: string[] = [];
      const result = await build({ stdin: { contents: 'export {}', resolveDir: base }, write: false, logLevel: 'silent', plugins: [{ name: 'ask', setup(one) {
        one.onStart(async () => {
          const { path, errors } = await one.resolve('#limits', { resolveDir: join(base, 'app/src'), kind: 'import-statement' });
          found.push('esbuild ' + path + ' ' + errors.map(({ text, notes }) => [text, ...notes.map((note) => note.text)].join(' | ')).join());
        });
      } }] });
      lines.push(...found, ...result.warnings.map(({ text }) => 'warning ' + text));
    }
    const { findings, notChecked } = json(root, '--base', 'main');
    lines.push('findings ' + JSON.stringify(findings.map(({ code }) => code)), 'not checked ' + JSON.stringify(notChecked));
  }
  throw new Error('\n' + lines.join('\n'));
});
