import { matching, nearly } from './regex.ts';

/**
 * Collects values worth trying from the source of a function such as a refinement. A rule like
 * (text) => text.length <= 280 && text !== 'none' only gives itself away through its constants.
 */
export function constants(source: string): unknown[] {
  const found = new Set<unknown>();
  const add = (...values: unknown[]) => values.forEach((value) => found.add(value));
  const around = (number: number) => add(number, number + 1, number - 1);
  const numbers = new Set<number>();
  for (const [literal, , quoted, template, minus, digits, big] of source.matchAll(LITERAL)) {
    const text = quoted ?? template;
    if (found.size >= MOST) break;
    if (/^\/[/*]/.test(literal)) continue;
    if (text !== undefined) {
      // A whole sentence is a message or a description.
      if (!text.includes('${') && text.split(/\s+/, 6).length < 6) add(unescape(text), ...moments(text));
    } else if (big) add(BigInt(digits!.replaceAll('_', '')) * (minus ? -1n : 1n));
    else if (digits !== undefined) {
      const number = numberOf(digits) * (minus ? -1 : 1);
      around(number);
      numbers.add(number);
    } else {
      const end = literal.lastIndexOf('/');
      try {
        const pattern = new RegExp(literal.slice(1, end), literal.slice(end + 1));
        add(...matching(pattern, 24), ...nearly(pattern, 24));
      } catch {
        // It only looked like a regular expression.
      }
    }
  }

  // 5 * 1024 * 1024 stands for one number. In MEGABYTES * 1024 * 1024, or in size / 1024 / 1024 <= 5, another constant belongs to it.
  const units = new Set<number>();
  for (const { 0: whole, 1: before, 2: product, 3: after } of source.matchAll(PRODUCT)) {
    if (before || after) units.add(resultOf(product!));
    else if (/\*/.test(whole)) around(resultOf(product!));
  }
  for (const unit of [...units].slice(0, 4)) for (const number of [...numbers].slice(0, 12)) around(number * unit);
  return [...found].slice(0, MOST);
}

/** The same for the lines that only one of two versions of a file has. */
export function changedConstants(older: string, newer: string): unknown[] {
  const [before, after] = [older.split('\n'), newer.split('\n')];
  const [old, young] = [new Set(before), new Set(after)];
  return constantsOfLines([...before.filter((line) => !young.has(line)), ...after.filter((line) => !old.has(line))]);
}

export function constantsOfLines(lines: string[]): unknown[] {
  return constants(lines.filter((line) => !BORING.test(line)).join('\n'));
}

const MOST = 200;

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
