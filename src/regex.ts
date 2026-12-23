/**
 * Writes a few strings that match a regular expression, by taking the shortest way through it and then one detour at
 * a time. Lookarounds are ignored, so every result is checked against the expression before it is returned.
 */
export function matching(pattern: RegExp, most = MOST): string[] {
  return sample(pattern, false).slice(0, most);
}

/** Strings that miss it by one repetition too many or too few, or by one character. */
export function nearly(pattern: RegExp, most = MOST): string[] {
  return sample(pattern, true).slice(0, most);
}

/** How many strings to make for a pattern, and how many characters of a class to try. Each choice in a list of countries counts. */
const MOST = 300;
const WIDTH = 64;

function sample(pattern: RegExp, beyond: boolean): string[] {
  let candidates: string[];
  try {
    candidates = new Sampler(pattern.source, /[uv]/.test(pattern.flags), beyond).run();
  } catch {
    return [];
  }
  if (pattern.ignoreCase) candidates = candidates.flatMap((text, index) => (index ? [text] : [text, text.toUpperCase(), text.toLowerCase()]));
  const check = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
  return [...new Set(candidates)].filter((text) => check.test(text) !== beyond);
}

/** Alternatives for one piece of the pattern. The first one is the plainest. */
type Choices = string[];

/** Character ranges, as pairs of code points. */
type Ranges = [number, number][];

const DIGIT: Ranges = [[48, 57]];
const WORD: Ranges = [[97, 122], [65, 90], [48, 57], [95, 95]];
const SPACE: Ranges = [[32, 32], [9, 13], [160, 160]];

class Sampler {
  #at = 0;
  readonly #source: string;
  readonly #unicode: boolean;
  /** Whether to go one step beyond every limit on repetition, and to try characters that a class does not have. */
  readonly #beyond: boolean;
  readonly #groups: Choices[] = [];

  constructor(source: string, unicode: boolean, beyond: boolean) {
    this.#source = source;
    this.#unicode = unicode;
    this.#beyond = beyond;
  }

  run(): Choices {
    return this.#alternatives();
  }

