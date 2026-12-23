import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import { Reader, type Schema } from '../src/model.ts';
import { Payloads } from '../src/payloads.ts';
import { equal } from '../src/same.ts';
import { show } from '../src/show.ts';

/** One schema for everything that a definition can say. No two of them behave the same, apart from the groups below. */
const all = (z: any): Record<string, () => any> => ({
  string: () => z.string(),
  'min 1': () => z.string().min(1),
  'min 2': () => z.string().min(2),
  'max 2': () => z.string().max(2),
  'length 2': () => z.string().length(2),
  'min 1 max 2': () => z.string().min(1).max(2),
  email: () => z.string().email(),
  url: () => z.string().url(),
  uuid: () => z.string().uuid(),
  datetime: () => z.string().datetime(),
  'datetime with offset': () => z.string().datetime({ offset: true }),
  'datetime with milliseconds': () => z.string().datetime({ precision: 3 }),
  regex: () => z.string().regex(/^a+$/),
  'regex, any case': () => z.string().regex(/^a+$/i),
  starts: () => z.string().startsWith('a'),
  ends: () => z.string().endsWith('a'),
  includes: () => z.string().includes('a'),
  coerced: () => z.coerce.string(),
  number: () => z.number(),
  int: () => z.number().int(),
  'gt 1': () => z.number().gt(1),
  'gte 1': () => z.number().gte(1),
  'lt 1': () => z.number().lt(1),
  'lte 1': () => z.number().lte(1),
  'multiple of 2': () => z.number().multipleOf(2),
  'coerced number': () => z.coerce.number(),
  boolean: () => z.boolean(),
  'coerced boolean': () => z.coerce.boolean(),
  bigint: () => z.bigint(),
  date: () => z.date(),
  'date from 2020': () => z.date().min(new Date('2020-01-01')),
  'date from 2021': () => z.date().min(new Date('2021-01-01')),
  null: () => z.null(),
  undefined: () => z.undefined(),
  nan: () => z.nan(),
  never: () => z.never(),
  'literal a': () => z.literal('a'),
  'literal b': () => z.literal('b'),
  'literal 1': () => z.literal(1),
  'a or b': () => z.enum(['a', 'b']),
  'a or c': () => z.enum(['a', 'c']),
  optional: () => z.string().optional(),
  nullable: () => z.string().nullable(),
  nullish: () => z.string().nullish(),
  'default a': () => z.string().default('a'),
  'default b': () => z.string().default('b'),
  'computed default': () => z.string().default(() => 'computed'),
  strings: () => z.array(z.string()),
  numbers: () => z.array(z.number()),
  'one string or more': () => z.array(z.string()).min(1),
  'two strings at most': () => z.array(z.string()).max(2),
  'pair': () => z.tuple([z.string(), z.number()]),
  'pair and more': () => z.tuple([z.string(), z.number()]).rest(z.string()),
  'record of strings': () => z.record(z.string(), z.string()),
  'record of numbers': () => z.record(z.string(), z.number()),
  map: () => z.map(z.string(), z.number()),
  set: () => z.set(z.string()),
  'two in a set': () => z.set(z.string()).max(2),
  object: () => z.object({ a: z.string() }),
  'object, other key': () => z.object({ b: z.string() }),
  'object, optional': () => z.object({ a: z.string().optional() }),
  'object, two keys': () => z.object({ a: z.string(), b: z.string() }),
  'object, strict': () => z.object({ a: z.string() }).strict(),
  'object, open': () => z.object({ a: z.string() }).passthrough(),
  'object, others are numbers': () => z.object({ a: z.string() }).catchall(z.number()),
  'object, others are strings': () => z.object({ a: z.string() }).catchall(z.string()),
  'string or number': () => z.union([z.string(), z.number()]),
  'string or boolean': () => z.union([z.string(), z.boolean()]),
  tagged: () => z.discriminatedUnion('t', [z.object({ t: z.literal('a') }), z.object({ t: z.literal('b') })]),
  'tagged differently': () => z.discriminatedUnion('t', [z.object({ t: z.literal('a') }), z.object({ t: z.literal('c') })]),
  intersection: () => z.intersection(z.object({ a: z.string() }), z.object({ b: z.string() }).passthrough()),
  piped: () => z.string().pipe(z.coerce.number()),
  'piped to a date': () => z.string().pipe(z.coerce.date()),
  lazy: () => z.object({ a: z.lazy(() => z.string().max(1)) }),
});

