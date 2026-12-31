import { parse } from 'acorn';
import { hash } from 'node:crypto';
import { effectsOf, judgesIn, questions, targets, type Names, type Node } from './questions.ts';

/** These cannot fail. */
const HARMLESS = /^(?:Literal|FunctionExpression|ArrowFunctionExpression|FunctionDeclaration|ClassDeclaration|EmptyStatement|ReturnStatement)$/;

/**
 * Lets the modules of a compiled program go on where they would give up. Many projects look for their environment as soon
 * as they are loaded, and stop if it is not there. Most schemas do not care, so each statement of a module fails alone, and
 * a stand-in takes the place of what it should have defined. The same goes for what a stand-in has decided about. Modules
 * without a label are left as they are. The program also says which variables each module has.
 *
 * Of two modules that import each other, one has to run first. If that is the wrong one, it asks for what the other one has
 * before that is there, and the project itself would not even start. The project knows where to begin, and this does not. So
 * whoever asks for such a variable too early lets its module go on first. See modules.ts.
 */
export function forgiving(code: string, labelOf: (path: string) => string | undefined): string {
  const program = parse(code, { ecmaVersion: 'latest', sourceType: 'module' }) as unknown as Node;
  const pieces: string[] = [];
  let done = 0;
  const replace = ({ start, end }: Node, text: string) => {
    pieces.push(code.slice(done, start), text);
    done = end;
  };
  const variables = (program.body as Node[]).filter(({ type }) => type === 'VariableDeclaration').map(({ declarations }) => declarations[0] as Node);
  const modules = modulesIn(program, labelOf);
  const [names, circular] = [namesOf(modules, code), circles([...modules.values()], code)];
  const byId = new Map([...modules.values()].map((module) => [module.id, module]));
  // With CommonJS it is no error to ask too early, and what comes of it is what the project gets.
  const isCircular = (module: Module) => circular.has(module) && module.label !== undefined && !module.isCommon;
  /** Which module of a circle gives a variable its value, and whether that is only certain once a top-level await is over. */
  const owners = new Map([...circular.keys()].filter(isCircular).flatMap((module) => {
    const known = definedAtOnce(module, byId, code);
    return module.variables.map((name) => [name, { id: module.id, isLate: !known.has(name) }]);
  }));
  /** How a module gets at a variable that has no value yet. */
  const again = (name: string, reader: Module, isInFunction: boolean) => {
    const { id, isLate } = owners.get(name) ?? {};
    if (id === undefined || (id === reader.id && !isInFunction)) return undefined;
    return isLate && id !== reader.id ? id + '.early(()=>' + name + ')' : '(' + id + '.early(),' + name + ')';
  };
  // One that goes on early cannot wait. So whatever a circle has to wait for, and that is not a part of it, comes before all of it.
  const ahead = new Map<Set<Module>, { name: string; ids: Set<string> }>();
  let prefix = '__ahead';
  while (code.includes(prefix)) prefix += '_';
  for (const [{ statements }, circle] of circular) {
    for (const statement of statements) {
      const id = isImport(statement, byId) && statement.expression.type === 'AwaitExpression' ? statement.expression.argument.callee.name : undefined;
      if (id === undefined || circle.has(byId.get(id)!)) continue;
      if (!ahead.has(circle)) ahead.set(circle, { name: prefix + ahead.size, ids: new Set() });
      ahead.get(circle)!.ids.add(id);
    }
  }
  for (const { id, init } of variables) {
    const module = modules.get(init);
    if (module?.label !== undefined) {
      const [file, isEarly] = [JSON.stringify(module.label), isCircular(module)];
      const known: Names = { ...names(module), early: isEarly ? { get: (name) => again(name, module, true) } : NOBODY };
      if (isEarly && module.exported) replace(module.exported, questions(module.exported, code, known).source(module.exported));
      // The functions are there from the start, so others can call them before the module itself has run.
      for (const one of module.functions) replace(one, questions(one, code, known).source(one));
      if (isEarly) known.early = { get: (name) => again(name, module, false) };
      let isWaiting = isEarly;
      let first = isEarly && ahead.has(circular.get(module)!) ? 'if (!' + module.id + '.isEarly()) await ' + ahead.get(circular.get(module)!)!.name + '(); ' : '';
      for (const statement of module.statements) {
        let text = protect(statement, code, file, known);
        if (text === undefined) continue;
        if (isWaiting && !isImport(statement, byId)) {
          isWaiting = false;
          text = 'if (' + module.id + '.isDone()) return ' + module.id + '.result(); ' + text;
        } else if (isWaiting && statement.expression.type === 'AwaitExpression') {
          const { name } = statement.expression.argument.callee;
          text = 'if (' + module.id + '.isEarly()) { try { globalThis.__step(); ' + name + '(); } catch {} } else { ' + text.replace(name + '()', () => module.id + '.waitFor(' + name + ')') + ' }';
        }
        replace(statement, first + text);
        first = '';
      }
      continue;
    }
    const helper = HELPERS.get(id.name);
    if (helper) replace(init, helper(code.slice(init.start, init.end)));
    // The functions that load a module, which come last. One that has nothing to wait for can do that at once.
    if (init === variables.at(-1)!.init) for (const { value } of init.properties as Node[]) {
      const { callee, arguments: [then] } = value.body;
      if (callee.object.callee?.object?.name === 'Promise') replace(value.body, '(' + code.slice(then.body.start, then.body.end) + ')');
    }
  }
  const declared = [...modules.values()].flatMap((module) => (module.label === undefined ? [] : [[module.label, declaredIn(module)]]));
  const functions = [...ahead.values()].map(({ name, ids }) => '\nasync function ' + name + '() { ' + [...ids].map((id) => 'try { await ' + id + '(); } catch {}').join(' ') + ' }');
  return pieces.join('') + code.slice(done) + functions.join('') + '\nglobalThis.__declared = ' + JSON.stringify(declared) + ';\n';
}

