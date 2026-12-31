import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instrument, type Entry } from '../src/instrument.ts';

/** Reads what instrument() adds to the first line, without running it. */
async function read(source: string, file = 'src/module.ts'): Promise<{ entries: [name: string, line: number, text: string][]; local: number[] }> {
  const result = await instrument(source, file, file);
  assert.ok(result.endsWith(source), 'the source itself stays as it is');
  let handed: { entries: Entry[]; local: number[] } = { entries: [], local: [] };
  const added = result.slice(0, -source.length);
  assert.doesNotMatch(added, /\n/);
  new Function('globalThis', added.replace(/^import .*?;/, ''))({ __stillparses: (_: string, entries: Entry[], local: number[]) => (handed = { entries, local }) });
  return { entries: handed.entries.map(([name, line, , , , get]) => [name, line, String(get).replace(/^\(\) => \(?|\)?$/g, '')]), local: handed.local };
}

const names = async (source: string, file?: string) => (await read(source, file)).entries.map(([name]) => name);

test('variables of the module, exported or not', async () => {
  const { entries, local } = await read(`import { z } from 'zod';
const slug = z.string();
export const Post = z.object({ slug });
export const schemas = { Post };
export const limit = 5;
export const parse = (input: unknown) => Post.parse(input);
`);
  assert.deepEqual(entries.map(([name, line]) => [name, line]), [['slug', 2], ['Post', 3], ['schemas', 4]]);
  assert.deepEqual(local, []);
});

test('schemas in the middle of a router, a route, a function, a class and a default export', async () => {
  const { entries } = await read(`import { z } from 'zod';
export const posts = router({
  create: procedure
    .input(z.object({ title: z.string() }))
    .output(z.string())
    .mutation(({ input }) => input),
});
app.post('/users', validate('json', z.object({ name: z.string() })), handle);
export async function POST(request: Request) {
  const body = z.object({ amount: z.number() }).parse(await request.json());
}
class Service {
  static options = z.object({ retries: z.number() });
  save(input: unknown) {
    return z.string().safeParse(input);
  }
}
export default z.object({ id: z.string() });
`);
  assert.deepEqual(entries.map(([name, line]) => [name, line]), [
    ['posts', 2],
    ['posts.create.input', 4],
    ['posts.create.output', 5],
    ['post("/users").validate("json")', 8],
    ['POST.body', 10],
    ['Service.options', 13],
    ['Service.save', 15],
    ['default', 18],
  ]);
  // Without the .parse() that follows, which would run it.
  assert.match(entries[4]![2], /^z\.object\(\{ amount: z\.number\(\) \}\)$/);
});

test('static schemas of a class, with and without a decorator', async () => {
  const module = (head: string, own: string, more = '') => `import { z } from 'zod';
const _secret = 1;
${head} {
  static readonly create = z.object({ email: z.string() });
  static update = ${own}.extend({ id: z.string() });
  static schemas = { body: z.string(), list: [z.number()] };
  static route = procedure.input(z.object({ id: z.string() }));
  static wrapped = wrap(z.string());
  static 'with-dash' = z.string();
  static ['computed'] = z.string();
  static [unknown] = z.string();
  static 200 = z.string();
  static #secret = z.string();
  static { this.late = z.string(); }
  save(input: unknown) {
    return z.string().safeParse(input);
  }
  ${more}
}
`;
  const parts = (start: string) => [...['create', 'update', 'schemas.body', 'schemas.list', 'route.input', 'wrapped.wrap', 'with-dash', 'computed'].map((name) => start + '.' + name), start, start + '.200', start + '.secret', start + '.late', start + '.save'].sort();
  for (const [head, start, own] of [
    ['export class Users', 'Users', 'Users.create'],
    ['class _Users', '_Users', '_Users.create'],
    ['export default class Users', 'default.Users', 'Users.create'],
    ['export default class', 'default', 'z.object({})'],
    ['export /* the */ default // one\nclass', 'default', 'z.object({})'],
    ['export default abstract class extends Base', 'default', 'z.object({})'],
  ] as const) {
    for (const source of [module(head, own), module("@Controller('users')\n" + head, own), module('@Injectable() ' + head, own, '@Get() all() {}'), module(head, own, '@Get() all() {}')]) {
      assert.deepEqual((await names(source, 'src/users.ts')).sort(), parts(start), source);
    }
  }
  // A class that is exported in a statement of its own, and one inside of a function.
  assert.deepEqual(await names("import { z } from 'zod';\n@Injectable() class Users { static body = z.string(); }\nexport { Users as default };\nfunction make() {\n  @Injectable() class Posts { static body = z.string(); }\n}\n"), ['Users.body', 'make.Posts.body']);
  // The name that the compiler makes up for a class if "this" is in it stands somewhere else.
  assert.deepEqual(await names("import { z } from 'zod';\n@Injectable() export default class { static a = z.string(); static b = this.a.optional(); }\n"), ['default.a', 'default.b']);
  // Two classes with the same name are still told apart.
  for (const decorator of ['', '@Injectable() ']) {
    assert.deepEqual(await names(`import { z } from 'zod';\n${decorator}class Users { static body = z.string(); }\n{\n  ${decorator}class Users { static body = z.number(); }\n}\n`), ['Users.body', 'Users2.body']);
  }
});

test('functions of the project that take a name and a schema', async () => {
  assert.deepEqual(await names(`import { z } from 'zod';
register(Users, 'create', z.string());
register('update', z.string());
const __publicField = (name: string, schema: unknown) => schema;
use(__publicField('body', z.string()));
use(__publicField(Users, z.string()));
`), ['register', 'register("update")', '__publicField("body")', '__publicField']);
});

