import { parse } from 'acorn';
import { transform, type Loader } from 'esbuild';
import { hash } from 'node:crypto';
import { isBuiltin, SourceMap } from 'node:module';
import { basename, extname } from 'node:path';

type Node = { type: string; start: number; end: number } & Record<string, any>;

/** Methods that turn a schema into another schema. A chain of them can be evaluated without side effects. */
export const DERIVE: ReadonlySet<string> = new Set((
  'and array base64 base64url brand catch catchall check cidr cuid cuid2 date datetime deepPartial default describe duration e164 email emoji ' +
  'endsWith exactOptional exclude extend extract finite gt gte guid includes int ip ipv4 ipv6 jwt keyof length loose lowercase lt lte max merge ' +
  'meta min multipleOf nanoid negative nonempty nonnegative nonoptional nonpositive normalize nullable nullish omit openapi optional or ' +
  'overwrite partial passthrough pick pipe positive prefault readonly refine regex register required rest safe safeExtend size slugify ' +
  'startsWith step strict strip superRefine time toLowerCase toUpperCase transform trim ulid unwrap uppercase url uuid uuidv4 uuidv6 uuidv7 with'
).split(' '));

/** The ones that are telling enough to try on a name that may or may not be a schema. */
const TELLING = new Set('extend safeExtend merge pick omit partial deepPartial required strict strip passthrough catchall superRefine nullish optional nullable'.split(' '));

/** Those that a promise, a list, a text or a server has as well. */
export const VAGUE = /^(?:catch|includes|normalize|register|with)$/;

/** Those that every text has, or that only document something, as the ones of tRPC do as well. They do not tell what they are called on. */
const SILENT = /^(?:trim|toLowerCase|toUpperCase|startsWith|endsWith|includes|normalize|meta|describe|openapi)$/;

/** Packages with methods of the same names, such as semver.gt(), faker.internet.url() and test.describe(). */
export const OTHERS = /^(?:semver|@?faker(?:-js)?(?:\/.*)?|@playwright\/test)$/;

/** More packages with such methods, none of which makes a schema of Zod. */
const TOOLS = /^(?:lodash(?:-es|[./].*)?|underscore|ramda|remeda|es-toolkit|d3(?:-.*)?|dayjs|moment|luxon|date-fns|joi|yup|valibot|superstruct|effect(?:\/.*)?|@effect\/.*)$/;

/** The ones that run a schema. */
const USE = /^(?:parse|decode|encode|safeParse|safeDecode|safeEncode)(?:Async)?$/;

/** Zod itself, and packages whose functions make Zod schemas out of tables. */
const ZOD = /^(?:zod|@zod\/mini|drizzle-zod|drizzle-orm\/zod)(?:\/|$)/;

/** What makes a schema in one of the versions of Zod. */
const FACTORY = new Set((
  '_default any array base64 base64url bigint boolean catchall cidrv4 cidrv6 codec creditCard cuid cuid2 currencyCode custom date datetime ' +
  'discriminatedUnion duration e164 effect email emoji enum exactOptional exactPartial extend file float32 float64 fromJSONSchema function guid hash hex ' +
  'hostname httpUrl iban instanceof int int32 int64 intersection ipv4 ipv6 json jwt keyof ksuid lazy literal looseObject looseRecord mac map merge nan ' +
  'nanoid nativeEnum never nonoptional null nullable nullish number object oboolean omit onumber optional ostring partial partialRecord pick pipe pipeline ' +
  'prefault preprocess promise readonly record required safeExtend set strictObject string stringFormat stringbool success symbol templateLiteral time ' +
  'transform transformer tuple uint32 uint64 ulid undefined union unknown url uuid uuidv4 uuidv6 uuidv7 void xid xor'
).split(' '));

/** What a module can call Zod when it passes it on. */
const PASSED = /^z(?:od)?$/i;

/** What a variable for a whole module is called if that is Zod, also after a compiler: z_1, import_zod. */
const WHOLE = /^(?:import_)?z(?:od)?(?:_\d+)?$/i;

/** Properties of Zod that have more of it. */
const INNER = /^(?:z|zod|default|coerce|iso)$/i;

/** What compilers put around require(), so that it gives the same as an import. */
const INTEROP = /^_*(?:importStar|importDefault|toESM|interop_?require_?(?:default|wildcard))$/i;

const FUNCTION = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;
const BLOCK = /^(?:BlockStatement|ForStatement|ForInStatement|ForOfStatement|SwitchStatement|CatchClause|StaticBlock)$/;