interface Module {
  /** The name of the function that runs it. */
  id: string;
  /** Whether it uses require(). Then nobody else knows its variables. */
  isCommon: boolean;
  /** Whether it is one of Node.js, which is always there. */
  isNative: boolean;
  label: string | undefined;
  statements: Node[];
  /** The functions and the variables that it declares. esbuild puts them in front of it. */
  functions: Node[];
  variables: string[];
  /** Where it says what it exports, for those who ask by name while the program runs. */
  exported: Node | undefined;
}

const NOBODY: ReadonlyMap<string, string> = new Map();

/** Finds the modules in a program, by what is assigned: var init_schemas = __esm({ "src/schemas.ts"() { ... } }); */
function modulesIn(program: Node, labelOf: (path: string) => string | undefined): Map<Node, Module> {
  const found = new Map<Node, Module>();
  let [functions, variables]: [Node[], string[]] = [[], []];
  let exported: Node | undefined;
  for (const statement of program.body as Node[]) {
    if (statement.type === 'FunctionDeclaration') functions.push(statement);
    if (/^__export\d*$/.test(statement.expression?.callee?.name)) exported = statement;
    if (statement.type !== 'VariableDeclaration') continue;
    const [{ id, init }] = statement.declarations;
    if (!init) variables.push(...statement.declarations.map((one: Node) => one.id.name));
    if (init?.type !== 'CallExpression' || !/^__(?:esm|commonJS)\d*$/.test(init.callee.name)) continue;
    const module: Node | undefined = init.arguments[0]?.properties?.[0];
    if (module?.key.type === 'Literal') found.set(init, { id: id.name, isCommon: init.callee.name.startsWith('__commonJS'), isNative: module.key.value.startsWith('builtin:'), label: labelOf(module.key.value), statements: module.value.body.body, functions, variables, exported });
    [functions, variables, exported] = [[], [], undefined];
  }
  return found;
}

