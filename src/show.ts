import { runInThisContext } from 'node:vm';

/** Text longer than this is shortened where it is only mentioned. */
const LONG = 60;

/** Values that do not tell how they were made, with the code that made them. */
const written = new WeakMap<object, string>();

/** Runs a piece of code, and remembers it as the way to write the result. */
export function made<T extends object>(code: string, make: () => T): T {
  const value = make();
  written.set(value, code);
  return value;
}

/**
 * Writes a value the way it would be typed in JavaScript, which for plain data is JSON. esbuild adds a number to the name of
 * a class if another file has one of that name, and not the same number to both versions.
 */
export function show(value: unknown, shorten = false, isNumbered = true): string {
  if (!shorten && isJson(value)) return JSON.stringify(value);
  const dates = new Set<Date>();
  const text = (inner: unknown): string => {
    if (typeof inner === 'string') return shorten && inner.length > LONG ? brief(inner) : JSON.stringify(inner);
    if (typeof inner === 'bigint') return inner + 'n';
    if ((typeof inner === 'object' || typeof inner === 'function') && inner && written.has(inner)) return written.get(inner)!;
    if (inner === null || typeof inner !== 'object') return Object.is(inner, -0) ? '-0' : typeof inner === 'function' ? '[function]' : String(inner);
    if (Array.isArray(inner)) {
      if (shorten && inner.length > 20) return '[' + inner.slice(0, 2).map(text).join(',') + ',… ' + inner.length.toLocaleString('en') + ' items]';
      return '[' + inner.map(text).join(',') + ']';
    }
    if (inner instanceof Date) {
      if (dates.has(inner)) return '[circular Date]';
      dates.add(inner);
      try {
        return dateOf(inner, text);
      } finally {
        dates.delete(inner);
      }
    }
    if (inner instanceof Map) return 'new Map(' + text([...inner]) + ')';
    if (inner instanceof Set) return 'new Set(' + text([...inner]) + ')';
    if (inner instanceof RegExp) return String(inner);
    const given = inner.constructor?.name;
    const name = isNumbered || typeof given !== 'string' ? given : given.replace(/\d+$/, '');
    const entries = Object.entries(inner).map(([key, item]) => JSON.stringify(key) + ':' + text(item));
    // A URL keeps everything to itself, and so does an error. They only give a text.
    const own = entries.length || !name || name === 'Object' ? undefined : textOf(inner);
    return own === undefined ? (name && name !== 'Object' ? name + ' ' : '') + '{' + entries.join(',') + '}' : 'new ' + name + '(' + JSON.stringify(own) + ')';
  };
  return text(value);
}

/** Makes a value again that has been written, in a list that is empty if that is not possible. */
export function remade(code: string): unknown[] {
  try {
    return [JSON.parse(code)];
  } catch {}
  try {
    const value: unknown = runInThisContext('(' + code + ')');
    return [typeof value === 'object' && value ? made(code, () => value) : value];
  } catch {
    return [];
  }
}

/** A class that extends Date may have methods of the same name that give something else, or that throw. */
function dateOf(value: Date, text: (item: unknown) => string): string {
  const { getTime, toISOString } = Date.prototype;
  let time: string;
  let millis: number;
  try {
    millis = getTime.call(value);
    time = Number.isNaN(millis) ? '' : toISOString.call(value);
  } catch {
    // A Proxy around a date, say. Only its own methods work.
    millis = +value;
    time = Number.isNaN(millis) ? '' : value.toISOString();
  }
  const date = time ? 'new Date(' + JSON.stringify(time) + ')' : 'new Date(NaN)';
  // Keep the instant even when a class writes only the day. A class name alone is not a change.
  const details: string[] = [];
  try {
    const json = value.toJSON();
    if (json !== (time || null)) details.push('toJSON: ' + text(json));
  } catch {}
  try {
    const number = value.valueOf();
    if (!Object.is(number, millis)) details.push('valueOf: ' + text(number));
  } catch {}
  const fields = Object.entries(value);
  if (fields.length) details.push('fields: {' + fields.map(([key, item]) => JSON.stringify(key) + ':' + text(item)).join(',') + '}');
  return details.length ? date + ' (' + details.join(', ') + ')' : date;
}

