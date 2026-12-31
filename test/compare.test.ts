import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInThisContext } from 'node:vm';
import { z } from 'zod';
import * as mini from 'zod/mini';
import { z as z3 } from 'zod/v3';
import { ask, TooSlow } from '../src/ask.ts';
import { compare, count, type Finding, type Options } from '../src/compare.ts';
import { differences, look } from '../src/look.ts';
import { Reader, type Model, type Schema } from '../src/model.ts';
import { troubles } from '../src/report.ts';
import { ANY } from '../src/show.ts';
import { standIn } from '../src/stand-in.ts';
import { install, restart } from '../src/steady.ts';

// The command does this before it loads anything, so that chance and the clock are the same for both versions.
install();

type Expected = [kind: Finding['kind'], path: string, payload: string, reason?: RegExp];

const run = (older: unknown, newer: unknown, options?: Options) => compare(older as Schema, newer as Schema, options);

async function expect(older: unknown, newer: unknown, ...expected: Expected[]): Promise<void> {
  const { findings } = await run(older, newer);
  const found = findings.map(({ kind, path, short }) => [kind, path, short]);
  assert.deepEqual(new Set(found.map(String)), new Set(expected.map(([kind, path, payload]) => String([kind, path, payload]))), JSON.stringify(findings, null, 2));
  for (const [kind, path, payload, reason] of expected) {
    if (reason) assert.match(findings.find((one) => one.kind === kind && one.path === path && one.short === payload)!.reason, reason);
  }
}

test('a union of a version of Zod 3 that asks its options in another way', () => {
  const option: any = { _def: { typeName: 'ZodString' }, _parse: (...input: unknown[]) => input };
  new Reader('3.8.2').read({ _def: { typeName: 'ZodUnion', options: [option] } } as unknown as Schema);
  // First it was the context and the value. Later it was one object, in which the issues had another place.
  assert.deepEqual(option._parse({ path: [] }, 'a', 'string'), [{ path: [] }, 'a', 'string']);
  assert.deepEqual(option._parse({ data: 'a', path: [], parent: { issues: [] } }), [{ data: 'a', path: [], parent: { issues: [] } }]);
});

