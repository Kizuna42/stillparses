import { hash } from 'node:crypto';
import { finishes, suspect } from './ask.ts';
import { matching, nearly } from './regex.ts';
import { TODAY } from './steady.ts';

export interface StringRules {
  /** Names of formats, as Zod 3 or Zod 4 calls them. */
  formats: string[];
  patterns: RegExp[];
  /** Every length that a check mentions. */
  limits: number[];
  /** Text that the string has to begin with, hold somewhere and end with. */
  starts: string[];
  parts: string[];
  ends: string[];
  coerce: boolean;
}

/** Valid examples first, then ones that validators disagree about. */
const FORMATS: Record<string, string[]> = {
  email: ['a@example.com', 'a.b+c@example.co.jp', 'A@EXAMPLE.COM', "o'brien@example.com", 'a@b.c', 'a@localhost', 'a..b@example.com', '.a@example.com', '\u{fc}@example.com', '"a b"@example.com', 'a@example.com '],
  url: ['https://example.com', 'https://example.com/a?b=c#d', 'https://example.com/A?B=C', 'http://localhost:3000', 'HTTPS://EXAMPLE.COM', 'https://example.com/ a', ' https://example.com ', 'http:example.com', 'ftp://example.com', 'mailto:a@example.com', 'javascript:alert(1)', 'example.com', '/a'],
  uuid: ['3f2504e0-4f89-41d3-9a0c-0305e82c3301', '01890a5d-ac96-774b-bcce-b302099a8057', 'c232ab00-9414-11ec-b3c8-9f6bdeced846', '3F2504E0-4F89-41D3-9A0C-0305E82C3301', '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff', '11111111-1111-1111-1111-111111111111', '3f2504e0-4f89-41d3-1a0c-0305e82c3301', '3f2504e04f8941d39a0c0305e82c3301'],
  datetime: ['2024-01-02T03:04:05Z', '2024-01-02T03:04:05.678Z', '2024-01-02T03:04:05.678901Z', '2024-01-02T03:04Z', '2024-01-02T03:04:05', '2024-01-02T03:04:05+09:00', '2024-01-02T03:04:05+0900', '2024-01-02T03:04:05+09', '2024-01-02 03:04:05Z', '2024-02-30T03:04:05Z', '2024-01-02T24:00:00Z', '2024-01-02'],
  date: ['2024-01-02', '2024-02-29', '2023-02-29', '2024-1-2', '0000-01-01', '2024-01-02T03:04:05Z', '01/02/2024'],
  time: ['03:04:05', '03:04:05.678', '03:04:05.678901', '03:04', '24:00:00', '3:04:05', '03:04:05Z'],
  duration: ['P1D', 'PT1H30M', 'P1W', 'PT0.5S', 'P1.5D', '-P1D', 'P', '1 day'],
  ipv4: ['192.0.2.1', '0.0.0.0', '256.0.0.1', '192.0.2.01', '192.0.2', '192.0.2.1/24'],
  ipv6: ['2001:db8::1', '::1', '::', '2001:0db8:0000:0000:0000:0000:0000:0001', '::ffff:192.0.2.1', 'fe80::1%eth0', '2001:db8::/32'],
  cidrv4: ['192.0.2.0/24', '192.0.2.0/33', '192.0.2.0'],
  cidrv6: ['2001:db8::/32', '::/0', '2001:db8::/129', '2001:db8::'],
  mac: ['00:1a:2b:3c:4d:5e', '00-1a-2b-3c-4d-5e', '00:1A:2B:3C:4D:5E', '001a2b3c4d5e'],
  base64: ['YWJj', 'YQ==', 'YQ', '+/+/', '-_-_', 'YW Jj', ''],
  base64url: ['YWJj', 'YQ', 'YQ==', '-_-_', '+/+/', ''],
  jwt: ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl', 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl', 'a.b.c'],
  cuid: ['cjld2cjxh0000qzrmn831i7rn', 'cjld2cj', 'CJLD2CJXH0000QZRMN831I7RN', 'ajld2cjxh0000qzrmn831i7rn'],
  cuid2: ['tz4a98xxat96iws9zmbrgj3a', 'a', 'TZ4A98XXAT96IWS9ZMBRGJ3A', '0'],
  ulid: ['01ARZ3NDEKTSV4RRFFQ69G5FAV', '01arz3ndektsv4rrffq69g5fav', '81ARZ3NDEKTSV4RRFFQ69G5FAV'],
  nanoid: ['V1StGXR8_Z5jdHi6B-myT', 'V1StGXR8_Z5jdHi6B-my', 'V1StGXR8_Z5jdHi6B-myTT'],
  xid: ['9m4e2mr0ui3e8a215n4g', '9M4E2MR0UI3E8A215N4G'],
  ksuid: ['0ujsswThIGTUYm2K8FjOOfXtY1K'],
  e164: ['+819012345678', '+14155552671', '14155552671', '+1 415 555 2671', '+123456'],
  emoji: ['\u{1f600}', '\u{2764}\u{fe0f}', '\u{1f468}\u{200d}\u{1f469}', '1', '\u{1f600}\u{1f600}'],
  credit_card: ['4242424242424242', '4242 4242 4242 4242', '4242424242424241'],
  iban: ['GB82WEST12345698765432', 'GB82 WEST 1234 5698 7654 32', 'GB83WEST12345698765432'],
  lowercase: ['a', 'A', 'aB'],
  uppercase: ['A', 'a', 'aB'],
  json_string: ['{"a":1}', '[]', 'null', '{a:1}'],
};