/**
 * What a module hands over for one schema, or for a variable that may hold one. "hash" is of its source, "likely" says that
 * it looks like a schema, "own" that it is what a variable holds and not a copy of a schema that stands in the code, and
 * "code" gives the functions in it and what these use, or is null if this is just another name for something.
 *
 * "base" gives what has to be a schema for this to be one, as Email in Email.max(9). Without that, this is something else that
 * has such a method, and must not be evaluated. "within" has the same for what this is an argument of. If one of these is a
 * schema, this is a part of another one that is handed over as well.
 */
export type Entry = [name: string, line: number, hash: string, likely: boolean, own: boolean, get: () => unknown, code?: (() => unknown[]) | null, base?: () => unknown, within?: (() => unknown)[]];

/** The line of a schema that depends on the function around it. For the rest see Entry. */
export type Line = number | [line: number, base: (() => unknown) | undefined, within: (() => unknown)[]];

interface Found {
  name: string;
  likely: boolean;
  own: boolean;
  node: Node;
  /** What to evaluate. */
  text: string;
  /** See Entry. */
  base?: string;
  within?: string[];
}

type Local = Pick<Found, 'node' | 'base' | 'within'>;

/**
 * Lets a module hand over every schema in it: the named ones, and those written in the middle of a route, a procedure or
 * a function. The latter are copied, which works as long as they use nothing from the function around them. Of the others
 * it only tells the lines.
 *
 * It does so right at the start, since a module may never get to its end. The schemas are read later.
 */
export async function instrument(source: string, file: string, name: string): Promise<string> {
  const { code, map } = await transform(source, { loader: loaderFor(file), jsx: 'automatic', target: 'es2024', logLevel: 'silent', sourcemap: 'external', sourcefile: file, tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } });
  const program = parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true, allowHashBang: true }) as unknown as Node;
  let positions: { lines: SourceMap; inCode: number[]; inSource: number[] } | undefined;
  const originOf = (node: Node) => {
    positions ??= { lines: new SourceMap(JSON.parse(map)), inCode: startsOf(code, /\n/g), inSource: startsOf(source, /\r\n|[\n\r\u2028\u2029]/g) };
    const line = positions.inCode.findLastIndex((start) => start <= node.start);
    const origin = positions.lines.findEntry(line, node.start - positions.inCode[line]!);
    return 'originalLine' in origin ? { line: origin.originalLine + 1, at: (positions.inSource[origin.originalLine] ?? source.length) + origin.originalColumn } : undefined;
  };
  const sourceOf = (node: Node) => source.slice(originOf(node)?.at ?? source.length);
  const { schemas, local } = find(program, code, sourceOf);
  if (!schemas.length && !local.length) return source;

  const zod = zodNames(program.body);
  const names = new Set([...declared(program)].filter((one) => !zod.names.has(one)));
  // Helpers of the compiler come from nowhere.
  const lineOf = (node: Node) => originOf(node)?.line;
  const given = (text: string) => '() => (' + text + ')';
  const entries = schemas.flatMap(({ name, likely, own, node, text, base, within = [] }) => {
    const line = lineOf(node);
    if (line === undefined) return [];
    const functions = hidden(node, code, names);
    const parts = [JSON.stringify(name), line, JSON.stringify(hash('sha1', code.slice(node.start, node.end)).slice(0, 12)), likely, own, given(text), node.type === 'Identifier' ? 'null' : functions && '() => [' + functions + ']', base && given(base), within.length ? '[' + within.map(given).join(', ') + ']' : ''];
    return '[' + parts.slice(0, parts.findLastIndex((one) => one !== undefined && one !== '') + 1).map((one) => (one === undefined || one === '' ? 'undefined' : one)).join(', ') + ']';
  });
  const lines = local.flatMap(({ node, base, within = [] }) => {
    const line = lineOf(node);
    if (line === undefined) return [];
    return base || within.length ? '[' + [line, base ? given(base) : 'undefined', '[' + within.map(given).join(', ') + ']'].join(', ') + ']' : line;
  });
  const itself = entries.some((entry) => entry.includes(ITSELF)) ? 'import * as ' + ITSELF + ' from ' + JSON.stringify('./' + basename(file)) + ';' : '';
  // All in the first line, so that the others keep their numbers.
  const start = source.startsWith('#!') ? source.indexOf('\n') + 1 : 0;
  return source.slice(0, start) + itself + 'globalThis.__stillparses?.(' + JSON.stringify(name) + ', [' + entries.join(', ') + '], [' + lines.join(', ') + ']);' + source.slice(start);
}

/** Where each line of a text starts. */
function startsOf(text: string, end: RegExp): number[] {
  return [0, ...[...text.matchAll(end)].map((one) => one.index + one[0].length)];
}

/** The name under which a module imports itself, to get at what it exports without a name. */
const ITSELF = '__stillparses_itself';