// What Zod 3 and Zod 4 have in common.
for (const [version, z] of [['Zod 4', (await import('zod')).z], ['Zod 3', z3]] as [string, any][]) {
  test(version + ': the same definition is not run at all', async () => {
    const schema = () => z.object({ id: z.string().uuid(), tags: z.array(z.enum(['a', 'b'])).max(5), at: z.coerce.date(), more: z.record(z.string(), z.number()).optional() }).strict();
    assert.deepEqual(await run(schema(), schema()), { same: true, payloads: 0, accepted: 0, recorded: 0, findings: [], missing: [], stopped: false, hollow: false, hidden: [], rejected: [], beyond: [], cut: false });
  });

  test(version + ': recorded payloads for the same definition', async () => {
    const schema = () => z.object({ name: z.string().max(5) });
    const recorded = [{ name: 'Ann' }, { name: 'Ann' }, { name: 'Bob', id: 7 }, { name: 'Alexander' }, { total: 1 }];
    // They are counted later, so until then it says that not all of them were tried.
    const { same, stopped } = await run(schema(), schema(), { recorded });
    assert.deepEqual([same, stopped], [true, true]);
    assert.deepEqual(await count(schema(), recorded, Infinity), { recorded: 2, stopped: false });
    assert.deepEqual(await count(schema(), recorded, 0), { recorded: 0, stopped: true });
    const deep = JSON.parse('['.repeat(20_000) + ']'.repeat(20_000)) as unknown;
    assert.deepEqual(await count(schema(), [deep, ...recorded], Infinity), { recorded: 2, stopped: true });
  });

  test(version + ': a new optional field is no trouble', () => expect(z.object({ a: z.string() }), z.object({ a: z.string(), b: z.string().optional() })));

  test(version + ': a field with the name of a stand-in', async () => {
    // Someone went through the columns of a table that was not there, and made a schema of each.
    const row = (more: object, most: number) => z.object({ id: z.string().max(most), [String(standIn('tables'))]: z.string().optional(), ...more }).strict();
    const { findings, missing } = await run(row({}, 9), z.object({ id: z.string().max(5) }).strict());
    assert.deepEqual([findings.map(({ payload }) => payload), missing], [['{"id":"aaaaaa"}'], ['tables']]);
  });

  test(version + ': another value in .catch(), next to a field of the same type that has one, too', async () => {
    const field = (make: (value: any) => unknown, value: unknown) => z.object({ same: make(value), other: make(value) });
    const cases: [make: (value: any) => unknown, before: unknown, after: unknown][] = [
      [(value) => z.boolean().optional().catch(value), true, false],
      [(value) => z.number().nullish().catch(value), 20, 50],
      [(value) => z.number().default(1).catch(value), 1, 50],
      [(value) => z.number().catch(value).optional(), 20, 50],
      [(value) => z.coerce.number().int().min(1).optional().catch(value), 20, 50],
      [(value) => z.enum(['new', 'old']).optional().catch(value), 'new', 'old'],
      [(value) => z.array(z.string().catch(value)), 'x', 'y'],
      [(value) => z.record(z.string(), z.number().catch(value)), 1, 50],
      // Values that JSON does not have, or does not tell apart.
      [(value) => z.number().nullish().catch(value), undefined, null],
      [(value) => z.date().nullish().catch(value), new Date(0), new Date(1)],
      [(value) => z.array(z.number()).optional().catch(value), [], [1]],
    ];
    for (const [index, [make, before, after]] of cases.entries()) {
      const { findings } = await run(field(make, before), z.object({ same: make(before), other: make(after) }));
      assert.deepEqual(findings.map(({ kind, path }) => kind + ' ' + path.replace(/\W.*/, '')), ['changed other'], index + ' ' + JSON.stringify(findings));
    }
  });

  test(version + ': another value in .catch(), after a schema with a field of the same type', async () => {
    const schema = (name: string, value: boolean) => z.object({ [name]: z.boolean().optional().catch(value) });
    await expect(schema('open', true), schema('open', true));
    await expect(schema('compact', true), schema('compact', false), ['changed', 'compact', '{"compact":1}']);
  });

  test(version + ': instances of a class', () => {
    const row = (name: unknown) => z.object({ key: z.instanceof(Uint8Array), file: z.instanceof(File).nullable(), name });
    return expect(row(z.string()), row(z.string().max(5)), ['rejected', 'name', '{"key":Buffer.from("a"),"file":null,"name":"aaaaaa"}']);
  });

  test(version + ': a place for which there is no value', async () => {
    class Money {}
    const price = z.custom((value: unknown) => value instanceof Money);
    const item = (most: number) => z.object({ name: z.string().max(most), price });
    const isHollow = async (make: (most: number) => unknown) => (await run(make(9), make(5))).hollow;
    assert.equal(await isHollow((most) => z.object({ items: z.array(item(most)) })), true);
    assert.equal(await isHollow((most) => z.object({ a: z.object({ b: z.union([z.string(), item(most)]) }) })), true);
    // Nothing is missed if it is the same in both versions, if no data has it, or if it is what a function makes.
    const same = item(9);
    const never = () => ({ gone: z.never().optional(), done: z.function().optional(), soon: z.promise(z.string()).optional() });
    assert.equal(await isHollow((most) => z.object({ items: z.array(same), other: z.union([z.number(), same]), more: z.string().max(most), ...never() })), false);
    assert.equal(await isHollow((most) => z.string().max(most).transform(() => new Money()).pipe(price)), false);
    assert.equal(await isHollow((most) => z.preprocess((value: unknown) => String(value).trim(), z.string().max(most))), false);
  });

  test(version + ': a class that has another number', async () => {
    class Money2 { amount: number; constructor(amount: number) { this.amount = amount; } }
    class Money3 { amount: number; constructor(amount: number) { this.amount = amount; } }
    const [one, two] = [Money2, Money3];
    await expect(z.number().transform((amount: number) => new one(amount)), z.number().transform((amount: number) => new two(amount)));
    // Anything can have a field of this name.
    await expect(z.number().transform(() => new one({ constructor: 1 } as any)), z.number().transform(() => new two({ constructor: 1 } as any)));
    await expect(z.literal(1).transform((amount: number) => new one(amount)), z.literal(1).transform((amount: number) => new two(amount + 1)), ['changed', '', '1', /^Money2 {"amount":1} is now Money3 {"amount":2}$/]);
  });

  // Each of them makes a result of the same fields that is not a plain object.
  class User { constructor(fields: object) { Object.assign(this, fields); } }
  const holders: [string, (user: any) => unknown][] = [
    ['a Map', (user) => z.array(user).transform((all: any[]) => new Map(all.map((one) => [one.id, one])))],
    ['a Set', (user) => user.transform((one: object) => ({ all: new Set([one]) }))],
    ['an instance', (user) => user.transform((one: object) => new User(one))],
    ['instances in a Map', (user) => z.array(user).transform((all: any[]) => new Map(all.map((one) => [one.id, new User(one)])))],
    ['z.map()', (user) => z.map(z.string(), user.refine(() => true))],
    ['the keys of z.map()', (user) => z.map(user.refine(() => true), z.string())],
    ['z.set()', (user) => z.set(user.refine(() => true))],
  ];
  for (const [name, hold] of holders) {
    const changes = async (older: unknown, newer: unknown) => (await run(hold(older), hold(newer))).findings.filter(({ kind }) => kind === 'changed').map(({ reason }) => reason).join();
    const reasons = (older: object, newer: object) => changes(z.object(older), z.object(newer));

    test(version + ': fields in another order, or more of them, in ' + name, async () => {
      const [id, text, role] = [z.string(), z.string(), z.string().default('user')];
      assert.equal(await reasons({ id, text }, { text, id }), '');
      assert.equal(await reasons({ id }, { id, role }), '');
      const copied = z.object({ id, note: z.string().optional() }).transform(({ id, note }: any) => ({ id, note }));
      assert.equal(await changes(z.object({ id }), copied), '');
    });

    test(version + ': a real change in ' + name, async () => {
      const id = z.string();
      assert.match(await reasons({ id, role: z.string().default('user') }, { id, role: z.string().default('guest') }), /"user".* is now .*"guest"/);
      assert.match(await reasons({ id, text: z.string() }, { id }), /is now/);
      assert.match(await reasons({ id, text: z.string() }, { id, text: z.string().trim() }), /" ".* is now .*""/);
    });
  }

  test(version + ': the path of a change in a Map', () => {
    const map = (to: string) => z.map(z.string(), z.object({ id: z.string(), to: z.string().default(to) }));
    return expect(map('x'), map('y'), ['changed', '*.to', 'new Map([["a",{"id":"a"}]])', /^"x" is now "y"$/]);
  });

  test(version + ': a field that had no value and has a default now, in z.map(), z.set() and an instance', async () => {
    const [older, newer] = [z.string().optional(), z.string().default('user')].map((role) => z.object({ id: z.string(), role }));
    await expect(z.map(z.string(), older), z.map(z.string(), newer), ['changed', '*.role', 'new Map([["a",{"id":"a"}]])', /^was missing, is now "user"$/]);
    await expect(z.set(older), z.set(newer), ['changed', '', 'new Set([{"id":"a"}])', /"role":"user"/]);
    const user = (schema: any) => schema.transform((fields: object) => new User(fields));
    await expect(user(older), user(newer), ['changed', '', '{"id":"a"}', /^User {"id":"a"} is now User {"id":"a","role":"user"}$/]);
  });

  test(version + ': undeclared keys that are kept now, in z.map(), z.set() and an instance', async () => {
    const user = z.object({ id: z.string() });
    for (const hold of [(one: any) => z.map(z.string(), one), (one: any) => z.set(one), (one: any) => one.transform((fields: object) => new User(fields))]) {
      const { findings } = await run(hold(user), hold(user.passthrough()));
      assert.deepEqual(findings.map(({ kind }) => kind), ['changed']);
    }
  });

  test(version + ': a Map with other keys, a Set with other items, and more bytes', async () => {
    const made = (make: (text: string) => unknown) => z.string().transform(make);
    const differ = async (one: (text: string) => unknown, two: (text: string) => unknown) => assert.equal((await run(made(one), made(two))).findings.length, 1);
    await differ((text) => new Map([[text, 1]]), (text) => new Map([[text + '!', 1]]));
    await differ(() => new Map<unknown, number>([[1, 1]]), () => new Map<unknown, number>([['1', 1]]));
    await differ(() => new Map([['a,b', 1], ['c', 1]]), () => new Map([['a', 1], ['b,c', 1]]));
    await differ(() => new Map([['a', 1]]), () => new Map([['a', 1], ['b', 1]]));
    await differ((text) => new Set([text]), (text) => new Set([text + '!']));
    await differ((text) => new Set([text]), (text) => new Set([text, text + '!']));
    await differ(() => new Uint8Array([1]), () => new Uint8Array([1, 2]));
    // Here undefined is an item, and not a field that is missing.
    await differ(() => new Set([undefined]), () => new Set(['a']));
    await differ(() => new Map([[undefined, 1]]), () => new Map([['a', 1]]));
    await differ(() => new Map([['a', undefined]]), () => new Map([['a', 1]]));
  });

  test(version + ': a new default in a key, an option of a union and a class with more than its fields', async () => {
    const count = async (older: unknown, newer: unknown) => (await run(older, newer)).findings.length;
    const [before, after] = [z.string().optional(), z.string().default('user')];
    const row = (role: unknown) => z.object({ id: z.string(), role });
    assert.equal(await count(z.map(row(before), z.number()), z.map(row(after), z.number())), 1);
    const event = (y: unknown) => z.union([z.object({ type: z.literal('a'), data: z.object({ x: z.string() }) }), z.object({ type: z.literal('b'), data: z.object({ y }) })]);
    assert.equal(await count(z.set(event(before)), z.set(event(after))), 1);
    assert.equal(await count(z.map(z.date(), event(before)), z.map(z.date(), event(after))), 1);
    class Day extends Date { zone = 'UTC'; }
    class Names extends Map<string, number> { title = 'names'; }
    class Tags extends Set<string> { title = 'tags'; }
    const made = (make: () => unknown) => z.string().transform(make);
    assert.equal(await count(made(() => new Day(0)), made(() => new Day(86_400_000))), 1);
    assert.equal(await count(made(() => new Names([['a', 1]])), made(() => new Names([['a', 1], ['b', 2]]))), 1);
    assert.equal(await count(made(() => new Tags(['a'])), made(() => new Tags(['a', 'b']))), 1);
  });

  test(version + ': a change in a Map that a function makes is one finding', async () => {
    const byId = (name: any, check: (list: any) => any = (list) => list) => check(z.array(z.object({ id: z.string(), name }))).transform((all: any[]) => new Map(all.map((one) => [one.id, one])));
    const upper = z.string().transform((text: string) => text.toUpperCase());
    const recorded = Array.from({ length: 50 }, (_, index) => [{ id: 'id' + index, name: 'a' }]);
    const { findings } = await run(byId(z.string()), byId(upper), { recorded });
    assert.deepEqual(findings.map(({ kind, path }) => [kind, path]), [['changed', '']]);
    // Nothing is known about it if only the old version has a rule for the list that was left out.
    const rule: any = standIn('rules');
    const checked = (list: any) => list.refine((all: unknown) => rule.check(all) === true);
    const { findings: none, missing } = await run(byId(z.string(), checked), byId(upper));
    assert.deepEqual([none, missing], [[], ['rules']]);
  });

  test(version + ': JSON in a text', async () => {
    const parsed = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);
    const form = (size: unknown) => z.object({ data: z.preprocess(parsed, z.object({ size })) });
    const { findings } = await run(form(z.number()), form(z.number().int()));
    const found = findings.map(({ path, payload, values }) => [path, payload, values]);
    assert.deepEqual(found.find(([, payload]) => payload!.includes('0.')), ['data.size', '{"data":{"size":0.1}}', ['number']]);
  });

  test(version + ': a new optional field further in', async () => {
    const parse = (text: string) => JSON.parse(text);
    const ifText = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);
    const text = (inner: unknown, read: (text: string) => unknown = parse) => z.string().transform(read).pipe(inner);
    const row = (more: object = {}, to: unknown = z.string()) => z.object({ to, ...more });
    const cc = { cc: z.string().optional() };
    const places: ((inner: unknown) => unknown)[] = [
      text,
      (inner) => z.map(z.string(), inner),
      (inner) => z.map(inner, z.string()),
      (inner) => z.set(inner),
      (inner) => z.preprocess(ifText, inner),
      (inner) => z.object({ job: text(inner) }),
      (inner) => text(z.object({ jobs: z.array(inner) })),
      (inner) => text(z.object({ job: text(inner) })),
      (inner) => text(inner).transform((job: unknown) => job),
      (inner) => z.union([inner, text(inner)]),
      ...(z.codec ? [(inner: unknown) => z.codec(z.string(), inner, { decode: parse, encode: (value: unknown) => JSON.stringify(value) })] : []),
    ];
    const mail = (more = {}) => row(more).transform((one: { to: string; cc?: string }) => ({ to: one.cc ? one.cc + '!' : one.to }));
    for (const place of places) {
      await expect(place(row()), place(row(cc)));
      await expect(place(mail()), place(mail(cc)));
    }
    await expect(text(row()), text(row({ cc: z.string().default('a') })));
    // A text that may hold the same schema again has no end.
    const nested = (more: object): unknown => {
      const node: unknown = z.lazy(() => z.union([row({ ...more, next: (node as any).optional() }), text(node)]));
      return node;
    };
    await expect(nested({}), nested(cc));

    // Everything else is still found, and so is a key that the function makes or reads.
    await expect(text(row()), text(row(cc, z.string().max(5))), ['rejected', 'to', '"{\\"to\\":\\"aaaaaa\\"}"']);
    await expect(text(row({}, z.enum(['a', 'b']))), text(row(cc, z.enum(['a']))), ['rejected', 'to', '"{\\"to\\":\\"b\\"}"']);
    await expect(text(row()), text(row(cc, z.number())), ['rejected', 'to', '"{\\"to\\":\\"\\"}"'], ['accepted', 'to', '"{\\"to\\":0}"']);
    await expect(text(row()), text(row({ ...cc, id: z.string() })), ['rejected', 'id', '"{\\"to\\":\\"\\"}"']);
    await expect(text(row()), text(row(cc).strict()), ['rejected', '', '"{\\"to\\":\\"a\\",\\"undeclaredKey\\":1}"']);
    const made = (id: string) => ({ id, extra: 1 });
    await expect(text(z.object({ id: z.string() }), made), text(z.object({ id: z.string(), extra: z.string().optional() }), made), ['rejected', 'extra', '"a"']);
    const renamed = text(row(), (text) => ({ to: JSON.parse(text).cc }));
    assert.ok((await run(renamed, text(z.object({ cc: z.string().max(5) })))).findings.some(({ kind, path }) => kind === 'rejected' && path === 'cc'));
    const either = text(row(), (text) => ({ to: JSON.parse(text).cc ?? JSON.parse(text).to }));
    await expect(either, text(row(cc)), ['changed', 'to', '"{\\"to\\":\\"a\\",\\"cc\\":\\"\\"}"'], ['rejected', 'to', '"{\\"cc\\":\\"a\\"}"']);
    await expect(text(row().passthrough()), text(row(cc).passthrough()));
    const map = (inner: unknown) => z.map(z.string(), inner);
    await expect(map(row()), map(row(cc, z.string().max(5))), ['rejected', '*.to', 'new Map([["a",{"to":"aaaaaa"}]])']);
    await expect(map(row()), map(row(cc).strict()), ['rejected', '*', 'new Map([["a",{"to":"a","undeclaredKey":1}]])']);

    // A payload that was given is evidence, whatever is in it.
    const { findings } = await run(text(row()), text(row(cc)), { recorded: ['{"to":"a","cc":0}'] });
    assert.deepEqual(findings.map(({ kind, path }) => [kind, path]), [['rejected', 'cc']]);
    const given = await run(map(row()), map(row(cc)), { recorded: [new Map([['a', { to: 'a', cc: 0 }]])] });
    assert.deepEqual(given.findings.map(({ kind, path }) => [kind, path]), [['rejected', '*.cc']]);
  });

  test(version + ': a new required field', () =>
    expect(z.object({ a: z.string() }), z.object({ a: z.string(), b: z.string() }), ['rejected', 'b', '{"a":"a"}']));

  test(version + ': a removed field', () =>
    expect(z.object({ a: z.string(), b: z.string().optional() }), z.object({ a: z.string() }), ['changed', 'b', '{"a":"a","b":"a"}', /dropped/]));

  test(version + ': a smaller list of choices, with everything that left it', async () => {
    const { findings } = await run(z.object({ scope: z.enum(['read', 'write', 'all']) }), z.object({ scope: z.enum(['all']) }));
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.payload, '{"scope":"read"}');
    assert.deepEqual(findings[0]!.values, ['"read"', '"write"']);
    // If any text was fine before, there is no such list.
    const free = await run(z.object({ scope: z.string() }), z.object({ scope: z.enum(['all']) }));
    assert.deepEqual(free.findings.map(({ payload, values }) => [payload, values]), [['{"scope":"a"}', []]]);
    const empty = await run(z.object({ scope: z.enum(['read', 'write', 'all']).nullable() }), z.object({ scope: z.enum(['all']).nullable() }));
    assert.deepEqual(empty.findings.map(({ values }) => values), [['"read"', '"write"']]);
  });

  test(version + ': limits, however large', async () => {
    await expect(z.object({ s: z.string() }), z.object({ s: z.string().max(80) }), ['rejected', 's', '{"s":"a".repeat(81)}']);
    await expect(z.object({ s: z.string().max(200_000) }), z.object({ s: z.string().max(100_000) }), ['rejected', 's', '{"s":"a".repeat(100001)}']);
    await expect(z.object({ s: z.string().max(12_000_000) }), z.object({ s: z.string().max(10_000_000) }), ['rejected', 's', '{"s":"a".repeat(10000001)}']);
    await expect(z.string().min(1), z.string().min(3), ['rejected', '', '"a"']);
    await expect(z.array(z.boolean()), z.array(z.boolean()).max(10), ['rejected', '', 'Array(11).fill(true)']);
    await expect(z.number(), z.number().positive(), ['rejected', '', '0']);
    await expect(z.number(), z.number().lt(1234.5), ['rejected', '', '1235']);
    await expect(z.number(), z.number().multipleOf(0.25), ['rejected', '', '0.1']);
  });

  // The function of a refine is hidden in one of Zod 3, so the command takes the numbers from the code around it.
  const mentioning = (...numbers: number[]): Options => ({ constants: numbers.flatMap((number) => [number, number + 1, number - 1]) });

  test(version + ': large limits on text that has to look like something', async () => {
    const png = z.string().regex(/^data:image\/png;base64,/);
    await expect(png.max(5_000_000), png.max(2_000_000), ['rejected', '', '"data:image/png;base64" + ",".repeat(1999980)']);
    await expect(png.max(5 * 1024 * 1024), png.max(1024 * 1024), ['rejected', '', '"data:image/png;base64" + ",".repeat(1048556)']);
    await expect(png, png.max(2_000_000), ['rejected', '', '"data:image/png;base64" + ",".repeat(1999980)']);
    await expect(z.string().url().max(5_000_000), z.string().url().max(2_000_000), ['rejected', '', '"https://example.co" + "m".repeat(1999983)']);
    const isData = (text: string) => text.startsWith('data:');
    for (const limited of [(text: any) => text.email(), (text: any) => text.regex(/^\d+$/), (text: any) => text.refine(isData)]) {
      const { findings } = await run(limited(z.string().max(5_000_000)), limited(z.string().max(2_000_000)), { constants: ['data:'] });
      assert.deepEqual(findings.map(({ kind, path }) => [kind, path]), [['rejected', '']]);
    }
    for (const limited of [(text: any) => text.base64(), (text: any) => text.base64url(), (text: any) => text.time?.() ?? text]) {
      const { findings } = await run(limited(z.string().max(5_000_000)), limited(z.string().max(2_000_000)));
      assert.deepEqual(findings.map(({ kind, path }) => [kind, path]), [['rejected', '']]);
    }
    // Here it has to be aaaa, although the pattern does not allow that.
    const prefixed = (most: number) => z.string().transform((text: string) => 'data:' + text).pipe(z.string().regex(/^data:[a-z]*$/).max(most));
    await expect(prefixed(5_000_000), prefixed(2_000_000), ['rejected', '', '"a".repeat(1999996)']);
    // Neither field can have the text without the other one.
    const signUp = (most: number) => z.object({ password: z.string().max(most), repeated: z.string().max(most) }).refine((user: any) => user.password === user.repeated);
    const twice = await run(signUp(5_000_000), signUp(2_000_000));
    assert.deepEqual(twice.findings.map(({ kind, path }) => [kind, path]), [['rejected', 'password'], ['rejected', 'repeated']]);
    // Another field has the same ordinary value, but does not take a long one.
    const form = (most: number) => z.object({ name: z.string().min(1).max(100), password: z.string().max(most), repeated: z.string().max(most) }).refine((user: any) => user.password === user.repeated);
    const three = await run(form(5_000_000), form(2_000_000));
    assert.deepEqual(three.findings.map(({ kind, path }) => [kind, path]), [['rejected', 'password'], ['rejected', 'repeated']]);
    // The rule is only broken by both of them together.
    const post = z.object({ title: z.string().max(2_000_000), body: z.string().max(2_000_000) });
    const { findings: both } = await run(post, post.refine((post: any) => post.title.length + post.body.length <= 3_000_000));
    assert.deepEqual(both.map(({ kind, path }) => [kind, path]), [['rejected', '']]);
    const { findings: [longer] } = await run(png.min(2_000_000), png.min(5_000_000));
    assert.equal(longer?.kind, 'rejected');
    const { findings, beyond } = await run(png.max(50_000_000), png.max(30_000_000));
    assert.deepEqual([findings, beyond.sort()], [[], [30_000_000, 50_000_000]]);
  });

  test(version + ': large limits in a rule', async () => {
    const rejected = async (older: unknown, newer: unknown, numbers: number[], ...payloads: string[]) => {
      const { findings } = await run(older, newer, mentioning(...numbers));
      assert.deepEqual(findings.map(({ kind, short }) => [kind, short]), payloads.map((payload) => ['rejected', payload]));
    };
    const text = z.string();
    const [texts, items] = [[5_000_000, 2_000_000], [5_000, 2_000]];
    await rejected(text.refine((text: string) => text.length <= 5_000_000), text.refine((text: string) => text.length <= 2_000_000), texts, '"a".repeat(2000001)');
    // A message is compared without the texts of the payload, however long they are.
    await rejected(text, text.refine((text: string) => text.length <= 8_000_000), [8_000_000], '"a".repeat(8000001)');
    await rejected(text.regex(/^data:/), text.regex(/^data:/).refine((text: string) => text.length <= 2_000_000), [2_000_000], '"data" + ":".repeat(1999997)');
    const list = z.array(text);
    await rejected(list.refine((ids: string[]) => ids.length <= 5_000), list.refine((ids: string[]) => ids.length <= 2_000), items, 'Array(2001).fill("a")');
    await rejected(list, list.refine((ids: string[]) => ids.length <= 5_000), [5_000], 'Array(5001).fill("a")');
    await rejected(list, list.refine((ids: string[]) => ids.length <= 1_000), [1_000], 'Array(1001).fill("a")');
    // Two limits next to each other.
    await rejected(text.refine((text: string) => text.length < 2_000_001), text.refine((text: string) => text.length < 2_000_000), [2_000_001, 2_000_000], '"a".repeat(2000000)');
    await rejected(list.refine((ids: string[]) => ids.length < 2_001), list.refine((ids: string[]) => ids.length < 2_000), [2_001, 2_000], 'Array(2000).fill("a")');
    const post = z.object({ name: text, body: text, tags: list });
    await rejected(post.refine((post: any) => post.body.length <= 5_000_000), post.refine((post: any) => post.body.length <= 2_000_000), texts, '{"name":"a","body":"a".repeat(2000001),"tags":[]}');
    const few = (post: any, context: any) => void (post.tags.length > 2_000 && context.addIssue({ code: 'custom', path: ['tags'], message: 'Too many' }));
    await rejected(post, post.superRefine(few), [2_000], '{"name":"a","body":"a","tags":Array(2001).fill("a")}');
    const record = z.record(z.string(), z.number());
    await rejected(record.refine((all: object) => Object.keys(all).length <= 5_000), record.refine((all: object) => Object.keys(all).length <= 2_000), [...items, ...texts], 'Object.fromEntries(Array.from({length:2001},(_,i)=>["a"+i,1]))');
    // To make many keys, many texts are tried as one, and that is not to take the place of trying them later.
    const keys = z.record(z.string(), z.string());
    const { findings: [key] } = await run(keys.refine((all: object) => Object.keys(all).every((key) => key.length <= 5_000_000)), keys.refine((all: object) => Object.keys(all).every((key) => key.length <= 2_000_000)), mentioning(...texts, 500));
    assert.equal(key?.kind, 'rejected');
  });

  test(version + ': a large number in a rule for an object with many texts', async () => {
    const texts = Object.fromEntries(Array.from({ length: 14 }, (_, index) => ['f' + index, z.string()]));
    const booking = (most: number) => z.object({ ...texts, from: z.string(), to: z.string(), note: z.string().max(most) });
    const isLong = ({ from, to }: any) => !(Date.parse(to) - Date.parse(from) < 3_600_000);
    const { findings, stopped, beyond } = await run(booking(9).refine(isLong), booking(5).refine(isLong), mentioning(3_600_000));
    assert.deepEqual([findings.map(({ kind, path }) => [kind, path]), stopped, beyond], [[['rejected', 'note']], false, []]);
    // What a transform gets is no text, and to spread one with millions of characters takes seconds.
    let longest = 0;
    const spread = (most: number) => z.object({ name: z.string().max(most), from: z.string() }).transform((event: any) => ((longest = Math.max(longest, event.length ?? 0)), { ...event, hour: 3_600_000 }));
    const { findings: [name] } = await run(spread(9), spread(5), mentioning(3_600_000));
    assert.deepEqual([name?.path, longest <= 1_000_000], ['name', true]);
    // With so many that there is no room for all of them, the others are listed, and nothing else is lost.
    const isOdd = ({ f0 }: any) => ![19_000_000, 18_000_000, 17_000_000, 16_000_000].includes(f0.length);
    const more = await run(booking(9).refine(isOdd), booking(5).refine(isOdd), mentioning(19_000_000, 18_000_000, 17_000_000, 16_000_000));
    assert.deepEqual([more.findings.map(({ kind, path }) => [kind, path]), more.stopped], [[['rejected', 'note']], false]);
    assert.ok(more.beyond.length && more.beyond.every((limit) => [19_000_000, 18_000_000, 17_000_000, 16_000_000].includes(limit)), String(more.beyond));
  });

  test(version + ': a number between two limits, or between two steps', async () => {
    const rejected = (older: unknown, newer: unknown, payload: string, path = '') => expect(older, newer, ['rejected', path, payload]);
    await rejected(z.number().positive(), z.number().min(0.01), '0.005');
    await rejected(z.number().lt(1), z.number().max(0.95), '0.955');
    await rejected(z.number().min(0).lt(100), z.number().min(0).max(99.9), '99.95');
    await rejected(z.number().gt(0), z.number().gt(0.000001), '5e-7');
    await rejected(z.number().min(5), z.number().min(5).multipleOf(0.01), '5.005');
    await rejected(z.number().max(-5), z.number().max(-5).multipleOf(0.01), '-5.005');
    await rejected(z.number().min(1).max(5), z.number().min(1).max(5).multipleOf(0.5), '1.25');
    await rejected(z.number().min(1).max(5).multipleOf(0.25), z.number().min(1).max(5).multipleOf(0.5), '1.25');
    await rejected(z.number().min(1000).multipleOf(100), z.number().min(1000).multipleOf(500), '1100');
    // The first multiple is not allowed, and the second one is fine in both versions.
    await rejected(z.number().gt(10).multipleOf(10), z.number().gt(10).multipleOf(20), '30');
    await rejected(z.bigint().min(1000n).multipleOf(10n), z.bigint().min(1000n).multipleOf(100n), '1010n');
    await rejected(z.bigint().max(-1000n).multipleOf(10n), z.bigint().max(-1000n).multipleOf(100n), '-1010n');
    await rejected(z.bigint().gt(10n).multipleOf(10n), z.bigint().gt(10n).multipleOf(20n), '30n');
    // 3 * 0.1 is 0.30000000000000004.
    await rejected(z.object({ a: z.number().min(0.3).max(0.32).multipleOf(0.1), b: z.string() }), z.object({ a: z.number().min(0.3).max(0.32).multipleOf(0.1), b: z.string().max(5) }), '{"a":0.3,"b":"aaaaaa"}', 'b');
    const { findings } = await run(z.coerce.number().positive(), z.coerce.number().min(0.01));
    assert.deepEqual(findings.map(({ kind, short }) => [kind, short]), [['rejected', '0.005']]);
    // A limit that is new, where the step stays or goes.
    await rejected(z.number().gt(14).multipleOf(7), z.number().gt(14).multipleOf(7).max(100), '112');
    // What a number and a text have in common is still seen if there are many limits.
    const page = z.object({ page: z.coerce.number().positive().min(10).max(1000).multipleOf(10), name: z.string().max(9) });
    const either = z.union([z.object({ page: z.boolean(), name: z.string() }), z.object({ page: z.string(), name: z.string().max(5) })]);
    assert.ok((await run(page, either)).findings.some(({ kind, path }) => kind === 'rejected' && path === 'name'));
    // The same rule in other words, and a step that stays.
    await expect(z.number().positive(), z.number().gt(0));
    await expect(z.object({ price: z.number().min(5).multipleOf(0.01) }), z.object({ price: z.number().min(5).multipleOf(0.01), note: z.string().optional() }));
    await expect(z.number().min(5).multipleOf(0.01), z.number().gte(5).multipleOf(0.01).max(Infinity));
    // One with more digits than can be written, and one that is too small to be halved.
    await expect(z.number().min(1 / 3).multipleOf(1 / 3), z.number().gte(1 / 3).multipleOf(1 / 3).max(Infinity));
    await expect(z.number().min(Number.MIN_VALUE), z.number().gt(0));
  });

  test(version + ': a long list of long texts', async () => {
    const isBase64 = (text: string) => text.length % 4 === 0;
    const upload = (files: number, size: number) => z.object({ files: z.array(z.object({ path: z.string(), content: z.string().min(1).max(size).refine(isBase64) })).min(1).max(files) });
    await expect(upload(999, 4_000_000), upload(500, 2_000_000),
      ['rejected', 'files', '{"files":Array(501).fill({"path":"a","content":"aaaa"})}'],
      ['rejected', 'files[].content', '{"files":[{"path":"a","content":"a".repeat(2000004)}]}']);
  });

  test(version + ': a pause in one call with a long text', async () => {
    // It stands for the garbage collector, or for anything else that makes a call slow that is fast otherwise.
    for (const pause of [1, 41, 101]) {
      let calls = 0;
      const isBase64 = (text: string) => {
        if (text.length > 1_000 && ++calls === pause) for (const until = performance.now() + 400; performance.now() < until; );
        return text.length % 4 === 0;
      };
      const upload = (size: number) => z.object({ content: z.string().min(1).max(size).refine(isBase64) });
      await expect(upload(4_000_000), upload(2_000_000), ['rejected', 'content', '{"content":"a".repeat(2000004)}']);
      assert.ok(calls >= pause, calls + ' calls');
    }
  });

  test(version + ': two changes in one object are told apart', () =>
    expect(
      z.object({ name: z.string().max(100), scopes: z.array(z.enum(['read', 'all'])).min(1) }),
      z.object({ name: z.string().max(50), scopes: z.array(z.enum(['all'])).min(1) }),
      ['rejected', 'name', '{"name":"a".repeat(51),"scopes":["all"]}'],
      ['rejected', 'scopes[]', '{"name":"a","scopes":["read"]}'],
    ));

  test(version + ': another default', () =>
    expect(z.object({ limit: z.number().default(20) }), z.object({ limit: z.number().default(50) }), ['changed', 'limit', '{}', /^20 is now 50$/]));

  test(version + ': keys that are not declared', async () => {
    const shape = { a: z.string() };
    await expect(z.object(shape), z.object(shape).strict(), ['rejected', '', '{"a":"a","undeclaredKey":1}']);
    await expect(z.object(shape).passthrough(), z.object(shape), ['changed', '', '{"a":"a","undeclaredKey":1}', /dropped/]);
    await expect(z.object(shape), z.object(shape).passthrough(), ['changed', '', '{"a":"a","undeclaredKey":1}', /kept/]);
    const rejected = /^undeclared keys are rejected$/;
    await expect(z.object({ m: z.record(z.string(), z.object(shape)) }), z.object({ m: z.record(z.string(), z.object(shape).strict()) }), ['rejected', 'm.*', '{"m":{"a":{"a":"a","undeclaredKey":1}}}', rejected]);
    await expect(z.map(z.string(), z.object(shape)), z.map(z.string(), z.object(shape).strict()), ['rejected', '*', 'new Map([["a",{"a":"a","undeclaredKey":1}]])', rejected]);
  });

  test(version + ': a change inside of an undeclared key', async () => {
    const [text, number] = [z.string(), z.number()];
    const env = (others: any) => z.object({ PORT: text }).catchall(others);
    const inner = (shape: object) => env(z.object(shape));
    const payload = (value: string) => '{"PORT":"a","undeclaredKey":' + value + '}';
    await expect(env(text), env(text.trim()), ['changed', 'undeclaredKey', payload('" "'), /^" " is now ""$/]);
    await expect(inner({ on: z.boolean().default(true) }), inner({ on: z.boolean().default(false) }), ['changed', 'undeclaredKey.on', payload('{}'), /^true is now false$/]);
    const both = (value: number) => inner({ x: number.default(value), y: number.default(value) });
    await expect(both(1), both(2), ['changed', 'undeclaredKey.x', payload('{}'), /^1 is now 2$/], ['changed', 'undeclaredKey.y', payload('{}'), /^1 is now 2$/]);
    await expect(inner({ text, color: text.optional() }), inner({ text }), ['changed', 'undeclaredKey.color', payload('{"text":"a","color":"a"}'), /^is now dropped$/]);
    // Here it is true, but only for the object in the key.
    const [some, all] = [z.object({ x: number }), z.object({ x: number }).passthrough()];
    await expect(env(some), env(all), ['changed', 'undeclaredKey', payload('{"x":1,"undeclaredKey":1}'), /^undeclared keys are now kept$/]);
    await expect(env(all), env(some), ['changed', 'undeclaredKey', payload('{"x":1,"undeclaredKey":1}'), /^undeclared keys are now dropped$/]);
    // Both versions keep the key, but not with this value.
    const filled = text.transform((value: string) => value || undefined);
    await expect(env(text), env(filled), ['changed', 'undeclaredKey', payload('""'), /^is now dropped$/]);
    await expect(env(filled), env(text), ['changed', 'undeclaredKey', payload('""'), /^was dropped, is now ""$/]);
    // A function can also leave out the key whatever its value is.
    const picked = env(text).transform(({ PORT }: any) => ({ PORT }));
    await expect(env(text), picked, ['changed', '', payload('"a"'), /^undeclared keys are now dropped$/]);
    // A new field is an addition, as in any other object.
    await expect(inner({ text }), inner({ text: text.trim(), size: number.default(1) }), ['changed', 'undeclaredKey.text', payload('{"text":" "}'), /^" " is now ""$/]);
    await expect(z.set(inner({ text })), z.set(inner({ text, size: number.default(1) })));
  });

  test(version + ': .catchall() that is added or removed', async () => {
    const [without, others] = [z.object({ a: z.string() }), z.object({ a: z.string() }).catchall(z.string())];
    const payload = '{"a":"a","undeclaredKey":"a"}';
    await expect(without, others, ['rejected', 'undeclaredKey', '{"a":"a","undeclaredKey":1}'], ['changed', '', payload, /^undeclared keys are now kept$/]);
    await expect(others, without, ['accepted', 'undeclaredKey', '{"a":"a","undeclaredKey":1}'], ['changed', '', payload, /^undeclared keys are now dropped$/]);
  });

  test(version + ': a field that is gone from an object that keeps other keys', async () => {
    type Pair = [older: unknown, newer: unknown];
    const [shape, only, kept] = [{ a: z.string() }, z.object({ id: z.string() }), (object: any) => object.passthrough()];
    const gone = (b: any, make = kept): Pair => [make(z.object({ ...shape, b: b.optional() })), make(z.object(shape))];
    await expect(kept(z.object({ ...shape, b: z.coerce.date() })), kept(z.object(shape)), ['accepted', 'b', '{"a":"a"}'], ['changed', 'b', '{"a":"a","b":1}', /^new Date\(.*\) is now 1$/]);
    await expect(...gone(z.coerce.date()), ['changed', 'b', '{"a":"a","b":1}']);
    await expect(...gone(z.coerce.number()), ['changed', 'b', '{"a":"a","b":""}', /^0 is now ""$/]);
    await expect(...gone(z.string().trim()), ['changed', 'b', '{"a":"a","b":" "}', /^"" is now " "$/]);
    await expect(...gone(z.string().toLowerCase()), ['changed', 'b', '{"a":"a","b":"A"}', /^"a" is now "A"$/]);
    await expect(...gone(only), ['changed', 'b', '{"a":"a","b":{"id":"a","undeclaredKey":1}}', /^undeclared keys are now kept$/]);
    await expect(...gone(z.array(kept(z.object({ at: z.coerce.date() })))), ['changed', 'b[].at', '{"a":"a","b":[{"at":1}]}']);
    // Without a conversion the value stays what it was. A new field is not in what the old version wrote.
    for (const b of [z.string(), z.number().max(5), z.array(z.enum(['a', 'b'])), kept(only)]) await expect(...gone(b));
    for (const b of [z.string(), z.coerce.date(), only]) await expect(...(gone(b).reverse() as Pair));
    // Where the key is dropped or rejected, that is all there is to say.
    for (const b of [z.string(), z.coerce.date(), only]) {
      for (const [make, kind] of [[(object: any) => object, 'changed'], [(object: any) => object.strict(), 'rejected']] as const) {
        const { findings } = await run(...gone(b, make));
        assert.deepEqual(findings.map((one) => [one.kind, one.path]), [[kind, 'b']]);
      }
    }
  });

  test(version + ': fields that are gone leave enough room for what is still there', async () => {
    const address = (most: number) => z.object(Object.fromEntries(Array.from({ length: 9 }, (_, index) => ['line' + index, z.string().max(most)])));
    const item = (most: number) => z.object({ name: z.string().max(most), note: z.string().min(2).max(most) });
    const all = (length: number, make: (index: number) => [string, unknown]) => Object.fromEntries(Array.from({ length }, (_, index) => make(index)));
    const rejected = async (make: (object: any) => unknown, from: number) => {
      const row = (less: number, more = {}) => make(z.object({ ...more, ...all(8, (index) => ['item' + index, item(from + index - less)]) }));
      const { findings } = await run(row(0, all(12, (index) => ['address' + index, address(from + index).optional()])), row(9), { most: 700 });
      return findings.filter(({ kind }) => kind === 'rejected').length;
    };
    // An object that drops these fields has nothing more to try. The limits differ, since what is known about a part is kept.
    assert.equal(await rejected((object) => object.passthrough(), 20), await rejected((object) => object, 50));
  });

  test(version + ': a type that no data has', () => expect(z.object({ a: z.string() }), z.object({ a: z.symbol() }), ['rejected', 'a', '{"a":"a"}']));

  test(version + ': refinements that compare two fields', () =>
    expect(
      z.object({ from: z.number(), to: z.number() }),
      z.object({ from: z.number(), to: z.number() }).refine((range: { from: number; to: number }) => range.from <= range.to, 'from is after to'),
      ['rejected', '', '{"from":1,"to":0}', /from is after to/],
    ));

  test(version + ': a refinement that uses something from outside', async () => {
    const below = (most: number) => z.string().refine((text: string) => text.length < most);
    const { findings } = await run(below(500), below(300), { constants: [300, 'a'.repeat(300)] });
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.short, '"a".repeat(300)');
  });

  test(version + ': rules that need something that was not loaded are left out', async () => {
    const env: any = standIn('env.ts');
    const { isEmpty, isEmail, slugify, Role }: any = standIn('a-package');
    const all = (b: unknown) => z.object({
      most: z.string().max(env.MOST),
      kilobytes: z.string().min(env.LEAST * 2),
      list: z.array(z.string()).max(env.LENGTH),
      email: z.string().refine((text: string) => isEmail(text)),
      pattern: z.string().regex(new RegExp('^' + env.PREFIX)),
      role: z.enum(Role),
      literal: z.literal(Role.ADMIN),
      slug: z.string().transform((text: string) => slugify(text)).pipe(z.string().min(3)),
      fallback: z.string().default(env.NAME),
      b,
    }).superRefine((value: any, context: any) => {
      if (isEmpty(value.email) === isEmpty(value.most)) context.addIssue({ code: 'custom', message: 'Either of them' });
    });
    const { findings, missing, accepted } = await run(all(z.string()), all(z.string().max(3)));
    assert.ok(accepted > 0);
    assert.deepEqual(findings.map(({ kind, path, reason }) => [kind, path, reason.replace(/\D+/, '')]), [['rejected', 'b', '3 character(s)'], ['rejected', 'b', '3 characters']].filter(([, , text]) => text === findings[0]?.reason.replace(/\D+/, '')));
    assert.deepEqual(missing.sort(), ['NaN', 'a-package', 'env.ts']);
  });

  test(version + ': what passes only because a rule was left out is no finding', async () => {
    const { limit, isEmail, slugify, Role, schema }: any = standIn('a-package');
    const pairs = [
      [z.string().max(limit), z.string().max(9)],
      [z.string().refine((text: string) => isEmail(text)), z.string().email()],
      [z.enum(Role), z.enum(['user', 'admin'])],
      [z.string().transform((text: string) => slugify(text)), z.string().transform((text: string) => text.trim())],
      [z.string().optional(), z.string().default(limit)],
      [schema, z.object({ name: z.string() })],
    ];
    for (const [older, newer] of pairs) {
      for (const [one, two] of [[older, newer], [z.object({ a: older }), z.object({ a: newer })], [z.array(older), z.array(newer)]]) {
        if (one === schema) continue;
        const { findings, missing } = await run(one, two);
        assert.deepEqual([findings, missing], [[], ['a-package']]);
      }
    }
  });

  test(version + ': a value that was not loaded inside of a longer text', async () => {
    const forms: ((value: any) => unknown)[] = [
      (value) => z.string().startsWith(`${value}_`),
      (value) => z.string().endsWith('_' + value),
      (value) => z.string().includes(`_${value}_`),
      (value) => z.string().regex(new RegExp(`^${value}_`)),
      (value) => z.string().default(`${value}_1`),
      (value) => z.literal(`${value}_1`),
      (value) => z.enum([`${value}_1`, 'x']),
      (value) => z.object({ id: z.string().startsWith(`${value}_`) }),
    ];
    for (const name of ['a-package', '@shop/contracts']) {
      const { prefix }: any = standIn(name);
      for (const form of forms) {
        // In both versions it is the same text, whichever value was asked for.
        for (const [one, two] of [[prefix.user, prefix.team], [prefix.user, 'usr'], ['usr', prefix.user]]) {
          const { same, findings, missing } = await run(form(one), form(two));
          assert.deepEqual([same, findings, missing], [false, [], [name]], String(form));
        }
      }
    }
    // A message decides nothing.
    const { prefix }: any = standIn('a-package');
    assert.equal((await run(z.string().min(2, `${prefix.user} is short`), z.string().min(2, `${prefix.team} is short`))).same, true);
  });

  test(version + ': a value that was not loaded inside of a list or an object', async () => {
    // Each version has a stand-in of its own.
    const [{ euro }, { yen, all }]: any[] = [standIn('shop-kit'), standIn('shop-kit')];
    // Nor do they have a schema in common.
    const list = () => z.array(z.string());
    const price = (value: unknown) => z.object({ currency: z.string(), digits: z.number().default(2) }).default(value);
    const made = (more: unknown) => z.string().transform((text: string) => ({ text, more }));
    const pairs: [older: unknown, newer: unknown][] = [
      [list().default([euro]), list().default([yen])],
      [list().default(['EUR']), list().default([yen])],
      [list().optional(), list().default([yen])],
      [z.object({ currencies: list().default([euro]) }), z.object({ currencies: list().default([yen]) })],
      [z.object({ currencies: list().default(['EUR']) }), z.object({ currencies: list().default([yen]) })],
      [price({ currency: euro }), price({ currency: yen })],
      [price({ currency: 'EUR' }), price({ currency: yen })],
      [z.array(price({ currency: 'EUR' })).default([{ currency: 'EUR' }]), z.array(price({ currency: 'EUR' })).default([{ currency: yen }])],
      // Nobody knows how many there are.
      [list().max(2).default(['EUR', 'JPY']), list().max(2).default([...all])],
      // Nor what else is in there.
      [z.record(z.string(), z.string()).default({ euro: 'EUR' }), z.record(z.string(), z.string()).default({ ...all })],
      [list().catch([euro]), list().catch([yen])],
      [list().catch(['EUR']), list().catch([yen])],
      [made([euro]), made([yen])],
      [made({ all: ['EUR'] }), made({ all: [yen] })],
    ];
    if (z !== z3) pairs.push([(list() as any).prefault([euro]), (list() as any).prefault([yen])], [(list() as any).prefault(['EUR']), (list() as any).prefault([yen])]);
    for (const [index, pair] of pairs.entries()) {
      for (const [older, newer] of [pair, pair.toReversed()]) {
        const { findings, missing } = await run(older, newer);
        assert.deepEqual([findings, missing], [[], ['shop-kit']], String(index));
      }
    }
    // Each package is listed, as the first one may not be installed.
    const { usd }: any = standIn('bank-kit');
    for (const [older, newer] of [[price({ currency: euro }), price({ currency: yen, more: [usd] })], [list().catch(['EUR']), list().catch([yen, usd])], [list().catch([euro]), list().catch([usd])], [list().default(['EUR']), list().default([`${yen}/${usd}`])]]) {
      const { findings, missing } = await run(older, newer);
      assert.deepEqual([findings, missing.toSorted()], [[], ['bank-kit', 'shop-kit']]);
    }
    // The rest is still compared.
    const field = (value: unknown, most: number) => z.object({ currencies: list().default(value), n: z.number().max(most) });
    await expect(field(['EUR'], 9), field([yen], 5), ['rejected', 'n', '{"n":6}']);
  });

  test(version + ': a value that was not loaded inside of a list, a Map or a Set that a function makes or a default has', async () => {
    const [{ euro }, { yen, all }]: any[] = [standIn('shop-kit'), standIn('shop-kit')];
    const list = () => z.array(z.string());
    // The function gives a value from elsewhere, so it does not ask for the package itself.
    const piped = (to: () => any) => (value: unknown) => z.string().transform(() => value).pipe(to());
    const before = (to: () => any) => (value: unknown) => z.preprocess((given: unknown) => given ?? value, to());
    const [map, set] = [() => z.map(z.string(), z.string()), () => z.set(z.string())];
    const price = () => z.object({ currency: z.string(), digits: z.number() });
    const cases: [make: (value: unknown) => unknown, value: (currency: any) => unknown][] = [
      ...[piped, before].flatMap((within): typeof cases => [
        [within(list), (currency) => [currency]],
        [within(() => list().max(1)), (currency) => (currency === 'EUR' ? ['EUR'] : [...all])],
        [within(() => z.object({ all: list() })), (currency) => ({ all: [currency] })],
        [within(() => z.object({ euro: z.string() }).strict()), (currency) => (currency === 'EUR' ? { euro: 'EUR' } : { ...all })],
        [within(() => z.array(z.enum(['EUR', 'JPY']))), (currency) => [currency]],
        [within(() => z.array(z.string().max(5))), (currency) => [`${currency}_1`]],
        [within(() => list().transform((all: string[]) => all.length)), (currency) => [currency]],
        [within(map), (currency) => new Map([['a', currency]])],
        [within(map), (currency) => new Map([[currency, 'a']])],
        [within(set), (currency) => new Set([currency])],
        [within(() => z.set(price())), (currency) => new Set([{ currency, digits: 2 }])],
        [within(() => z.set(price())), (currency) => new Set([currency === 'EUR' ? { currency, digits: 2 } : { ...all }])],
        [within(() => z.map(price(), list())), (currency) => new Map([[{ currency: 'EUR', digits: 2 }, [currency]]])],
        // These go on without a part that fails, and then it looks as if they had made something else of it.
        [within(() => z.object({ currency: z.string().catch('none') })), (currency) => ({ currency })],
        [within(() => z.union([price(), z.object({ currency: z.any() })])), (currency) => ({ currency, digits: 2 })],
        [within(() => z.discriminatedUnion('currency', [price().extend({ currency: z.literal('EUR') }), z.object({ currency: z.literal('USD') })])), (currency) => ({ currency, digits: 2 })],
      ]),
      [(value) => map().default(value), (currency) => new Map([['a', currency]])],
      [(value) => map().default(value), (currency) => new Map([[currency, 'a']])],
      [(value) => set().default(value), (currency) => new Set([currency])],
      [(value) => set().default(value), (currency) => new Set(currency === 'EUR' ? ['EUR', 'JPY'] : [...all])],
      [(value) => z.object({ all: z.map(z.string(), list()).default(value) }), (currency) => new Map([['a', [currency]]])],
      [(value) => map().catch(value), (currency) => new Map([['a', currency]])],
      [(value) => set().catch(value), (currency) => new Set([currency])],
    ];
    for (const [index, [make, value]] of cases.entries()) {
      for (const [one, two] of [['EUR', yen], [euro, 'EUR'], [euro, yen]]) {
        const { findings, missing } = await run(make(value(one)), make(value(two)));
        assert.deepEqual([findings, missing], [[], ['shop-kit']], index + ' ' + String(value));
      }
    }
    // The key of a record can be one as well.
    const named = piped(() => z.record(z.string().max(3), z.number()));
    const { findings, missing } = await run(named({ EUR: 1 }), named({ [yen]: 1 }));
    assert.deepEqual([findings, missing], [[], ['shop-kit']]);
  });

  test(version + ': another change next to a list with a value that was not loaded', async () => {
    const [{ euro }, { yen }]: any[] = [standIn('shop-kit'), standIn('shop-kit')];
    const more = (value: unknown, most: number, shape: object = {}) => z.preprocess((given: any) => (typeof given === 'object' && given ? { ...given, all: value } : given), z.object({ n: z.number().max(most), ...shape }));
    const piped = (value: unknown, to: unknown) => z.string().transform(() => value).pipe(to);
    const tooBig: Expected = ['rejected', 'n', '{"n":6}'];
    await expect(more(['EUR'], 9, { all: z.array(z.string()) }), more([yen], 5, { all: z.array(z.string()) }), tooBig);
    await expect(more(new Map([['a', 'EUR']]), 9, { all: z.map(z.string(), z.string()) }), more(new Map([['a', yen]]), 5, { all: z.map(z.string(), z.string()) }), tooBig);
    await expect(more(['EUR'], 9, { all: z.array(z.string()) }).refine(async () => true), more([yen], 5, { all: z.array(z.string()) }).refine(async () => true), tooBig);
    // Whatever it is, these take it.
    for (const older of [['EUR'], [euro]]) {
      await expect(more(older, 9, { all: z.any() }), more([yen], 5, { all: z.any() }), tooBig);
      await expect(more(older, 9), more([yen], 5), tooBig);
      await expect(more(older, 9, { all: z.array(z.string()).catch([]) }), more([yen], 5, { all: z.array(z.string()).catch([]) }), tooBig);
      await expect(more(older, 9, { all: z.union([z.array(z.string()), z.any()]) }), more([yen], 5, { all: z.union([z.array(z.string()), z.any()]) }), tooBig);
    }
    // The two sides of the other field do not fit together then.
    const sides = (value: unknown, most: number) => z.object({ n: z.number().max(most), w: piped(value, z.object({ e: z.string() }).or(z.object({ f: z.string() })).and(z.object({ m: z.number() }))) });
    await expect(sides({ e: 'EUR', m: 1 }, 9), sides({ e: yen, m: 1 }, 5), ['rejected', 'n', '{"n":6,"w":"a"}']);
    // One option takes it only after a while.
    const late = (value: unknown, most: number) => z.object({ n: z.number().max(most), w: piped(value, z.union([z.object({ e: z.string() }), z.object({ e: z.any().refine(async () => true) })])) });
    await expect(late({ e: euro }, 9), late({ e: euro }, 5), ['rejected', 'n', '{"n":6,"w":"a"}']);
    // Here nobody knows if the old version accepts anything at all.
    for (const wait of [false, true]) {
      const all = { all: wait ? z.array(z.string()).refine(async () => true) : z.array(z.string()) };
      const { findings, missing, accepted } = await run(more([euro], 9, all), more([yen], 5, all));
      assert.deepEqual([findings, missing, accepted], [[], ['shop-kit'], 0]);
    }
    // A list is no text, and an object without this key is not one with it.
    await expect(piped([euro], z.any()), piped([euro], z.string()), ['rejected', '', '"a"']);
    await expect(piped({ all: [euro] }, z.object({})), piped({ all: [euro] }, z.object({}).strict()), ['rejected', 'all', '"a"']);
    await expect(piped(['EUR', 'aaaa'], z.array(z.string().max(9))), piped([yen, 'aaaa'], z.array(z.string().max(3))), ['rejected', '[]', '"a"']);
  });

  test(version + ': a value that was not loaded where a part of a schema fails', async () => {
    const [{ euro }, { yen, all }]: any[] = [standIn('shop-kit'), standIn('shop-kit')];
    const list = () => z.array(z.string());
    // The two sides only fit together if both are known.
    const both = (value: unknown) => z.object({ currency: z.string() }).or(z.object({ code: z.string() })).and(z.object({ digits: z.number() })).default(value);
    // Zod turns anything into true, but nobody knows whether the real value would be.
    const on = (value: unknown) => z.object({ on: z.coerce.boolean() }).default(value);
    const rest = (value: unknown) => z.object({ currency: z.string().optional(), digits: z.number() }).default(value);
    const pairs: [older: unknown, newer: unknown][] = [
      [both({ currency: 'EUR', digits: 2 }), both({ currency: yen, digits: 2 })],
      [on({ on: '' }), on({ on: yen })],
      [rest({ currency: 'EUR', digits: 2 }), rest({ ...all, digits: 2 })],
    ];
    // Whether the package has a value that fits is not known, even if the one of the project does not.
    const piped = (value: unknown, to: unknown) => z.string().transform(() => value).pipe(to);
    for (const to of [() => list().min(2), () => z.array(z.string().max(2)), () => z.array(z.enum(['USD']))]) pairs.push([piped(['EUR'], to()), piped([yen], to())]);
    pairs.push([piped({ all: ['EUR'] }, z.object({ all: list().min(2) }).or(z.number())), piped({ all: [yen] }, z.object({ all: list().min(2) }).or(z.number()))]);
    pairs.push([z.object({ a: piped(['EUR'], list().min(2)).optional() }), z.object({ a: piped([yen], list().min(2)).optional() })]);
    pairs.push([piped(new Map([['a', 'EUR']]), z.map(z.string(), z.string().max(2))), piped(new Map([['a', yen]]), z.map(z.string(), z.string().max(2)))]);
    pairs.push([piped(new Set(['EUR']), z.set(z.string().max(2))), piped(new Set([yen]), z.set(z.string().max(2)))]);
    // The same if the rule is about something else, or in another option.
    const beside = z.object({ all: list(), n: z.number() }).refine(({ all }: any) => all.length > 1, { path: ['n'] });
    pairs.push([piped({ all: ['EUR'], n: 1 }, beside), piped({ all: [yen], n: 1 }, beside)]);
    // Nor is another result one, as long as it may not be there.
    const either = z.object({ all: z.string().max(3).or(z.boolean()), n: z.number() });
    pairs.push([piped({ all: 'EUR', n: 1 }, either), piped({ all: yen, n: 2 }, either)]);
    for (const to of [z.object({ all: z.string().max(2).or(z.boolean()) }), z.object({ all: z.literal('USD') }).or(z.object({ code: z.string() }))]) pairs.push([piped({ all: 'EUR' }, to), piped({ all: yen }, to)]);
    const chosen = (value: unknown) => z.object({ k: z.string(), all: z.set(z.string().max(2)).default(value) });
    pairs.push([chosen(new Set(['EUR'])), chosen(new Set([yen]))]);
    if (z !== z3) {
      // Here the function is a part of the schema, so the payload has no trace of the package.
      const inside = (value: unknown) => (z.string() as any).transform(() => value).check((z as any).minLength(2));
      pairs.push([z.object({ all: inside(['EUR']).catch(['a', 'b']) }), z.object({ all: inside([yen]).catch(['a', 'b']) })], [inside(['EUR']).or(z.number()), inside([yen]).or(z.number())]);
    }
    for (const [index, pair] of pairs.entries()) {
      for (const [older, newer] of [pair, pair.toReversed()]) {
        const { findings, missing } = await run(older, newer);
        assert.deepEqual([findings, missing], [[], ['shop-kit']], String(index));
      }
    }
    // A default that may not fit says nothing about the rest, even if there is no payload that can do without it.
    class Money {}
    const beneath = (most: number, count: number, value: unknown = { a: yen }) => {
      const money: any = z.object({ a: z.instanceof(Money) });
      return z.object({ n: z.number().max(most).default(count), w: z !== z3 ? money.prefault(value) : money.default(value) });
    };
    await expect(beneath(9, 1), beneath(5, 1), ['rejected', 'n', '{"n":6}']);
    await expect(beneath(9, 2), beneath(9, 1), ['changed', 'n', '{}', /^2 is now 1$|^was 2, is now 1$/]);
    await expect(beneath(9, 1, { a: euro }), beneath(5, 1), ['rejected', 'n', '{"n":6}']);
    assert.notEqual((await run(beneath(9, 1), beneath(5, 1))).accepted, 0);
    // The same schema in another place is still compared.
    const twice = (most: number) => ((one) => z.preprocess((given: any) => (typeof given === 'object' && given ? { ...given, a: euro } : given), z.object({ a: one.catch('x'), b: one })))(z.string().max(most));
    await expect(twice(9), twice(5), ['rejected', 'b', '{"b":"aaaaaa"}']);
    // A function can say anything about the path.
    const odd = (most: number) => z.union([z.string().superRefine((text: string, context: any) => text.length > most && context.addIssue({ code: 'custom', message: 'too long', ...(z !== z3 && { path: null }) })), list()]);
    assert.deepEqual((await run(z.object({ a: odd(5) }), z.object({ a: odd(3) }))).findings.map(({ reason, short }) => [reason, short]), [['too long', '{"a":"aaaa"}']]);
    assert.deepEqual((await run(z.object({ a: odd(5) }).default({ a: [euro] }), z.object({ a: odd(3) }).default({ a: [yen] }))).missing, ['shop-kit']);
  });

  test(version + ': a very large default, and one that holds itself', { timeout: 60_000 }, async () => {
    const [{ euro }, { yen }]: any[] = [standIn('shop-kit'), standIn('shop-kit')];
    const large = (last: unknown) => z.array(z.string()).default([...Array.from({ length: 50_000 }, (_, index) => 'a' + index), last]);
    const { findings, missing } = await run(large(euro), large(yen));
    assert.deepEqual([findings, missing], [[], ['shop-kit']]);
    // Many keys that are only there in one of them take no more time than others.
    const keys = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => ['key' + index, 1]));
    const start = performance.now();
    assert.equal([...differences(keys(20_000), keys(10_000))].length, 10_000);
    assert.ok(performance.now() - start < 3_000);
    const round = (currency: unknown) => {
      const value: Record<string, unknown> = { currency };
      value.self = value;
      return z.object({ currency: z.string() }).passthrough().default(value);
    };
    // Zod 4 gives it as it is, which cannot be compared. Then the report says so.
    const result = await run(round(euro), round(yen)).catch((error: unknown) => error);
    assert.ok(result instanceof RangeError || (result as { missing: string[] }).missing.includes('shop-kit'));
  });

  test(version + ': another change to a value with a rule that was left out', async () => {
    const { isTaken, limit }: any = standIn('a-package');
    const free = (schema: any) => schema.refine((value: unknown) => !isTaken(value));
    const text = (most: number) => free(z.string().max(most));
    await expect(text(5), text(3), ['rejected', '', '"aaaa"']);
    await expect(z.object({ a: text(5) }), z.object({ a: text(3) }), ['rejected', 'a', '{"a":"aaaa"}']);
    await expect(z.array(text(5)), z.array(text(3)), ['rejected', '[]', '["aaaa"]']);
    await expect(z.record(text(5), z.number()), z.record(text(3), z.number()), ['rejected', '*', '{"aaaa":1}']);
    await expect(text(5).optional(), text(3).optional(), ['rejected', '', '"aaaa"']);
    await expect(z.string().max(limit), z.string().max(limit).min(2), ['rejected', '', '"a"']);
    await expect(free(z.object({ n: z.number() })).refine(({ n }: any) => n < 9), free(z.object({ n: z.number() })).refine(({ n }: any) => n < 1), ['rejected', '', '{"n":1}']);
    await expect(free(z.string()), free(z.string().trim()), ['changed', '', '" "', /^" " is now ""$/]);
    // With another type, the new version does not even get to the rule.
    await expect(free(z.string()), free(z.number()), ['rejected', '', '"a"'], ['accepted', '', '1']);
    // It has changed as well.
    await expect(text(5), z.string().max(3).refine((name: string) => !isTaken(name.trim())), ['rejected', '', '"aaaa"']);
  });

  test(version + ': only the rule that was left out has changed, or what comes after a function', async () => {
    const { isTaken, clean, limit }: any = standIn('a-package');
    const silent: [unknown, unknown][] = [
      [z.string().max(5).refine((text: string) => !isTaken(text)), z.string().max(5).refine((text: string) => !isTaken(text) && text.length < 3)],
      [z.string().max(5).refine((text: string) => !isTaken(text)), z.string().max(5).refine((text: string) => text.length < 3 && !isTaken(text))],
      // One that can be asked has taken its place.
      [z.string().refine((text: string) => !isTaken(text)), z.string().refine((text: string) => /^\d+$/.test(text))],
      [z.string().superRefine((text: string, context: any) => { if (isTaken(text)) context.addIssue({ code: 'custom' }); }), z.string().superRefine((text: string, context: any) => { if (text.length > 1) context.addIssue({ code: 'custom' }); })],
      [z.string().max(limit).refine((text: string) => !isTaken(text)), z.string().max(9).refine((text: string) => !isTaken(text))],
      [z.string().transform(clean).pipe(z.string().max(5)), z.string().transform(clean).pipe(z.string().max(3))],
      [z.string().refine((text: string) => !isTaken(text)).transform(clean).pipe(z.string().max(5)), z.string().refine((text: string) => !isTaken(text)).transform(clean).pipe(z.string().max(3))],
    ];
    // The rule is left out for one value, and not for the other one.
    const pair = (n: any) => z.object({ from: n, to: n }).refine((all: any) => all.from < all.to);
    silent.push([pair(z.number().refine((n: number) => !isTaken(n))), pair(z.number().refine((n: number) => n > 0 && !isTaken(n)))]);
    // Another one that is left out is there by chance.
    silent.push([z.string().max(limit), z.string().max(9).refine((text: string) => !isTaken(text))], [z.string().max(limit), z.string().max(9).min(limit)]);
    if (z !== z3) silent.push([z.string().overwrite(clean).max(5), z.string().overwrite(clean).max(3)]);
    for (const [index, [older, newer]] of silent.entries()) assert.deepEqual((await run(older, newer)).findings, [], String(index));
    // The same for two keys of a record. A limit next to that rule is another matter.
    const keys = (text: any, rule: (text: string) => boolean) => z.record(text.refine(rule), z.number());
    const older = keys(z.string(), (text) => !isTaken(text));
    const found = async (newer: unknown) => (await run(older, newer, { recorded: [{ '': 1, a: 1 }] })).findings.map(({ kind, path }) => kind + ' ' + path);
    assert.deepEqual(await found(keys(z.string(), (text) => text.length > 0 && !isTaken(text))), []);
    assert.deepEqual(await found(keys(z.string().min(1), (text) => !isTaken(text))), ['rejected *']);
    assert.deepEqual(await found(keys(z.string().min(1), (text) => text.length > 0 && !isTaken(text))), ['rejected *']);
  });

  test(version + ': nor what an option of a union does that was not loaded', async () => {
    const { schema }: any = standIn('a-package');
    const event = z.object({ type: z.literal('a'), data: z.object({ n: z.number() }) });
    const same: any[] = [z.object({ event }), z.object({ event: z.union([event, schema]) }), z.object({ event: event.and(z.union([schema, z.object({ more: z.string() })])) })];
    if (z !== z3) same.push(z.object({ event: z.discriminatedUnion('type', [event, schema]) }));
    for (const older of same) {
      for (const newer of same) assert.deepEqual((await run(older, newer)).findings, []);
    }
    const { findings } = await run(z.object({ event: z.union([event, schema]), n: z.number() }), z.object({ event, n: z.number().max(5) }));
    assert.deepEqual(findings.map(({ path }) => path), ['n']);
  });

  test(version + ': a discriminated union with a tag that was not loaded', async () => {
    const [{ Kind }, { Other }]: any[] = [standIn('a-package'), standIn('b-package')];
    const event = (tag: unknown, most = 100) => z.object({ type: z.literal(tag), note: z.string().max(most) });
    const card = z.object({ type: z.literal('card'), number: z.string() });
    const known = z.discriminatedUnion('type', [card, event('cash')]);
    const open = z.discriminatedUnion('type', [card, event(Kind.Cash)]);
    const all = z.discriminatedUnion('type', [card, event('cash'), event('bank')]);
    const bank = z.object({ type: z.literal('bank'), iban: z.string().max(100) });
    const [many, few] = [z.discriminatedUnion('type', [card, z.object({ type: z.literal('cash') }), bank]), z.discriminatedUnion('type', [card, z.object({ type: z.literal(Kind.Cash) })])];
    // It may well be the same tag as before. If one is gone, it may be that one, but then nobody knows what its option had.
    for (const [older, newer] of [[known, open], [open, known], [all, open], [open, all], [many, few], [few, many], [z.object({ a: z.array(few) }), z.object({ a: z.array(many) })]]) {
      const { findings, missing } = await run(older, newer);
      assert.deepEqual([findings, missing], [[], ['a-package']]);
    }
    // What else is in the options is known.
    await expect(open, z.discriminatedUnion('type', [card, event(Kind.Cash, 9)]), ['rejected', 'note', '{"type":"a","note":"aaaaaaaaaa"}']);
    const { findings } = await run(open, z.discriminatedUnion('type', [card.extend({ number: z.string().max(5) }), event(Kind.Cash)]));
    assert.deepEqual(findings.map(({ path, payload }) => [path, payload]), [['number', '{"type":"card","number":"aaaaaa"}']]);
    // Any of several could be meant.
    const several = (most: number) => z.discriminatedUnion('type', [card, event('x-' + Kind.Cash), z.object({ type: z.literal(Other.Bank), iban: z.string().max(most) })]);
    await expect(several(100), several(9), ['rejected', 'iban', '{"type":"a","iban":"aaaaaaaaaa"}']);
    assert.deepEqual((await run(z.discriminatedUnion('type', [card, event('cash'), bank]), several(100))).findings, []);
    // A tag that both versions know leads to its own option.
    const next = (most: number) => z.discriminatedUnion('type', [z.object({ type: z.literal(Kind.Cash) }), bank.extend({ iban: z.string().max(most) })]);
    await expect(next(100), next(9), ['rejected', 'iban', '{"type":"bank","iban":"aaaaaaaaaa"}']);
    const kinds = (tag: unknown, most: number) => z.discriminatedUnion('type', [z.object({ type: tag, note: z.string().max(most) }), bank]);
    const late = ['rejected', 'note', '{"type":"card","note":"aaaaaaaaaa"}'] as Expected;
    await expect(kinds(z.enum(['card', Kind.Cash]), 100), kinds(z.enum(['card', 'cash']), 9), late);
    await expect(kinds(z.literal('card').refine((type: string) => Kind.isCard(type)), 100), kinds(z.literal('card'), 9), late);
    // Two that were not loaded are not the same one, whatever their order.
    const [some, others] = [z.object({ type: z.literal(Kind.Cash), a: z.string().optional() }), z.object({ type: z.literal(Other.Bank), b: z.string().optional() })];
    assert.deepEqual((await run(z.discriminatedUnion('type', [some, others]), z.discriminatedUnion('type', [others, some]))).findings, []);
  });

  if (z !== z3) test(version + ': a discriminated union that fails once it is used', async () => {
    // Zod looks at a z.lazy() no sooner than that, and several schemas can share one.
    const bad = z.discriminatedUnion('type', [z.object({ type: z.literal('card') }), z.lazy(() => z.discriminatedUnion('type', [z.lazy(() => z.string()) as any, z.object({ type: z.literal('cash') })]))]).optional();
    for (const key of ['a', 'b']) await expect(z.object({ [key]: z.string().max(100), bad }), z.object({ [key]: z.string().max(9), bad }), ['rejected', key, `{"${key}":"aaaaaaaaaa"}`]);
  });

  test(version + ': nor what a function made with the help of something that was not loaded', async () => {
    const { isDefined, isCode }: any = standIn('a-package');
    const record = z.record(z.string(), z.string());
    const keep = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter(([, item]) => !isDefined(item))) : value);
    const pairs = [
      // This drops what the real one would keep.
      [record, z.preprocess(keep, record)],
      [record, record.transform(keep)],
      [z.string(), z.string().transform((text: string) => (isCode(text) ? 'code' : text))],
      // This makes what a rule further on rejects.
      [z.string(), z.preprocess((value: unknown) => (isCode(value) ? 5 : value), z.string())],
      [z.object({ n: z.number() }), z.preprocess((value: unknown) => (isCode(value) ? { n: 'a' } : value), z.object({ n: z.number() }))],
      // And this makes what it accepts out of something else.
      [z.preprocess((value: unknown) => (isCode(value) ? 'code' : value), z.string().max(5)), z.string()],
    ];
    for (const [older, newer] of pairs) {
      for (const [one, two] of [[older, newer], [newer, older]]) {
        const { findings, missing } = await run(z.object({ a: one }), z.object({ a: two }));
        assert.deepEqual([findings, missing], [[], ['a-package']]);
      }
    }
    // A rule before it is no guess, and neither is what it makes without such help.
    const code = (most: number, more: number) => z.string().max(most).transform((text: string) => (text.length > 1 && isCode(text) ? 'code' : text.length + more));
    await expect(code(9, 0), code(5, 0), ['rejected', '', '"aaaaaa"']);
    await expect(code(9, 0), code(9, 1), ['changed', '', '"a"', /^1 is now 2$/]);
    // One that fails for this reason does not keep the rest from being compared.
    const parsed = (most: number) => z.object({ a: z.string().transform((text: string) => JSON.parse(isCode(text))), n: z.number().max(most) });
    await expect(parsed(9), parsed(5), ['rejected', 'n', '{"a":"a","n":6}']);
  });

  test(version + ': what a rule uses while another one waits', async () => {
    const { isFree }: any = standIn('a-package');
    const next = (name: unknown) => z.object({ host: z.string().refine(async (text: string) => (await null, isFree(text))), name });
    const rule = (isFit: (text: string) => boolean) => next(z.string().refine(async (text: string) => (await null, await null, await null, isFit(text))));
    await expect(rule(() => true), rule((text) => text !== 'a'), ['rejected', 'name', '{"host":"a","name":"a"}']);
    const made = (more: string) => next(z.string().transform(async (text: string) => (await null, await null, await null, text + more)));
    await expect(made(''), made('!'), ['changed', 'name', '{"host":"a","name":"a"}', /^"a" is now "a!"$/]);
  });

  test(version + ': nor what a schema falls back to because of such a rule', async () => {
    const { isCode }: any = standIn('a-package');
    const all = (isFit: (text: string) => boolean, kinds: string[]) => z.object({ codes: z.array(z.string().refine(isFit)).catch([]), kind: z.enum(kinds).catch('a') });
    const older = all((text) => text === 'x', ['a', 'b']);
    assert.deepEqual((await run(older, all((text) => isCode(text), ['a', 'b']))).findings, []);
    await expect(older, all((text) => isCode(text), ['a']), ['changed', 'kind', '{"kind":"b"}', /^"b" is now "a"$/]);
  });

  test(version + ': keys that every object has', () => {
    const names = z.record(z.string(), z.string());
    return expect(z.object({ names }), z.object({ names: names.transform((value: object) => ('constructor' in value ? {} : {})) }), ['changed', 'names.*', '{"names":{"a":"a"}}', /^is now dropped$/]);
  });

  test(version + ': a key of a record that is not in the payload has its name', () => {
    const request = (limits: object) => z.object({ limits: z.record(z.string(), z.number()).optional() }).transform((all: object) => ({ ...all, limits }));
    return expect(request({ tokens: 1, calls: 5 }), request({ tokens: 2, calls: 5 }), ['changed', 'limits.tokens', '{}', /^1 is now 2$/]);
  });

  test(version + ': functions that only answer later', async () => {
    const all = (most: number, end = '') => z.object({
      n: z.number().max(most),
      made: z.string().transform(async (text: string) => text + end),
      before: z.preprocess(async (value: unknown) => value, z.string()),
    });
    await expect(all(9), all(9));
    await expect(all(9), all(5), ['rejected', 'n', '{"n":6,"made":"a","before":"a"}']);
    await expect(all(9), all(9, '.'), ['changed', 'made', '{"n":1,"made":"a","before":"a"}', /^"a" is now "a\."$/]);
    // An error is still an error.
    await expect(z.object({ text: z.string() }), z.object({ text: z.string().transform((text: any) => text.missing.length) }), ['rejected', '', '{"text":"a"}', /^threw TypeError: /]);
    // On its own, and with a value that a function further out has changed.
    const split = (value: any) => ((value.tags = value.tags.split(',')), value);
    const tags = (later: boolean) => z.preprocess(split, z.object({ tags: z.array(z.string()), text: z.preprocess(later ? async (text: unknown) => text : (text: unknown) => text, z.string()) }));
    const { recorded, findings } = await run(tags(false), tags(true), { recorded: [{ tags: 'a,b', text: 'a' }] });
    assert.deepEqual([recorded, findings], [1, []]);
    // The other parts still have to accept something.
    const order = (most: number) => z.object({ code: z.string().refine((text: string) => text === 'x1-y2-z3'.toUpperCase()), amount: z.number().max(most), note: z.string().transform(async (text: string) => text) });
    assert.equal((await run(order(9), order(5))).hollow, true);
    assert.equal((await run(z.object({ orders: z.array(order(9)) }), z.object({ orders: z.array(order(5)) }))).hollow, true);
  });

  test(version + ': a function that never answers', async () => {
    const all = (most: number) => z.object({ n: z.number().max(most), text: z.string().transform(() => new Promise(() => {})).optional() });
    const { findings, stopped, rejected } = await run(all(9), all(5), { first: [{ n: 1, text: 'a' }] });
    assert.deepEqual([findings.map(({ payload }) => payload), stopped, rejected], [['{"n":6}'], true, ['{"n":1,"text":"a"}']]);
  });

  test(version + ': a record with many keys', async () => {
    const options = z.record(z.string(), z.object({ on: z.boolean().optional() }));
    const few = (most: number) => options.refine((value: object) => Object.keys(value).length <= most);
    const short = (most: number) => options.refine((value: object) => Object.keys(value).every((key) => key.length <= most));
    for (const [older, newer, payload] of [[few(500), few(300), 'Object.fromEntries(Array.from({length:301},(_,i)=>["a"+i,{}]))'], [short(90), short(80), '{["a".repeat(81)]:{}}']]) {
      const { findings } = await run(older, newer, { constants: [301, 81] });
      assert.deepEqual(findings.map((one) => one.short), [payload]);
    }
  });

  test(version + ': a schema that makes a new one of its kind each time', async () => {
    const group = (most: number): any => z.object({ name: z.string().max(most), some: z.array(z.union([z.string(), z.lazy(() => group(most))])), more: z.lazy(() => group(most)).optional() });
    const { findings } = await run(group(9), group(5), { most: 500 });
    assert.deepEqual(findings.map(({ path, short }) => [path, short]).slice(0, 1), [['name', '{"name":"aaaaaa","some":[]}']]);
    const { findings: none, accepted } = await run(group(9), group(9), { most: 500 });
    assert.ok(accepted > 0);
    assert.deepEqual(none, []);
  });

  test(version + ': options of a union', async () => {
    const card = z.object({ type: z.literal('card'), number: z.string() });
    const cash = z.object({ type: z.literal('cash') });
    await expect(z.discriminatedUnion('type', [card, cash]), z.discriminatedUnion('type', [card, card.extend({ type: z.literal('bank') })]), ['rejected', 'type', '{"type":"cash"}'], ['accepted', 'type', '{"type":"bank","number":"a"}']);
    await expect(z.union([z.string(), z.number()]), z.union([z.string(), z.boolean()]), ['rejected', '', '1'], ['accepted', '', 'true']);
  });

  test(version + ': the reason comes from the option of a union that was meant', () => {
    const events = (most: number) => z.union([
      z.object({ method: z.literal('ping') }),
      z.object({ method: z.literal('create'), params: z.union([z.object({ mode: z.literal('form') }), z.object({ mode: z.literal('url'), task: z.object({ ttl: z.number().max(most) }) })]) }),
    ]);
    return expect(events(9), events(5), ['rejected', 'params.task.ttl', '{"method":"create","params":{"mode":"url","task":{"ttl":6}}}']);
  });

  test(version + ': a kind of value that is gone is one finding', async () => {
    const event = (type: string, data: unknown) => z.object({ type: z.literal(type), data });
    const events = (...more: unknown[]) => z.union([event('created', z.object({ id: z.string(), by: z.string() })), z.object({ type: z.union([z.literal('moved'), z.literal('sent')]), data: z.object({ to: z.string() }) }), ...more]);
    const gone = [event('merged', z.object({ into: z.string() })), event('split', z.object({ from: z.number() }))];
    const { findings } = await run(events(...gone), events());
    assert.deepEqual(findings.map(({ path, values, payload }) => [path, values, payload]), [['type', ['"split"', '"merged"'], '{"type":"split","data":{"from":1}}']]);
    assert.match(findings[0]!.reason, /"created"\|"moved"\|"sent"$/);
  });

  test(version + ': a field that changes in several options of a union', async () => {
    const about = async (older: unknown, newer: unknown) => (await run(older, newer)).findings.map(({ path, reason, short }) => [path, reason, short].join(' ')).toSorted();
    const kinds: ((...options: unknown[]) => any)[] = [(...options) => z.discriminatedUnion('type', options), (...options) => z.union(options)];
    for (const union of kinds) {
      const event = (field: string, mail: unknown, sync: unknown) => union(z.object({ type: z.literal('mail'), [field]: mail }), z.object({ type: z.literal('sync'), [field]: sync }));
      const retries = (mail: number, sync: number) => event('retries', z.number().default(mail), z.number().default(sync));
      assert.deepEqual(await about(retries(3, 8), retries(4, 0)), ['retries 3 is now 4 {"type":"mail"}', 'retries 8 is now 0 {"type":"sync"}']);
      const jobs = (mail: number, sync: number) => z.object({ jobs: z.array(retries(mail, sync)) });
      assert.deepEqual(await about(jobs(3, 8), jobs(4, 0)), ['jobs[].retries 3 is now 4 {"jobs":[{"type":"mail"}]}', 'jobs[].retries 8 is now 0 {"jobs":[{"type":"sync"}]}']);
      // Only one of the versions may have several options.
      const one = z.object({ type: z.enum(['mail', 'sync']), retries: z.number().default(3) });
      assert.deepEqual(await about(one, retries(4, 0)), ['retries 3 is now 0 {"type":"sync"}', 'retries 3 is now 4 {"type":"mail"}']);

      // What is left out for its random numbers does not take the other one with it.
      const id = (mail: () => string, sync: string) => event('id', z.string().default(mail), z.string().default(sync));
      assert.deepEqual(await about(id(() => crypto.randomUUID(), 'none'), id(() => 'a-' + crypto.randomUUID(), '')), ['id "none" is now "" {"type":"sync"}']);

      const name = (mail: unknown, sync: unknown) => event('name', mail, sync);
      assert.deepEqual((await run(name(z.string(), z.string()), name(z.string().trim(), z.string().toLowerCase()))).findings.map(({ payload }) => JSON.parse(payload).type).toSorted(), ['mail', 'sync']);

      // Each has its own list of what is gone, also if the choices are a union themselves.
      for (const choice of [(...all: string[]) => z.enum(all), (...all: string[]) => z.union(all.map((one) => z.literal(one)))]) {
        const status = (mail: string[], sync: string[]) => event('status', choice(...mail), choice(...sync));
        const all = ['sent', 'opened', 'failed'];
        const { findings } = await run(status(all, all), status(['sent', 'failed'], ['sent', 'opened']));
        assert.deepEqual(findings.map(({ path, short, values }) => [path, short, values]).toSorted(), [['status', '{"type":"mail","status":"opened"}', ['"opened"']], ['status', '{"type":"sync","status":"failed"}', ['"failed"']]]);
      }

      // The option that still has the key is not the one that is meant.
      const strict = (...names: string[]) => union(...['a', 'b', 'c'].map((type) => z.object({ type: z.literal(type), ...(names.includes(type) && { x: z.number() }) }).strict()));
      assert.deepEqual((await run(strict('a', 'b', 'c'), strict('c'))).findings.filter(({ kind }) => kind === 'rejected').map(({ path, short }) => [path, short]).toSorted(), [['x', '{"type":"a","x":1}'], ['x', '{"type":"b","x":1}']]);

      // The same change in all of them is one entry in the text.
      const { findings, ...rest } = await run(retries(3, 3), retries(4, 4));
      const schema = { file: 'a.ts', name: 'Job', line: 1 };
      assert.deepEqual(troubles([{ schema, through: [], upgraded: false, untouched: false, comparison: { ...rest, findings } } as any]).map(({ reason, fields }) => [reason, fields]), [['3 is now 4', []]]);

      // Which options are left is not up to one of them, wherever the union is.
      const types = (...all: string[]) => union(...all.map((type, index) => z.object({ type: z.literal(type), ['of' + (index % 2)]: z.string() })));
      for (const around of [(inner: unknown) => inner, (inner: unknown) => z.object({ list: z.array(inner) })]) {
        const { findings } = await run(around(types('a', 'b', 'c', 'd', 'e')), around(types('a', 'b')));
        assert.deepEqual(findings.map(({ values }) => values.toSorted()), [['"c"', '"d"', '"e"']]);
      }
      const both = (...all: string[]) => event('data', types(...all), z.object({ more: types(...all) }));
      assert.deepEqual((await run(both('a', 'b', 'c', 'd'), both('a', 'b'))).findings.map(({ path, values }) => [path, values.toSorted()]).toSorted(), [['data.more.type', ['"c"', '"d"']], ['data.type', ['"c"', '"d"']]]);
    }
  });

  test(version + ': a union in a field that is inside another union', async () => {
    const found = async (older: unknown, newer: unknown) => (await run(older, newer)).findings.map(({ path, short }) => [path, short]);
    const size = (...sizes: string[]) => z.object({ content: z.union([z.string(), z.object({ size: z.union([z.enum(sizes), z.null()]) })]) });
    assert.deepEqual((await found(size('s', 'm', 'l'), size('s'))).map(([path]) => path), ['content.size']);
    // Each .or() makes another union around the last one.
    const status = (...all: string[]) => z.object({ status: z.enum(all).or(z.number()).or(z.null()) });
    assert.deepEqual(await found(status('a', 'b'), status('a')), [['status', '{"status":"b"}']]);
    const role = (...all: string[]) => z.object({ users: z.array(z.object({ role: z.enum(all).or(z.number()).or(z.null()) })) });
    assert.deepEqual(await found(role('a', 'b'), role('a')), [['users[].role', '{"users":[{"role":"b"}]}']]);
    const record = (...all: string[]) => z.record(z.string(), z.union([z.object({ v: z.union([z.object({ n: z.enum(all) }), z.string()]) }), z.null()]));
    assert.deepEqual((await found(record('a', 'b'), record('a'))).map(([path]) => path), ['*.v.n']);
    const three = (...all: string[]) => z.object({ a: z.union([z.object({ b: z.union([z.object({ c: z.union([z.object({ d: z.enum(all) }), z.literal(0)]) }), z.string()]) }), z.null()]) });
    assert.deepEqual((await found(three('x', 'y'), three('x'))).map(([path]) => path), ['a.b.c.d']);
    const several = (...all: string[]) => z.object({ a: z.union([z.object({ b: z.union([z.object({ c: z.union([z.enum(all), z.literal(0)]) }), z.object({ d: z.string() })]) }), z.null()]) });
    const gone = (await run(several('x', 'y', 'z'), several('x'))).findings;
    assert.deepEqual(gone.map(({ path, values }) => [path, values.toSorted()]), [['a.b.c', ['"y"', '"z"']]]);
  });

  test(version + ': a function in a union that passes on the issues of another schema', async () => {
    const inner = (...all: string[]) => z.object({ b: z.union([z.object({ c: z.enum(all) }), z.null()]) });
    const passing = (...all: string[]) => z.object({ b: z.any() }).superRefine((value: unknown, context: any) => {
      for (const issue of inner(...all).safeParse(value).error?.issues ?? []) context.addIssue({ ...issue, fatal: true });
    });
    const outer = (...all: string[]) => z.object({ x: z.union([passing(...all), z.null()]) });
    assert.deepEqual((await run(outer('a', 'b'), outer('a'), { recorded: [{ x: { b: { c: 'b' } } }] })).findings.map(({ path }) => path), ['x.b.c']);
    // The paths look as if they went on from the outer one if a key repeats.
    const again = (...all: string[]) => z.object({ x: z.union([z.object({ x: z.any() }).superRefine((value: unknown, context: any) => {
      for (const issue of z.object({ x: z.union([z.object({ x: z.object({ c: z.enum(all) }) }), z.null()]) }).safeParse(value).error?.issues ?? []) context.addIssue({ ...issue, fatal: true });
    }), z.null()]) });
    assert.deepEqual((await run(again('a', 'b'), again('a'), { recorded: [{ x: { x: { x: { c: 'b' } } } }] })).findings.map(({ path }) => path), ['x.x.x.c']);
    // An issue of its own can have anything in it.
    const own = (most: number) => z.object({ x: z.union([z.object({ b: z.number() }).superRefine(({ b }: any, context: any) => {
      if (b > most) context.addIssue({ code: 'custom', path: ['b'], message: 'Too much', fatal: true, unionErrors: [new Error('no')] });
    }), z.null()]) });
    assert.deepEqual((await run(own(9), own(5), { recorded: [{ x: { b: 7 } }] })).findings.map(({ path, reason }) => [path, reason]), [['x.b', 'Too much']]);
  });

  test(version + ': all values of the wrong type are one finding', async () => {
    const { findings } = await run(z.object({ body: z.any() }), z.object({ body: z.record(z.string(), z.any()) }));
    assert.equal(findings.length, 1);
    assert.deepEqual([...findings[0]!.values, 'undefined'].filter((one, index, all) => all.indexOf(one) === index).toSorted(), ['array', 'boolean', 'null', 'number', 'string', 'undefined']);
  });

  test(version + ': a discriminated union that loses an option', async () => {
    const options = [z.object({ type: z.literal('a'), of: z.string() }), z.object({ type: z.literal('b'), of: z.number() }), z.object({ type: z.enum(['c', 'd']) })];
    const { findings } = await run(z.discriminatedUnion('type', options), z.discriminatedUnion('type', options.slice(0, 2)));
    assert.deepEqual(findings.map(({ path, values, payload }) => [path, values, payload]), [['type', ['"c"', '"d"'], '{"type":"c"}']]);
  });

  test(version + ': transforms and coercion', async () => {
    await expect(z.string(), z.string().trim(), ['changed', '', '" "']);
    await expect(z.string(), z.string().transform((text: string) => text.length), ['changed', '', '"a"', /^"a" is now 1$/]);
    const { findings } = await run(z.coerce.number(), z.number());
    assert.ok(findings.some(({ kind, payload }) => kind === 'rejected' && payload === '""'));
  });

  test(version + ': text that has to become something else first', async () => {
    // A form or an address has "1024" for 1024, and it is the number that has to respect the limits.
    await expect(z.object({ port: z.coerce.number().min(1024) }), z.object({ port: z.number().min(1024) }), ['rejected', 'port', '{"port":"1024"}']);
    await expect(z.coerce.date().min(new Date('2024-06-01')), z.date().min(new Date('2024-06-01')), ['rejected', '', '"2100-01-01"']);
    await expect(z.coerce.bigint().min(5000n), z.bigint().min(5000n), ['rejected', '', '"5000"']);
    await expect(z.coerce.string().regex(/^\d{4}$/), z.string().regex(/^\d{4}$/), ['rejected', '', '1000']);
    const at = (date: any) => z.string().datetime().pipe(date);
    await expect(at(z.coerce.date()), at(z.coerce.date().min(new Date('1995-01-01'))), ['rejected', '', '"1970-01-01T00:00:00.000Z"']);
    const digits = (most: number) => z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().max(most));
    await expect(digits(4000), digits(3000), ['rejected', '', '"3999"']);
  });

  test(version + ': patterns that allow a little less', async () => {
    await expect(z.string().regex(/^[a-zA-Z0-9_+]+$/), z.string().regex(/^[a-zA-Z0-9_]+$/), ['rejected', '', '"+"']);
    await expect(z.string().regex(/^-?\d+(px|em|rem|vh|vw)$/), z.string().regex(/^-?\d+(px|em|rem|vh)$/), ['rejected', '', '"-1vw"']);
    await expect(z.string(), z.string().regex(/^[^;]*$/), ['rejected', '', '";"']);
  });

  test(version + ': an intersection with a union, a record or an optional field', async () => {
    const message = (phone: any) => z.object({ id: z.string() }).and(z.union([z.object({ type: z.literal('mail'), to: z.string() }), z.object({ type: z.literal('sms'), phone })]));
    await expect(message(z.string()), message(z.string().max(20)), ['rejected', 'phone', '{"id":"a","type":"sms","phone":"' + 'a'.repeat(21) + '"}']);
    const row = (kind: any) => z.object({ id: z.string() }).and(z.record(z.string(), z.any())).and(z.object({ kind }));
    await expect(row(z.enum(['x', 'y', 'z'])), row(z.enum(['x', 'y'])), ['rejected', 'kind', '{"id":"a","kind":"z"}']);
    const size = (width: any) => z.union([z.object({ auto: z.boolean() }), z.object({ width: width.optional() })]).and(z.object({ id: z.string() }));
    await expect(size(z.string()), size(z.string().trim()), ['changed', 'width', '{"id":"a","width":" "}', /^" " is now ""$/]);
  });

  test(version + ': limits that come from the clock', async () => {
    const from = (date: Date) => z.object({ start: z.coerce.date().min(date) });
    // Which of these accepts a certain second is decided by when they run.
    await expect(from(new Date()), from(new Date(Date.now() - 1000)));
    await expect(from(new Date('2020-01-01')), from(new Date()), ['rejected', 'start', '{"start":"2020-01-01"}']);
  });

  test(version + ': a class that extends Date', async () => {
    const day = (length: number) => class Day extends Date {
      override toJSON() { return this.toISOString().slice(0, length); }
      addDays(days: number) { return new Day(+this + days * 86_400_000); }
    };
    const [Day, Month] = [day(10), day(7)];
    const text = (change: (at: string) => unknown) => z.string().datetime().transform(change);
    const short = version === 'Zod 3' ? '"2024-01-02T03:04Z"' : '"2024-01-02T03:04:05Z"';
    const written = text((at) => new Day(at).toJSON());
    await expect(written, text((at) => new Month(at).toJSON()), ['changed', '', short, /^"2024-01-02" is now "2024-01"$/]);
    await expect(text((at) => new Date(at).toISOString().slice(0, 10)), written);
    // These call a method that only the class has.
    const later = (days: number) => text((at) => new Day(at).addDays(days).toJSON());
    await expect(later(7), later(8), ['changed', '', short, /^"2024-01-09" is now "2024-01-10"$/]);
    const until = (year: number) => z.coerce.date().refine((at: Date) => new Day(at).addDays(1).getUTCFullYear() < year);
    await expect(until(2101), until(2100), ['rejected', '', '"2100-01-01"']);
    // Its own methods are not asked when a result is written down.
    class Local extends Date {
      override toISOString(): string { throw new Error('This one has no time zone'); }
      override [Symbol.toPrimitive](): never { throw new Error('This one is not a number'); }
    }
    const moved = (by: number) => text((at) => new Local(new Date(at).getTime() + by));
    await expect(moved(0), text((at) => new Local(at)));
    await expect(moved(0), moved(1000), ['changed', '', short, /^new Date\("2024-01-02T03:04:0\d\.000Z"\) is now new Date\("2024-01-02T03:04:0\d\.000Z"\)$/]);
    // This one is a Date only by its class, and the methods of Date do not work with it.
    const around = (by: number) => text((at) => new Proxy(new Date(new Date(at).getTime() + by), {
      get: (date, key) => { const value = Reflect.get(date, key); return typeof value === 'function' ? value.bind(date) : value; },
    }));
    await expect(around(0), text((at) => new Date(at)));
    await expect(around(0), around(1000), ['changed', '', short, /^new Date\("2024-01-02T03:04:0\d\.000Z"\) is now new Date\("2024-01-02T03:04:0\d\.000Z"\)$/]);
  });

  test(version + ': objects that keep what they hold to themselves', () =>
    expect(z.string().url().transform((text: string) => new URL(text)), z.string().url().transform((text: string) => new URL(text.toLowerCase())),
      ['changed', '', '"https://example.com/A?B=C"', /^new URL\("https:\/\/example\.com\/A\?B=C"\) is now new URL\("https:\/\/example\.com\/a\?b=c"\)$/]));

  test(version + ': schemas that contain themselves', async () => {
    const tree = (name: unknown): unknown => {
      const node: unknown = z.lazy(() => z.object({ name, children: z.array(node) }));
      return node;
    };
    assert.equal((await run(tree(z.string()), tree(z.string()))).same, true);
    await expect(tree(z.string()), tree(z.string().max(3)), ['rejected', 'name', '{"name":"aaaa","children":[]}']);
  });

  test(version + ': records, tuples, sets, maps, dates and bigints', async () => {
    await expect(z.record(z.string(), z.number()), z.record(z.string(), z.number().max(5)), ['rejected', '*', '{"a":6}']);
    await expect(z.tuple([z.string(), z.number()]), z.tuple([z.string(), z.number(), z.boolean()]), ['rejected', '', '["a",1]'], ['accepted', '', '["a",1,true]']);
    await expect(z.set(z.string()), z.set(z.string()).max(1), ['rejected', '', 'new Set(["a",""])']);
    await expect(z.map(z.string(), z.number()), z.map(z.string(), z.number().max(5)), ['rejected', '*', 'new Map([["a",6]])']);
    await expect(z.date(), z.date().min(new Date('2020-01-01')), ['rejected', '', 'new Date("2000-01-01T00:00:00.000Z")']);
    await expect(z.date().min(new Date('2020-01-01')), z.date().min(new Date('2021-01-01')), ['rejected', '', 'new Date("2020-01-01T00:00:00.000Z")']);
    await expect(z.date().max(new Date('2030-01-01')), z.date().max(new Date('2029-01-01')), ['rejected', '', 'new Date("2029-01-01T00:00:00.001Z")']);
    await expect(z.bigint(), z.bigint().max(9n), ['rejected', '', '10n']);
  });

  test(version + ': the limit of a list whose items have to differ', async () => {
    const areUnique = (items: Iterable<unknown>) => new Set(items).size === [...items].length;
    const areNew = (items: any[]) => areUnique(items.map(({ id }) => id));
    const list = (item: any, rule: (items: any[]) => boolean = areUnique) => (most: number) => z.array(item).max(most).refine(rule);
    const choices = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const lists: Record<string, (most: number) => any> = {
      texts: list(z.string()),
      'a superRefine': (most) => z.array(z.string()).max(most).superRefine((items: string[], context: any) => {
        if (!areUnique(items)) context.addIssue({ code: 'custom', message: 'twice' });
      }),
      'without regard to case': list(z.string(), (items) => areUnique(items.map((item) => item.trim().toLowerCase()))),
      ids: list(z.object({ name: z.string(), id: z.string().uuid(), on: z.boolean() }), areNew),
      'ids further in': list(z.object({ user: z.object({ id: z.number().int() }) }), (items) => areNew(items.map(({ user }) => user))),
      'ids in a union': list(z.discriminatedUnion('type', [z.object({ type: z.literal('a'), id: z.string() }), z.object({ type: z.literal('b'), id: z.string() })]), areNew),
      'items with a rule': list(z.object({ to: z.number(), from: z.number(), id: z.string() }).refine(({ from, to }: any) => from <= to), (items) => areUnique(items.map(({ from }) => from))),
      pairs: list(z.object({ a: z.enum(['a', 'b', 'c']), b: z.enum(['a', 'b', 'c']) }), (items) => areUnique(items.map(({ a, b }) => a + b))),
      'pairs next to a price': list(z.object({ a: z.enum(['a', 'b', 'c']), b: z.enum(['a', 'b', 'c']), price: z.number() }), (items) => areUnique(items.map(({ a, b }) => a + b))),
      'choices or null': list(z.enum(choices.slice(0, 5)).nullable()),
      'lists of choices': list(z.array(z.enum(['a', 'b'])), (items) => areUnique(items.map((item) => item.join()))),
      // The rule mentions a length for which there are not enough letters.
      letters: list(z.string().length(1), (items) => areUnique(items) && items.length < 100),
      tuples: list(z.tuple([z.string(), z.number()]), (items) => areUnique(items.map(([key]) => key))),
      numbers: list(z.number()),
      'numbers from 0 to 1': list(z.number().min(0).max(1)),
      choices: list(z.enum(choices)),
      literals: list(z.union(choices.map((choice) => z.literal(choice)))),
      dates: list(z.date(), (items) => areUnique(items.map(Number))),
      uuids: list(z.string().uuid()),
      emails: list(z.string().email()),
      codes: list(z.string().regex(/^[A-Z]{3}-\d\d$/)),
      'a set of emails': (most) => z.set(z.string().email()).max(most),
      'a set of ids': (most) => z.set(z.object({ id: z.string(), name: z.string() })).max(most).refine((items: Set<any>) => areNew([...items])),
    };
    for (const [name, make] of Object.entries(lists)) {
      const { findings, beyond } = await run(make(10), make(5));
      const found = findings.map(({ kind, path, payload }) => [kind, path, [...(runInThisContext('(' + payload + ')') as Iterable<unknown>)].length]);
      assert.deepEqual([found, beyond], [[['rejected', '', 6]], []], name);
    }

    await expect(z.array(z.string()).refine(areUnique), z.array(z.string()).max(5).refine(areUnique), ['rejected', '', '["a","","c","d","e","f"]']);
    const post = (most: number) => z.object({ tags: z.array(z.string()).max(most) }).refine(({ tags }: any) => areUnique(tags));
    await expect(post(10), post(5), ['rejected', 'tags', '{"tags":["a","","c","d","e","f"]}']);
    const { findings } = await run(z.set(z.string().uuid()).max(20), z.set(z.string().uuid()).max(15));
    assert.deepEqual(findings.map(({ kind }) => kind), ['rejected']);

    // Without such a rule, a list of the same items is easier to read.
    const other = list(z.string(), ([first]) => first !== 'none');
    await expect(other(10), other(5), ['rejected', '', 'Array(6).fill("a")']);
  });

  test(version + ': a limit for which there are not enough different items is told', async () => {
    const areUnique = (items: unknown[]) => new Set(items).size === items.length;
    const beyond = async (make: (most: number) => unknown) => (await run(make(10), make(5))).beyond.sort((a, b) => a - b);
    const code = z.string().regex(/^(?:aa|bb)x$/);
    assert.deepEqual(await beyond((most) => z.array(code).max(most).refine(areUnique)), [5, 10]);
    assert.deepEqual(await beyond((most) => z.object({ codes: z.array(code).max(most) }).refine(({ codes }: any) => areUnique(codes))), [5, 10]);
    assert.deepEqual(await beyond((most) => z.set(code).max(most)), [5, 10]);
    assert.deepEqual(await beyond((most) => z.array(code).max(most).refine(async (codes: string[]) => areUnique(codes))), [5, 10]);
    assert.deepEqual(await beyond((most) => z.array(z.instanceof(URL)).max(most).refine((urls: URL[]) => areUnique(urls.map(String)))), [5, 10]);
    // There are no more than two choices, and the other rule does not mind if they are the same.
    assert.deepEqual(await beyond((most) => z.set(z.enum(['a', 'b'])).max(most)), []);
    assert.deepEqual(await beyond((most) => z.array(z.enum(['a', 'b'])).max(most).refine(areUnique)), []);
    assert.deepEqual(await beyond((most) => z.array(code).max(most).refine((codes: string[]) => codes[0] !== 'none')), []);
    assert.deepEqual(await beyond((most) => z.object({ codes: z.array(code).max(most), name: z.string() }).refine(({ name }: any) => name !== 'none')), []);
    assert.deepEqual(await beyond((most) => z.object({ codes: z.union([z.string(), z.array(code).max(7)]), name: z.string().max(most) }).refine(({ name }: any) => name !== 'none')), []);
  });

  test(version + ': long lists of large items do not take the place of other payloads', async () => {
    const row = (most: number) => z.object({ ...Object.fromEntries(Array.from({ length: 41 }, (_, index) => ['k' + index, z.string()])), last: z.string().max(most) });
    const rows = (most: number) => z.array(row(most)).max(200).refine((items: any[]) => new Set(items.map(({ k0 }) => k0)).size === items.length);
    const { findings, stopped, payloads } = await run(rows(9), rows(5));
    assert.deepEqual([findings.map(({ kind, path }) => [kind, path]), stopped], [[['rejected', '[].last']], false]);
    assert.ok(payloads > 5_000, String(payloads));

    // Each item has a list of its own, as with the numbers that stand for a text.
    const texts = (most: number) => z.array(z.object({ numbers: z.array(z.number()).length(1536), text: z.string().max(most) })).max(100).refine((items: any[]) => items.length !== 77);
    const long = await run(texts(9), texts(5));
    assert.deepEqual([long.findings.map(({ path }) => path), long.stopped], [['[].text'], false]);
  });

  test(version + ': a default that depends on chance or the clock is not a change', () =>
    expect(
      z.object({ id: z.string().default(() => crypto.randomUUID()), at: z.date().default(() => new Date()), n: z.number() }),
      z.object({ id: z.string().default(() => crypto.randomUUID()), at: z.date().default(() => new Date()), n: z.number().optional() }),
      ['accepted', 'n', '{}'],
    ));

  test(version + ': a default that asks for the time, and that has changed', async () => {
    const HOUR = 3_600_000;
    const session = (time: number) => z.object({ expiresAt: z.number().default(() => Date.now() + time) });
    await expect(session(HOUR), session(24 * HOUR), ['changed', 'expiresAt', '{}']);
    await expect(session(HOUR), session(HOUR));
    await expect(z.number().transform((s: number) => Date.now() + s * 1000), z.number().transform((s: number) => Date.now() + s), ['changed', '', '1']);
    const trial = (days: number) => z.date().default(() => new Date(Date.now() + days * 24 * HOUR));
    await expect(trial(7), trial(14), ['changed', '', 'undefined']);
    await expect(z.object({ until: trial(7) }), z.object({ until: trial(14) }), ['changed', 'until', '{}']);
    const at = (make: () => string) => z.object({ at: z.string().default(make) });
    await expect(at(() => new Date().toISOString()), at(() => new Date().toISOString().slice(0, 10)), ['changed', 'at', '{}']);
    await expect(at(() => new Date().toISOString()), at(() => 'never'), ['changed', 'at', '{}', /is now "never"$/]);
    const { findings } = await run(z.object({ at: z.coerce.date().catch(() => new Date()) }), z.object({ at: z.coerce.date().catch(() => new Date(0)) }));
    assert.deepEqual(findings.map(({ kind, path }) => [kind, path]), [['changed', 'at']]);
  });

  test(version + ': a random default that is always the same now, and the other way round', async () => {
    const job = (id: unknown) => z.object({ id: z.string().default(id) });
    await expect(job(() => crypto.randomUUID()), job('none'), ['changed', 'id', '{}', /^".{36}" is now "none"$/]);
    await expect(job('none'), job(() => crypto.randomUUID()), ['changed', 'id', '{}', /^"none" is now ".{36}"$/]);
  });

  test(version + ': the same random default after another one that is new', async () => {
    const more = { token: z.string().default(() => crypto.randomUUID()) };
    const makes: (() => unknown)[] = [
      () => crypto.randomUUID(),
      () => Date.now() + '-' + Math.random(),
      // These only have a few values, so the same one can come twice in a row.
      () => 'abc'[Math.floor(Math.random() * 3)],
      () => String(Math.floor(Math.random() * 10)),
    ];
    for (const make of makes) {
      const post = (more: object) => z.object({ ...more, id: z.string().default(make) });
      const { findings } = await run(post({}), post(more));
      assert.deepEqual(findings.filter(({ path }) => path === 'id'), [], String(make));
    }
  });

  test(version + ': a record with a random key', async () => {
    const token = { token: z.string().default(() => crypto.randomUUID()) };
    const post = (make: () => object, more = {}) => z.object({ ...more, m: z.record(z.string(), z.number()).default(make), n: z.number().default(1) });
    const random = () => ({ [crypto.randomUUID()]: 1 });
    const about = async (older: unknown, newer: unknown) => (await run(older, newer)).findings.map(({ path, reason }) => path.replace(/[\w-]{36}/, 'ID') + ' ' + reason).filter((text) => text.startsWith('m'));
    assert.deepEqual(await about(post(random), post(random, token)), []);
    assert.equal((await about(post(random), post(() => ({})))).length, 1);
    assert.equal((await about(post(() => ({})), post(random))).length, 1);
    // Something else that comes and goes in the same place is no reason to drop this one.
    const coin = (more: object) => () => ({ ...(Math.random() < 0.5 && { a: 1 }), ...more });
    assert.deepEqual(await about(post(coin({ b: 1 })), post(coin({}))), ['m.b was 1, is now missing']);
    // Neither is it if this one comes and goes as well, as long as its name stays the same.
    const two = () => { const more = coin({})(); return { ...more, ...(Math.random() < 0.5 && { b: 1 }) }; };
    assert.deepEqual(await about(post(coin({})), post(two)), ['m.b was missing, is now 1']);
    assert.deepEqual(await about(post(two), post(coin({}))), ['m.b was 1, is now missing']);
    assert.deepEqual(await about(post(two), post(two)), []);
  });

  test(version + ': a function that sees the whole object', async () => {
    const whole = (change: (value: any) => unknown) => z.object({ name: z.string(), role: z.enum(['user', 'admin']), n: z.number() }).transform(change);
    const same = whole((value) => value);
    await expect(same, whole((value) => ({ ...value, name: value.name.toLowerCase() })), ['changed', 'name', '{"name":"A","role":"user","n":1}', /^"A" is now "a"$/]);
    await expect(same, whole((value) => ({ ...value, n: Math.min(value.n, 50) })), ['changed', 'n', '{"name":"a","role":"user","n":51}']);
    await expect(whole(({ role }) => ({ isAdmin: role === 'admin' })), whole(() => ({ isAdmin: false })), ['changed', 'isAdmin', '{"name":"a","role":"admin","n":1}', /^true is now false$/]);
    await expect(whole(({ n }) => n).pipe(z.number().max(20)), whole(({ n }) => n).pipe(z.number().max(15)), ['rejected', '', '{"name":"a","role":"user","n":16}']);
    const list = z.array(z.string());
    await expect(list.transform((items: string[]) => items), list.transform((items: string[]) => items.filter(Boolean)), ['changed', '', '[""]']);
    const trimmed = (value: any) => (typeof value?.name === 'string' ? { ...value, name: value.name.trim() } : value);
    await expect(z.preprocess((value: unknown) => value, z.object({ name: z.string() })), z.preprocess(trimmed, z.object({ name: z.string() })), ['changed', 'name', '{"name":" "}']);
  });

  test(version + ': a new rule that only fails without the optional fields', async () => {
    const text = () => z.string().optional();
    const customer = () => z.object({ type: z.enum(['person', 'company']), vat: text(), taxId: text() });
    const rule = (c: any) => c.type !== 'company' || c.vat || c.taxId;
    const lost = async (older: any, newer: any, payload: string) => {
      const { findings } = await run(older, newer, { constants: ['webhook'] });
      assert.deepEqual(findings.map(({ kind, path, short }) => [kind, path, short]), [['rejected', '', payload]]);
    };
    const company = '{"type":"company"}';
    await lost(customer(), customer().refine(rule), company);
    await lost(customer().strict(), customer().strict().refine(rule), company);
    await lost(customer().optional(), customer().refine(rule).optional(), company);
    const hook = z.object({ type: z.string(), url: text() });
    await lost(hook, hook.refine((h: any) => h.type !== 'webhook' || !!h.url), '{"type":"webhook"}');
    const span = z.object({ allDay: z.boolean(), start: text(), end: text() });
    await lost(span, span.refine((s: any) => s.allDay || s.start || s.end), '{"allDay":false}');
    // Something else is around the object, but no other object.
    const same = (value: unknown) => value;
    await lost(customer().transform(same), customer().refine(rule).transform(same), company);
    await lost(z.preprocess(same, customer()), z.preprocess(same, customer().refine(rule)), company);
    const both = () => customer().and(z.object({ id: z.number() }));
    await lost(both(), both().refine(rule), '{"id":1,"type":"company"}');
    await lost(z.union([z.number(), customer()]), z.union([z.number(), customer().refine(rule)]), company);
    const parsed = (schema: any) => z.string().transform((text: string) => JSON.parse(text)).pipe(schema);
    const { findings } = await run(parsed(customer()), parsed(customer().refine(rule)));
    assert.deepEqual(findings.filter(({ kind }) => kind === 'rejected').map(({ payload }) => JSON.parse(JSON.parse(payload!))), [{ type: 'company' }]);
    // In a field or a list it is tried on its own.
    await expect(z.object({ by: customer() }), z.object({ by: customer().refine(rule) }), ['rejected', 'by', `{"by":${company}}`]);
    await expect(z.array(customer()), z.array(customer().refine(rule)), ['rejected', '[]', `[${company}]`]);
    await expect(customer().refine(rule), customer().refine((c: any) => rule(c)));
  });

  test(version + ': an object in a field of another one is not tried both ways as a part of it', async () => {
    const inner = () => z.object({ a: z.string().optional(), b: z.string().optional(), c: z.string().optional() });
    const count = async (make: (inner: any) => any) => {
      const { payloads, findings } = await run(make(inner()), make(inner()).refine((value: any) => value !== 0));
      assert.deepEqual(findings, []);
      return payloads;
    };
    const [alone, once, twice] = [await count((one) => one), await count((one) => z.object({ one })), await count((one) => z.object({ one: z.object({ one }) }))];
    assert.ok(once < alone / 2 && twice < alone / 2, [alone, once, twice].join());
  });

  test(version + ': the white space in a value is shown as it is', async () => {
    const indent = (by: string) => z.object({ indent: z.string().default(by) });
    await expect(indent('  '), indent('    '), ['changed', 'indent', '{}', /^" {2}" is now " {4}"$/]);
    await expect(indent(' '), indent('\n\t '), ['changed', 'indent', '{}', /^" " is now "\\n\\t "$/]);
    const text = (change: (text: string) => string) => z.string().transform(change);
    const reasons = async (older: unknown, newer: unknown, recorded: unknown[]) => (await run(older, newer, { recorded })).findings.map(({ reason, payload }) => payload + ': ' + reason);
    assert.deepEqual(await reasons(z.string().trim(), z.string().trim().transform((text: string) => text.replace(/ {2,}/g, ' ')), ['a  b']), ['"a  b": "a  b" is now "a b"']);
    assert.deepEqual(await reasons(z.string(), text((text) => text.replace(/\s+/g, ' ')), ['\u00a0']), ['"\\u00a0": "\\u00a0" is now " "']);
    const joined = (by: string) => z.array(z.string()).transform((items: string[]) => items.join(by));
    await expect(joined(', '), joined(',  '), ['changed', '', '["a","a"]', /^"a, a" is now "a, {2}a"$/]);
  });

  test(version + ': a message is on one line, with the spaces of what it quotes', async () => {
    const said = async (message: string) => (await run(z.string(), z.string().refine(() => false, message))).findings.map(({ reason }) => reason);
    assert.deepEqual(await said('Not\n  this'), ['Not this']);
    assert.deepEqual(await said('Not \r\n\r\n\tthis,\tnor\u2028that'), ['Not this, nor that']);
    assert.deepEqual(await said("Not 'a  b'"), ["Not 'a  b'"]);
    const { findings } = await run(z.enum(['a  b', 'c']), z.enum(['a b', 'c']));
    const [gone] = findings.filter(({ kind }) => kind === 'rejected');
    assert.equal(gone!.reason, version === 'Zod 3' ? "Invalid enum value. Expected 'a b' | 'c', received 'a  b'" : 'Invalid option: expected one of "a b"|"c"');
  });

  test(version + ': large objects with a rule do not take the time from the ones after them', async () => {
    const fields = (name: string) => Object.fromEntries(Array.from({ length: 15 }, (_, index) => [name + index, index % 3 ? z.string().optional() : z.number()]));
    const whole = (most: number) => z.object(fields('a')).and(z.object(fields('b'))).and(z.object(fields('c'))).and(z.object({ ...fields('d'), note: z.string().max(most) })).refine((value: any) => value.a0 !== 12345);
    const { findings } = await run(whole(50), whole(20));
    assert.deepEqual(findings.map(({ kind, path }) => [kind, path]), [['rejected', 'note']]);
  });

  test(version + ': a field that is gone, along with its random default', () =>
    expect(z.object({ id: z.string().default(() => crypto.randomUUID()), n: z.number() }), z.object({ n: z.number() }), ['changed', 'id', '{"n":1}', /^was ".{36}", is now missing$/]));

  test(version + ': limits on text that has to look like something', async () => {
    await expect(z.string().email(), z.string().email().max(100), ['rejected', '', '"a".repeat(89) + "@example.com"']);
    await expect(z.string().url(), z.string().url().max(100), ['rejected', '', '"https://example.co" + "m".repeat(83)']);
    await expect(z.string().regex(/^\d+$/), z.string().regex(/^\d+$/).max(10), ['rejected', '', '"00000000000"']);
    await expect(z.string().regex(/^\d+$/), z.string().regex(/^\d{1,5}$/), ['rejected', '', '"111111"']);
    const password = (least: number) => z.string().min(least).regex(/[A-Z]/).regex(/[0-9]/);
    const { findings } = await run(password(8), password(12));
    assert.deepEqual(findings.map(({ kind, reason }) => [kind, reason.replace(/\D+/, '')]), [['rejected', '12' + (version === 'Zod 3' ? ' character(s)' : ' characters')]]);
  });

  test(version + ': text that is trimmed or gets another case, next to a limit or a pattern', async () => {
    const text = z.string();
    const kinds = async (older: unknown, newer: unknown) => (await run(older, newer)).findings.map(({ kind }) => kind);
    await expect(text.min(8), text.trim().min(8), ['rejected', '', '"aaaaaaa "'], ['changed', '', '"aaaaaaaa "']);
    await expect(text.trim().regex(/^\d{6}$/), text.regex(/^\d{6}$/), ['rejected', '', '" 000000"']);
    await expect(text.length(3), text.length(3).toLowerCase(), ['changed', '', '"AAA"', /^"AAA" is now "aaa"$/]);
    await expect(text.trim().max(50), text.max(50).trim(), ['rejected', '', '"a".repeat(50) + " "']);
    await expect(text.min(1), text.trim().min(1), ['rejected', '', '" "'], ['changed', '', '" a "']);
    const trimmed = (value: unknown) => (typeof value === 'string' ? value.trim() : value);
    const forms: [unknown, unknown, Finding['kind']][] = [
      [text.min(8).max(64), text.trim().min(8).max(64), 'rejected'],
      [text.length(6), text.trim().length(6), 'rejected'],
      [text.min(10), text.min(10).trim(), 'changed'],
      [text.trim().min(8), text.min(8), 'changed'],
      [text.trim().length(6), text.length(6), 'rejected'],
      [text.trim().uuid(), text.uuid(), 'rejected'],
      [text.trim().date(), text.date(), 'rejected'],
      [text.trim().regex(/^\+[1-9]\d{1,14}$/), text.regex(/^\+[1-9]\d{1,14}$/), 'rejected'],
      [text.length(2), text.length(2).toLowerCase(), 'changed'],
      [text.min(30), text.min(30).toLowerCase(), 'changed'],
      [text.length(3), text.length(3).toUpperCase(), 'changed'],
      [text.toLowerCase().regex(/^[a-z]{2}-\d$/), text.regex(/^[a-z]{2}-\d$/), 'rejected'],
      [text.toUpperCase().regex(/^[A-Z]{2}-\d$/), text.regex(/^[A-Z]{2}-\d$/), 'rejected'],
      [text.trim().startsWith('sk_'), text.startsWith('sk_'), 'rejected'],
      // The text has to be of some kind and of some length at once.
      [text.regex(/^[\d ]+$/).min(12), text.trim().regex(/^[\d ]+$/).min(12), 'rejected'],
      [text.trim().regex(/^\d+$/).min(12), text.regex(/^\d+$/).min(12), 'rejected'],
      [z.preprocess(trimmed, text.regex(/^\d{6}$/)), text.regex(/^\d{6}$/), 'rejected'],
    ];
    for (const [index, [older, newer, kind]] of forms.entries()) assert.ok((await kinds(older, newer)).includes(kind), 'form ' + index);
  });

  test(version + ': limits on text that can only grow in the middle, or in a pattern that looks ahead', async () => {
    const image = (most: number) => z.string().startsWith('https://').endsWith('.png').max(most);
    await expect(image(500), image(200), ['rejected', '', '"https://" + "a".repeat(189) + ".png"']);
    // The order of the two rules makes no difference.
    await expect(z.string().endsWith('.png').startsWith('a/').max(30), z.string().endsWith('.png').startsWith('a/').max(20), ['rejected', '', '"a/aaaaaaaaaaaaaaa.png"']);
    const upload = (most: number) => z.string().regex(/^uploads\/.+\.json$/).max(most);
    await expect(upload(500), upload(200), ['rejected', '', '"uploads/" + "a".repeat(188) + ".json"']);
    const least = (length: number) => z.string().startsWith('ab').endsWith('yz').min(length);
    await expect(least(6), least(9), ['rejected', '', '"abaayz"']);
    const password = (length: string) => z.string().regex(new RegExp('^(?=.*[A-Z])(?=.*\\d).{' + length + '}$'));
    await expect(password('6,'), password('8,'), ['rejected', '', '"0.000Z"']);
    const { findings } = await run(password('8,'), password('8,32'));
    assert.deepEqual(findings.map(({ kind, payload }) => [kind, JSON.parse(payload).length]), [['rejected', 33]]);
  });

  test(version + ': limits on text that also has to pass a rule in code', async () => {
    const isStrong = (text: string) => /[A-Z]/.test(text) && /[0-9]/.test(text);
    const isLink = (text: string) => text.startsWith('https://');
    const text = z.string();
    const long = '"https://example.co" + "m".repeat(183)';
    const { findings } = await run(text.min(8).refine(isStrong), text.min(12).refine(isStrong));
    assert.deepEqual(findings.map(({ kind, reason }) => [kind, reason.replace(/\D+/, '')]), [['rejected', '12' + (version === 'Zod 3' ? ' character(s)' : ' characters')]]);
    await expect(text.max(500).refine(isLink), text.max(200).refine(isLink), ['rejected', '', long, /200 character/]);
    await expect(text.refine(isLink), text.max(200).refine(isLink), ['rejected', '', long, /200 character/]);
    if (version === 'Zod 4') await expect(text.refine(isLink), text.refine(isLink).max(200), ['rejected', '', long, /200 character/]);
    const link = (most: number) => z.object({ link: text.max(most).refine(isLink).optional(), n: z.number() });
    await expect(link(500), link(200), ['rejected', 'link', '{"link":' + long + ',"n":1}']);
    const read = (most: number) => text.max(most).transform((value: string) => value.trim()).refine(isLink);
    await expect(read(500), read(200), ['rejected', '', long]);
    // This one can only grow in the middle.
    const isSite = (text: string) => isLink(text) && text.endsWith('.com');
    await expect(text.max(50).refine(isSite), text.max(30).refine(isSite), ['rejected', '', '"https://exxxxxxxxxxxxxample.com"']);
    // With Zod 3 the constants come from the source of the module, as its functions are wrapped.
    const key = (most: number) => text.refine((text: string) => text.startsWith('sk_') && text.length <= most);
    const { findings: [within] } = await run(key(100), key(50), { constants: ['sk_', 100, 101, 99, 50, 51, 49] });
    assert.deepEqual([within?.kind, JSON.parse(within?.payload ?? '""').length], ['rejected', 51]);
    await expect(text.max(500).refine(isLink), text.max(500).refine((text: string) => text.startsWith('https://')));
    // Nothing is found that such a rule lets through.
    const isOdd = (text: string) => text === [...'yxw'].reverse().join('');
    assert.equal((await run(text.max(500).refine(isOdd), text.max(200).refine(isOdd))).hollow, true);
    // A schema that never ends is still no reason to stop.
    const endless = (most: number) => { const schema: any = text.max(most).pipe(z.lazy(() => schema)); return schema; };
    assert.equal((await run(endless(50), endless(20), { time: 1_000 })).hollow, true);
  });

  test(version + ': limits on text in an object that has a rule in code', async () => {
    const isLink = (text: unknown) => typeof text === 'string' && text.startsWith('https://');
    const text = (most: number) => z.string().max(most);
    const long = '"https://example.co" + "m".repeat(183)';
    const post = (most: number) => z.object({ link: text(most) }).refine(({ link }: any) => isLink(link));
    await expect(post(500), post(200), ['rejected', 'link', '{"link":' + long + '}', /200 character/]);
    await expect(post(200), post(500), ['accepted', 'link', '{"link":' + long + '}']);
    await expect(post(500), post(500));
    const optional = (most: number) => z.object({ link: text(most).optional(), n: z.number() }).refine(({ link }: any) => !link || isLink(link));
    await expect(optional(500), optional(200), ['rejected', 'link', '{"n":1,"link":' + long + '}']);
    // The rule may be further out, and what it wants may be in a list or in one side of an intersection.
    const nested = (most: number) => z.object({ post: z.object({ link: text(most) }) }).refine(({ post }: any) => isLink(post.link));
    await expect(nested(500), nested(200), ['rejected', 'post.link', '{"post":{"link":' + long + '}}']);
    const list = (most: number) => z.object({ links: z.array(text(most)).min(1) }).refine(({ links }: any) => links.every(isLink));
    await expect(list(500), list(200), ['rejected', 'links[]', '{"links":[' + long + ']}']);
    const both = (most: number) => z.object({ link: text(most) }).and(z.object({ n: z.number().optional() })).refine(({ link }: any) => isLink(link));
    await expect(both(500), both(200), ['rejected', 'link', '{"link":' + long + '}']);
    const later = (most: number) => z.object({ link: text(most) }).refine(async ({ link }: any) => isLink(link));
    await expect(later(500), later(200), ['rejected', 'link', '{"link":' + long + '}']);
    // A field with a rule of its own is also tried with texts that the other rule only lets through once they are longer.
    const isStrong = (text: string) => /[A-Z]/.test(text) && /[0-9]/.test(text);
    const twice = (most: number) => z.object({ word: text(most).refine(isStrong) }).refine(({ word }: any) => word.length >= 25);
    const { findings: [grown] } = await run(twice(30), twice(5), { constants: [25, 26, 24] });
    assert.deepEqual([grown?.kind, grown?.path], ['rejected', 'word']);
    // With many fields that did not change, such texts would take the time from what comes after them.
    let longest = 0;
    const price = (most: number) => z.object({ link: z.string().url(), n: z.number() }).refine(({ link, n }: any) => {
      longest = Math.max(longest, link.length);
      return n <= most;
    });
    const { findings } = await run(price(100_000), price(90_000), { constants: [100_000, 100_001, 99_999, 90_000, 90_001, 89_999] });
    assert.deepEqual([findings.map(({ path, payload }) => [path, JSON.parse(payload).n]), longest < 1_000], [[['', 90_001]], true]);
  });

  test(version + ': limits on text that also has to pass a rule that has to be waited for', async () => {
    const isStrong = async (text: string) => /[A-Z]/.test(text) && /[0-9]/.test(text);
    const isLink = async (text: string) => text.startsWith('https://');
    const text = z.string();
    const long = '"https://example.co" + "m".repeat(183)';
    await expect(text.max(500).refine(isLink), text.max(200).refine(isLink), ['rejected', '', long, /200 character/]);
    await expect(text.max(200).refine(isLink), text.max(500).refine(isLink), ['accepted', '', long]);
    await expect(text.refine(isLink), text.max(200).refine(isLink), ['rejected', '', long, /200 character/]);
    await expect(text.max(500).refine(isLink), text.max(500).refine(async (text: string) => text.startsWith('https://')));
    const { findings } = await run(text.min(8).refine(isStrong), text.min(12).refine(isStrong));
    assert.deepEqual(findings.map(({ kind, reason }) => [kind, reason.replace(/\D+/, '')]), [['rejected', '12' + (version === 'Zod 3' ? ' character(s)' : ' characters')]]);
    const link = (most: number) => z.object({ link: text.max(most).refine(isLink).optional(), n: z.number() });
    await expect(link(500), link(200), ['rejected', 'link', '{"link":' + long + ',"n":1}']);
    await expect(z.array(text.max(500).refine(isLink)), z.array(text.max(200).refine(isLink)), ['rejected', '[]', '[' + long + ']']);
    const read = (most: number) => text.max(most).transform(async (value: unknown) => String(value).trim()).refine((text: string) => text.startsWith('https://'));
    await expect(read(500), read(200), ['rejected', '', long]);
    // This one can only grow in the middle.
    const isSite = async (text: string) => text.startsWith('https://') && text.endsWith('.com');
    await expect(text.max(50).refine(isSite), text.max(30).refine(isSite), ['rejected', '', '"https://exxxxxxxxxxxxxample.com"']);
    // Only one version has to be waited for.
    await expect(text.max(500).refine((text: string) => text.startsWith('https://')), text.max(200).refine(isLink), ['rejected', '', long]);
    // Nothing is found that such a rule lets through.
    const isOdd = async (text: string) => text === [...'yxw'].reverse().join('');
    assert.equal((await run(text.max(500).refine(isOdd), text.max(200).refine(isOdd))).hollow, true);
  });

  test(version + ': a change next to a rule that has to be waited for', async () => {
    const isLink = async (text: string) => text.startsWith('https://');
    const page = (most: number) => z.object({ link: z.string().refine(isLink), n: z.number().max(most) });
    await expect(page(9), page(5), ['rejected', 'n', '{"link":"https://example.com","n":6}']);
    const event = (most: number) => z.union([z.object({ type: z.literal('a') }), z.object({ type: z.literal('b'), page: page(most) })]);
    await expect(event(9), event(5), ['rejected', 'page.n', '{"type":"b","page":{"link":"https://example.com","n":6}}']);
    // The rule is on the object, and is about two of its fields.
    const twice = (most: number) => z.object({ one: z.string(), two: z.string(), n: z.number().max(most) }).refine(async ({ one, two }: any) => one === two && one.startsWith('https://'));
    await expect(twice(9), twice(5), ['rejected', 'n', '{"one":"https://example.com","two":"https://example.com","n":6}']);
    const later = (most: number) => z.object({ link: z.string().refine((text: string) => new Promise((resolve) => setTimeout(() => resolve(text.startsWith('https://')), 5))), n: z.number().max(most) });
    await expect(later(9), later(5), ['rejected', 'n', '{"link":"https://example.com","n":6}']);
    // What the rule needs that was not loaded is still listed.
    const known = standIn('waited-for') as any;
    const checked = (rule: (text: string) => Promise<boolean>) => z.object({ link: z.string().refine(rule) });
    const { missing } = await run(checked(isLink), checked(async (text) => text.startsWith('https://') && (await known.ok(text)) === 1));
    assert.deepEqual(missing, ['waited-for']);
  });

  test(version + ': a change next to a rule that has to be waited for, after a schema with the same part that never answered', async () => {
    const isLink = async (text: string) => text.startsWith('https://');
    const never = () => new Promise(() => {});
    const page = (most: number) => z.object({ link: z.string().refine(isLink), n: z.number().max(most) });
    const all = (most: number) => z.object({ pages: z.array(page(most)) });
    const slow = (most: number) => z.object({ never: z.string().refine(never).optional(), all: all(most), n: z.number().max(most) });
    assert.equal((await run(slow(9), slow(5), { time: 3_000 })).stopped, true);
    await expect(all(9), all(5), ['rejected', 'pages[].n', '{"pages":[{"link":"https://example.com","n":6}]}']);
  });

  test(version + ': a slow rule in code that rejects a text of any other length', async () => {
    const isSlow = (text: string) => {
      if (text.length > 100 && text.startsWith('http')) for (const began = performance.now(); performance.now() - began < 20;);
      return text === 'https://example.com';
    };
    const link = (most: number) => z.string().max(most).refine(isSlow);
    const began = performance.now();
    const { stopped } = await run(link(5_000), link(4_000), { constants: Array.from({ length: 60 }, (_, index) => 200 + index), time: 100 });
    assert.deepEqual([stopped, performance.now() - began < 2_000], [true, true]);
  });

  test(version + ': how many there are, according to a function', async () => {
    const list = (most: number) => z.array(z.string()).refine((items: string[]) => items.length <= most);
    // With Zod 3 these come from the source of the module, as its functions are wrapped.
    const options = { constants: [30, 31, 29, 50_000, 50_001, 49_999] };
    const shorts = async (older: unknown, newer: unknown) => (await run(older, newer, options)).findings.map(({ short }) => short);
    assert.deepEqual(await shorts(list(50), list(30)), ['Array(31).fill("a")']);
    const post = z.object({ tags: z.array(z.string()) });
    assert.deepEqual(await shorts(post, post.refine(({ tags }: any) => tags.length <= 30)), ['{"tags":Array(31).fill("a")}']);
    assert.deepEqual(await shorts(z.string(), z.string().refine((text: string) => text.length <= 50_000)), ['"a".repeat(50001)']);
    const record = z.record(z.string(), z.number());
    const [short] = await shorts(record, record.refine((value: object) => Object.keys(value).length <= 30));
    assert.equal(Object.keys(JSON.parse(short!)).length, 31);
  });

  test(version + ': rules that compare the items of a list', () =>
    expect(z.array(z.number()), z.array(z.number()).refine((list: number[]) => list.every((item, index) => !index || item >= list[index - 1]!)), ['rejected', '', '[1,0]']));

  test(version + ': the same text twice', async () => {
    const signUp = (least: number, options: object = {}) => z.object({ email: z.string().email(), password: z.string().min(least), confirm: z.string() })
      .refine((value: any) => value.password === value.confirm, { message: 'the passwords differ', ...options });
    for (const options of [{}, { path: ['confirm'] }]) await expect(signUp(8, options), signUp(12, options), ['rejected', 'password', '{"email":"a@example.com","password":"aaaaaaaa","confirm":"aaaaaaaa"}']);
  });

  test(version + ': two rules for the whole, and rules for its fields', async () => {
    const date = () => z.string().refine((text: string) => !Number.isNaN(Date.parse(text)), 'not a date');
    const one = (...names: string[]) => (value: any) => names.filter((name) => value[name] !== undefined).length === 1;
    const filter = (most: number) => z.object({ id: z.string().optional(), name: z.string().optional(), since: date().optional(), until: date().optional(), note: z.string().max(most) })
      .refine(one('since', 'until'), 'since or until').refine(one('id', 'name'), 'id or name');
    const range = (most: number) => z.object({ from: date(), to: date(), id: z.string().optional(), name: z.string().optional(), note: z.string().max(most) })
      .refine((value: any) => value.from < value.to, 'from is not before to').refine(one('id', 'name'), 'id or name');
    for (const make of [filter, range]) {
      const { findings, hollow } = await run(make(9), make(5));
      assert.deepEqual([findings.map(({ kind, path }) => kind + ' ' + path), hollow], [['rejected note'], false]);
    }
  });

  test(version + ': a rule for one field that depends on another one', async () => {
    const percent = (most: number) => (d: any) => d.type !== 'percent' || d.value <= most;
    const [fixed, first, any] = [z.enum(['fixed', 'percent']), z.enum(['percent', 'fixed']), z.string()];
    const others = Object.fromEntries(Array.from({ length: 8 }, (_, index) => ['f' + index, index % 2 ? z.string() : z.number()]));
    const discount = (type: unknown, value: unknown, more: object = {}) => z.object({ ...more, type, value });
    // The function of a refine is hidden in one of Zod 3, so the command takes the numbers from the code around it.
    const reported = async (older: any, newer: any, ...numbers: number[]) => {
      const constants = ['percent', 'free', ...numbers.flatMap((number) => [number, number + 1, number - 1])];
      return (await run(older, newer, { constants })).findings.map(({ kind, payload }) => kind + ' ' + payload);
    };

    const values = [z.number(), z.number().min(0), z.number().positive(), z.number().int(), z.number().int().min(1), z.coerce.number(), z.number().default(1)];
    for (const type of [fixed, first, any]) {
      for (const [index, value] of values.entries()) {
        assert.deepEqual(await reported(discount(type, value), discount(type, value).refine(percent(100)), 100), ['rejected {"type":"percent","value":101}'], String(index));
      }
      const large = await reported(discount(type, z.number(), others), discount(type, z.number(), others).refine(percent(5_000)), 5_000);
      assert.deepEqual(large, ['rejected {"f0":1,"f1":"a","f2":1,"f3":"a","f4":1,"f5":"a","f6":1,"f7":"a","type":"percent","value":5001}']);
    }
    const optional = discount(fixed, z.number().optional());
    assert.deepEqual(await reported(optional, optional.refine((d: any) => d.value === undefined || percent(100)(d)), 100), ['rejected {"type":"percent","value":101}']);

    // The rule was there before, and only its limit is another one.
    const limits = (schema: any, rule: (most: number) => (value: any) => boolean) => reported(schema.refine(rule(90)), schema.refine(rule(50)), 90, 50);
    assert.deepEqual(await limits(discount(fixed, z.number()), percent), ['rejected {"type":"percent","value":51}']);
    const paid = (most: number) => (t: any) => t.paid || t.days <= most;
    assert.deepEqual(await limits(z.object({ paid: z.boolean(), days: z.number().int().positive() }), paid), ['rejected {"paid":false,"days":51}']);
    const free = (most: number) => (n: any) => n.plan !== 'free' || n.text.length <= most;
    assert.deepEqual(await limits(z.object({ plan: z.enum(['pro', 'free']), text: z.string() }), free), ['rejected {"plan":"free","text":"' + 'a'.repeat(51) + '"}']);
    const more = (most: number) => discount(fixed, z.number()).superRefine((d: any, context: any) => {
      if (!percent(most)(d)) context.addIssue({ code: 'custom', message: 'too much' });
    });
    assert.deepEqual(await reported(more(90), more(50), 90, 50), ['rejected {"type":"percent","value":51}']);

    const same = (d: any) => (d.type === 'percent' ? d.value <= 100 : true);
    assert.deepEqual(await reported(discount(fixed, z.number()).refine(percent(100)), discount(fixed, z.number()).refine(same), 100), []);
  });

  test(version + ': options without a tag', async () => {
    const [name, id] = [(most: number) => z.object({ name: z.string().max(most), b: z.string() }), (rule: any) => z.object({ id: rule, b: z.string() })];
    const first = z.object({ name: z.string().max(10), a: z.string() });
    await expect(z.union([first, name(20)]), z.union([first, name(15)]), ['rejected', 'name', '{"name":"aaaaaaaaaaaaaaaa","b":"a"}']);
    const text = z.object({ id: z.string(), a: z.string() });
    await expect(z.union([text, id(z.number())]), z.union([text, id(z.number().max(5))]), ['rejected', 'id', '{"id":6,"b":"a"}']);
    // The reason comes from the option that was meant.
    const html = (lang: any) => z.union([z.object({ text: z.string(), lang: z.string().optional() }), z.object({ html: z.string(), lang })]);
    await expect(html(z.string().optional()), html(z.string()), ['rejected', 'lang', '{"html":"a"}']);
    const image = (types: string[]) => z.union([z.object({ url: z.string() }), z.object({ base64: z.string(), type: z.enum(types) })]);
    await expect(image(['png', 'jpeg']), image(['png']), ['rejected', 'type', '{"base64":"a","type":"jpeg"}']);
  });

  test(version + ': options that only differ further in', async () => {
    const text = '"a".repeat(51)';
    const either = async (first: unknown, make: (rule: any) => unknown, [older, newer]: [unknown, unknown], ...expected: Expected[]) => {
      const [one, two] = [make(older), make(newer)];
      await expect(z.union([first, one]), z.union([first, two]), ...expected);
      await expect(z.union([one, first]), z.union([two, first]), ...expected);
      // Nothing changes for a payload if the options only stand in another order.
      await expect(z.union([first, one]), z.union([one, first]));
    };
    const limited: [unknown, unknown] = [z.string(), z.string().max(50)];

    await either(z.array(z.string()), z.array, [z.number(), z.number().max(100)], ['rejected', '[]', '[101]']);
    const hook = (event: object) => z.object({ event: z.object(event) });
    await either(hook({ type: z.literal('message'), text: z.string() }), (emoji) => hook({ type: z.literal('reaction'), emoji }), [z.enum(['up', 'down', 'heart']), z.enum(['up', 'down'])],
      ['rejected', 'event.emoji', '{"event":{"type":"reaction","emoji":"heart"}}']);
    const base = z.object({ id: z.string() });
    await either(base.and(z.object({ type: z.literal('count'), value: z.number() })), (value) => base.and(z.object({ type: z.literal('name'), value })), limited,
      ['rejected', 'value', `{"id":"a","type":"name","value":${text}}`]);

    await either(z.array(z.string()), (rule) => z.array(z.object({ text: rule })), limited, ['rejected', '[].text', `[{"text":${text}}]`]);
    await either(z.record(z.string(), z.number()), (rule) => z.record(z.string(), rule), limited, ['rejected', '*', `{"a":${text}}`]);
    await either(z.tuple([z.literal('eq'), z.number()]), (rule) => z.tuple([z.literal('like'), rule]), limited, ['rejected', '[1]', `["like",${text}]`]);
    const user = (fields: object) => z.object({ user: z.object(fields) });
    await either(user({ email: z.string() }), (phone) => user({ phone }), limited, ['rejected', 'user.phone', `{"user":{"phone":${text}}}`]);
    const maybe = (fields: object) => z.object({ user: z.object(fields).optional() });
    await either(maybe({ email: z.string() }), (phone) => maybe({ phone }), limited, ['rejected', 'user.phone', `{"user":{"phone":${text}}}`]);
    await either(z.array(user({ email: z.string() })), (phone) => z.array(user({ phone })), limited, ['rejected', '[].user.phone', `[{"user":{"phone":${text}}}]`]);
    // One side of an intersection knows the type, and the other one has what changed. Alone it looks like that of the first option.
    const sides = (type: string, value: unknown) => z.object({ type: z.literal(type) }).and(z.object({ value }));
    await either(sides('count', z.number()), (value) => sides('name', value), limited, ['rejected', 'value', `{"type":"name","value":${text}}`]);
    await either(sides('title', z.string()), (value) => sides('name', value), limited, ['rejected', 'value', `{"type":"name","value":${text}}`]);
    // The first option still has the field that is gone from the second one.
    const noted = (type: string, fields: object) => z.object({ type: z.literal(type) }).and(z.object(fields));
    const both = (fields: object) => z.union([noted('count', { value: z.string(), note: z.string() }), noted('name', fields)]);
    const { findings } = await run(both({ value: z.string(), note: z.string() }), both({ value: z.string().max(50) }));
    assert.ok(findings.some(({ kind, path }) => kind === 'rejected' && path === 'value'), JSON.stringify(findings));
    // An option can be a union, too.
    await either(z.array(z.date()), (rule) => z.array(z.boolean()).or(z.array(rule)), [z.string().max(100), z.string().max(50)], ['rejected', '[]', `[${text}]`]);
  });

  test(version + ': what is further in does not outweigh the rest of an option', async () => {
    const paths = async (...both: [unknown, unknown]) => new Set((await run(...both)).findings.map(({ kind, path }) => kind + ' ' + path));
    const either = (make: (rule: any) => unknown, other: unknown) => (rule: any) => z.union([make(rule), other]);
    const next = either((rule) => z.object({ data: z.object({ next: rule.optional() }) }), z.object({ data: z.string() }));
    assert.ok((await paths(next(z.null()), next(z.string()))).has('rejected data.next'));
    const blocks = either((type) => z.object({ value: z.array(z.object({ type, text: z.string() })) }), z.object({ value: z.string() }));
    assert.ok((await paths(blocks(z.literal('text')), blocks(z.literal('paragraph')))).has('rejected value[].type'));
    const event = (type: string, version: number, name: any) => z.object({ type: z.literal(type), meta: z.object({ version: z.literal(version), schema: z.literal('v' + version) }), name });
    const events = (version: number, name: any) => z.discriminatedUnion('type', [event('created', version, name), event('deleted', 1, z.string())]);
    assert.ok((await paths(events(1, z.string()), events(2, z.string().max(50)))).has('rejected meta.version'));
    const profile = (prefix: string, value: any) => z.union([
      z.object({ value, profile: z.object(Object.fromEntries([1, 2, 3, 4, 5].map((index) => [prefix + index, z.string().optional()]))) }),
      z.object({ value: z.number(), company: z.string() }),
    ]);
    assert.ok((await paths(profile('a', z.string()), profile('b', z.string().max(50)))).has('rejected value'));
    // Both sides have the same field, and one of them allows less.
    const user = either((id) => z.object({ kind: z.literal('a'), role: z.enum(['admin', 'owner']) }).and(z.object({ id, role: z.enum(['guest', 'user', 'admin', 'owner']) })), z.object({ kind: z.literal('b') }));
    assert.deepEqual(await paths(user(z.string()), user(z.string().max(50))), new Set(['rejected id']));
    // Next to a literal that changed, a text looks more alike than the intersection itself.
    const point = (name: string, value: any) => z.union([z.string(), z.object({ value }).and(z.object({ name: z.literal(name) }))]);
    assert.ok((await paths(point('a', z.string()), point('b', z.string().max(50)))).has('rejected value'));
  });

  test(version + ': the place is that of the option at hand', async () => {
    const event = (count: any) => z.discriminatedUnion('type', [z.object({ type: z.literal('map'), data: z.record(z.string(), z.number()) }), z.object({ type: z.literal('one'), data: z.object({ count }) })]);
    await expect(event(z.number()), event(z.number().max(5)), ['rejected', 'data.count', '{"type":"one","data":{"count":6}}']);
    const page = (size: any) => z.discriminatedUnion('type', [z.object({ type: z.literal('text'), data: z.string() }), z.object({ type: z.literal('page'), data: z.object({ size }) })]);
    await expect(page(z.number().optional()), page(z.number().default(20)), ['changed', 'data.size', '{"type":"page","data":{}}', /^was missing, is now 20$/]);
  });

  test(version + ': the rest of a tuple is not its last item', () =>
    expect(z.tuple([z.string()]).rest(z.number()), z.tuple([z.string(), z.number()]), ['rejected', '', '["a"]'], ['rejected', '', '["a",1,1]']));

  test(version + ': two rules that say the same', async () => {
    const both = z.object({ a: z.number(), b: z.number() });
    await expect(both, both.refine(({ a }: any) => a <= 10).refine(({ b }: any) => b <= 20), ['rejected', '', '{"a":11,"b":1}'], ['rejected', '', '{"a":1,"b":21}']);
    await expect(z.string().min(3), z.string().min(3).regex(/[a-z]/, 'a letter').regex(/[0-9]/, 'a digit'), ['rejected', '', '"aaa"', /digit/], ['rejected', '', '"1.5"', /letter/]);
  });

  test(version + ': instances of a class of the project are no payload', async () => {
    const price = () => {
      class Money {}
      return z.object({ price: z.instanceof(Money).default(() => new Money()), n: z.number() });
    };
    await expect(price(), price());
  });

  test(version + ': dates that a function mentions', () =>
    expect(z.coerce.date(), z.coerce.date().refine((date: Date) => date >= new Date('2020-02-03')), ['rejected', '', '1']));

  test(version + ': rules that have to wait for something', () =>
    expect(z.string().refine(async (text: string) => text !== 'A'), z.string().refine(async (text: string) => text !== 'A' && text !== 'ab'), ['rejected', '', '"ab"']));

  test(version + ': a transform that throws', async () => {
    const { findings } = await run(z.string(), z.string().transform((text: string) => JSON.parse(text)));
    assert.ok(findings.some(({ kind, reason }) => kind === 'rejected' && /threw SyntaxError/.test(reason)));
  });
}

