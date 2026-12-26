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
  /** The functions in it, and the values that these use. */
  code?: () => unknown[];
  /** The package that has decided that it is this one. With that loaded, it could be another one. */
  from?: string;
  /** Whether it stands in an object, or in one that is in there. */
  isPart?: boolean;
}

export function keyOf({ file, name, line, id = '' }: Name): string {
  return file + ':' + line + '#' + name + ' ' + id;
}

/** Whether one of some words is in the name or the path of a schema. Without any words, everything is asked for. */
export function isAsked(only: string[], file: string, name = ''): boolean {
  return !only.length || only.some((part) => (file + '#' + name).toLowerCase().includes(part.toLowerCase()));
}

/** Finds out which schema of the old version became which one of the new version, and which ones are gone or new. */
export function pair(older: Named[], newer: Named[], renamed: Record<string, string>): { pairs: [Named, Named][]; gone: Named[]; added: Named[] } {
  const pairs: [Named, Named][] = [];
  const before = groups(older, ({ file, name }) => file + '#' + name);
  const after = groups(newer, ({ file, name }) => (renamed[file] ?? file) + '#' + name);
  const left: [Named[], Named[]] = [[], []];

  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const [ones, twos] = [before.get(key) ?? [], after.get(key) ?? []];
    // Several schemas can have one name, such as those in the branches of a function. Unchanged ones find each other first.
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
  const [gone, added] = [left[0].filter(({ schema }) => !known.has(schema)), left[1].filter(({ schema }) => !taken.has(schema))].map((some) => [...new Map(some.map((one) => [one.schema, one])).values()]) as [Named[], Named[]];
  return { pairs: unique, gone, added };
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
