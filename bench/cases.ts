/**
 * Puts one small change after another before stillparses and before jsoncompat, which compares the JSON Schemas of both
 * versions. Prints a table.
 *
 *   npm install --no-save jsoncompat@0.6.0
 *   node bench/cases.ts
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { z, type ZodType } from 'zod';
import { compare } from '../src/compare.ts';
import type { Schema } from '../src/model.ts';
import { install } from '../src/steady.ts';

install();

const CASES: [change: string, older: ZodType, newer: ZodType][] = [
  ['An optional field is added', z.object({ a: z.string() }), z.object({ a: z.string(), b: z.string().optional() })],
  ['A required field is added', z.object({ a: z.string() }), z.object({ a: z.string(), b: z.string() })],
  ['A choice is removed', z.object({ role: z.enum(['admin', 'editor', 'viewer']) }), z.object({ role: z.enum(['admin', 'viewer']) })],
  ['`.max(80)` is added', z.object({ name: z.string() }), z.object({ name: z.string().max(80) })],
  ['null is no longer allowed', z.object({ note: z.string().nullable() }), z.object({ note: z.string() })],
  ['`z.string()` becomes `z.email()`', z.object({ to: z.string() }), z.object({ to: z.email() })],
  ['`z.object()` becomes `z.strictObject()`', z.object({ a: z.string() }), z.strictObject({ a: z.string() })],
  ['A field is removed', z.object({ a: z.string(), b: z.string().optional() }), z.object({ a: z.string() })],
  ['A default changes', z.object({ limit: z.number().default(20) }), z.object({ limit: z.number().default(50) })],
  ['`.trim().min(1)` replaces `.min(1)`', z.object({ title: z.string().min(1) }), z.object({ title: z.string().trim().min(1) })],
  ['A `refine` is added', z.object({ minutes: z.number() }), z.object({ minutes: z.number().refine((minutes) => minutes % 15 === 0) })],
  ['A `transform` changes', z.object({ tags: z.string().transform((text) => text.split(',')) }), z.object({ tags: z.string().transform((text) => text.split(';')) })],
];

interface Jsoncompat {
  initSync(options: { module: Uint8Array }): unknown;
  analyze_compat(older: string, newer: string, role: 'deserializer' | 'serializer'): { status: string; counterexample_json?: string };
}

const directory = dirname(createRequire(import.meta.url).resolve('jsoncompat'));
const jsoncompat = (await import(join(directory, 'jsoncompat_wasm.js'))) as Jsoncompat;
jsoncompat.initSync({ module: readFileSync(join(directory, 'jsoncompat_wasm_bg.wasm')) });

const cell = (text: string) => text.replaceAll('|', '\\|');
console.log('| Change | jsoncompat | stillparses |\n| --- | --- | --- |');
for (const [change, older, newer] of CASES) {
  const [before, after] = [older, newer].map((schema) => JSON.stringify(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })));
  // The new version reads what was written for the old one.
  const { status, counterexample_json: example } = jsoncompat.analyze_compat(before!, after!, 'deserializer');
  const theirs = status + (example ? ' `' + example + '`' : '');
  const { findings } = await compare(older as unknown as Schema, newer as unknown as Schema);
  const ours = findings.filter(({ kind }) => kind !== 'accepted').map(({ kind, short, path, reason }) => kind + ' `' + short + '`' + (kind === 'changed' ? '<br>' + (path ? path + ': ' : '') + reason : ''));
  console.log('| ' + [change, theirs, ours.join('<br>') || 'nothing'].map(cell).join(' | ') + ' |');
}