const only4: Record<string, () => any> = {
  'literal a or b': () => z.literal(['a', 'd']),
  template: () => z.templateLiteral(['a', z.number()]),
  'template with b': () => z.templateLiteral(['b', z.number()]),
  int32: () => z.int32(),
  uint32: () => z.uint32(),
  'uuid v4': () => z.uuidv4(),
  'uuid v7': () => z.uuidv7(),
  hostname: () => z.url({ hostname: /^example\.com$/ }),
  protocol: () => z.url({ protocol: /^https$/ }),
  'time to the minute': () => z.iso.time({ precision: -1 }),
  'exactly optional': () => z.object({ a: z.string().exactOptional() }),
  'default before the type': () => z.string().prefault('a'),
  'some keys': () => z.partialRecord(z.enum(['a', 'b']), z.string()),
  'all keys': () => z.record(z.enum(['a', 'b']), z.string()),
  'not optional': () => z.string().optional().nonoptional(),
};

const outcome = (schema: Schema, payload: unknown) => {
  const result = schema.safeParse(payload);
  return result.success ? 'accepted ' + show(result.data) : 'rejected';
};

for (const [version, catalog] of [['Zod 4', { ...all(z), ...only4 }], ['Zod 3', all(z3)]] as const) {
  test(version + ': two schemas that count as equal never behave differently', () => {
    const entries = Object.entries(catalog).map(([name, make]) => ({ name, schema: make() as Schema, again: make() as Schema }));
    const models = entries.map(({ schema }) => new Reader('3').read(schema));
    const payloads = models.map((model) => [...new Payloads().values(model)]);
    let told = 0;
    for (const [a, one] of entries.entries()) {
      // The same definition written twice is equal, unless it runs code.
      const twin = new Reader('3').read(one.again);
      assert.equal(equal(models[a]!, twin, 'same code'), true, one.name);
      assert.equal(equal(models[a]!, twin, 'no code'), true, one.name);
      for (const [b, two] of entries.entries()) {
        if (a === b || !equal(models[a]!, models[b]!, 'no code')) continue;
        told++;
        for (const payload of [...payloads[a]!, ...payloads[b]!]) assert.equal(outcome(one.schema, payload), outcome(two.schema, payload), one.name + ' and ' + two.name + ' with ' + show(payload));
      }
    }
    assert.equal(told, 0, 'the catalog has no duplicates');
  });

}

test('another version of Zod makes another schema', () => {
  const three = z3.string() as unknown as Schema;
  assert.equal(equal(new Reader('3.22.0').read(three), new Reader('3.25.0').read(three), 'no code'), false);
  assert.equal(equal(new Reader().read(z.string() as unknown as Schema), new Reader().read(three), 'no code'), false);
});

test('code is never taken for data', () => {
  const read = (schema: unknown) => new Reader().read(schema as Schema);
  const limited = (most: number) => [
    z.string().refine((text) => text.length < most),
    z.string().superRefine((text, context) => void (text.length < most || context.addIssue('too long'))),
    z.string().check((context) => void (context.value.length < most || context.issues.push({ code: 'custom', input: context.value, message: 'too long' }))),
    z.string().transform((text) => text.slice(0, most)),
    z.string().trim(),
    z.preprocess((value) => String(value).slice(0, most), z.string()),
    z.custom((value) => String(value).length < most),
    z.string().catch(() => String(most)),
    z.string().catch(String(most)),
    z.stringFormat('short', (text) => text.length < most),
    z.string().refine((text) => text.length < most, { when: () => most > 1 }),
    z.object({ a: z.array(z.string().refine((text) => text.length < most)) }),
    z3.string().refine((text) => text.length < most),
    z3.string().superRefine((text, context) => void (text.length < most || context.addIssue({ code: 'custom' }))),
    z3.string().transform((text) => text.slice(0, most)),
    z3.preprocess((value) => String(value).slice(0, most), z3.string()),
    z3.string().catch(String(most)),
  ];
  limited(10).forEach((one, index) => {
    const two = limited(20)[index]!;
    assert.equal(equal(read(one), read(two), 'no code'), false, String(index));
    assert.equal(equal(read(one), read(two), 'same code'), true, String(index));
  });
});