const ALIASES: Record<string, string[]> = { guid: ['uuid'], uuidv1: ['uuid'], uuidv4: ['uuid'], uuidv6: ['uuid'], uuidv7: ['uuid'], ip: ['ipv4', 'ipv6'], cidr: ['cidrv4', 'cidrv6'] };

/** Text of every kind a plain string field may hold, so that a new rule on it does not go unnoticed. */
const PLAIN = ['a', '', ' ', 'A', ' a ', 'a b', 'ab', '0', '1', '1.5', 'true', 'null', 'a-b', 'a_b', 'a\nb', '\u{e9}', 'e\u{301}', '日本語', '\u{1f600}', '<b>', '2024-01-02', '2024-01-02T03:04:05Z', 'a@example.com', 'https://example.com', '3f2504e0-4f89-41d3-9a0c-0305e82c3301'];

const tomorrow = new Date(TODAY + 86_400_000).toISOString();

/** Texts that rules often ask for. */
export const REALISTIC = [
  tomorrow.slice(0, 10), tomorrow, '2100-01-01', '2000-01-01', '1899-12-31',
  'Passw0rd!', 'a@example.com', 'https://example.com', 'wss://example.com', 'example.com', 'image.png', '{}', '[]', '2025-01-02', '2025-01-02T03:04:05Z', '12:30', '1h', 'UTC', 'en', 'US', 'USD',
  '#aabbcc', '1.2.3', '127.0.0.1', '+14155550123', '0 0 * * *', '/a', 'a/b', '4242424242424242', '00000000-0000-4000-8000-000000000000',
];

/** Strings longer than this are not built. */
export const LONGEST = 20_000_000;

/** Above this many characters, one text of a kind has to do. Each takes milliseconds to try, and all of them fill the memory. */
export const HUGE = 1_000_000;

export function formatValues(format: string): string[] {
  return (ALIASES[format] ?? [format]).flatMap((name) => FORMATS[name] ?? []);
}

