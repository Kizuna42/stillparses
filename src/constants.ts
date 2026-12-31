import { matching, nearly } from './regex.ts';
import { takeTurns } from './turns.ts';

/** Values worth trying, the most promising ones first. */
export interface Constants {
  values: unknown[];
  /** The numbers right before and after those, which matter less. */
  near: number[];
  /** There were too many, so some are not among the values. */
  cut: boolean;
}

/**
 * Collects values worth trying from the source of a function such as a refinement. A rule like
 * (text) => text.length <= 280 && text !== 'none' only gives itself away through its constants.
 *
 * Whichever way a limit moves, one of its two values is accepted by only one version. So what is next to a number is
 * not as important as the number.
 */
export function constants(source: string): Constants {
  const seen = new Set<string>();
  const all: Iterable<unknown>[] = [];
  const numbers = new Set<number>();
  let cut = false;
  for (const [literal, , quoted, template, minus, digits, big] of source.matchAll(LITERAL)) {
    const text = quoted ?? template;
    // A whole sentence is a message or a description.
    if (/^\/[/*]/.test(literal) || (text !== undefined && (text.includes('${') || text.split(/\s+/, 6).length === 6))) continue;
    const sign = (minus ? '-' : '') + literal;
    if (seen.has(sign)) continue;
    if (seen.size === MOST) {
      cut = true;
      break;
    }
    seen.add(sign);
    if (text !== undefined) all.push([unescape(text), ...moments(text)]);
    else if (big) all.push([BigInt(digits!.replaceAll('_', '')) * (minus ? -1n : 1n)]);
    else if (digits !== undefined) {
      const number = numberOf(digits) * (minus ? -1 : 1);
      all.push([number]);
      numbers.add(number);
    } else all.push(examples(literal));
  }

  // 5 * 1024 * 1024 stands for one number. In MEGABYTES * 1024 * 1024, or in size / 1024 / 1024 <= 5, another constant belongs to it.
  const [products, units] = [new Set<number>(), new Set<number>()];
  for (const { 0: whole, 1: before, 2: product, 3: after } of source.matchAll(PRODUCT)) {
    if (before || after) units.add(resultOf(product!));
    else if (/\*/.test(whole)) products.add(resultOf(product!));
  }
  const guesses = [...units].slice(0, 4).flatMap((unit) => [...numbers].slice(0, 12).map((number) => number * unit));
  const found = limited(takeTurns([products, ...all, guesses].map((some) => some[Symbol.iterator]())), MOST);
  return { ...found, near: [...new Set([...products, ...numbers, ...guesses].flatMap((number) => [number + 1, number - 1]))].slice(0, 2 * MOST), cut: cut || found.cut };
}

const known = new WeakMap<Function, Constants>();

/** The same for a function. */
export function constantsIn(fn: Function): Constants {
  return known.get(fn) ?? known.set(fn, constants(Function.prototype.toString.call(fn))).get(fn)!;
}

/**
 * Puts together what changed in a module and in the files that it imports, the nearest first. Half of the room goes to
 * what is near. For the other half the files take turns, so that a long list in one does not hide a limit in the next.
 */
export function together(own: Constants | undefined, others: Constants[]): Constants {
  const files = own ? [own, ...others] : others;
  const { values } = limited(inTurns(own, others, files), MOST_CHANGED);
  const tried = new Set(values);
  return { values, near: [], cut: files.some(({ values, cut }) => cut || values.some((value) => !tried.has(value))) };
}

/** One at a time, as with thousands of files only the first few are needed. */
function* inTurns(own: Constants | undefined, others: Constants[], files: Constants[]): Generator<unknown> {
  const nearest = function* () {
    if (own) yield* toTry(own);
    for (const { values } of others) yield* values;
  };
  yield* takeTurns<unknown>([nearest(), takeTurns(files.map(({ values }) => values.values()))]);
  yield* takeTurns(files.map(({ near }) => near.values()));
}

function limited<T>(all: Iterable<T>, most: number): { values: T[]; cut: boolean } {
  const values = new Set<T>();
  for (const value of all) {
    if (values.size >= most && !values.has(value)) return { values: [...values], cut: true };
    values.add(value);
  }
  return { values: [...values], cut: false };
}

function* examples(literal: string): Generator<string> {
  const end = literal.lastIndexOf('/');
  try {
    const pattern = new RegExp(literal.slice(1, end), literal.slice(end + 1));
    yield* matching(pattern, 24);
    yield* nearly(pattern, 24);
  } catch {
    // It only looked like a regular expression.
  }
}

/** All that is worth trying. */
export function toTry({ values, near }: Constants): unknown[] {
  return [...new Set([...values, ...near])];
}

/** The constants on the lines that only one of two versions of a file has. */
export function changedConstants(older: string, newer: string): Constants {
  const [before, after] = [older.split('\n'), newer.split('\n')];
  const [old, young] = [new Set(before), new Set(after)];
  return constantsOfLines([...before.filter((line) => !young.has(line)), ...after.filter((line) => !old.has(line))]);
}

export function constantsOfLines(lines: string[]): Constants {
  return constants(lines.filter((line) => !BORING.test(line)).join('\n'));
}

/**
 * How many to take from one source, and how many to try because they are on lines that changed. Those are tried in every
 * place that any rule gets to see, so with more of them there is no time for the last fields of an object.
 */
const MOST = 200;
const MOST_CHANGED = 100;

/** Lines of a comment, and imports. */
const BORING = /^\s*(?:\/?\*|\/\/|import\b|export\b.*\bfrom\b|\}\s*from\b)/;

const NUMBER = /0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?/.source;

/** A comment, a string, a number with its sign, or a regular expression where one can stand. */
const LITERAL = new RegExp(
  /\/\/.*|\/\*[^]*?\*\/|(["'])((?:\\.|(?!\1)[^\\\n])*)\1|`((?:\\.|[^\\`])*)`/.source + '|' +
  /(?<=((?:[(,=:[!&|?{};<>]|\breturn)\s*-\s*)?)(?<![\w$.])/.source + '(' + NUMBER + ')(n?)(?![\\w$])|' +
  /(?<=[(,=:[!&|?{};\n]\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/.source, 'g');

/** Numbers that are multiplied, with a name before or after them if there is one. */
const PRODUCT = new RegExp('((?:(?<![\\w$])[A-Za-z_$][\\w$]*|[)\\]])\\s*[*/]\\s*\\(?\\s*)?(?<![\\w$.])((?:' + NUMBER + ')(?:\\s*(?:\\*\\*?|/)\\s*(?:' + NUMBER + '))*)(?![\\w$.])(\\s*\\*\\s*[A-Za-z_$(])?', 'g');

/** What several numbers come to if all of them are multiplied. To divide by one and then by another is to divide by their product. */
function resultOf(product: string): number {
  const factors = product.split(/(?<!\*)[*/](?!\*)/);
  return factors.reduce((all, factor) => all * factor.split('**').map(numberOf).reduceRight((power, base) => base ** power), 1);
}

function numberOf(digits: string): number {
  return Number(digits.replaceAll('_', ''));
}

/** For a date, the time it stands for, and what comes right before and after. */
function moments(text: string): Date[] {
  const time = /^\d{4}-\d\d-\d\d(?:T|$)/.test(text) ? Date.parse(text) : NaN;
  return Number.isNaN(time) ? [] : [time, time + 1, time - 1].map((one) => new Date(one));
}

function unescape(text: string): string {
  try {
    return JSON.parse('"' + text.replace(/\\(['`])/g, '$1').replace(/(?<!\\)"/g, '\\"') + '"');
  } catch {
    return text;
  }
}