test('refinements are searched for constants', async () => {
  await expect(z.string(), z.string().refine((text) => text !== 'none'), ['rejected', '', '"none"']);
  await expect(z.string(), z.string().refine((text) => text.length <= 280), ['rejected', '', '"a".repeat(281)']);
  await expect(z.number(), z.number().refine((value) => value !== 1234), ['rejected', '', '1234']);
  await expect(z.string(), z.string().refine((text) => !/^sk_(?:test|live)_\w{4,}$/.test(text)), ['rejected', '', '"sk_test_aaaa"']);
  await expect(z.number(), z.number().refine((degrees) => degrees >= -273.15), ['rejected', '', '-274']);
  await expect(z.number(), z.number().refine((size) => size !== 3 * 1024 && size / 1024 !== 7), ['rejected', '', '3072']);
  await expect(z.string(), z.string().refine((text) => !(Number(text) > 98)), ['rejected', '', '"99"']);
  await expect(z.string(), z.string().refine((text) => text.split(',').length <= 4), ['rejected', '', '"a,a,a,a,a"']);
});

test('a payload never has a key that its writer does not know', async () => {
  // Data with "b" cannot have been written for the old version, so it is no evidence against the new one.
  await expect(z.object({ a: z.string() }), z.object({ a: z.string(), b: z.number().optional() }));
  await expect(z.object({ a: z.string() }).loose(), z.object({ a: z.string(), b: z.number().optional() }).loose());
});