/** What refine() and its relatives are given, and the values of the module that these use: they tell what is worth trying. */
function hidden(schema: Node, code: string, names: ReadonlySet<string>): string {
  const found = new Set<string>();
  const visit = (node: Node) => {
    if (node.type === 'CallExpression' && CODE.test(node.callee.property?.name ?? node.callee.name)) {
      for (const argument of node.arguments) {
        if (FUNCTION.test(argument.type)) found.add(code.slice(argument.start, argument.end));
        for (const name of namesIn(argument).used) if (names.has(name)) found.add(name);
      }
    }
    for (const child of children(node)) visit(child);
  };
  visit(schema);
  return [...found].join(', ');
}

const CODE = /^(?:refine|superRefine|refinement|check|transform|preprocess|custom|overwrite)$/;

export function loaderFor(file: string): Loader {
  const extension = extname(file);
  if (extension === '.tsx') return 'tsx';
  return /^\.[cm]?ts$/.test(extension) ? 'ts' : 'jsx';
}

/** "sourceOf" gives the source from where a node comes from up to its end. */
function find(program: Node, code: string, sourceOf: (node: Node) => string): { schemas: Found[]; local: Local[] } {
  let zod = zodNames(program.body);
  const schemas: Found[] = [];
  const local: Local[] = [];
  /** Zod, and the variables that seem to hold a schema. */
  const known = new Set(zod.names.keys());
  /** Everything else that the module has. Any of it can hold a schema. */
  const others = new Set([...declared(program)].filter((one) => !zod.names.has(one)));
  const imported = importedNames(program);
  /** What a variable can be another name for. */
  const names = new Set(others);

  // Anything that has a value can hold a schema, or an object of schemas.
  const add = (name: string, node: Node, text = name) => {
    // A variable that begins with null can get a schema later.
    if (node.type === 'Literal' || zod.names.has(name)) return;
    if (FUNCTION.test(node.type) || /^Class(?:Declaration|Expression)$/.test(node.type)) return void names.delete(name);
    // Zod itself is no schema, and neither is anything global.
    const isAlias = node.type === 'Identifier';
    if (isAlias && !names.has(node.name)) return void names.delete(name);
    const isSchema = isAlias ? known.has(node.name) || /schema/i.test(node.name) : chainOf(node, zod, others) === node && isLikely(node, zod, known, imported);
    if (isSchema) known.add(name);
    schemas.push({ name, likely: /schema/i.test(name) || isSchema, own: true, node, text });
  };
  for (const statement of program.body as Node[]) {
    // An export like this without a name is copied below if it is a schema as it stands. If it is only a name, the variable
    // can get another value later, but the export stays the same.
    if (statement.type === 'ExportDefaultDeclaration' && !chainOf(statement.declaration, zod)) add('default', statement.declaration, ITSELF + '.default');
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type !== 'VariableDeclaration') continue;
    for (const { id, init } of declaration.declarations) {
      // What another module has is found over there.
      if (init && !(id.type !== 'Identifier' && init.callee?.name === 'require')) for (const name of bound(id)) add(name, init);
    }
  }
  // These come last, since the first name of a schema is the one that it gets, and such a list can stand at the top.
  for (const { type, source, specifiers } of program.body as Node[]) {
    if (type !== 'ExportNamedDeclaration' || source) continue;
    for (const { local, exported } of specifiers) {
      const name: string = exported.name ?? exported.value;
      if (name !== local.name) add(name, local, local.name);
    }
  }

  // A class with a decorator becomes a variable, and the export of it stands somewhere else.
  const origins = new Map<string, { statement: Node; id: Node }>();
  for (const statement of program.body as Node[]) {
    if (statement.type === 'VariableDeclaration') for (const { id } of statement.declarations) origins.set(id.name, { statement, id });
    else if (statement.type === 'ExportDefaultDeclaration' && statement.declaration.id) origins.set(statement.declaration.id.name, { statement, id: statement.declaration.id });
  }
  const isDefault = ({ name }: Node) => origins.has(name) && /^export(?:\s|\/\*[^]*?\*\/|\/\/.*)*default\b/.test(sourceOf(origins.get(name)!.statement));
  const naming: Names = {
    isDefault,
    ofClass: (id) => {
      const origin = sourceOf(origins.get(id.name)?.id ?? id);
      // A class that uses its own name can get a _ before it. One without a name gets one that is not in the source.
      if (id.name.startsWith('_') && wordAt(origin) === id.name.slice(1).replace(/\d+$/, '')) return id.name.slice(1);
      return isDefault(id) && /^(?:export|default|abstract|class)\b/.test(origin) ? undefined : id.name;
    },
    ofPrivate: (key) => wordAt(sourceOf(key)) ?? key.name,
    isThis: (node) => /^this\b/.test(sourceOf(node)),
  };

  // "within" is for the schemas in here that can be compared, and "beside" for the lines of the others. See Entry.
  const visit = (node: Node, around: Node[], within: string[] = [], beside = within) => {
    const outer = around.at(-1);
    // A longer chain is looked at before its parts.
    const certain = chainOf(node, zod);
    const schema = certain ?? chainOf(node, zod, others);
    // A parameter can have the name of something that the module has.
    if (schema && (certain || !around.some((one) => (FUNCTION.test(one.type) || BLOCK.test(one.type)) && startsWith(schema, declared(one))))) {
      const after = [...links(node, schema)];
      const base = certain ? undefined : baseOf(schema);
      const text = base && code.slice(base.start, base.end);
      const visitArguments = (some: Iterable<Node>, ...how: string[][]) => [...some].forEach((link) => (link.arguments ?? []).forEach((one: Node) => visit(one, [...around, link], ...(how.length ? how : [within, beside]))));
      const names = after.map(({ property }) => property?.name);
      const isUsed = names.some((name) => USE.test(name));
      const isProperty = node.type === 'MemberExpression';
      // The fields of a shape have been added along with the variable that they are in, and only their lines are missing. What
      // did not start with Zod and is not used like a schema may be none, but there can be some in it.
      if (isProperty && !isUsed && (names.includes('shape') ? isInVariable(around) : !isFromZod(schema, zod))) return visitArguments(links(node));
      // A module-level variable has been added by its name already, unless it is for what the schema returns.
      const isVariable = outer?.type === 'VariableDeclarator' && outer.id.type === 'Identifier' && !isProperty && !isUsed;
      const isOwn = isVariable && !around.some(({ type }) => BLOCK.test(type) || FUNCTION.test(type));
      if (isOwn && !text) return;
      const isFree = isClosed(schema, around);
      if (text) {
        // Something else than a schema can have such a method, and then there may be schemas in what it is given.
        if (!isOwn && outer?.type !== 'ExportDefaultDeclaration') {
          if (isFree) schemas.push({ name: nameOf(around, node, naming) || 'schema', likely: isLikely(schema, zod, known, imported), own: false, node: schema, text: code.slice(schema.start, schema.end), base: text, within });
          else local.push({ node: schema, base: text, within: beside });
        }
        visitArguments(links(schema), isFree ? [...within, text] : within, [...beside, text]);
      } else if (isFree) schemas.push({ name: nameOf(around, node, naming) || 'schema', likely: isLikely(schema, zod, known, imported), own: false, node: schema, text: code.slice(schema.start, schema.end), within });
      else {
        // Some of its fields can still be compared. The others need no line of their own.
        const count = local.length;
        if (isProperty) visitArguments(links(schema));
        local.length = count;
        local.push({ node: schema, within: beside });
      }
      // There may be more schemas after this one, as in schema.parse(other.parse(input)).
      visitArguments(after);
      return;
    }
    // What a function does with a schema is not a part of the one that the function is given to, as in User.transform((user) => Name.parse(user.name)).
    const isCode = FUNCTION.test(node.type);
    const outside = zod;
    // A function can get Zod on its own. What it makes with that cannot be copied, but it has a line.
    if (node.type === 'BlockStatement') zod = zodNames(node.body, zod);
    for (const child of children(node)) visit(child, [...around, node], isCode ? [] : within, isCode ? [] : beside);
    zod = outside;
  };
  for (const statement of program.body as Node[]) visit(statement, []);
  return { schemas, local };
}