/** Values for a text. The longest ones are made each time that they are asked for, as all of them would fill the memory. */
export function stringValues(rules: StringRules): { values: unknown[]; huge: () => Iterable<string> } {
  const values: unknown[] = [];
  const patterns = rules.patterns.map((pattern) => new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')));
  const usual = rules.formats.flatMap(formatValues);
  values.push(...usual);
  // What a well-known format looks like is known better than from its expression.
  const limits = new Set(rules.limits);
  for (const pattern of patterns) {
    if (usual.some((text) => pattern.test(text))) continue;
    const found = matching(pattern);
    values.push(...found, ...nearly(pattern));
    // With a lookahead in it, say, none is found. Then the limit in it is tried like one next to it.
    if (!found.length) for (const limit of repetitions(pattern)) limits.add(limit);
  }
  // To try a limit on the length, the text has to stay valid in all other respects.
  const valid = usual.length || patterns.length ? [...values as string[], ...REALISTIC].filter((text) => text && patterns.every((pattern) => pattern.test(text))).slice(0, 3) : [];
  values.push(...valid);
  const [head, tail] = [[...rules.starts, ...rules.parts].join(''), rules.ends.join('')];
  const parts = head + tail;
  if (parts) values.push(parts, `${parts}a`, `a${parts}`, `a${parts}a`, parts.toUpperCase());
  // Some of these formats only have texts of four characters, and of eight, and so on.
  const next = (limit: number) => (rules.formats.some((format) => format.startsWith('base64')) ? [limit + 4 - (limit % 4)] : []);
  const lengths = [...limits].flatMap((limit) => [limit, limit + 1, limit - 1, ...next(limit)]).filter((length) => length >= 0 && length <= LONGEST);
  const { resize, one } = resizing(patterns, valid, lengths.filter((length) => length > 0));
  const ofLength = function* (length: number): Generator<string> {
    yield plainText(length);
    if (parts && length > parts.length) yield* [parts + 'a'.repeat(length - parts.length), 'a'.repeat(length - parts.length) + parts];
    if (head && tail && length > parts.length) yield head + 'a'.repeat(length - parts.length) + tail;
    yield* length <= HUGE ? resize(length) : one(length);
  };
  for (const length of lengths) if (length <= HUGE) values.push(...ofLength(length));
  const bases = valid.length ? [...valid] : [parts];
  for (const limit of [...limits].filter((limit) => limit > 0 && limit <= HUGE)) {
    // PLAIN has what there is to try with a single letter.
    for (const length of [limit, limit - 1]) bases.push(...(length > 1 ? ['a'.repeat(length)] : []), ...resize(length));
  }
  values.push(...altered(bases.filter(Boolean), patterns));
  values.push(...PLAIN);
  // What becomes text by itself may have been a number, and it still has to look like the text that is asked for.
  if (rules.coerce) values.push(1, ...values.filter((text) => text && String(Number(text)) === text).map(Number), true, null, undefined, [], {});
  return {
    values,
    *huge() {
      for (const length of new Set(lengths)) if (length > HUGE) yield* ofLength(length);
    },
  };
}

/** What was made of some texts. As with the ways to resize them, an expression that is too slow should be so only once. */
const alterations = new Map<string, string[]>();

/**
 * The same texts with a space before or after them or in another case, as one version may trim a text or change its case.
 * Next to a limit or a pattern, a text only shows that if it is valid in all other respects. Some expressions take forever
 * for a text that is almost right, so the short ones come first, and what is not known in time is left out.
 */
function altered(texts: string[], patterns: RegExp[]): string[] {
  const inOrder = [...new Set(texts)].sort((one, other) => one.length - other.length);
  const key = hash('sha1', JSON.stringify([patterns.map(String), inOrder]));
  let made = alterations.get(key);
  if (!made) {
    const found = new Set<string>();
    const add = () => {
      for (const text of inOrder) {
        if (!patterns.every((pattern) => pattern.test(text))) continue;
        const others = [text + ' ', ' ' + text, text.toUpperCase(), text.toLowerCase()].filter((other) => other !== text);
        for (const other of others) for (const pattern of patterns) pattern.test(other);
        for (const other of others) found.add(other);
      }
    };
    if (patterns.length) finishes(TIME, add);
    else add();
    alterations.set(key, (made = [...found]));
    // The other version may have an expression that is slow for them.
    for (const text of made) suspect(text);
  }
  return made;
}

/** The numbers in braces, as in {6,} or {2,32}. */
function repetitions({ source }: RegExp): number[] {
  return [...source.matchAll(/\{(\d+)(?:,(\d*))?\}/g)].flatMap(([, least, most]) => (most ? [least, most] : [least]).map(Number));
}

/** Milliseconds to find out how to resize the texts for a schema. Some expressions take ever longer with each character. */
const TIME = 200;

/** Whether a pattern still allows a text is tried with about this many characters at most. */
const TRIAL = 300;

/** In how many places a text is made longer or shorter for that. */
const PLACES = 8;

/** Makes a text longer or shorter. */
type Way = (text: string, length: number) => string[];

/** The ways that were found, and for a very long text the first one that fits. */
interface Ways {
  ways: Map<string, Way>;
  picks: Map<number, Way>;
}

/** The same field is in many schemas, and an expression that is too slow should be so only once. */
const known = new Map<string, Ways>();

/** Formats for which Zod 3 has no pattern to try, and an example that can be made longer at its end. The first example does for the others. */
const GROWING = new Set(['03:04:05.678', '\u{2764}\u{fe0f}']);

/**
 * Resizes all texts to one of the lengths. Without an answer in time, their ends are repeated or cut off. "one" only makes
 * the first that fits, and none if aaaa does, as that is tried anyway.
 */
function resizing(patterns: RegExp[], texts: string[], lengths: number[]): { resize: (length: number) => string[]; one: (length: number) => string[] } {
  const key = JSON.stringify([patterns.map(String), texts, lengths]);
  let found = known.get(key);
  if (!found) {
    const { ways, picks } = (found = { ways: new Map(), picks: new Map() } as Ways);
    known.set(key, found);
    const fits = (text: string) => patterns.every((pattern) => pattern.test(text));
    if (patterns.length && texts.length && lengths.length) finishes(TIME, () => {
      for (const length of lengths) {
        for (const text of texts) {
          const way = wayFor(text, length, fits);
          ways.set(length + ' ' + text, way);
          if (length <= HUGE || picks.has(length)) continue;
          const trial = trialOf(text, length);
          const at = way(text, trial).findIndex(fits);
          if (fits('a'.repeat(trial))) picks.set(length, () => []);
          else if (at >= 0) picks.set(length, (_, length) => way(text, length).slice(at, at + 1));
        }
      }
    });
  }
  const { ways, picks } = found;
  const resize = (text: string, length: number) => (ways.get(length + ' ' + text) ?? atEnds)(text, length);
  const growing = texts.find((text) => GROWING.has(text)) ?? texts[0];
  return {
    resize: (length) => (lengths.includes(length) ? texts.flatMap((text) => resize(text, length)) : []),
    one: (length) => picks.get(length)?.('', length) ?? (growing === undefined ? [] : resize(growing, length).slice(0, 1)),
  };
}

/** The ones that were asked for last. Many fields have the same limit, and with a text of its own for each the memory fills up. */
const plainTexts = new Map<number, string>();

export function plainText(length: number): string {
  if (length <= HUGE) return 'a'.repeat(length);
  const text = plainTexts.get(length) ?? 'a'.repeat(length);
  plainTexts.delete(length);
  plainTexts.set(length, text);
  let size = 0;
  for (const kept of plainTexts.keys()) size += kept;
  for (const kept of plainTexts.keys()) {
    if (size <= KEPT) break;
    plainTexts.delete(kept);
    size -= kept;
  }
  return text;
}

/** Characters in all of these. */
const KEPT = 50_000_000;

/** What a text ends or begins with is repeated, as that is most likely to be allowed. */
const atEnds: Way = (text, length) => {
  const more = length - text.length;
  if (more <= 0) return [text.slice(0, length), text.slice(-length)];
  const longer = text + text.at(-1)!.repeat(more);
  return text.includes('://') ? [longer] : [longer, text[0]!.repeat(more) + text];
};

/** One character further in is repeated, or some are left out there. */
const within = (at: number): Way => (text, length) => [text.slice(0, at) + text[at]!.repeat(Math.max(0, length - text.length)) + text.slice(at + Math.max(0, text.length - length))];

const repeated: Way = (text, length) => [text.repeat(Math.ceil(length / text.length)).slice(0, length)];

/** The same text with another length, in the first of a few ways that a rule in code lets through. */
export function resized(text: string, length: number, fits: (text: string) => boolean): string | undefined {
  for (const way of [atEnds, within(text.length >> 1), repeated]) {
    const found = way(text, length).find(fits);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A shorter length that says as much. The difference is a multiple of the text, so that it ends at the same character when all of it is repeated. */
function trialOf(text: string, length: number): number {
  return length > TRIAL ? TRIAL + ((length - TRIAL) % text.length) : length;
}

/** The first way that leads to a text that fits. */
function wayFor(text: string, length: number, fits: (text: string) => boolean): Way {
  const trial = trialOf(text, length);
  const works = (way: Way, length = trial) => way(text, length).some(fits);
  if (text.length > TRIAL || works(atEnds)) return atEnds;
  const isWord = (at: number) => Number(/\w/.test(text[at]!));
  const distance = (at: number) => Math.abs(at - text.length / 2);
  const step = text.length + Math.sign(length - text.length);
  const places = [...Array(Math.min(text.length, length)).keys()].filter((at) => !/[\ud800-\udfff]/.test(text[at]!) && works(within(at), step));
  places.sort((one, other) => isWord(other) - isWord(one) || distance(one) - distance(other));
  return [...places.slice(0, PLACES).map(within), repeated].find((way) => works(way)) ?? atEnds;
}