function declaredIn({ functions, statements, variables }: Module): string[] {
  const inside = statements.flatMap(({ type, id, declarations }) => (type === 'VariableDeclaration' ? declarations.flatMap((one: Node) => targets(one.id)) : /^(?:Function|Class)Declaration$/.test(type) ? [id.name] : []));
  return [...variables, ...functions.map(({ id }) => id.name), ...inside];
}

/** Finds the modules that import each other, directly or not. For each of them, the result has all that are in the same circle. */
function circles(modules: Module[], code: string): Map<Module, Set<Module>> {
  const byId = new Map(modules.map((module) => [module.id, module]));
  const [imports, users] = [new Map<Module, Module[]>(), new Map<Module, Module[]>(modules.map((module) => [module, []]))];
  for (const module of modules) {
    const [first, last] = [module.statements[0], module.statements.at(-1)];
    const text = first ? code.slice(first.start, last!.end) : '';
    const others = Array.from(text.matchAll(RUNS), ([, id]) => byId.get(id!)).filter((one) => one !== undefined);
    imports.set(module, others);
    for (const one of others) users.get(one)!.push(module);
  }
  // Each one behind all that it imports, except for those in its own circle.
  const [begun, order] = [new Set<Module>(), new Set<Module>()];
  const waiting = [...modules];
  while (waiting.length) {
    const module = waiting.at(-1)!;
    if (begun.has(module)) order.add(waiting.pop()!);
    else {
      begun.add(module);
      for (const one of imports.get(module)!) if (!begun.has(one)) waiting.push(one);
    }
  }
  // From the end, whoever leads to a module and has no circle yet is in the same one.
  const found = new Map<Module, Set<Module>>();
  for (const module of [...order].reverse()) {
    if (found.has(module)) continue;
    const circle = new Set([module]);
    for (const one of circle) {
      found.set(one, circle);
      for (const user of users.get(one)!) if (!found.has(user)) circle.add(user);
    }
  }
  return new Map([...found].filter(([, circle]) => circle.size > 1));
}