/** What an object says of itself, if that is more than its class. */
function textOf(value: object): string | undefined {
  try {
    const text = value instanceof Error ? value.message : String(value);
    return /^\[object /.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Makes characters visible that a reader would not notice, or that a terminal would act on. In JavaScript the text stays the same. */
export function visible(text: string): string {
  return text.replace(UNSEEN, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

const UNSEEN = /[\0-\x1f\x7f-\xa0\xad\u{61c}\u{180e}\u{2000}-\u{200f}\u{2028}-\u{202f}\u{205f}-\u{206f}\u{3000}\u{feff}\u{fff0}-\u{ffff}]/gu;

/** Whether JSON.stringify() keeps all of a value. It is much faster than the function above. */
export function isJson(value: unknown): boolean {
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.every(isJson);
  const prototype = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) || 'toJSON' in value) return false;
  for (const key in value) if (!isJson((value as Record<string, unknown>)[key])) return false;
  return true;
}

/** Writes a payload as JavaScript that can be pasted, with a function such as repeat() where the plain value would fill the screen. */
export function showShort(value: unknown): string {
  if (typeof value === 'string') return showText(value);
  if (Array.isArray(value)) {
    const items = value.map(showShort);
    return items.length > 5 && isUniform(items) ? 'Array(' + items.length + ').fill(' + items[0] + ')' : '[' + items.join(',') + ']';
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    const [keys, items] = [Object.keys(value), Object.values(value).map(showShort)];
    // See shrink.ts, which gives them these names.
    if (keys.length > 20 && isUniform(items) && keys.every((key, index) => key === 'a' + index)) return 'Object.fromEntries(Array.from({length:' + keys.length + '},(_,i)=>["a"+i,' + items[0] + ']))';
    const names = keys.map((key) => (key.length < 40 ? JSON.stringify(key) : showText(key))).map((name) => (name.includes('.repeat(') ? '[' + name + ']' : name));
    return '{' + names.map((name, index) => name + ':' + items[index]).join(',') + '}';
  }
  return show(value);
}

function isUniform(items: string[]): boolean {
  return items.every((item) => item === items[0]);
}

/** A text as the sum of its parts, some of which are one character over and over. A regular expression gives up on ten million of them. */
function showText(text: string): string {
  const parts: string[] = [];
  let plain = '';
  for (let at = 0; at < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(at)!);
    let end = at + char.length;
    while (text.startsWith(char, end)) end += char.length;
    const times = (end - at) / char.length;
    if (times < 40) plain += text.slice(at, end);
    else {
      if (plain) parts.push(JSON.stringify(plain));
      plain = '';
      parts.push(JSON.stringify(char) + '.repeat(' + times + ')');
    }
    at = end;
  }
  if (plain || !parts.length) parts.push(JSON.stringify(plain));
  return parts.join(' + ');
}

function brief(value: string): string {
  return JSON.stringify(value.slice(0, 12) + '…') + ' (' + value.length.toLocaleString('en') + ' characters)';
}

/** Writes a path the way it would be typed: items[0].name */
export function showPath(path: PropertyKey[]): string {
  let text = '';
  for (const key of path) {
    if (typeof key === 'number') text += '[' + key + ']';
    else if (key === EACH) text += '[]';
    else if (key === ANY) text += (text && '.') + '*';
    else if (typeof key === 'string' && /^[A-Za-z_$][\w$]*$/.test(key)) text += (text && '.') + key;
    else text += '[' + (typeof key === 'string' ? JSON.stringify(key) : String(key)) + ']';
  }
  return text;
}

/** Stands for any position in a list. */
export const EACH = Symbol('each');

/** Stands for any key of a record. */
export const ANY = Symbol('any');