test('Zod 3 to 4: what the upgrade does to the same source', async () => {
  const both = (make: (z: any) => unknown): [unknown, unknown] => [make(z3), make(z)];
  await expect(...both((z) => z.object({ role: z.string().default('user') }).partial()), ['changed', 'role', '{}', /is now "user"/]);
  await expect(...both((z) => z.string().uuid()), ['rejected', '', '"11111111-1111-1111-1111-111111111111"']);
  await expect(...both((z) => z.record(z.enum(['a', 'b']), z.number())), ['rejected', '*', '{}']);
  await expect(...both((z) => z.object({ theme: z.object({ dark: z.boolean().default(true) }).default({}) })), ['changed', 'theme.dark', '{}', /was true, is now missing/]);
  await expect(...both((z) => z.object({ a: z.string().optional() })));
});

test('a record gets or loses a key of its list', async () => {
  const missing = /^Invalid input: expected \w+, received undefined$/;
  const texts = (keys: any, value: any) => z.record(keys, value);
  // The change of the values is a finding of its own, and not lost behind the new key.
  for (const list of [(...keys: string[]) => z.enum(keys), (...keys: string[]) => z.literal(keys), (...keys: string[]) => z.union(keys.map((key) => z.literal(key)))]) {
    await expect(texts(list('en', 'ja'), z.string().nullable()), texts(list('en', 'ja', 'de'), z.string()),
      ['rejected', 'de', '{"en":"a","ja":"a"}', missing],
      ['rejected', '*', '{"en":null,"ja":"a"}', /^Invalid input: expected string, received null$/],
      ['accepted', 'de', '{"en":"a","ja":"a","de":"a"}', /^Unrecognized key$/]);
  }
  await expect(texts(z.enum(['en', 'ja']), z.union([z.string(), z.number()])), texts(z.enum(['en', 'ja', 'de']), z.string()),
    ['rejected', 'de', '{"en":1,"ja":"a"}', missing],
    ['rejected', '*', '{"en":1,"ja":"a"}', /^Invalid input: expected string, received number$/],
    ['accepted', 'de', '{"en":"a","ja":"a","de":"a"}']);

  const prices = (...keys: (string | number)[]) => z.object({ prices: z.record(z.literal(keys), z.number()) });
  await expect(prices('usd'), prices('usd', 'jpy', 'gbp'),
    ['rejected', 'prices.jpy', '{"prices":{"usd":1}}', missing],
    ['rejected', 'prices.gbp', '{"prices":{"usd":1}}', missing],
    ['accepted', 'prices.jpy', '{"prices":{"usd":1,"jpy":1,"gbp":1}}'],
    ['accepted', 'prices.gbp', '{"prices":{"usd":1,"jpy":1,"gbp":1}}']);
  await expect(prices('usd', 'jpy'), prices('usd'),
    ['rejected', 'prices.jpy', '{"prices":{"usd":1,"jpy":1}}', /^Unrecognized key$/],
    ['accepted', 'prices.jpy', '{"prices":{"usd":1}}', missing]);
  // A number in the list is a text in the payload.
  await expect(prices(1, 2), prices(1, 2, 3), ['rejected', 'prices["3"]', '{"prices":{"1":1,"2":1}}', missing], ['accepted', 'prices["3"]', '{"prices":{"1":1,"2":1,"3":1}}']);
  // The list still has this one, but a rule is against it.
  await expect(texts(z.enum(['a', 'b']), z.number()), texts(z.enum(['a', 'b']).refine((key) => key !== 'b'), z.number()), ['rejected', 'b', '{"a":1,"b":1}']);
  await expect(z3.record(z3.enum(['a', 'b', 'c']), z3.number()), z3.record(z3.enum(['a']), z3.number()), ['rejected', 'b', '{"b":1}'], ['rejected', 'c', '{"c":1}']);
  // Only the last of these keys is new.
  await expect(texts(z.enum(['a']), texts(z.enum(['x']), z.number())), texts(z.enum(['a']), texts(z.enum(['x', 'y']), z.number())), ['rejected', '*.y', '{"a":{"x":1}}'], ['accepted', '*.y', '{"a":{"x":1,"y":1}}']);
});

