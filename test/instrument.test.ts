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

test('another name for something that the module has', async () => {
  const own = async (rest: string, file?: string) => (await read("import { z } from 'zod';\nimport { V1 } from './events';\nconst one = { body: z.string() };\n" + rest + '\n', file)).entries.filter(([, line]) => line > 3);
  assert.deepEqual(await own('export const Event = V1;'), [['Event', 4, 'Event']]);
  assert.deepEqual(await own('export const Event = V1 as z.ZodType;'), [['Event', 4, 'Event']]);
  assert.deepEqual(await own('export const { body, other: [first] } = one;'), [['body', 4, 'body'], ['first', 4, 'first']]);
  assert.deepEqual(await own('export default V1;'), [['default', 4, '__stillparses_itself.default']]);
  assert.deepEqual(await own('export {\n  V1 as Event,\n  one as default,\n  one as "other-name",\n};'), [['Event', 5, 'V1'], ['default', 6, 'one'], ['other-name', 7, 'one']]);
  // It has been found by this name already.
  assert.deepEqual(await own('export { V1, one };'), []);
  // The first name of a schema is the one in the report, so this comes after the variable.
  assert.deepEqual(await names("import { z } from 'zod'; export { V1 as Event }; const V1 = z.string();"), ['V1', 'Event']);
  // Neither Zod nor anything that every module has.
  assert.deepEqual(await own('export const zod = z; export const { string } = z; export { z as Zod }; export const store = globalThis as any;'), []);
  assert.deepEqual((await own('let late: any = null; late = z.string(); export { late as Late };')).map(([name]) => name), ['Late', 'late']);
  // The compiler gives a class with a decorator a second name.
  assert.deepEqual(await own('const run = () => 1; export { run as go }; export default run; @Entity() export class User { static of = User; }'), []);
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
  // A class that is taken apart at once has no name.
  assert.deepEqual(await names("import { z } from 'zod';\nconst { body } = class { static body = z.string(); };\n"), ['body']);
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

test('a schema of which only a property or a method is used', async () => {
  const found = async (line: string) => (await read("import { z } from 'zod';\n" + line + '\n')).entries.filter(([, , text]) => /^z\./.test(text)).map(([name, , text]) => [name, text]);
  const object = 'z.object({ name: z.string() })';
  for (const [line, name] of [
    [`export const isUser = (input: unknown) => ${object}.safeParse(input).success;`, 'isUser'],
    [`export const env = ${object}.safeParse(process.env);`, 'env'],
    [`export const env = ${object}.parse(process.env);`, 'env'],
    [`export const env = ${object}.safeEncode(process.env);`, 'env'],
    [`export const env = await ${object}.safeDecodeAsync(process.env);`, 'env'],
    [`export const env = ${object}.safeParse(process.env)?.data;`, 'env'],
    [`export const id = (input: unknown) => ${object}.parse(input).name;`, 'id'],
    [`export const data = (input: unknown) => ${object}.safeParse(input).data;`, 'data'],
    [`export const isUser = ${object}.parse;`, 'isUser'],
    [`export const all = [1].map(${object}.parse);`, 'all.map'],
    [`server.tool('search', ${object}.shape);`, 'tool("search")'],
    [`export default ${object}.shape;`, 'default'],
    // What comes last does not tell what the variable holds.
    [`export const text = ${object}.parse(process.env).name.trim();`, 'text'],
    [`export const text = ${object}.shape.name.parse('a');`, 'text'],
    [`export const text = ${object}.toJSONSchema().properties;`, 'text'],
  ] as const) assert.deepEqual(await found(line), [[name, object]], line);

  assert.deepEqual(await found("export const ok = z.string().max(100).safeParse('a').success;"), [['ok', 'z.string().max(100)']]);
  assert.deepEqual(await found('export const text = (input: unknown) => z.string().parse(input).trim();'), [['text', 'z.string()']]);
  assert.deepEqual(await found("export const Role = z.enum(['a', 'b']).enum;"), [['Role', "z.enum([\"a\", \"b\"])"]]);
  assert.deepEqual(await found('export const either = z.union([z.string(), z.number()]).options;'), [['either', 'z.union([z.string(), z.number()])']]);
});

test('the shape of an object in a variable is found by its fields', async () => {
  const own = async (line: string) => (await read("import { z } from 'zod';\n" + line + '\n')).entries.map(([name, , text]) => [name, text]);
  // The copies of the fields only tell on which line they are.
  assert.deepEqual(await own('export const shape = z.object({ id: z.string() }).shape;'), [['shape', 'shape'], ['shape.id', 'z.string()']]);
  assert.deepEqual(await own('export const tool = { input: z.object({ id: z.string() }).shape };'), [['tool', 'tool'], ['tool.input.id', 'z.string()']]);
  assert.deepEqual(await own('export const shape = { ...z.object({ id: z.string() }).shape };'), [['shape', 'shape'], ['shape.id', 'z.string()']]);
  assert.deepEqual(await own('export const shape = flag ? z.object({ id: z.string() }).shape : {};'), [['shape', 'shape'], ['shape.id', 'z.string()']]);
  assert.deepEqual(await own('export const id = z.object({ id: z.string().default("a"), other: z.string() }).shape.id.removeDefault();'), [['id', 'id']]);
});

test('what a schema is given may have schemas of its own', async () => {
  const texts = async (line: string) => (await read("import { z } from 'zod';\n" + line + '\n')).entries.map(([, , text]) => text);
  assert.deepEqual(await texts('export const f = (a: any) => z.array(z.string()).parse(a.map((one: unknown) => z.number().parse(one))).length;'), ['z.array(z.string())', 'z.number()']);
  assert.deepEqual(await texts('export const f = (a: unknown) => z.safeParse(z.object({ id: z.string() }), a).success;'), ['z.object({ id: z.string() })']);
  assert.deepEqual(await texts('export const f = (a: unknown) => z.parse(z.object({ id: z.string() }), a);'), ['z.object({ id: z.string() })']);
  assert.deepEqual(await texts("import { safeParse as check } from 'zod'; export const f = (a: unknown) => check(z.object({ id: z.string() }), a).success;"), ['z.object({ id: z.string() })']);
  assert.deepEqual(await texts('export const f = () => z.globalRegistry.get(z.string())?.title;'), ['z.string()']);
  // This can be any class. It is a schema if it is used like one.
  assert.deepEqual(await texts('export const f = () => Base.extend({ id: z.string() }).options;'), ['z.string()']);
  assert.deepEqual(await texts('export const f = (a: unknown) => Base.extend({ id: z.string() }).parse(a).id;'), ['Base.extend({ id: z.string() })']);
});

test('the fields that can be compared if the whole schema cannot', async () => {
  const { entries, local } = await read(`import { z } from 'zod';
export const f = (most: number, a: unknown) => z.object({
  id: z.string(),
  size: z.number().max(most),
}).parse(a).id;
`);
  assert.deepEqual(entries, [['f.id', 3, 'z.string()']]);
  assert.deepEqual(local, [2]);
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
  for (const head of [
    "const z = require('zod').z;", "const z = require('zod').default;", "const { z } = require('./zod.cjs');", "const z = require('./z.cjs');", "const z = require('./lib.cjs').z;", "const lib = require('./lib.cjs'); const { z } = lib;",
    "import z from './z';", "import * as z from './z';", "export const { z } = await import('./z');", "const { default: z } = await import('./z');", "const z = (await import('./lib')).z;",
    "import * as zod from 'zod'; const { z } = zod;", "import * as zod from 'zod'; export const z = zod.z;", "const zod = require('zod'); const { z } = zod;", "const zod = require('zod'); const z = zod.z;", "import * as zod from './zod'; const { z } = zod;",
    "const { z } = await import('zod');", "const z = await import('zod');", "const { default: { z } } = await import('zod');", "const { ZodError, ...z } = require('zod');",
    "const z = __importStar(require('zod'));", "const z = __importDefault(require('zod')).default;", "const z = __toESM(require('zod'));", "const z = __toESM(require('zod'), 1);", "const z = tslib_1.__importStar(require('zod'));", "const z = (0, tslib_1.__importStar)(require('zod'));",
    "const z = _interopRequireWildcard(require('zod'));", "const z = _interop_require_wildcard._(require('zod'));",
    "import { object, string } from 'zod'; const z = { object, string };", "import * as zod from 'zod'; const z = { string: zod.string };",
  ]) assert.deepEqual((await names(head + ' function f() { z.string(); }')).filter((name) => !/^(?:z|lib)$/.test(name)), ['f'], head);
  assert.deepEqual(await names("const zod_1 = __importDefault(require('zod')); function f() { zod_1.default.string(); }"), ['f']);
  assert.deepEqual(await names("const z_1 = __importDefault(require('./z')); function f() { z_1.default.string(); }"), ['z_1', 'f']);
  assert.deepEqual(await names("const lib_1 = require('./lib'); function f() { lib_1.z.coerce.number(); }"), ['lib_1', 'f']);
  assert.deepEqual(await names("import * as zod from 'zod'; const text = zod.string; const { object: shape } = zod; function f() { shape({ a: text() }); }"), ['f']);
});

test('what has the name of Zod, or comes from the same module, and is something else', async () => {
  // A copy of these would run a second time.
  for (const source of [
    "import * as zod from './zod'; app.post('/', zod.validateBody(1));", "import zod from './zod'; zod.connect().string();", "const zod = require('./zod'); zod.open();", "import * as lib from './lib'; lib.string(); lib.queue.z.push(1); lib.z.push(1);",
    "const { zoo } = require('./zod'); zoo.string();", "const zoo = wrap(require('zod')); zoo.string();", "import * as zod from 'zod'; const z = { zod, zoo }; z.string();", "const { z: zoo } = zebra; zoo.string();", "const zoo = { ...zebra }; zoo.string();",
  ]) assert.deepEqual((await read(source)).entries.filter(([, , text]) => text.includes('(')), [], source);
  // The module can also hold the schemas themselves.
  assert.deepEqual(await names("import * as zod from './zod'; export const User = zod.User; export const { Post } = zod; app.post('/', zod.User.optional());"), ['User', 'Post', 'post("/")']);
});

test('a function that gets Zod on its own', async () => {
  for (const line of ["const { z } = await import('zod');", "const z = require('zod').z;", "const { z } = require('./zod.cjs');", "const zod = await import('zod'), { z } = zod;"]) {
    assert.deepEqual(await read(`export async function f() {\n  ${line}\n  return z.object({ a: z.string() });\n}\nfunction g(z: any) {\n  z.string();\n}\n`), { entries: [], local: [3] }, line);
  }
});

test('schemas made from other schemas', async () => {
  const source = "import { User } from './user'; export function f() { User.omit({ id: true }).parse(1); User.parse(1); list.pick(1).run(); }";
  const { entries } = await read(source);
  assert.deepEqual(entries.map(([, , text]) => text), ['User.omit({ id: true })', 'list.pick(1)']);
});

test('schemas made from other schemas with a method that other things have as well', async () => {
  const head = "import { z } from 'zod';\nimport { Email, User, limits, queue, limiter } from 'shop-kit';\nimport * as kit from 'shop-kit';\nconst { Sku } = require('shop-kit');\nconst Item = z.object({ sku: z.string() });\n";
  const own = async (line: string) => (await read(head + line + '\n')).entries.filter(([, at]) => at > 5).map(([name, , text]) => [name, text]);
  for (const text of [
    'Email.array().max(100)', 'Email.refine((text) => text !== "x")', 'Email.refine(isFine)', 'Email.transform((text) => text.length)', 'Email.default("a")', 'Email.max(9)', 'Email.max(9).nullish()',
    'Email.or(z.number())', 'Email.and(User)', 'Email.catch("a")', 'Email.trim()', 'Sku.max(9)', 'kit.Email.max(9)', 'User.shape.name.max(9)', 'Item.array().max(100)', 'Item.and(z.object({ id: z.string() }))',
  ]) assert.deepEqual((await own(`app.post('/items', ${text});`))[0], ['post("/items")', text]);
  assert.deepEqual(await own('export const f = (input: unknown) => Item.array().max(9).parse(input);'), [['f', 'Item.array().max(9)']]);
  // A variable is handed over anyway, and so is what is exported without a name.
  assert.deepEqual(await own('export const Emails = Email.array().max(9);'), [['Emails', 'Emails']]);
  assert.deepEqual(await own('export default Email.array().max(9);'), [['default', '__stillparses_itself.default']]);
  // These cannot be meant for a schema.
  for (const text of ['Email.array("photos")', 'limits.max([1, 2])', 'limits.max(list, (one) => one.size)', 'queue.pipe("a")', 'limiter.check("a")', 'limits.or("a", "b")', 'Math.max(1, 2)', 'unknown.max(9)', 'Email.parse("a").trim()']) assert.deepEqual(await own(`run(${text});`), [], text);
  // This is another "Email", and this schema depends on what is around it.
  assert.deepEqual(await read(head + 'export function f(Email: string) { return Email.trim(); }\n').then(({ local, entries }) => [local, entries.length]), [[], 1]);
});

/** What instrument() says about each schema apart from its name. */
async function told(source: string): Promise<{ name: string; likely: boolean; base?: string; within: string[] }[]> {
  const result = await instrument(source, 'src/module.ts', 'src/module.ts');
  let handed: Entry[] = [];
  new Function('globalThis', result.slice(0, -source.length).replace(/^import .*?;/, ''))({ __stillparses: (_: string, entries: Entry[]) => (handed = entries) });
  return handed.map(([name, , , likely, , , , base, within = []]) => ({ name, likely, base: base && String(base), within: within.map(String) }));
}

test('what has to be a schema for a copy to be made, and what must not be one', async () => {
  const source = "import { z } from 'zod'; import { Email, User } from './user'; app.post('/', Email.max(9)); app.put('/', User.shape.name.or(z.string())); app.patch('/', z.string().max(9), User.omit({ id: true }));";
  assert.deepEqual((await told(source)).map(({ name, base, within }) => [name, base, within]), [
    ['post("/")', '() => (Email)', []],
    ['put("/")', '() => (User.shape.name)', []],
    // If the name is one of a schema, this is a part of what comes before it.
    ['put("/").or', undefined, ['() => (User.shape.name)']],
    ['patch("/")', undefined, []],
    ['patch("/")', undefined, []],
  ]);
  // What a function does with a schema of its own is another matter.
  const code = "import { z } from 'zod'; import { User } from './user'; app.post('/', User.transform((user) => z.string().max(9).parse(user.name)));";
  assert.deepEqual((await told(code)).map(({ base, within }) => [base, within]), [['() => (User)', []], [undefined, []]]);
});

test('variables that look like a schema because of what they are made from', async () => {
  const likely = async (text: string) => (await told("import { z } from 'zod'; import { Email, User, Other, limits } from 'shop-kit'; import * as kit from 'shop-kit'; import _ from 'lodash'; import { gt } from 'semver'; const Local = z.string(); const made = new Limits(); export const it = " + text + ';')).find(({ name }) => name === 'it')?.likely;
  for (const text of ['Email.optional()', 'Email.nullable()', 'Email.array().max(9)', 'Email.max(9)', 'Email.transform((text) => text.length)', 'Email.max(9).nullish()', 'Email.catch("a")', 'Email.trim().max(9)', 'Email.describe("To").max(9)', 'Email.pipe(Other)', 'Email.pipe(z.string())', 'User.partial().refine(isFine)', 'User.extend({ to: Email })', 'User.merge(Other)', 'kit.Email.max(9)', 'Local.max(9)']) assert.equal(await likely(text), true, text);
  // A stand-in takes the place of the package at first, so all that there is to go by is the source.
  for (const text of ['_.max(list)', '_.merge(one)', '_.pick(one, ["a"])', 'kit.max(9)', 'User.extend({ name: "a", run() {} })', 'Email.optional(Other)', 'made.max(9)', 'limits.get("a").max(9)', 'limits.catch(() => {})', 'limits.includes("a")', 'limits.trim()', 'limits.step("one")', 'limits.meta({ route: "/" })', 'limits.meta({ route: "/" }).input(z)', '_.partial()', 'limits.name.toLowerCase().startsWith("a")', 'limits.pipe(map(run))', 'limits.duration(150)']) assert.equal(await likely(text), false, text);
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
