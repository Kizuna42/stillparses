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
  const names = namesOf(modules, code);
  for (const { id, init } of variables) {
    const module = modules.get(init);
    if (module?.label !== undefined) {
      const [file, known] = [JSON.stringify(module.label), names(module)];
      for (const one of module.functions) replace(one, questions(one, code, known).source(one));
      for (const statement of module.statements) {
        const text = protect(statement, code, file, known);
        if (text !== undefined) replace(statement, text);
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
  return pieces.join('') + code.slice(done) + '\nglobalThis.__declared = ' + JSON.stringify(declared) + ';\n';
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
}

/** Finds the modules in a program, by what is assigned: var init_schemas = __esm({ "src/schemas.ts"() { ... } }); */
function modulesIn(program: Node, labelOf: (path: string) => string | undefined): Map<Node, Module> {
  const found = new Map<Node, Module>();
  let [functions, variables]: [Node[], string[]] = [[], []];
  for (const statement of program.body as Node[]) {
    if (statement.type === 'FunctionDeclaration') functions.push(statement);
    if (statement.type !== 'VariableDeclaration') continue;
    const [{ id, init }] = statement.declarations;
    if (!init) variables.push(...statement.declarations.map((one: Node) => one.id.name));
    if (init?.type !== 'CallExpression' || !/^__(?:esm|commonJS)\d*$/.test(init.callee.name)) continue;
    const module: Node | undefined = init.arguments[0]?.properties?.[0];
    if (module?.key.type === 'Literal') found.set(init, { id: id.name, isCommon: init.callee.name.startsWith('__commonJS'), isNative: module.key.value.startsWith('builtin:'), label: labelOf(module.key.value), statements: module.value.body.body, functions, variables });
    [functions, variables] = [[], []];
  }
  return found;
}

function declaredIn({ functions, statements, variables }: Module): string[] {
  const inside = statements.flatMap(({ type, id, declarations }) => (type === 'VariableDeclaration' ? declarations.flatMap((one: Node) => targets(one.id)) : /^(?:Function|Class)Declaration$/.test(type) ? [id.name] : []));
  return [...variables, ...functions.map(({ id }) => id.name), ...inside];
}

/** Tells what the names in a module of the project stand for. */
function namesOf(modules: Map<Node, Module>, code: string): (module: Module) => Names {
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