test('a key of a record that both versions have, or that was made up, has no name', async () => {
  const list = z.enum(['a', 'b']);
  await expect(z.record(list, z.number()), z.record(list, z.number().max(5)), ['rejected', '*', '{"a":6,"b":1}']);
  await expect(z.record(z.literal([1, 2]), z.number()), z.record(z.literal([1, 2]), z.number().max(5)), ['rejected', '*', '{"1":6,"2":1}']);
  await expect(z.partialRecord(list, z.number()), z.record(list, z.number()), ['rejected', '*', '{}']);
  // One of them takes any key, so each of the others would be a finding.
  const { findings } = await run(z.record(z.string(), z.number()), z.record(list, z.number()), { recorded: [{ a: 1, b: 1, x: 1 }, { a: 1, b: 1, y: 1 }] });
  assert.deepEqual(findings.map(({ kind, path }) => [kind, path]), [['rejected', '*'], ['rejected', '*']]);
});

test('a record whose list of keys contains itself', async () => {
  const key: z.ZodType<string, string> = z.lazy(() => z.union([z.literal('a'), key]));
  const [older, newer] = [z.record(key, z.number()), z.record(key, z.number().max(0))].map((schema) => new Reader('').read(schema as unknown as Schema)) as [Model, Model];
  const { notes } = await look(older, newer, { a: 1 }, { recorded: true });
  assert.deepEqual([...notes.values()].map(({ path }) => path), [[ANY]]);
});