  #alternatives(): Choices {
    const all = [this.#sequence()];
    while (this.#eat('|')) all.push(this.#sequence());
    // Take turns, so that a long first alternative does not crowd out the others.
    const mixed: string[] = [];
    for (let i = 0; i < WIDTH && mixed.length < MOST; i++) for (const one of all) if (i < one.length) mixed.push(one[i]!);
    return [...new Set(mixed)].slice(0, MOST);
  }

  #sequence(): Choices {
    const pieces: Choices[] = [];
    while (this.#at < this.#source.length && !'|)'.includes(this.#peek())) pieces.push(this.#quantified());
    const plain = pieces.map((piece) => piece[0] ?? '');
    const results = [plain.join('')];
    // One detour for every piece, and only then another one, so that the last pieces get their turn.
    const most = Math.max(0, ...pieces.map((piece) => piece.length));
    for (let detour = 1; detour < most; detour++) {
      for (const [index, piece] of pieces.entries()) if (detour < piece.length) results.push([...plain.slice(0, index), piece[detour], ...plain.slice(index + 1)].join(''));
      if (results.length > MOST) break;
    }
    return results.slice(0, Math.max(MOST, pieces.length + 1));
  }

  #quantified(): Choices {
    const piece = this.#atom();
    const [least, most] = this.#quantifier();
    if (least === 1 && most === 1) return piece;
    const first = piece[0] ?? '';
    const results = [first.repeat(least)];
    if (least === 0 && most > 0) results.unshift(first);
    if (this.#beyond && most <= 10_000) results.push(first.repeat(most + 1));
    if (this.#beyond && least > 0) results.push(first.repeat(least - 1));
    if (most > least) results.push(first.repeat(Math.min(most, least + 2)));
    if (Number.isFinite(most) && most <= 1000) results.push(first.repeat(most));
    for (const other of piece.slice(1)) results.push(other.repeat(Math.max(1, least)));
    return results;
  }

  #quantifier(): [number, number] {
    let range: [number, number] = [1, 1];
    if (this.#eat('*')) range = [0, Infinity];
    else if (this.#eat('+')) range = [1, Infinity];
    else if (this.#eat('?')) range = [0, 1];
    else {
      const braces = /^\{(\d+)(,?)(\d*)\}/.exec(this.#source.slice(this.#at));
      if (!braces) return range;
      this.#at += braces[0].length;
      const least = Number(braces[1]);
      range = [least, braces[2] ? (braces[3] ? Number(braces[3]) : Infinity) : least];
    }
    this.#eat('?');
    return range;
  }

  #atom(): Choices {
    const char = this.#next();
    if (char === '^' || char === '$') return [''];
    if (char === '.') return ['a', '1', ' '];
    if (char === '[') return this.#class(this.#set());
    if (char === '\\') return this.#escape();
    if (char === '(') return this.#group();
    return [char];
  }

  #group(): Choices {
    const lookaround = /^\?<?[=!]/.exec(this.#source.slice(this.#at));
    if (lookaround) {
      this.#at += lookaround[0].length;
      this.#alternatives();
      this.#expect(')');
      return [''];
    }
    const silent = /^\?[a-z-]*:/.exec(this.#source.slice(this.#at));
    const named = /^\?<\w+>/.exec(this.#source.slice(this.#at));
    this.#at += (silent ?? named)?.[0].length ?? 0;
    const index = silent ? -1 : this.#groups.push([]) - 1;
    const inner = this.#alternatives();
    if (index >= 0) this.#groups[index] = inner;
    this.#expect(')');
    return inner;
  }

  #escape(): Choices {
    const char = this.#next();
    if (/[1-9]/.test(char)) return (this.#groups[Number(char) - 1] ?? ['']).slice(0, 1);
    if (char === 'b' || char === 'B') return [''];
    if (char === 'k') {
      while (this.#next() !== '>');
      return [''];
    }
    const ranges = this.#escaped(char);
    return ranges.length === 1 && ranges[0]![0] === ranges[0]![1] ? pick(ranges) : this.#class({ ranges, negated: false });
  }

  /** What a class has and, to miss it, what it does not have. */
  #class({ ranges, negated }: { ranges: Ranges; negated: boolean }): Choices {
    const [inside, others] = [pick(ranges), pick(outside(ranges))];
    const [fitting, wrong] = negated ? [others, inside] : [inside, others];
    return this.#beyond ? [...fitting, ...wrong] : fitting;
  }

  /** The characters that an escape stands for. */
  #escaped(char: string): Ranges {
    const classes: Record<string, Ranges> = { d: DIGIT, w: WORD, s: SPACE, D: outside(DIGIT), W: outside(WORD), S: outside(SPACE) };
    if (classes[char]) return classes[char];
    const controls: Record<string, string> = { n: '\n', r: '\r', t: '\t', f: '\f', v: '\v', 0: '\0' };
    if (char in controls) return only(controls[char]!);
    if (char === 'x') return only(String.fromCodePoint(parseInt(this.#take(2), 16)));
    if (char === 'c') return only(String.fromCodePoint(this.#take(1).charCodeAt(0) % 32));
    if (char === 'u') return only(String.fromCodePoint(parseInt(this.#eat('{') ? this.#until('}') : this.#take(4), 16)));
    if ((char === 'p' || char === 'P') && this.#unicode && this.#eat('{')) {
      const property = new RegExp('\\' + char + '{' + this.#until('}') + '}', 'u');
      return ['a', 'A', '1', '-', ' ', 'あ', '\u{1f600}', '\u{301}', '$'].filter((sample) => property.test(sample)).flatMap(only);
    }
    return only(char);
  }

  #set(): { ranges: Ranges; negated: boolean } {
    const negated = this.#eat('^');
    const ranges: Ranges = [];
    while (!this.#eat(']')) {
      const from = this.#member();
      const single = from.length === 1 && from[0]![0] === from[0]![1];
      if (single && this.#peek() === '-' && this.#source[this.#at + 1] !== ']') {
        this.#next();
        ranges.push([from[0]![0], this.#member()[0]![1]]);
      } else ranges.push(...from);
    }
    return { ranges, negated };
  }

  #member(): Ranges {
    const char = this.#next();
    if (char !== '\\') return only(char);
    const escape = this.#next();
    return escape === 'b' ? only('\b') : this.#escaped(escape);
  }

  #peek(): string {
    return this.#source[this.#at] ?? '';
  }

  #next(): string {
    if (this.#at >= this.#source.length) throw new SyntaxError('The pattern ended early');
    const char = this.#unicode ? String.fromCodePoint(this.#source.codePointAt(this.#at)!) : this.#source[this.#at]!;
    this.#at += char.length;
    return char;
  }

  #take(count: number): string {
    this.#at += count;
    return this.#source.slice(this.#at - count, this.#at);
  }

  #until(end: string): string {
    let text = '';
    for (let char = this.#next(); char !== end; char = this.#next()) text += char;
    return text;
  }

  #eat(text: string): boolean {
    if (!this.#source.startsWith(text, this.#at)) return false;
    this.#at += text.length;
    return true;
  }

  #expect(text: string): void {
    if (!this.#eat(text)) throw new SyntaxError('Expected ' + text);
  }
}

function only(char: string): Ranges {
  const code = char.codePointAt(0)!;
  return [[code, code]];
}

function outside(ranges: Ranges): Ranges {
  const inside = (code: number) => ranges.some(([from, to]) => from <= code && code <= to);
  return [...'aA1-_ .@/あ'].flatMap(only).filter(([code]) => !inside(code));
}

/** A letter or digit if there is one, then the characters that are named one by one, and then the ends of every range. */
function pick(ranges: Ranges): Choices {
  const plain = [97, 65, 49].filter((code) => ranges.some(([from, to]) => from <= code && code <= to));
  const single = ranges.filter(([from, to]) => from === to).map(([code]) => code);
  return [...new Set([...plain, ...single, ...ranges.flat()])].slice(0, WIDTH).map((code) => String.fromCodePoint(code));
}