test('a schema that is used where it is written', async () => {
  const { entries } = await read(`import { z } from 'zod';
export const env = z.object({ PORT: z.coerce.number() }).parse(process.env);
export const { data } = z.string().safeParse(env);
`);
  assert.deepEqual(entries.map(([name, line, text]) => [name, line, text]), [
    ['env', 2, 'env'],
    ['data', 3, 'data'],
    ['env', 2, 'z.object({ PORT: z.coerce.number() })'],
    ['schema', 3, 'z.string()'],
  ]);
});

test('schemas that come out of a function', async () => {
  const { entries } = await read(`import { z } from 'zod';
import { make } from './make';
export const { body, query: [first, ...others] } = make(z.string());
const { join } = require('path');
export default make(1);
`);
  assert.deepEqual(entries.map(([name, line, text]) => [name, line, text]), [
    ['body', 3, 'body'],
    ['first', 3, 'first'],
    ['others', 3, 'others'],
    ['default', 5, '__stillparses_itself.default'],
    ['make', 3, 'z.string()'],
  ]);
});

test('scripts that begin with the name of their interpreter', async () => {
  const [first, rest] = ['#!/usr/bin/env node\n', "import { z } from 'zod';\nexport const a = z.string();\n"];
  const result = await instrument(first + rest, 'a.ts', 'a.ts');
  assert.ok(result.startsWith(first + 'globalThis.__stillparses') && result.endsWith(rest));
});

test('routes, tools and other things that have a label instead of a name', async () => {
  const source = `import { z } from 'zod';
export const plugin = async (server) => {
  server.route({ method: 'GET', url: '/users/:id', schema: { params: z.object({}), querystring: z.string() } });
  server.route({ url: \`/users\`, schema: { body: z.object({}) } });
};
export const tools = [{ name: 'search', input: z.string() }, { id: 'read', input: z.string() }, { input: z.string() }];
export const route = createRoute({ method: 'get', path: '/', request: z.string() });
register({ id: 'brew', input: z.string() });
register({ name, input: z.string() });
`;
  assert.deepEqual((await names(source)).filter((name) => !/^(?:tools|route)$/.test(name)), [
    'plugin.route("GET /users/:id").schema.params',
    'plugin.route("GET /users/:id").schema.querystring',
    'plugin.route("/users").schema.body',
    'tools.search.input',
    'tools.read.input',
    'tools.input',
    'route.request',
    'register("brew").input',
    'input',
  ]);
});

test('a schema that uses something from the function around it is left out, except for its line', async () => {
  const { entries, local } = await read(`import { z } from 'zod';
const most = 10;
export function make(least: number) {
  const free = z.string().max(most).refine((text) => text !== 'x');
  return z.string().min(least);
}
for (const size of [1, 2]) z.string().length(size);
`);
  assert.deepEqual(entries.map(([name]) => name), ['make.free']);
  assert.deepEqual(local, [5, 7]);
});

test('whatever Zod is called', async () => {
  assert.deepEqual(await names("import * as v from 'zod/v4'; function f() { v.string(); }"), ['f']);
  assert.deepEqual(await names("import zod from 'zod'; function f() { zod.string(); }"), ['f']);
  assert.deepEqual(await names("import { object, string } from 'zod/mini'; function f() { return object({ a: string() }); }"), ['f']);
  assert.deepEqual(await names("const { z } = require('zod'); function f() { z.string(); }", 'a.cjs'), ['f']);
  assert.deepEqual(await names("import { z } from '@/lib/zod'; function f() { z.string(); }"), ['f']);
  assert.deepEqual(await names("import { zod } from '@/lib/zod'; function f() { zod.string(); }"), ['f']);
  assert.deepEqual(await names("import { z } from './zoo'; function f(z: any) { z.string(); }"), []);
});

test('schemas made from other schemas', async () => {
  const source = "import { User } from './user'; export function f() { User.omit({ id: true }).parse(1); User.parse(1); list.pick(1).run(); }";
  const { entries } = await read(source);
  assert.deepEqual(entries.map(([, , text]) => text), ['User.omit({ id: true })', 'list.pick(1)']);
});

test('syntax that a JavaScript parser alone would not take', async () => {
  assert.deepEqual(await names("import { z } from 'zod'; enum Role { Admin = 'admin' } @Injectable() export class A { @Body() body = z.nativeEnum(Role); }"), ['Role', 'A.body']);
  assert.deepEqual(await names("import { z } from 'zod'; export const Form = () => <form onSubmit={() => z.string().parse('')} />;", 'form.tsx'), ['Form.onSubmit']);
  assert.deepEqual(await names("import { z } from 'zod'; const a = z.object({}) satisfies z.ZodType; type A = z.infer<typeof a>;"), ['a']);
});

test('functions that Zod hides are handed over as well', async () => {
  const source = "import { z } from 'zod'; const isShort = (text: string) => text.length < 9; export const a = z.string().superRefine(isShort).refine((text) => text !== 'x', 'message');";
  const result = await instrument(source, 'a.ts', 'a.ts');
  assert.match(result, /\(\) => \[\(text\) => text !== "x", isShort\]/);
});

test('files without schemas stay as they are', async () => {
  const source = 'export const a = 1;\n';
  assert.equal(await instrument(source, 'a.ts', 'a.ts'), source);
});