/** Lodash has pick() and merge() too, and the plugins of an editor can be extended. "known" has names that tell what it is about. */
function isLikely(schema: Node, zod: Zod, known: ReadonlySet<string>, imported: ReadonlyMap<string, Origin>): boolean {
  const base = baseOf(schema);
  const origin = imported.get(([...links(base)].at(-1)?.object ?? base).name);
  if (origin === 'tool') return false;
  if (isFromZod(schema, zod)) return true;
  if (isTelling(schema)) return true;
  if (namesIn(schema).used.some((name) => known.has(name) || /schema/i.test(name) || /^[zZ][A-Z]/.test(name))) return true;
  // What another module has can be a schema, but not the whole module.
  if (!origin || (base.type === 'Identifier' && origin === 'module')) return false;
  const start = [...links(schema)].findLast(({ type }) => type === 'CallExpression')!;
  const [given, ...rest] = start.arguments as Node[];
  const isValue = (one: Node | undefined) => /^(?:Identifier|CallExpression|MemberExpression)$/.test(one?.type ?? '');
  switch (start.callee.property.name) {
    case 'extend':
      return !rest.length && given?.type === 'ObjectExpression' && given.properties.some(({ value }: Node) => isValue(value)) && given.properties.every(({ type, value }: Node) => type === 'SpreadElement' || isValue(value));
    case 'merge':
      return !rest.length && isValue(given);
    case 'optional':
    case 'nullable':
      return !given;
    case 'catch':
      // A promise is given a function.
      return /^(?:Literal|TemplateLiteral|ObjectExpression|ArrayExpression)$/.test(given?.type ?? '');
    case 'pipe':
      // A stream is given what a function makes for it. Schemas of Zod in there have been found above.
      return !rest.length && /^(?:Identifier|MemberExpression)$/.test(given?.type ?? '');
    default:
      // Something has to come after a method that says nothing.
      return isTelling(start) || (!VAGUE.test(start.callee.property.name) && derives(start) && [...links(schema)].some(({ callee }) => callee && !SILENT.test(callee.property.name)));
  }
}

