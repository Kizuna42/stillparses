import { accept, acceptWithin, ALWAYS, forgive, isAnything, isChoice, isDefault, isStandIn, watchCheck, watchEffect, watchMaker, watchTransform, type Doubt } from './doubt.ts';
import { fileValues } from './files.ts';
import { LONGEST, stringValues, type StringRules } from './strings.ts';
import { numberValues, type NumberRules } from './numbers.ts';
import { describe } from './same.ts';
import { standIn, standInLabel, standInLabels } from './stand-in.ts';
import { isPlain, labelsWithin } from './walk.ts';

/** The part of a Zod schema that Zod 3, Zod 4 and Zod Mini have in common. */
export interface Schema {
  safeParse(value: unknown, options?: { jitless: boolean }): ParseResult;
  safeParseAsync(value: unknown): Promise<ParseResult>;
}

export type ParseResult =
  | { success: true; data: unknown }
  | { success: false; error: { issues: Issue[] } };

export interface Issue {
  code?: string;
  path: PropertyKey[];
  message: string;
  [detail: string]: unknown;
}

/**
 * A schema as stillparses sees it: which values are worth trying, and where to put them.
 * Children are functions, because a schema can contain itself.
 */
export type Model = {
  schema: Schema;
  /** Functions that took part in this schema (refine, transform, ...). Their source holds useful constants. */
  functions: Function[];
  /** The definition without the schemas in it, and whether some of it is code. */
  rules: string;
  code: boolean;
  /** Rules that may have been left out. */
  doubts: Doubt[];
  /** Functions that may have made another value than they should. */
  guesses: Doubt[];
} & (
  | { kind: 'leaf'; values: unknown[]; /** These are all the values there are. */ complete?: boolean; /** Limits that no value comes near. */ beyond?: number[]; /** For a text, the lengths that its checks mention. */ lengths?: number[]; /** The longest texts to try. See stringValues(). */ huge?: () => Iterable<string> }
  | { kind: 'object'; keys: Map<string, () => Model>; others: 'dropped' | 'kept' | 'rejected' | (() => Model) }
  | { kind: 'array' | 'set'; item: () => Model; sizes: number[] }
  | { kind: 'tuple'; items: (() => Model)[]; rest?: () => Model }
  | { kind: 'record' | 'map'; key: () => Model; value: () => Model; sizes: number[] }
  | { kind: 'union'; options: (() => Model)[]; /** For a discriminated union, the key that tells which option is meant, and what each of them wants there. */ tag?: { key: string; of: () => unknown[][] } }
  | { kind: 'both'; sides: [() => Model, () => Model] }
  | { kind: 'wrap'; inner: () => Model; extra: unknown[]; /** Another value takes the place of one that is not accepted. */ catches?: boolean }
  | { kind: 'pipe'; from: () => Model; to: () => Model }
  | { kind: 'anything' }
  | { kind: 'nothing' }
  | { kind: 'unknown'; what: string }
);

type Def = Record<string, any>;

/** What all kinds have in common. */
type Base = Pick<Model, 'schema' | 'functions' | 'rules' | 'code' | 'doubts' | 'guesses'>;

/** Where Zod 3 keeps the limits of lists and sets. */
const SIZES = ['minLength', 'maxLength', 'exactLength', 'minSize', 'maxSize'];

/** What definitions of Zod 3 were before something was taken out. */
const originals = new WeakMap<Def, { all: Def[]; sizes: (Def | null | undefined)[] }>();

/** Checks of Zod 4 that are described by their definition. The others run a function. */
const DATA_CHECKS = /^(?:less_than|greater_than|multiple_of|number_format|bigint_format|(?:min|max)_(?:length|size)|(?:length|size)_equals|string_format|mime_type)$/;

/** Where a schema should be, but is not. */
const MISSING: Model = {
  schema: { safeParse: () => { throw new TypeError('There is no schema'); }, safeParseAsync: () => Promise.reject(new TypeError('There is no schema')) },
  functions: [], rules: '', code: true, doubts: [], guesses: [], kind: 'unknown', what: 'nothing',
};

/** Reads schemas into models and remembers which stand-ins it met on the way. */
export class Reader {
  readonly #version: (schema: Schema) => string;

  /** The version of Zod only matters to tell whether two schemas are the same. Zod 4 knows its own. */
  constructor(version: string | ((schema: Schema) => string) = '') {
    this.#version = typeof version === 'string' ? () => version : version;
  }

