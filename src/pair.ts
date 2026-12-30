import type { Schema } from './model.ts';

export interface Name {
  file: string;
  name: string;
  line: number;
  /** Tells schemas apart that stand on one line and have the same name. */
  id?: string;
}

export interface Named extends Name {
  schema: Schema;
  /** Of the source, to tell schemas apart that have the same name. */
  hash: string;
  /** Whether a variable holds it. If not, it is a copy of a schema that stands somewhere in the code. */
  own?: boolean;
  /** The functions in it, and the values that these use. */
  code?: () => unknown[];
}

export function keyOf({ file, name, line, id = '' }: Name): string {
  return file + ':' + line + '#' + name + ' ' + id;
}

/** The names of a schema and of the objects that it is in, such as router and router.get for router.get.body. */
export function namesAround(file: string, name: string): string[] {
  return [...name.matchAll(/\.|$/g)].map(({ index }) => file + '#' + name.slice(0, index));
}

/** Whether one of some words is in the name or the path of a schema. Without any words, everything is asked for. */
export function isAsked(only: string[], file: string, name = ''): boolean {
  return !only.length || only.some((part) => (file + '#' + name).toLowerCase().includes(part.toLowerCase()));
}

/**
 * Finds out which schema of the old version became which one of the new version, and which ones are gone or new. "unknown"
 * has the variables, as in old.ts#name, of which one of the versions cannot tell what they hold.
 */
export function pair(older: Named[], newer: Named[], renamed: Record<string, string>, unknown: ReadonlySet<string> = new Set()): { pairs: [Named, Named][]; gone: Named[]; added: Named[] } {
  const pairs: [Named, Named][] = [];
  const before = groups(older, ({ file, name }) => file + '#' + name);
  const after = groups(newer, ({ file, name }) => (renamed[file] ?? file) + '#' + name);
  const left: [Named[], Named[]] = [[], []];
  /** Those that are still where they were, if only one of the versions knows what they are. */
  const alone: [Named[], Named[]] = [[], []];

  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const [ones, twos] = [before.get(key) ?? [], after.get(key) ?? []];
    const { name } = (ones[0] ?? twos[0])!;
    // What a variable holds is compared with what it holds now, and not with one of the schemas that it can choose from.
    const [one, two] = [ones, twos].map((some) => some.findIndex(({ own }) => own)) as [number, number];
    if (one >= 0 && two >= 0) pairs.push([ones.splice(one, 1)[0]!, twos.splice(two, 1)[0]!]);
    else if (namesAround(key.slice(0, -name.length - 1), name).some((one) => unknown.has(one))) {
      if (one >= 0) alone[0].push(...ones.splice(one, 1));
      if (two >= 0) alone[1].push(...twos.splice(two, 1));
    }
    // Several others can have that name, such as those in the branches of a function. Unchanged ones find each other first.
    for (const one of [...ones]) {
      const index = twos.findIndex((two) => two.hash === one.hash);
      if (index >= 0) pairs.push([ones.splice(ones.indexOf(one), 1)[0]!, twos.splice(index, 1)[0]!]);
    }
    if (ones.length === twos.length) ones.forEach((one, index) => pairs.push([one, twos[index]!]));
    else left[0].push(...ones), left[1].push(...twos);
  }

  // A schema that moved to another file, if there can be no doubt about it. A name such as router.route.body only says where
  // a schema stands, so that one has to be the same schema.
  const [away, arrived] = left.map((some) => groups(some, ({ name, hash }) => (name.includes('.') ? name + ' ' + hash : name))) as [Map<string, Named[]>, Map<string, Named[]>];
  for (const [name, ones] of away) {
    const twos = arrived.get(name) ?? [];
    if (ones.length === 1 && twos.length === 1) pairs.push([ones[0]!, twos[0]!]);
  }

  // One schema can have several names.
  const known = new Map<Schema, Set<Schema>>();
  const unique = pairs.filter(([one, two]) => {
    const partners = known.get(one.schema);
    if (partners?.has(two.schema)) return false;
    if (partners) partners.add(two.schema);
    else known.set(one.schema, new Set([two.schema]));
    return true;
  });
  const taken = new Set(pairs.map(([, two]) => two.schema));
  const [gone, added] = [[...left[0], ...alone[0]].filter(({ schema }) => !known.has(schema)), [...left[1], ...alone[1]].filter(({ schema }) => !taken.has(schema))].map((some) => [...new Map(some.map((one) => [one.schema, one])).values()]) as [Named[], Named[]];
  return { pairs: unique, gone, added };
}

/** A variable that has no value, because the statement that should have given it one failed. */
export interface Loss {
  file: string;
  /** What the compiled code calls it. */
  name: string;
  reason: string;
  /** What the stand-in in its place is called. */
  label: string;
}

/**
 * Finds the variables that only one of the versions had to do without. esbuild puts a number behind a name that another file
 * has as well. What was moved, or has another name now, fails for the same reason as before.
 */
export function onesided(older: Loss[], newer: Loss[], renamed: Record<string, string>): Loss[] {
  let [before, after] = [older, newer];
  const byName = ({ file, name }: Loss) => file + '#' + name.replace(/\d+$/, '');
  for (const [one, two] of [[byName, (loss: Loss) => byName({ ...loss, file: renamed[loss.file] ?? loss.file })], [({ reason }: Loss) => reason, ({ reason }: Loss) => reason]] as const) {
    const [ones, twos] = [groups(before, one), groups(after, two)];
    const rest = (some: Map<string, Loss[]>, others: Map<string, Loss[]>) => [...some].flatMap(([key, losses]) => losses.slice(others.get(key)?.length ?? 0));
    [before, after] = [rest(ones, twos), rest(twos, ones)];
  }
  return [...before, ...after];
}

function groups<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const found = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = found.get(key);
    if (group) group.push(item);
    else found.set(key, [item]);
  }
  return found;
}