/** Whether a call of a method can hardly be meant for anything else than a schema. */
function isTelling({ callee, arguments: [first] }: Node): boolean {
  const method = callee.property?.name;
  if (/^(?:safeExtend|superRefine|deepPartial|passthrough|catchall|nullish)$/.test(method)) return true;
  if (/^(?:partial|required|strict|strip)$/.test(method) && !first) return true;
  return /^(?:pick|omit|partial|required)$/.test(method) && first?.type === 'ObjectExpression' && first.properties.every(({ value }: Node) => value?.value === true);
}

/** What the first method of a chain is called on, as User.shape.name in User.shape.name.max(9).optional(). */
function baseOf(chain: Node): Node {
  const { callee } = [...links(chain)].findLast(({ type }) => type === 'CallExpression')!;
  return callee.object ?? callee;
}

/** Whether a call of a method can be one that makes a schema out of another one. Many other things have methods of these names. */
function derives({ callee, arguments: given }: Node): boolean {
  const method: string = callee.property.name;
  const [first] = given as Node[];
  const isFixed = /^(?:Literal|TemplateLiteral)$/.test(first?.type ?? '');
  if (!DERIVE.has(method) || TELLING.has(method)) return false;
  if (CODE.test(method)) return !!first && !isFixed && !/^(?:Object|Array)Expression$/.test(first.type);
  if (/^(?:and|or|pipe|rest)$/.test(method)) return given.length === 1 && !isFixed;
  if (/^(?:array|keyof|unwrap)$/.test(method)) return !first;
  if (/^(?:default|prefault|catch|register|with)$/.test(method)) return !!first;
  // A log can have steps with a text.
  if (/^(?:step|multipleOf|gte?|lte?|min|max|length|size)$/.test(method) && (typeof first?.value === 'string' || first?.type === 'TemplateLiteral')) return false;
  // An animation has a duration in milliseconds, and a schema for one in a text only has options.
  if (/^(?:date|time|datetime|duration)$/.test(method) && typeof first?.value === 'number') return false;
  return given.length < 3 && given.every(({ type }: Node) => !FUNCTION.test(type) && (type !== 'ArrayExpression' || /^(?:extract|exclude)$/.test(method)));
}

/** What an imported name stands for: a whole module, a part of one, or something from a package that has no schemas of Zod. */
type Origin = 'module' | 'part' | 'tool';

/** The names of what a module gets from others. */
function importedNames(program: Node): Map<string, Origin> {
  const names = new Map<string, Origin>();
  const originOf = ({ value }: Node, isWhole: boolean) => (typeof value === 'string' && (isBuiltin(value) || OTHERS.test(value) || TOOLS.test(value)) ? 'tool' : isWhole ? 'module' : 'part');
  for (const node of program.body as Node[]) {
    if (node.type === 'ImportDeclaration') for (const { type, local } of node.specifiers) names.set(local.name, originOf(node.source, type === 'ImportNamespaceSpecifier'));
    const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
    if (declaration?.type !== 'VariableDeclaration') continue;
    for (const { id, init } of declaration.declarations) {
      const from = init?.type === 'AwaitExpression' && init.argument.type === 'ImportExpression' ? init.argument.source : init?.callee?.name === 'require' ? init.arguments[0] : undefined;
      if (from) for (const name of bound(id)) names.set(name, originOf(from, id.type === 'Identifier'));
    }
  }
  return names;
}

/** What stands for Zod in a module. */
interface Zod {
  /** Zod itself, and what was taken out of it, each with what it is called over there. */
  names: ReadonlyMap<string, string>;
  /** Other modules as a whole, which may pass Zod on. They can have anything else as well. */
  modules: ReadonlySet<string>;
}