/** Where a module runs another one, other than by import(). */
const RUNS = /(?<!\.then\(\(\)=>\()\b((?:init|require)_[\w$]+)\(\)(?!\.then\()/g;

/** Tells what the names in a module of the project stand for. */
function namesOf(modules: Map<Node, Module>, code: string): (module: Module) => Omit<Names, 'early'> {
  const own = [...modules.values()].filter(({ label }) => label !== undefined);
  const local = new Set(own.map(({ id }) => id));
  const native = new Set([...modules.values()].filter(({ isNative }) => isNative).map(({ id }) => id));
  const variables = new Set(own.flatMap(({ variables }) => variables));
  const judges = new Set(own.flatMap(({ functions, statements }) => [...functions, ...statements].flatMap(({ start, end }) => judgesIn(code.slice(start, end)))));
  const shared = effectsOf(own.filter(({ isCommon }) => !isCommon).flatMap(definitions), variables);
  return (module) => {
    const { statements } = module;
    const [packages, natives, imported, inner] = [new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>()];
    for (const { type, expression, declarations } of statements) {
      const defined: [Node, Node | null][] = type === 'VariableDeclaration' ? declarations.map(({ id, init }: Node) => [id, init]) : expression?.type === 'AssignmentExpression' ? [[expression.left, expression.right]] : [];
      for (const [target, value] of defined) {
        const from = importIn(value);
        for (const name of targets(target)) {
          (from === undefined ? inner : imported).add(name);
          if (from !== undefined && !local.has(from)) (native.has(from) ? natives : packages).add(name);
        }
      }
    }
    const known = { has: (name: string) => inner.has(name) || (variables.has(name) && !imported.has(name)) };
    return { packages, natives, judges, variables: known, effects: module.isCommon ? effectsOf(definitions(module), known) : shared };
  };
}

/** The names in a module that can stand for a function, or for something with functions in it. */
function definitions({ functions, statements }: Module): [name: string, node: Node][] {
  return [...functions, ...statements].flatMap((statement): [string, Node][] => {
    const { type, id, expression, declarations } = statement;
    if (type === 'FunctionDeclaration' || type === 'ClassDeclaration') return [[id.name, statement]];
    const parts: Node[] = type === 'VariableDeclaration' ? declarations : expression?.type === 'SequenceExpression' ? expression.expressions : [expression];
    return parts.flatMap((part): [string, Node][] => {
      const [target, value] = part?.type === 'VariableDeclarator' ? [part.id, part.init] : part?.type === 'AssignmentExpression' ? [part.left, part.right] : [];
      return value ? targets(target).map((name) => [name, value]) : [];
    });
  });
}

/** The name of the function that loads a CommonJS module, if that is all that an expression does: __toESM(require_kit()) */
function importIn(node: Node | null): string | undefined {
  const call = /^__toESM\d*$/.test(node?.callee?.name) ? node!.arguments[0] : node;
  return call?.type === 'CallExpression' && !call.arguments.length && /^require_/.test(call.callee.name) ? call.callee.name : undefined;
}

/** Whether a statement only runs a module that this one imports. esbuild puts these first, and to do that again changes nothing. */
function isImport({ type, expression }: Node, ids: Pick<ReadonlySet<string>, 'has'>): boolean {
  if (type !== 'ExpressionStatement') return false;
  const call = expression.type === 'AwaitExpression' ? expression.argument : expression;
  return ids.has(call.callee?.name) || ids.has(importIn(expression.right ?? null) ?? '') || /^__reExport\d*$/.test(call.callee?.name);
}

/** The variables that have got their value before a module comes to its first top-level await. */
function definedAtOnce({ statements, variables }: Module, ids: Pick<ReadonlySet<string>, 'has'>, code: string): Set<string> {
  const own = statements.filter((statement) => !isImport(statement, ids));
  const end = own.findIndex(({ start, end }) => /\bawait\b/.test(code.slice(start, end)));
  if (end < 0) return new Set(variables);
  return new Set(own.slice(0, end).flatMap(({ expression }) => (expression?.type === 'SequenceExpression' ? expression.expressions : [expression]).flatMap((one?: Node) => (one?.type === 'AssignmentExpression' ? targets(one.left) : []))));
}

/** What takes the place of functions that esbuild adds to a program. */
const HELPERS = new Map<string, (code: string) => string>([
  // These run a module when it is first needed. The process has to know which one it is, to get out of an endless loop.
  ['__esm', () => 'globalThis.__module'],
  ['__commonJS', () => 'globalThis.__common'],
  // What "export * from" gives is only known when the program runs, and a stand-in cannot say what names it has. So a
  // module that has this line inherits from the stand-in. This is where esbuild copies the names.
  ['__reExport', (code) => '(target, module, other) => (globalThis.__inherit(target, module), (' + code + ')(target, module, other))'],
]);

function protect(statement: Node, code: string, file: string, names: Names): string | undefined {
  if (statement.directive) return undefined;
  const attempt = (text: string, target?: Node, value?: Node | null) => {
    const from = value ? code.slice(value.start, value.end) : '';
    // A schema can need one of the variables and not the others, so each one gets a stand-in of its own.
    const lost = placesIn(target, code).map(([name, place]) => name + ' = globalThis.__lost(' + file + ', __error, ' + JSON.stringify(name) + ', ' + JSON.stringify(signOf(place + '=' + from)) + ');').join(' ');
    return 'try { globalThis.__step(); ' + text + ' } catch (__error) { ' + (lost || 'globalThis.__lost(' + file + ', __error);') + ' }';
  };
  // See instrument.ts. Each schema is worked out later, like a statement of its own. The code after it is only read.
  if (code.startsWith('globalThis.__stillparses?.(', statement.start)) {
    let [text, done] = ['', statement.start];
    for (const { elements } of statement.expression.expression.arguments[1].elements as Node[]) {
      const { body } = elements.find(({ type }: Node) => type === 'ArrowFunctionExpression');
      text += code.slice(done, body.start) + questions(body, code, names).source(body);
      done = body.end;
    }
    return attempt(text + code.slice(done, statement.end));
  }
  /** The code of a statement, and what has to follow it. */
  const asked = (node: Node) => {
    const { source, assigned, changed, later } = questions(node, code, names);
    const after = (some: Iterable<string>, by: string) => Array.from(some, (name) => ' ' + name + ' = ' + by + '(' + name + ');').join('');
    return { source, after: after(assigned, '__made') + after(changed, '__changed') + Array.from(later, ([name, { isAssigned, places }]) => ' ' + name + ' = ' + (isAssigned ? '__later(' : '__changedLater(') + name + ',' + [...places] + ');').join('') };
  };

  if (statement.type === 'ExpressionStatement') {
    const { expression } = statement;
    const parts: Node[] = expression.type === 'SequenceExpression' ? expression.expressions : [expression];
    return parts.map((part) => {
      const target = part.type === 'AssignmentExpression' && part.operator === '=' ? (part.left as Node) : undefined;
      if (importIn(part.right) !== undefined) return attempt('(' + code.slice(part.start, part.end) + ');', target, part.right);
      const { source, after } = asked(part);
      return target && isPlain(target, part.right) ? source(part) + ';' : attempt('(' + source(part) + ');' + after, target, part.right);
    }).join('\n');
  }
  // The modules that esbuild leaves as they are, because they use require().
  if (statement.type === 'VariableDeclaration') {
    return (statement.declarations as Node[]).map((one) => {
      const { id, init } = one;
      const names = targets(id);
      const kind = statement.kind === 'var' ? 'var ' : 'let ';
      const { source, after } = importIn(init) === undefined ? asked(one) : { source: ({ start, end }: Node) => code.slice(start, end), after: '' };
      if (!init || isPlain(id, init)) return kind + source(id) + (init ? ' = ' + source(init) : '') + ';';
      return (names.length ? kind + names.join(', ') + '; ' : '') + attempt('(' + source(id) + ' = (' + source(init) + '));' + after, id, init);
    }).join('\n');
  }
  const { source, after } = asked(statement);
  // The last one can do without a semicolon, but not if something comes after it.
  return HARMLESS.test(statement.type) ? source(statement) + after : attempt(source(statement) + (after && ';' + after));
}

/** The variables that an assignment sets, and which part of the value each one gets. */
function placesIn(pattern: Node | null | undefined, code: string, place = ''): [name: string, place: string][] {
  switch (pattern?.type) {
    case 'Identifier':
      return [[pattern.name, place]];
    case 'ObjectPattern':
      return pattern.properties.flatMap((one: Node) => (one.type === 'RestElement' ? placesIn(one.argument, code, place + '...') : placesIn(one.value, code, place + '.' + code.slice(one.key.start, one.key.end))));
    case 'ArrayPattern':
      return pattern.elements.flatMap((one: Node | null, index: number) => placesIn(one, code, place + '[' + index + ']'));
    case 'AssignmentPattern':
      return placesIn(pattern.left, code, place);
    case 'RestElement':
      return placesIn(pattern.argument, code, place + '...');
    default:
      return [];
  }
}

/** Short for the code of a value. The number that esbuild gives to an import depends on the other files. */
function signOf(code: string): string {
  return hash('sha1', code.replace(/\b(import_\w*?)\d+\b/g, '$1')).slice(0, 12);
}

/** Whether a variable gets a value that cannot fail. To take names out of one, as in const { a: { b } } = '', can. */
function isPlain(target: Node, value: Node): boolean {
  return target.type === 'Identifier' && HARMLESS.test(value.type);
}