  /** Packages that were replaced by a stand-in but turned out to be part of a schema. */
  readonly standIns = new Set<string>();
  readonly #seen = new Map<Schema, Model>();

  read = (schema: Schema): Model => {
    const label = standInLabel(schema);
    if (label) {
      this.#plain(schema);
      return { schema, functions: [], rules: label, code: true, doubts: [{ last: ALWAYS, rule: undefined }], guesses: [], kind: 'unknown', what: label };
    }
    // Zod 4 took z.record(z.number()) for a while, and only failed once it was used.
    if (!schema) return MISSING;
    let model = this.#seen.get(schema);
    if (!model) {
      model = isZod4(schema) ? this.#zod4(schema) : this.#zod3(schema);
      this.#seen.set(schema, model);
    }
    return model;
  };

  /** Notes a stand-in that ended up inside a definition. */
  #plain<T>(value: T): T {
    for (const label of standInLabels(value)) this.standIns.add(label);
    return value;
  }

  /** The same for values to try. One with a stand-in in it is not one of them. Nor is an instance of a class that only one version has. */
  #real(values: unknown[]): unknown[] {
    return values.filter((value) => {
      const labels = [...labelsWithin(value)];
      for (const label of labels) this.standIns.add(label);
      return !labels.length && !isInstance(value);
    });
  }

  /** Whether a rule says all there is to know. With a stand-in in it, say as the limit of a number, it does not. */
  #isKnown(rule: Def): boolean {
    let known = true;
    for (const [key, value] of Object.entries(rule)) {
      const some = Number.isNaN(value) ? ['NaN'] : key === 'error' || key === 'message' ? [] : standInLabels(value);
      if (!some.length) continue;
      for (const label of some) this.standIns.add(label);
      known = false;
    }
    return known;
  }

  /** Notes the functions that make a value. A default is asked for one as soon as it is described, so this has to come first. */
  #makers(def: Def): Doubt[] {
    return ['defaultValue', 'catchValue'].filter((name) => name in def).map((name) => watchMaker(def, name));
  }

  /** Notes a function that makes the value. */
  #made(owner: Def, { functions, guesses }: Base): void {
    const guess = watchTransform(owner);
    functions.push(this.#plain(guess.rule!));
    guesses.push(guess);
  }

  #fields(shape: Record<string, Schema>): Map<string, () => Model> {
    return new Map(Object.entries(shape).map(([key, inner]) => [key, () => this.read(inner)]));
  }

  /** A list of choices. If one of them is a stand-in, nobody knows what the others are, and any text has to do. */
  #choices(schema: Schema, base: Base, all: unknown[]): Model {
    const values = this.#real(all);
    if (values.length === all.length) return { ...base, kind: 'leaf', values, complete: true };
    accept(schema, isChoice);
    base.doubts.push({ last: ALWAYS, rule: undefined });
    return { ...base, kind: 'leaf', values: [...values, 'a'] };
  }

  /** One of which nobody knows what parts it has, since a stand-in is in the place of all of them. Any value has to do. */
  #open(schema: Schema, base: Base, parts: unknown): Model {
    accept(schema, isAnything);
    base.doubts.push({ last: ALWAYS, rule: undefined });
    return { ...base, code: true, kind: 'unknown', what: standInLabel(this.#plain(parts))! };
  }

  #zod4(schema: Schema): Model {
    const { def, version, traits }: Def = (schema as Def)._zod;
    // To read this from z.lazy() would make it look inside.
    const pattern = def.type === 'template_literal' ? (schema as Def)._zod.pattern : undefined;
    const functions: Function[] = [];
    const doubts: Doubt[] = [];
    // A format such as z.email() is a schema and a check at once.
    const all: Def[] = [...(def.check ? [schema] : []), ...(def.checks ?? [])].map((check) => check._zod);
    const known = all.filter((check) => {
      const isCode = !DATA_CHECKS.test(check.def.check);
      const isKnown = this.#isKnown(check.def);
      const doubt = watchCheck(check, isKnown, isCode);
      doubts.push(doubt);
      // What superRefine() is given can only be called, not read.
      if (isCode) functions.push(check.def.fn ?? check.def.tx ?? doubt.rule);
      return isKnown;
    });
    const checks = known.map((check) => check.def);
    const own = pattern ? { pattern } : def;
    const guesses = this.#makers(def);
    const { rules, code } = describe([own, { traits, version }, ...all.map((check) => check.def)]);
    const base: Base = { schema, functions, rules, code: code || functions.length > 0, doubts, guesses };
    const child = (inner: Schema) => () => this.read(inner);
    const sizes = checks.flatMap((check) => limits(check.minimum ?? check.maximum ?? check.length ?? check.size));

    switch (def.type) {
      case 'string': {
        const rules: StringRules = { formats: [], patterns: [], limits: sizes, starts: [], parts: [], ends: [], coerce: !!def.coerce };
        for (const check of checks) {
          if (check.prefix) rules.starts.push(check.prefix);
          if (check.includes) rules.parts.push(check.includes);
          if (check.suffix) rules.ends.push(check.suffix);
          if (check.format && check.format !== 'regex') rules.formats.push(check.format);
          if (check.pattern) rules.patterns.push(check.pattern);
        }
        return { ...base, kind: 'leaf', ...stringValues(rules), lengths: rules.limits, beyond: rules.limits.filter((limit) => limit >= LONGEST) };
      }
      case 'number':
      case 'int':
      case 'bigint':
      case 'date': {
        const rules: NumberRules = { limits: [], integer: def.type === 'int', coerce: !!def.coerce };
        for (const check of checks) {
          if (check.value !== undefined) (check.check === 'multiple_of' ? (rules.step = check.value) : rules.limits.push(check.value));
          if (check.format) rules.integer ||= /int/.test(check.format);
        }
        return { ...base, kind: 'leaf', values: numberValues(def.type === 'int' ? 'number' : def.type, rules) };
      }
      case 'boolean':
        return { ...base, kind: 'leaf', values: def.coerce ? [true, false, 'false', '', 0, 1] : [true, false] };
      case 'null':
        return { ...base, kind: 'leaf', values: [null], complete: true };
      case 'undefined':
      case 'void':
        return { ...base, kind: 'leaf', values: [undefined], complete: true };
      case 'nan':
        return { ...base, kind: 'leaf', values: [NaN] };
      case 'literal':
        return this.#choices(schema, base, def.values);
      case 'enum':
        return this.#choices(schema, base, enumValues(def.entries));
      case 'template_literal':
        return { ...base, kind: 'leaf', ...stringValues({ formats: [], patterns: [pattern], limits: [], starts: [], parts: [], ends: [], coerce: false }), lengths: [] };
      case 'object': {
        const unnamed = nameless(def.shape);
        return { ...base, kind: 'object', keys: this.#fields(def.shape), others: unnamed ? child(unnamed) : this.#others(def.catchall) };
      }
      case 'array':
        return { ...base, kind: 'array', item: child(def.element), sizes };
      case 'set':
        return { ...base, kind: 'set', item: child(def.valueType), sizes };
      case 'tuple':
        if (isStandIn(def.items)) return this.#open(schema, base, def.items);
        return { ...base, kind: 'tuple', items: def.items.map(child), rest: def.rest ? child(def.rest) : undefined };
      case 'record':
      case 'map':
        return { ...base, kind: def.type, key: child(def.keyType), value: child(def.valueType), sizes };
      case 'file':
        return { ...base, kind: 'leaf', values: fileValues(sizes.flatMap((size) => [size, size + 1, size - 1]), checks.flatMap(({ mime }) => mime ?? [])) };
      case 'union':
        if (isStandIn(def.options)) return this.#open(schema, base, def.options);
        def.options.forEach(forgive);
        return { ...base, kind: 'union', options: def.options.map(child), tag: def.discriminator && tryAll(def) };
      case 'intersection':
        forgive(schema);
        return { ...base, kind: 'both', sides: [child(def.left), child(def.right)] };
      case 'optional':
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [undefined] };
      case 'nullable':
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [null] };
      case 'default':
      case 'prefault':
        accept(def.innerType, isDefault);
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [undefined, ...this.#real([def.defaultValue])] };
      case 'success':
        forgive(def.innerType);
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [] };
      case 'nonoptional':
      case 'readonly':
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [] };
      case 'catch':
        forgive(def.innerType);
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [], catches: true };
      case 'pipe': {
        // For .transform() and z.preprocess(), one end is only a function. It gets to see or to make all of the value.
        const ends: Def[] = [def.in, def.out].filter((end) => !isStandIn(end)).map((end) => end._zod.def);
        functions.push(...ends.filter((end) => end.type === 'transform').map((end) => watchTransform(end).rule!));
        if (def.transform) this.#made(def, base);
        acceptWithin(def.out);
        const words = def.transform && ends.map((end) => end.type).join() === 'string,boolean' ? wordsOf(schema) : [];
        if (words.length) return { ...base, kind: 'leaf', values: [...words, ...words.map((word) => word.toUpperCase()), 'a', ''] };
        return { ...base, kind: 'pipe', from: child(def.in), to: child(def.out) };
      }
      case 'transform':
        this.#made(def, base);
        return { ...base, kind: 'anything' };
      case 'lazy':
        return { ...base, kind: 'wrap', inner: this.#later(def), extra: [] };
      case 'any':
      case 'unknown':
      case 'custom':
        return { ...base, kind: 'anything' };
      case 'never':
        return { ...base, kind: 'nothing' };
      default:
        return { ...base, kind: 'unknown', what: String(def.type) };
    }
  }

  /** z.lazy() may make a new schema every time it is asked, which would never come to an end. */
  #later(def: Def): () => Model {
    let model: Model | undefined;
    watchMaker(def, 'getter');
    return () => (model ??= this.read(def.getter()));
  }

  #others(catchall: Schema | undefined): 'dropped' | 'kept' | 'rejected' | (() => Model) {
    if (!catchall) return 'dropped';
    const type = (catchall as Def)._zod?.def.type;
    if (type === 'never') return 'rejected';
    if (!isStandIn(catchall) && (type === 'unknown' || type === 'any')) return 'kept';
    return () => this.read(catchall);
  }

  #zod3(schema: Schema): Model {
    const def: Def = (schema as Def)._def;
    const functions: Function[] = [];
    const doubts: Doubt[] = [];
    // This version reads its definition anew for each value, so a rule that is not known can simply go.
    const { all, sizes } = originals.get(def) ?? { all: Array.isArray(def.checks) ? (def.checks as Def[]) : [], sizes: SIZES.map((key) => def[key] as Def | null | undefined) };
    const checks = all.filter((check) => this.#isKnown(check));
    const unknown = SIZES.filter((_, index) => sizes[index] && !this.#isKnown(sizes[index]));
    if (checks.length < all.length || unknown.length) {
      originals.set(def, { all, sizes });
      def.checks = checks;
      for (const key of unknown) def[key] = null;
      const gone = [...all.filter((check) => !checks.includes(check)), ...unknown.map((key) => ({ [key]: sizes[SIZES.indexOf(key)] }))];
      doubts.push(...gone.map((definition) => ({ last: ALWAYS, rule: undefined, definition })));
    }
    const guesses = this.#makers(def);
    const own = def.typeName === 'ZodDefault' ? { defaultValue: attempt(def.defaultValue) } : { ...def, type: 0, ...Object.fromEntries(SIZES.map((key) => [key, 0])) };
    const base: Base = { schema, functions, doubts, guesses, ...describe([{ name: def.typeName, version: this.#version(schema), sizesOf: sizes.map((size) => size?.value) }, own, ...all]) };
    const child = (inner: Schema) => () => this.read(inner);
    const values = checks.filter((check) => check.value !== undefined).map((check) => check.value);

    switch (def.typeName) {
      case 'ZodString': {
        const rules: StringRules = { formats: [], patterns: [], limits: [], starts: [], parts: [], ends: [], coerce: !!def.coerce };
        for (const check of checks) {
          if (['min', 'max', 'length'].includes(check.kind)) rules.limits.push(...limits(check.value));
          else if (check.kind === 'startsWith') rules.starts.push(check.value);
          else if (check.kind === 'includes') rules.parts.push(check.value);
          else if (check.kind === 'endsWith') rules.ends.push(check.value);
          else if (check.kind === 'regex') rules.patterns.push(check.regex);
          else rules.formats.push(check.kind);
        }
        return { ...base, kind: 'leaf', ...stringValues(rules), lengths: rules.limits, beyond: rules.limits.filter((limit) => limit >= LONGEST) };
      }
      case 'ZodNumber':
      case 'ZodBigInt':
      case 'ZodDate': {
        const type = def.typeName === 'ZodNumber' ? 'number' : def.typeName === 'ZodDate' ? 'date' : 'bigint';
        const step = checks.find((check) => check.kind === 'multipleOf')?.value;
        return { ...base, kind: 'leaf', values: numberValues(type, { limits: values, step, integer: checks.some((check) => check.kind === 'int'), coerce: !!def.coerce }) };
      }
      case 'ZodBoolean':
        return { ...base, kind: 'leaf', values: def.coerce ? [true, false, 'false', '', 0, 1] : [true, false] };
      case 'ZodNull':
        return { ...base, kind: 'leaf', values: [null], complete: true };
      case 'ZodUndefined':
      case 'ZodVoid':
        return { ...base, kind: 'leaf', values: [undefined], complete: true };
      case 'ZodNaN':
        return { ...base, kind: 'leaf', values: [NaN] };
      case 'ZodLiteral':
        return this.#choices(schema, base, [def.value]);
      case 'ZodEnum':
      case 'ZodNativeEnum':
        return this.#choices(schema, base, enumValues(def.values));
      case 'ZodObject': {
        const shape = { ...def.shape() };
        const unnamed = nameless(shape);
        if (unnamed) {
          def.shape = () => shape;
          (schema as Def)._cached = null;
        }
        const catchall = isStandIn(def.catchall) ? 'unknown' : def.catchall?._def.typeName;
        const others = unnamed ? child(unnamed) : catchall && catchall !== 'ZodNever' ? (catchall === 'ZodUnknown' || catchall === 'ZodAny' ? 'kept' : child(def.catchall))
          : def.unknownKeys === 'strict' ? 'rejected' : def.unknownKeys === 'passthrough' ? 'kept' : 'dropped';
        return { ...base, kind: 'object', keys: this.#fields(shape), others };
      }
      case 'ZodArray':
        return { ...base, kind: 'array', item: child(def.type), sizes: [def.minLength, def.maxLength, def.exactLength].flatMap((size) => limits(size?.value)) };
      case 'ZodSet':
        return { ...base, kind: 'set', item: child(def.valueType), sizes: [def.minSize, def.maxSize].flatMap((size) => limits(size?.value)) };
      case 'ZodTuple':
        return { ...base, kind: 'tuple', items: def.items.map(child), rest: def.rest ? child(def.rest) : undefined };
      case 'ZodRecord':
        return { ...base, kind: 'record', key: child(def.keyType), value: child(def.valueType), sizes: [] };
      case 'ZodMap':
        return { ...base, kind: 'map', key: child(def.keyType), value: child(def.valueType), sizes: [] };
      case 'ZodUnion':
      case 'ZodDiscriminatedUnion': {
        const options: Schema[] = [...(def.options.values?.() ?? def.options)];
        // A stand-in accepts everything, but this version does not see that in what it returns.
        if (options.some(isStandIn)) accept(schema, isAnything);
        options.forEach(forgive);
        // The first versions with a discriminated union have the tags in the options.
        const tags = def.optionsMap ?? def.options;
        return { ...base, kind: 'union', options: options.map(child), tag: def.discriminator && tryAny(def.discriminator, tags, options) };
      }
      case 'ZodIntersection':
        return { ...base, kind: 'both', sides: [child(def.left), child(def.right)] };
      case 'ZodOptional':
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [undefined] };
      case 'ZodNullable':
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [null] };
      case 'ZodDefault':
        accept(def.innerType, isDefault);
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [undefined, ...this.#real([attempt(def.defaultValue)])] };
      case 'ZodReadonly':
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [] };
      case 'ZodCatch':
        forgive(def.innerType);
        return { ...base, kind: 'wrap', inner: child(def.innerType), extra: [], catches: true };
      case 'ZodBranded':
        return { ...base, kind: 'wrap', inner: child(def.type), extra: [] };
      case 'ZodLazy':
        return { ...base, kind: 'wrap', inner: this.#later(def), extra: [] };
      case 'ZodEffects':
        if (def.effect.type === 'refinement') {
          const doubt = watchEffect(def.effect, this.#isKnown(def.effect));
          doubts.push(doubt);
          functions.push(doubt.rule!);
        } else this.#made(def.effect, base);
        acceptWithin(def.schema);
        return def.effect.type === 'preprocess'
          ? { ...base, kind: 'pipe', from: () => ({ ...base, kind: 'anything' }), to: child(def.schema) }
          : { ...base, kind: 'wrap', inner: child(def.schema), extra: [] };
      case 'ZodPipeline':
        acceptWithin(def.out);
        return { ...base, kind: 'pipe', from: child(def.in), to: child(def.out) };
      case 'ZodAny':
      case 'ZodUnknown':
        return { ...base, kind: 'anything' };
      case 'ZodNever':
        return { ...base, kind: 'nothing' };
      default:
        return { ...base, kind: 'unknown', what: String(def.typeName) };
    }
  }
}

/**
 * Makes a stand-in of each field that has the name of one, whatever it has been. Otherwise every payload would need that name.
 * Any key that the schema does not know could be the real name, so what it returns is good for those.
 */
function nameless(shape: Record<string, unknown>): Schema | undefined {
  const names = Object.keys(shape).filter((key) => standInLabel(key) !== undefined);
  for (const name of names) shape[name] = standIn(standInLabel(name)!);
  return shape[names[0]!] as Schema | undefined;
}

type Tag = { key: string; of: () => unknown[][] };

/**
 * A discriminated union looks for the option by its tag. If one of the tags is a stand-in, then any other tag could be that
 * one, so all options have to be tried for it. Zod 4 can do that by itself. The tags are only read once a payload is there,
 * as they may be in a z.lazy(). Nobody else gets to see this property, or the definition would look like another one.
 */
function tryAll(def: Def): Tag {
  let known: unknown[][] | undefined;
  const of = () => (known ??= def.options.map((option: Def) => [...(option._zod.propValues?.[def.discriminator] ?? [])]) as unknown[][]);
  const { get, value } = Object.getOwnPropertyDescriptor(def, 'unionFallback') ?? {};
  if (!get && !value) Object.defineProperty(def, 'unionFallback', { get: () => of().flat().some(isStandIn), enumerable: false, configurable: true });
  return { key: def.discriminator, of };
}

/** The same for Zod 3, which needs a union of the same options for that. With a stand-in for an option, it takes anything. */
function tryAny(key: string, tags: Map<unknown, Schema>, options: Schema[]): Tag {
  if (!Object.hasOwn(tags, 'get') && !options.some(isStandIn) && [...tags.keys()].some(isStandIn)) {
    const union = (options[0] as Def).or(options[0]);
    union._def.options = options;
    tags.get = (tag) => Map.prototype.get.call(tags, tag) ?? union;
  }
  return { key, of: () => options.map((option) => [...tags].filter(([, one]) => one === option).map(([tag]) => tag)) };
}

export function isZod4(value: unknown): boolean {
  return !!(value as Def)?._zod?.def;
}

/** The version of Zod that made a schema. Zod 3 does not know its own, so that has to be given. */
export function zodOf(schema: Schema, installed: string): string {
  const { major, minor, patch } = (isZod4(schema) && (schema as Def)._zod.version) || {};
  return major === undefined ? '3 of ' + installed : [major, minor, patch].join('.');
}

export function isSchema(value: unknown): value is Schema {
  if (!value || (typeof value !== 'object' && typeof value !== 'function') || standInLabel(value)) return false;
  return typeof (value as Def).safeParse === 'function' && (isZod4(value) || typeof (value as Def)._def?.typeName === 'string');
}

/** z.stringbool() keeps the words that it knows to itself, except when it is given another one. */
function wordsOf(schema: Schema): string[] {
  const [issue] = attempt(() => (schema.safeParse('\0') as { error?: { issues: Issue[] } }).error?.issues) as Issue[] | undefined ?? [];
  return issue?.expected === 'stringbool' ? (issue.values as string[]) : [];
}

/** Whether a value is an instance of a class that is not part of the language or of Node. */
function isInstance(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || isPlain(value)) return false;
  const { constructor } = value;
  return (globalThis as Def)[constructor?.name] !== constructor;
}

/** TypeScript enums map numbers back to names; those reverse entries are not values. */
function enumValues(entries: Record<string, unknown> | unknown[]): unknown[] {
  if (Array.isArray(entries)) return entries;
  const numbers = Object.values(entries).filter((value) => typeof value === 'number');
  return Object.entries(entries).filter(([key]) => !numbers.includes(Number(key))).map(([, value]) => value);
}

function limits(value: unknown): number[] {
  return typeof value === 'number' && Number.isFinite(value) ? [value] : [];
}

function attempt(fn: () => unknown): unknown {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