/** What some statements get from Zod, and what they call z or zod, on top of what is there already. */
function zodNames(statements: Node[], { names: outerNames, modules: outerModules }: Zod = { names: new Map(), modules: new Set() }): Zod {
  const names = new Map(outerNames);
  const modules = new Set(outerModules);
  /** "called" is what a value has as its name over there. */
  const take = (pattern: Node, from: 'zod' | 'module' | undefined, called?: string): void => {
    if (pattern.type === 'Identifier' && from === 'zod') names.set(pattern.name, called ?? pattern.name);
    else if (pattern.type === 'Identifier' && from) modules.add(pattern.name);
    else if (pattern.type === 'AssignmentPattern') take(pattern.left, from, called);
    else if (pattern.type === 'ObjectPattern') {
      for (const { type, argument, key, computed, value } of pattern.properties) {
        if (type === 'RestElement') take(argument, from);
        else if (!computed) take(value, partOf(from, key.name ?? key.value), key.name ?? key.value);
      }
    }
  };
  const partOf = (from: 'zod' | 'module' | undefined, name: string) => (from === 'module' && name !== 'default' ? (PASSED.test(name) ? 'zod' : undefined) : from);
  const moduleAt = (source: Node | undefined) => (typeof source?.value !== 'string' ? undefined : ZOD.test(source.value) ? 'zod' : 'module');
  /** What the value of an expression is, whatever a compiler has put around it, and its name if it is a part of Zod. */
  const read = (node: Node): [from?: 'zod' | 'module', called?: string] => {
    switch (node.type) {
      case 'Identifier':
        return names.has(node.name) ? ['zod', names.get(node.name)] : [modules.has(node.name) ? 'module' : undefined];
      case 'MemberExpression': {
        const [from] = read(node.object);
        const name: string = node.property.name;
        return node.computed || (from === 'zod' && !INNER.test(name) && !FACTORY.has(name)) ? [] : [partOf(from, name), name];
      }
      case 'ObjectExpression':
        return node.properties.length && node.properties.every(({ value }: Node) => value && read(value)[0] === 'zod') ? ['zod'] : [];
      case 'AwaitExpression':
        return node.argument.type === 'ImportExpression' ? [moduleAt(node.argument.source)] : [];
      case 'CallExpression': {
        const callee: Node = node.callee.type === 'SequenceExpression' ? node.callee.expressions.at(-1) : node.callee;
        if (callee.name === 'require') return [moduleAt(node.arguments[0])];
        return [callee.name, callee.property?.name, callee.object?.name].some((name) => INTEROP.test(name)) && node.arguments.length ? read(node.arguments[0]) : [];
      }
      default:
        return [];
    }
  };
  for (const node of statements) {
    if (node.type === 'ImportDeclaration') {
      const from = moduleAt(node.source);
      for (const { type, local, imported } of node.specifiers) {
        const called = type === 'ImportDefaultSpecifier' ? 'default' : imported && (imported.name ?? imported.value);
        take(local, called ? partOf(from, called) : from, called);
      }
    }
    const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
    if (declaration?.type === 'VariableDeclaration') for (const { id, init } of declaration.declarations) if (init) take(id, ...read(init));
  }
  return { names, modules };
}

/** Whether a chain begins with a function of Zod. Of a module that may pass it on, only what Zod has as well can be meant. */
function isFromZod(chain: Node, { names, modules }: Zod): boolean {
  const { callee } = [...links(chain)].findLast(({ type }) => type === 'CallExpression')!;
  if (callee.type === 'Identifier') return names.has(callee.name);
  const steps = [...links(callee.object)];
  const start: Node = steps.at(-1)?.object ?? callee.object;
  if (names.has(start.name)) return true;
  const path = steps.map(({ property }) => property.name);
  return modules.has(start.name) && FACTORY.has(callee.property.name) && path.every((name) => INNER.test(name)) && (WHOLE.test(start.name) || path.some((name) => PASSED.test(name)));
}

/** Whether something is what a variable of the module holds, or stands in an object that it holds. */
function isInVariable(around: Node[]): boolean {
  return around.at(-1)?.type !== 'ExportDefaultDeclaration' && around.every(({ type }) => /^(?:Export(?:Named|Default)Declaration|VariableDeclarat(?:ion|or)|(?:Object|Conditional|Logical)Expression|Property|SpreadElement)$/.test(type));
}

/** The calls and properties that a chain consists of, from the last one back to "end", which is not part of them. */
function* links(chain: Node, end?: Node): Generator<Node> {
  for (let here = chain; here !== end && /^(?:Call|Member)Expression$/.test(here.type); here = here.callee ?? here.object) yield here;
}

/** Whether a chain starts with one of some names. */
function startsWith(chain: Node, names: { has(name: string): boolean }): boolean {
  const first = [...links(chain)].at(-1)!;
  return names.has((first.callee ?? first.object).name);
}

/**
 * The schema that a chain of calls builds, without a final .parse(), .shape or anything else that is not a schema. "others"
 * are names that can hold anything, so what begins with one is only a schema if that is one.
 */