test('a record that needs more than 50 keys', async () => {
  const names = (length: number, start = 'c') => Array.from({ length }, (_, index) => start + index);
  const written = (keys: string[], first: number) => JSON.stringify(Object.fromEntries(keys.map((key, index) => [key, index ? 1 : first])));
  const codes = z.enum(names(160));
  const all = written(names(160), 1);
  const note = (most: number) => z.object({ base: codes, rates: z.record(codes, z.number()), note: z.string().max(most) });
  await expect(note(100), note(50), ['rejected', 'note', '{"base":"c0","rates":' + all + ',"note":"a".repeat(51)}']);
  const limited = (most: number) => z.object({ rates: z.record(codes, z.number().max(most)).optional() });
  await expect(limited(100), limited(50), ['rejected', 'rates.*', '{"rates":' + written(names(160), 51) + '}']);
  const either = (most: number) => z.record(z.union([codes, z.enum(names(60, 'd'))]), z.number().max(most));
  await expect(either(100), either(50), ['rejected', '*', written([...names(160), ...names(60, 'd')], 51)]);

  const { findings, stopped, hollow } = await run(z.record(z.enum(names(250)), z.number().max(100)), z.record(z.enum(names(250)), z.number().max(50)));
  assert.deepEqual([findings.map(({ path }) => path), stopped, hollow], [['*'], false, false]);
});

