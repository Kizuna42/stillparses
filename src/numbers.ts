import { TODAY } from './steady.ts';

export interface NumberRules {
  /** Every number, bigint or date that a check compares with. */
  limits: unknown[];
  step?: number | bigint;
  integer: boolean;
  coerce: boolean;
}

export function numberValues(type: 'number' | 'bigint' | 'date', rules: NumberRules): unknown[] {
  const values = type === 'date' ? dates(rules) : type === 'bigint' ? bigints(rules) : numbers(rules);
  if (!rules.coerce) return values;
  // What a form or an address has is text, and it has to respect the limits as well.
  return [...values, ...values.flatMap(asTexts), ...OTHERS[type]];
}

/** What else can be turned into a number or a date, or looks like it. */
const OTHERS: Record<'number' | 'bigint' | 'date', unknown[]> = {
  number: ['1', '', ' ', '1.5', 'a', '1a', '0x10', true, null, [], undefined],
  bigint: ['1', '', 'a', 1, 1.5, true, null],
  date: ['2024-01-02', '2024-01-02T03:04:05Z', 0, 1704164645000, '', 'a', null, true],
};

function numbers(rules: NumberRules): number[] {
  const values: number[] = [];
  const limits = rules.limits.map(Number).filter(Number.isFinite);
  const step = Number(rules.step ?? 0);
  if (step) values.push(step, step * 2, step * 1.5, ...limits.map((limit) => Math.ceil(limit / step) * step));
  for (const limit of limits) values.push(limit, limit + 1, limit - 1, limit + 0.5);
  values.push(1, 0, -1, 1.5, 10, 100, 1000, 0.1, 0.123, 1e6, Number.MAX_SAFE_INTEGER + 1, 2 ** 128);
  if (rules.integer) values.push(2 ** 31, 2 ** 32);
  return values;
}

function bigints(rules: NumberRules): bigint[] {
  const values: bigint[] = [];
  if (rules.step) values.push(BigInt(rules.step), BigInt(rules.step) * 2n);
  for (const limit of rules.limits) if (typeof limit === 'bigint') values.push(limit, limit + 1n, limit - 1n);
  values.push(1n, 0n, -1n, 2n ** 63n, 2n ** 64n);
  return values;
}

const DAY = 86_400_000;

function dates(rules: NumberRules): Date[] {
  const values = [new Date('2024-01-02T03:04:05Z')];
  for (const limit of rules.limits) {
    // Zod 3 keeps the milliseconds. Zod 4 compares with the date itself, so getTime() of a class that extends Date has no say.
    const time = Number(limit);
    // One that comes from the clock moves on. A payload for it has to be good for a while.
    if (Math.abs(time - TODAY) < DAY) values.push(new Date(TODAY + DAY), new Date(TODAY - DAY));
    else if (!Number.isNaN(time)) values.push(new Date(time), new Date(time + 1), new Date(time - 1));
  }
  // The last day of 1899 was a Sunday, and the first one of 2000 a Saturday.
  values.push(new Date(0), new Date('2100-01-01T00:00:00Z'), new Date(NaN), new Date('1899-12-31T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
  return values;
}

/** The same value as a form, an address or a JSON file would have it. */
export function asTexts(value: unknown): string[] {
  if (value instanceof Date) return Number.isNaN(+value) ? [] : [value.toISOString(), value.toISOString().slice(0, 10)];
  if (/^(?:number|bigint|boolean)$/.test(typeof value)) return [String(value)];
  try {
    const text = JSON.stringify(value) as string | undefined;
    return text === undefined ? [] : [text];
  } catch {
    // There may be a bigint further in.
    return [];
  }
}