function chainOf(node: Node, zod: Zod, others?: ReadonlySet<string>): Node | undefined {
  const calls: { node: Node; method: string }[] = [];
  let here = node;
  for (;;) {
    if (here.type === 'CallExpression') {
      const callee: Node = here.callee;
      if (callee.type === 'Identifier') {
        // import { object } from 'zod/mini'; object({ ... })
        if (!zod.names.has(callee.name)) return undefined;
        calls.push({ node: here, method: zod.names.get(callee.name)! });
        break;
      }
      if (callee.type !== 'MemberExpression' || callee.computed) return undefined;
      calls.push({ node: here, method: callee.property.name });
      here = callee.object;
    } else if (here.type === 'MemberExpression' && !here.computed) here = here.object;
    else break;
  }
  if (!calls.length) return undefined;
  if (here.type === 'Identifier' || here.type === 'CallExpression') {
    const first = calls.length - 1;
    const fromZod = here.type === 'CallExpression' || isFromZod(node, zod);
    if (!fromZod && !TELLING.has(calls[first]!.method) && !(others?.has(here.name) && derives(calls[first]!.node))) return undefined;
    // Keep the part of the chain up to the first method that does not give a schema.
    let last = fromZod ? first : first + 1;
    while (last > 0 && DERIVE.has(calls[last - 1]!.method)) last--;
    const schema = calls[last]?.node;
    // What z.parse(schema, input) or z.globalRegistry.get(schema) returns is no schema, but there is one in it.
    return schema && !USE.test(calls[first]!.method) && !/^(?:config|setErrorMap|toJSONSchema|registry|get|has|add|remove|treeifyError|prettifyError|flattenError|formatError|locales)$/.test(calls[first]!.method) ? schema : undefined;
  }
  return undefined;
}

interface Names {
  /** Whether this is the class that the module exports by default. */
  isDefault: (id: Node) => boolean;
  /** What a class is called, if it has a name in the source. */
  ofClass: (id: Node) => string | undefined;
  /** What a private property is called in the source. */
  ofPrivate: (key: Node) => string;
  /** Whether the source has "this" in its place. */
  isThis: (node: Node) => boolean;
}

function wordAt(source: string): string | undefined {
  return /^#?([\p{ID_Start}$_][\p{ID_Continue}$]*)/u.exec(source)?.[1];
}

/** What the compiler makes of a static property if the class has a decorator: __publicField(Users, "create", z.object({ ... })) */
const STATIC = /^__(?:publicField|privateAdd)\d*$/;

/**
 * Names what surrounds a schema: postRouter.create.input for the input of a procedure called create, and
 * routes.post("/users") for the body of a route.
 */
function nameOf(around: Node[], node: Node, names: Names): string {
  const parts: string[] = [];
  // Whether a variable or a property has told what this is about. If not, the path of a route or the name of a tool does.
  let named = false;
  const push = (part: string | undefined) => {
    if (part && part !== parts.at(-1)) parts.push(part);
  };
  const pushClass = (id: Node) => {
    if (names.isDefault(id)) push('default');
    push(names.ofClass(id));
  };
  for (const [index, outer] of around.entries()) {
    const inner = around[index + 1] ?? node;
    let part: string | undefined;
    if (FUNCTION.test(outer.type) || outer.type === 'ArrayExpression') named = false;
    else if (/^(?:VariableDeclarator|Property)$/.test(outer.type)) named = true;
    if (outer.type === 'VariableDeclarator' && outer.id.type === 'Identifier' && inner.type === 'ClassExpression') pushClass(outer.id);
    else if (outer.type === 'VariableDeclarator') part = outer.id.name;
    else if (/^(?:Property|PropertyDefinition|MethodDefinition)$/.test(outer.type) && (!outer.computed || (outer.type === 'PropertyDefinition' && outer.key.type === 'Literal'))) part = String(outer.key.name ?? outer.key.value);
    else if (outer.type === 'ClassDeclaration' && outer.id) pushClass(outer.id);
    else if (outer.type === 'ClassExpression') part = outer.id ? names.ofClass(outer.id) : undefined;
    else if (/^Function(?:Declaration|Expression)$/.test(outer.type)) part = outer.id?.name;
    else if (outer.type === 'AssignmentExpression') {
      // this.create = z.object({ ... }) in a static block is taken out of the class as well.
      if (outer.left.object?.type === 'Identifier' && names.isThis(outer.left.object)) pushClass(outer.left.object);
      part = outer.left.property?.name ?? outer.left.name;
    }
    else if (outer.type === 'ObjectExpression' && around[index - 1]?.type === 'ArrayExpression') part = labelOf(outer);
    else if (outer.type === 'CallExpression' && STATIC.test(outer.callee.name) && outer.arguments.length === 3 && outer.arguments[0].type === 'Identifier') {
      const [owner, key] = outer.arguments as [Node, Node];
      pushClass(owner);
      // The key is a variable if it is private or computed.
      if (key.type === 'Literal') part = String(key.value);
      else if (outer.callee.name.startsWith('__privateAdd')) part = names.ofPrivate(key);
    } else if (outer.type === 'CallExpression' && outer.callee !== inner) {
      const label = textOf(outer.arguments[0]) ?? (named ? undefined : labelOf(outer.arguments[0]));
      if (/^_?jsx(?:s|DEV)?\d*$/.test(outer.callee.name)) continue;
      if (label !== undefined && label.length <= 100) part = (outer.callee.property?.name ?? outer.callee.name) + '(' + JSON.stringify(label) + ')';
      else if (inner === node) part = outer.callee.property?.name ?? outer.callee.name;
    }
    else if (outer.type === 'ExportDefaultDeclaration') part = 'default';
    push(part);
  }
  return parts.join('.');
}