test('records in records that need many keys leave time for the rest', async () => {
  const names = Array.from({ length: 250 }, (_, index) => 'c' + index);
  const nested = z.record(z.enum(names), z.record(z.enum(names), z.record(z.enum(names), z.number())));
  const note = (most: number) => z.object({ deep: nested.optional(), note: z.string().max(most) });
  await expect(note(100), note(50), ['rejected', 'note', '{"note":"a".repeat(51)}']);
});

test('a record that has a long list of keys but does not need them all', async () => {
  const names = Array.from({ length: 1_000 }, (_, index) => 'c' + index) as [string, ...string[]];
  for (const make of [(most: number) => z.partialRecord(z.enum(names), z.number().max(most)), (most: number) => z3.record(z3.enum(names), z3.number().max(most))]) {
    const { findings, stopped } = await run(make(100), make(50));
    assert.deepEqual([findings.map(({ payload }) => payload), stopped], [['{"c0":51}'], false]);
  }
});

test('Zod 3 to 4: a multiple that is off in the last digits', () => {
  const share = (z: any) => z.number().min(0.3).max(1).multipleOf(0.1);
  return expect(share(z3), share(z), ['accepted', '', '0.30000000000000004']);
});

test('words that stand for yes and no', () => {
  const flag = (truthy: string[]) => z.object({ on: z.stringbool({ truthy, falsy: ['off'], case: 'sensitive' }) });
  return expect(flag(['on', 'yes']), flag(['on']), ['rejected', 'on', '{"on":"yes"}']);
});

