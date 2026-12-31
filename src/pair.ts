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
  /** The functions in it, and the values that these use. null if this is just another name, which knows nothing about them. */
  code?: (() => unknown[]) | null;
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

/** The same for a file that did not load, by either of its paths, or by one of the schemas that are known to be in it. */
export function isFileAsked(only: string[], { file, now = file, names = [] }: { file: string; now?: string; names?: string[] }): boolean {
  return [file, now].some((path) => ['', ...names].some((name) => isAsked(only, path, name)));
}

/** The name of a file that a bundler has made, around the hash in it, as in dist/chunk-B7RPS2XK.js. */
const HASHED = /^(.*)[-.](?=[\w-]*[A-Z\d])[\w-]{8,}(\.[cm]?js)$/;

/**
 * Finds out which schema of the old version became which one of the new version, and which ones are gone or new. "unknown"
 * has the variables, as in old.ts#name, of which one of the versions cannot tell what they hold. "isAlike" says whether one
 * schema can be what became of another one with the same name in another file, if they are not written the same way.
 */
export async function pair(
  older: Named[], newer: Named[], renamed: Record<string, string>, unknown: ReadonlySet<string> = new Set(), isAlike: (one: Named, two: Named) => boolean | Promise<boolean> = () => true,
): Promise<{ pairs: [Named, Named][]; gone: Named[]; added: Named[] }> {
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
  // a schema stands, so that one has to be the same schema. Any other name can be one that many files use, such as bodySchema.
  // And "default" says nothing about a schema that has a name as well.
  const first = new Set([older, newer].flatMap(once));
  const [away, arrived] = left.map((some) => groups(some.filter((one) => one.name !== 'default' || first.has(one)), ({ name, hash }) => (name.includes('.') ? name + ' ' + hash : name))) as [Map<string, Named[]>, Map<string, Named[]>];
  /** Those that only have the name in common. They are listed even if the same schema has another name as well. */
  const strangers = new Set<Named>();
  for (const [name, some] of away) {
    const [all, those] = [once(some), once(arrived.get(name) ?? [])];
    // A package can hold several builds of one schema. Each belongs to the one in a file whose name only has another hash.
    const isBuilt = all.length > 1 || those.length > 1;
    const buildOf = ({ file }: Named) => (isBuilt ? HASHED.exec(file)?.slice(1).join() : '') ?? file;
    const now = groups(those, buildOf);
    for (const [build, ones] of groups(all, buildOf)) {
      const [[one, ...others], [two, ...more]] = [ones, now.get(build) ?? []];
      if (!one || !two || others.length || more.length) continue;
      // The source of another name is only a name.
      if ((one.hash === two.hash && one.code !== null) || (await isAlike(one, two))) pairs.push([one, two]);
      else strangers.add(one).add(two);
    }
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
  const [gone, added] = [[...left[0], ...alone[0]].filter((one) => strangers.has(one) || !known.has(one.schema)), [...left[1], ...alone[1]].filter((one) => strangers.has(one) || !taken.has(one.schema))].map(once) as [Named[], Named[]];
  return { pairs: unique, gone, added };
}

/** Each schema by the first of its names. */
function once(some: Named[]): Named[] {
  const known = new Set<Schema>();
  return some.filter(({ schema }) => !known.has(schema) && known.add(schema));
}

/** A variable that has no value, because the statement that should have given it one failed. */
export interface Loss {
  file: string;
  name: string;
  /** The same for two statements that do the same. */
  code: string;
  /** Of the stand-in in its place. */
  label: string;
}

/** What one of the versions had to do without, and the names of all variables in its files. */
export interface Losses {
  losses: Loss[];
  declared: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Finds the variables that only one of the versions had to do without. One that has moved, or that has another name now,
 * still gets its value in the same way, and there is none of that name in the other version. esbuild also gives it another
 * name if a different file has the same one.
 */
export function onesided(older: Losses, newer: Losses, renamed: Record<string, string>): Loss[] {
  const names = new Map(Object.entries(renamed).map(([now, before]) => [before, now]));
  const [before, after] = unmatched(older.losses, newer.losses, ({ file, name }) => file + '#' + name, ({ file, name }) => (renamed[file] ?? file) + '#' + name);
  const isGone = ({ file, name }: Loss) => !newer.declared.get(names.get(file) ?? file)?.has(name);
  const isNew = ({ file, name }: Loss) => !older.declared.get(renamed[file] ?? file)?.has(name);
  const codeOf = ({ code }: Loss) => code;
  return [...before.filter((one) => !isGone(one)), ...after.filter((one) => !isNew(one)), ...unmatched(before.filter(isGone), after.filter(isNew), codeOf, codeOf).flat()];
}

/** Takes away as many of each kind as there are in the other list. */
function unmatched(ones: Loss[], twos: Loss[], signOne: (loss: Loss) => string, signTwo: (loss: Loss) => string): [Loss[], Loss[]] {
  const [before, after] = [groups(ones, signOne), groups(twos, signTwo)];
  const rest = (some: Map<string, Loss[]>, others: Map<string, Loss[]>) => [...some].flatMap(([key, losses]) => losses.slice(others.get(key)?.length ?? 0));
  return [rest(before, after), rest(after, before)];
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