/** What tells an object from others like it: { method: 'GET', url: '/users', ... } or { name: 'search', ... } */
function labelOf(node: Node | undefined): string | undefined {
  if (node?.type !== 'ObjectExpression') return undefined;
  const [method, ...others] = ['method', 'url', 'path', 'name', 'id'].map((key) => textOf(node.properties.find((one: Node) => one.key?.name === key)?.value));
  const label = others.find((one) => one);
  return label && method ? method + ' ' + label : label;
}

function textOf(node: Node | undefined): string | undefined {
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
}

/** Whether an expression means the same at the start of the module as it does where it stands, once the module has run. */
function isClosed(schema: Node, around: Node[]): boolean {
  const { used, fixed } = namesIn(schema);
  if (fixed) return false;
  const nearby = new Set(around.filter((node) => FUNCTION.test(node.type) || BLOCK.test(node.type)).flatMap((node) => [...declared(node)]));
  return !used.some((name) => nearby.has(name));
}

/** The names that an expression takes from around it, and whether it can only work where it stands. */
function namesIn(expression: Node): { used: string[]; fixed: boolean } {
  const inner = new Set<string>();
  const used = new Set<string>();
  let fixed = false;
  const visit = (node: Node, parent: Node | undefined) => {
    if (/^(?:ThisExpression|Super|AwaitExpression|YieldExpression|MetaProperty)$/.test(node.type)) fixed = true;
    if (FUNCTION.test(node.type)) for (const name of declared(node)) inner.add(name);
    if (node.type === 'Identifier' && !isLabel(node, parent)) used.add(node.name);
    for (const child of children(node)) visit(child, node);
  };
  visit(expression, undefined);
  return { used: [...used].filter((name) => !inner.has(name)), fixed: fixed || used.has('arguments') };
}

function isLabel(node: Node, parent: Node | undefined): boolean {
  if (parent?.type === 'MemberExpression') return parent.property === node && !parent.computed;
  return /^(?:Property|PropertyDefinition|MethodDefinition)$/.test(parent?.type ?? '') && parent!.key === node && !parent!.computed && !parent!.shorthand;
}

const known = new WeakMap<Node, Set<string>>();

/** Names that a module, a function or a block introduces. */
function declared(scope: Node): Set<string> {
  let names = known.get(scope);
  if (names) return names;
  known.set(scope, (names = new Set()));
  for (const param of scope.params ?? []) for (const name of bound(param)) names.add(name);
  if (scope.param) for (const name of bound(scope.param)) names.add(name);
  const visit = (node: Node) => {
    if (node.type === 'VariableDeclarator') for (const name of bound(node.id)) names.add(name);
    if (node.type === 'ImportDeclaration') for (const { local } of node.specifiers) names.add(local.name);
    if (/^(?:Function|Class)Declaration$/.test(node.type) && node.id) names.add(node.id.name);
    if (node !== scope && FUNCTION.test(node.type)) return;
    for (const child of children(node)) visit(child);
  };
  visit(scope);
  return names;
}

/** Names in a pattern such as { a, b: [c] }. */
function bound(pattern: Node | null): string[] {
  switch (pattern?.type) {
    case 'Identifier':
      return [pattern.name];
    case 'ObjectPattern':
      return pattern.properties.flatMap((property: Node) => bound(property.type === 'RestElement' ? property.argument : property.value));
    case 'ArrayPattern':
      return pattern.elements.flatMap(bound);
    case 'AssignmentPattern':
      return bound(pattern.left);
    case 'RestElement':
      return bound(pattern.argument);
    default:
      return [];
  }
}

function* children(node: Node): Generator<Node> {
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) if (item && typeof item.type === 'string') yield item;
    if (value && typeof value.type === 'string') yield value;
  }
}