test('limits on a hostname', async () => {
  const text = '"aaa.' + 'aaa.'.repeat(24) + 'a"';
  await expect(z.hostname().max(253), z.hostname().max(100), ['rejected', '', text]);
  await expect(z.hostname(), z.hostname().max(100), ['rejected', '', text]);
  await expect(z.hostname().max(100), z.hostname().max(60), ['rejected', '', '"a".repeat(61)']);
});

test('files', async () => {
  const upload = (most: number, ...types: z.core.util.MimeTypes[]) => z.object({ file: z.file().max(most).mime(types) });
  await expect(upload(9_000_000, 'image/png', 'image/gif'), upload(5_000_000, 'image/png'),
    ['rejected', 'file', '{"file":new File(["a".repeat(5000001)], "a.png", { type: "image/png" })}'],
    ['rejected', 'file', '{"file":new File(["a"], "a.gif", { type: "image/gif" })}']);
});

test('a limit that is too large to try is told', async () => {
  const { findings, beyond } = await run(z.object({ s: z.string().max(50_000_000), list: z.array(z.string()) }), z.object({ s: z.string().max(30_000_000), list: z.array(z.string()).max(2_000_000) }));
  assert.deepEqual([findings, beyond.sort()], [[], [2_000_000, 30_000_000, 50_000_000]]);
});

test('Zod Mini', () =>
  expect(mini.object({ a: mini.optional(mini.string()) }), mini.object({ a: mini.string().check(mini.maxLength(5)) }), ['rejected', 'a', '{}'], ['rejected', 'a', '{"a":"aaaaaa"}']));

test('recorded payloads', async () => {
  // The sum of its letters gives nothing away.
  const isZebra = (text: string) => text.length === 5 && Buffer.from(text).reduce((sum, byte) => sum + byte, 0) === 532;
  const [older, newer] = [z.object({ kind: z.string() }), z.object({ kind: z.string().refine((kind) => !isZebra(kind)) })];
  assert.deepEqual((await run(older, newer)).findings, []);
  const { findings } = await run(older, newer, { recorded: [{ kind: 'horse' }, { kind: 'zebra' }] });
  assert.deepEqual(findings.map(({ payload }) => payload), ['{"kind":"zebra"}']);
});

test('a value that satisfies the rules is found', async () => {
  const signUp = (most: number) => z.object({
    password: z.string().regex(/^(?=.*\d)(?=.*[a-z])(?=.*[A-Z]).{8,}$/),
    repeated: z.string(),
    zone: z.string().refine((zone) => Intl.supportedValuesOf('timeZone').includes(zone) || zone === 'UTC'),
    file: z.string().refine((name) => name.split('.').length > 1, 'an extension is required'),
    steps: z.array(z.object({ id: z.string() })).min(2).refine((steps) => new Set(steps.map(({ id }) => id)).size === steps.length, 'ids are unique'),
    name: z.string().max(most),
  }).refine(({ password, repeated }) => password === repeated, { path: ['repeated'], message: 'the passwords differ' });
  const { accepted, findings } = await run(signUp(9), signUp(5));
  assert.ok(accepted > 0);
  assert.deepEqual(findings.map(({ kind, path }) => [kind, path]), [['rejected', 'name']]);
});

test('a strict schema that learns new keys or forgets some', async () => {
  const [few, many] = [z.strictObject({ a: z.string() }), z.strictObject({ a: z.string(), b: z.string().optional(), c: z.number().optional() })];
  await expect(few, many, ['accepted', 'b', '{"a":"a","b":"a"}', /^Unrecognized key$/], ['accepted', 'c', '{"a":"a","c":1}']);
  await expect(many, few, ['rejected', 'b', '{"a":"a","b":"a"}', /^Unrecognized key$/], ['rejected', 'c', '{"a":"a","c":1}']);
  await expect(z.object({ a: z.string() }), few, ['rejected', '', '{"a":"a","undeclaredKey":1}', /^undeclared keys are rejected$/]);
});

test('what is known about a part does not depend on where it was seen first', async () => {
  const shared = [z.object({ text: z.string() }), z.object({ text: z.string().max(3) })] as const;
  const never = shared.map((part) => z.object({ part, never: z.string().refine(() => false) }));
  assert.equal((await run(never[0], never[1])).accepted, 0);
  await expect(z.object({ part: shared[0] }), z.object({ part: shared[1] }), ['rejected', 'part.text', '{"part":{"text":"aaaa"}}']);

  // Two schemas that contain each other.
  const pair = (most: number) => {
    const one: z.ZodType = z.lazy(() => z.object({ name: z.string().max(most), two: two.optional() }));
    const two: z.ZodType = z.lazy(() => z.object({ size: z.number().max(most), one: one.optional() }));
    return { one, two };
  };
  const [older, newer] = [pair(9), pair(5)];
  await expect(older.one, newer.one, ['rejected', 'name', '{"name":"aaaaaa"}'], ['rejected', 'two.size', '{"name":"a","two":{"size":6}}']);
  await expect(older.two, newer.two, ['rejected', 'size', '{"size":6}'], ['rejected', 'one.name', '{"size":1,"one":{"name":"aaaaaa"}}']);
});

test('what is known to make a difference comes first', async () => {
  const user = (most: number) => z.object({ name: z.string().max(most), size: z.number().refine((size) => size < most, 'Too large').optional() });
  for (const option of ['first', 'recorded']) {
    const { findings } = await run(user(9), user(5), { [option]: [{ name: 'aaaaaa', size: 1 }, { name: 'a', size: 6 }], time: 0 });
    assert.deepEqual(findings.map(({ payload }) => payload), ['{"name":"aaaaaa"}', '{"name":"a","size":5}'], option);
  }
});

test('a rule that takes ever longer for a longer text', async () => {
  // The expression starts over at every character, so with 100,000 of them it takes half a minute.
  const isCalm = (text: string) => text.replace(/([a-z]+)([A-Z]{2,})/g, '$1 $2') === text;
  const text = (most: number) => z.string().max(100_000).refine((text) => isCalm(text) && text.length <= most);
  const began = performance.now();
  const { findings, stopped } = await run(z.object({ name: text(9) }), z.object({ name: text(5) }), { constants: [9, 5] });
  assert.deepEqual([findings.map(({ path, payload }) => path + ' ' + payload), stopped], [['name {"name":"aaaaaa"}'], true]);
  assert.ok(performance.now() - began < 10_000);
});

test('a pattern that takes ever longer for a text that it does not match', async () => {
  const row = (pattern: RegExp, long: number, most: number) => z.object({ text: z.string().regex(pattern).max(long), n: z.number().max(most) });
  // Where the text is the same in both versions, the pattern does not get in the way of the other field.
  for (const pattern of [/^\w+([.-]?\w+)*@\w+([.-]?\w+)*(\.\w{2,3})+$/, /(\w+\.?)+\.(png|jpg)$/]) {
    const { findings } = await run(row(pattern, 254, 9), row(pattern, 254, 5));
    assert.deepEqual(findings.map(({ kind, path }) => kind + ' ' + path), ['rejected n']);
  }
  // Here a payload is found, and every shorter one that is cut from it takes too long.
  const path = /^\/(\w+\/?)+\.json$/;
  const { findings } = await run(row(path, 500, 9), row(path, 200, 5));
  assert.deepEqual(findings.map(({ kind, path }) => kind + ' ' + path).sort(), ['rejected n', 'rejected text']);
  // The old pattern is quick, but a text made for it is what the new one takes forever for: "/aaaa….json" with a space after it.
  const { findings: more } = await run(row(/^\/\w+\.json$/, 500, 9), row(path, 200, 5));
  assert.ok(['rejected n', 'rejected text'].every((one) => more.some(({ kind, path }) => kind + ' ' + path === one)));
  // The same goes for a key of a record.
  const files = (pattern: RegExp, n: number) => z.object({ files: z.record(z.string().regex(pattern).max(40), z.number()), n: z.number().max(n) });
  assert.ok((await run(files(/^\/\w+\.json$/, 9), files(path, 5))).findings.some(({ kind, path }) => kind + ' ' + path === 'rejected n'));
});

test('a rule that does nothing but wait when a text is long', async () => {
  const text = (most: number) => z.string().max(100_000).refine((text) => {
    if (text.length > 1_000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    return text.length <= most;
  });
  const { findings, stopped } = await run(z.object({ name: text(9) }), z.object({ name: text(5) }), { constants: [9, 5] });
  assert.deepEqual([findings.map(({ path, payload }) => path + ' ' + payload), stopped], [['name {"name":"aaaaaa"}'], true]);
});

test('a machine that is busy with something else for a moment', async () => {
  const text = (most: number) => {
    let paused = false;
    return z.string().refine((text) => {
      if (text.length > 1_000 && !paused) {
        paused = true;
        // The thread stands still here, as it does when another program gets its turn.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
      }
      return text.length <= most;
    });
  };
  const { findings, stopped } = await run(z.object({ name: text(4_000) }), z.object({ name: text(2_000) }), { constants: [4_000, 2_000] });
  assert.deepEqual([findings.map(({ path, short }) => path + ' ' + short), stopped], [['name {"name":"a".repeat(2001)}'], false]);
});

test('a rule that does not come to an end from some moment on', async () => {
  // Only long texts are accepted, and one of the versions answers for so many of them.
  const text = (added: number, answers: number) => {
    let asked = 0;
    return z.string().min(2_000).transform((text) => {
      if (text.length > 1_000 && ++asked > answers) for (;;);
      return text.length + added;
    });
  };
  const known = 'b'.repeat(2_500);
  const counts: number[] = [];
  for (let answers = 0; answers < 12; answers++) {
    for (const [one, two] of [[answers, Infinity], [Infinity, answers]] as const) {
      const { findings, stopped } = await run(text(0, one), text(1, two), { first: [known] });
      assert.equal(stopped, true, answers + ' answers');
      // The first one is for the known payload, and nothing that happens later changes what it shows.
      assert.equal(findings.length, answers ? 1 : 0, answers + ' answers');
      counts.push(findings.length);
    }
  }
  assert.ok(counts.includes(1));
});

test('a rule that is too slow in a part that several schemas share', async () => {
  const isCalm = (text: string) => text.replace(/([a-z]+)([A-Z]{2,})/g, '$1 $2') === text;
  const [older, newer] = [100_000, 50_000].map((most) => z.string().refine((text) => text.length <= most && isCalm(text)));
  const inner = [older, newer].map((name) => z.object({ name }));
  const outer = inner.map((inner) => z.object({ inner }));
  const other = outer.map((outer) => z.object({ outer, more: z.string() }));
  for (const [one, two] of [inner, outer, other]) {
    const { findings, stopped } = await run(one, two, { constants: [100_000, 50_000] });
    assert.ok(findings.length || stopped);
  }
});

test('a shared part remembers a slow rule even when another value worked', async () => {
  const text = 'a'.repeat(1251);
  const slow = z.literal(text).refine(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000));
  const dropped = z.union([slow, z.literal('abc')]).optional().transform((s) => s === text ? s : undefined);
  const older = z.object({ dropped });
  const newer = z.object({});
  assert.equal((await run(older, newer)).stopped, true);

  // The next two schemas can reuse the answer without asking the slow rule again.
  for (const [one, two] of [
    [z.object({}).catchall(older), z.object({}).catchall(newer)],
    [z.object({ id: older }), z.object({ id: newer })],
  ]) {
    const { findings, stopped } = await run(one, two);
    assert.deepEqual([findings, stopped], [[], true]);
  }
});

test('a text for which there was an answer before', () => {
  // This is quick for words and slow for a single one that is as long.
  const schema = z.string().refine((text) => !/\w+@\w+/.test(text)) as unknown as Schema;
  const about = (text: string) => ask(schema, () => text).success;
  const words = 'hello world '.repeat(5_000);
  assert.equal(about(words), true);
  assert.throws(() => about('a'.repeat(words.length)), TooSlow);
  assert.equal(about(words), true);
  assert.throws(() => about(words + '!'), TooSlow);
});

test('a default that depends on chance, next to a text that is slow in another payload', async () => {
  // The text cannot be made shorter, and whether it takes long depends on another field.
  const post = (more: object) => z.object({ text: z.string().min(50_000), mode: z.string().default('x'), ...more, id: z.string().default(() => crypto.randomUUID()) })
    .refine(({ text, mode }) => mode !== 'deep' || !/\w+@\w+/.test(text));
  const { findings, stopped } = await run(post({}), post({ token: z.string().default(() => crypto.randomUUID()).transform(() => 't').optional() }));
  assert.deepEqual([findings.map(({ path, short }) => path + ' ' + short), stopped], [[], true]);
});

test('a default that depends on chance, with a rule that is slow the second time', async () => {
  // With the random numbers of the first look the rule does not read the text, and with those of the second one it does.
  const id = () => z.string().default(() => crypto.randomUUID());
  const post = (more: object) => z.object({ text: z.string().min(50_000), ...more, id: id() }).refine(({ text }) => Math.random() >= 0.1 || !/\w+@\w+/.test(text));
  const { findings, stopped } = await run(post({}), post({ token: id() }), { recorded: [{ text: 'a'.repeat(50_000) }] });
  assert.deepEqual([findings.map(({ path, short }) => path + ' ' + short), stopped], [[], true]);
});

test('a slow function that draws a random number does not hold up the other findings', async () => {
  let calls = 0;
  const slow = z.string().transform((text) => {
    calls++;
    const salt = crypto.randomUUID();
    for (const until = performance.now() + 100; performance.now() < until; );
    return salt + text;
  });
  const post = (count: number) => z.object({ password: slow, ...Object.fromEntries(Array.from({ length: 4 }, (_, index) => ['n' + index, z.number().default(count + index)])) });
  const { findings } = await run(post(10), post(50), { time: 1, recorded: [{ password: '' }] });
  assert.equal(findings.length, 4);
  // With each finding tried with all the random numbers there would be 83 calls. There is time for ten of these 28.
  assert.ok(calls < 75, String(calls));
});

test('a random number with few values, after a slow function has used up the time', async () => {
  const slow = z.string().transform((text) => {
    for (const until = performance.now() + 100; performance.now() < until; );
    return text + Math.random();
  });
  const digit = z.string().default(() => String(Math.floor(Math.random() * 10)));
  // The old version has another digit for the second seed, and the new one has the same.
  const post = (count: number, more: object) => z.object({ a: z.number().default(count), b: z.number().default(count), ...more, digit, slow });
  const { findings } = await run(post(1, { token: z.string().default(() => String(Math.random())) }), post(2, {}), { time: 1, recorded: [{ slow: '' }] });
  assert.deepEqual(findings.map(({ path }) => path).toSorted(), ['a', 'b', 'token']);
});

test('one rule is one finding, whatever its message quotes', async () => {
  const id = z.string().superRefine((id, context) => {
    if (!/^[a-z]+$/.test(id)) context.addIssue({ code: 'custom', message: 'The id ' + id + ' can only have letters' });
  });
  // This code mentions "id", which makes it a value to try. It is also a part of the word "invalid".
  const cron = z.string().superRefine((text, context) => {
    if (text === 'id' || text.split(' ').length !== 5) context.addIssue({ code: 'custom', message: 'Invalid pattern "' + text + '", expected 5 fields' });
  });
  // Marks such as these are in many a message, and in some payloads.
  const address = z.string().refine((text) => text.startsWith('https://shop.'), 'Use an address such as https://<shop>.example.com');
  const cursor = z.string().refine((text) => /^\d+$/.test(text), 'Must be a non-negative integer.');
  const format = z.string().superRefine((text, context) => {
    if (!/^[#0.,]+$/.test(text)) context.addIssue({ code: 'custom', message: 'Invalid number format - ' + text });
  });
  for (const rule of [id, cron, address, cursor, format]) {
    const { findings } = await run(z.object({ id: z.string() }), z.object({ id: rule }), { constants: ['.', '-', '/', 'https:', 'number', 'Must be a non-negative integer.'] });
    assert.equal(findings.length, 1, JSON.stringify(findings, null, 2));
  }
  const both = z.string().superRefine((text, context) => {
    if (text.length < 2) context.addIssue({ code: 'custom', message: 'Too short' });
    if (!text.startsWith('a')) context.addIssue({ code: 'custom', message: 'Has to begin with an a' });
  });
  assert.deepEqual((await run(z.string(), both)).findings.map(({ reason }) => reason).toSorted(), ['Has to begin with an a', 'Too short']);
  const brief = z.string().superRefine((text, context) => {
    if (text.length > 50_000) context.addIssue({ code: 'custom', message: text + ' is too long' });
  });
  const { findings } = await run(z.string().max(60_000), brief.max(60_000));
  assert.deepEqual(findings.map(({ kind, short }) => kind + ' ' + short), ['rejected "a".repeat(50001)']);
});

test('the limits on the search are reported', async () => {
  const wide = (last: z.ZodType) => z.object({ ...Object.fromEntries(Array.from({ length: 40 }, (_, index) => ['k' + index, z.string().refine((text) => text !== 'x')])), last });
  const { payloads, stopped, findings } = await run(wide(z.string()), wide(z.string().max(3)), { most: 200 });
  assert.ok(payloads <= 210);
  assert.equal(stopped, true);
  // The field that changed comes first, so it is not left out.
  assert.equal(findings.length, 1);
});

test('the clock and the random numbers repeat', () => {
  const draw = () => [Math.random(), Date.now(), crypto.randomUUID(), new Date().getTime()];
  restart(7);
  const one = draw();
  restart(7);
  assert.deepEqual(draw(), one);
  restart(8);
  assert.notDeepEqual(draw(), one);
});

test('the clock also stands still for a class that extends Date', () => {
  class Day extends Date {}
  class Deadline extends Date { constructor() { super(); } }
  restart(7);
  const now = Date.now();
  assert.deepEqual([new Day(), new Deadline()].map((date) => [date.getTime(), date.constructor.name]), [[now, 'Day'], [now, 'Deadline']]);
  assert.ok(new Day() instanceof Day);
  assert.equal(new Day(5).getTime(), 5);
});

test('Zod 4: a limit of a class that extends Date and counts in seconds', async () => {
  class Seconds extends Date { override getTime() { return Math.floor(super.getTime() / 1000); } }
  const from = (date: string) => z.date().min(new Seconds(date));
  await expect(from('2024-02-02'), from('2024-03-02'), ['rejected', '', 'new Date("2024-02-02T00:00:00.000Z")']);
});
