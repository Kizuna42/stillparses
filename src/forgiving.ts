import { parse } from 'acorn';

type Node = { type: string; start: number; end: number } & Record<string, any>;

/** These cannot fail. */
const HARMLESS = /^(?:Literal|FunctionExpression|ArrowFunctionExpression|FunctionDeclaration|ClassDeclaration|EmptyStatement|ReturnStatement)$/;

/**
 * Lets the modules of a compiled program go on where they would give up. Many projects look for their environment as soon
 * as they are loaded, and stop if it is not there. Most schemas do not care, so each statement of a module fails alone, and
 * a stand-in takes the place of what it should have defined. It also does so for what a stand-in decides, see careful().
 * Modules without a label are left as they are.
 */
export function forgiving(code: string, labelOf: (path: string) => string | undefined): string {
  const program = parse(code, { ecmaVersion: 'latest', sourceType: 'module' }) as unknown as Node;
  const pieces: string[] = [];
  let done = 0;
  const replace = ({ start, end }: Node, text: string) => {
    pieces.push(code.slice(done, start), text);
    done = end;
  };
  const last = (program.body as Node[]).findLast(({ type }) => type === 'VariableDeclaration');
  // Those of a module stand in front of it.
  let functions: Node[] = [];
  for (const statement of program.body as Node[]) {
    if (statement.type === 'FunctionDeclaration') functions.push(statement);
    if (statement.type !== 'VariableDeclaration') continue;
    const { id, init } = statement.declarations[0] as Node;
    const helper = HELPERS.get(id.name);
    if (helper) replace(init, helper(code.slice(init.start, init.end)));
    // The functions that load a module, which come last. One that has nothing to wait for can do that at once.
    if (statement === last) for (const { value } of init.properties as Node[]) {
      const { callee, arguments: [then] } = value.body;
      if (callee.object.callee?.object?.name === 'Promise') replace(value.body, '(' + code.slice(then.body.start, then.body.end) + ')');
    }
    // var init_schemas = __esm({ "src/schemas.ts"() { ... } });
    if (init?.type !== 'CallExpression' || !/^__(?:esm|commonJS)\d*$/.test(init.callee.name)) continue;
    const module: Node | undefined = init.arguments[0]?.properties?.[0];
    const label = module?.key.type === 'Literal' ? labelOf(module.key.value) : undefined;
    const before = functions;
    functions = [];
    if (label === undefined) continue;
    for (const one of before) replace(one, careful(one, code));
    for (const statement of module!.value.body.body as Node[]) {
      const text = protect(statement, code, JSON.stringify(label));
      if (text !== undefined) replace(statement, text);
    }
  }
  return pieces.join('') + code.slice(done);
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

function protect(statement: Node, code: string, file: string): string | undefined {
  if (statement.directive) return undefined;
  const source = (node: Node, part?: Part) => careful(node, code, part);
  if (HARMLESS.test(statement.type)) return source(statement);
  const attempt = (text: string, names: string[] = []) => 'try { globalThis.__step(); ' + text + ' } catch (__error) { ' + names.map((name) => name + ' = ').join('') + 'globalThis.__lost(' + file + ', __error); }';

  if (statement.type === 'ExpressionStatement') {
    const { expression } = statement;
    const parts: Node[] = expression.type === 'SequenceExpression' ? expression.expressions : [expression];
    return parts.map((part) => {
      const defines = part.type === 'AssignmentExpression' && part.operator === '=' ? variables(part.left) : [];
      return defines.length && HARMLESS.test(part.right.type) ? source(part) + ';' : attempt('(' + source(part, part.type === 'LogicalExpression' ? 'looked at' : undefined) + ');', defines);
    }).join('\n');
  }
  // The modules that esbuild leaves as they are, because they use require().
  if (statement.type === 'VariableDeclaration') {
    return (statement.declarations as Node[]).map(({ id, init }) => {
      const names = variables(id);
      if (!init || HARMLESS.test(init.type)) return (statement.kind === 'const' ? 'let' : statement.kind) + ' ' + source(id) + (init ? ' = ' + source(init) : '') + ';';
      return (statement.kind === 'var' ? 'var ' : 'let ') + names.join(', ') + '; ' + attempt('(' + source(id) + ' = (' + source(init, 'kept') + '));', names);
    }).join('\n');
  }
  return attempt(source(statement));
}

/** What becomes of an expression: it is a condition or compared with something, it is asked for something, or the code keeps it or passes it on. */
type Part = 'looked at' | 'asked' | 'asking' | 'kept';

/**
 * JavaScript does not tell an object that it is a condition, or that it is compared with something, and one cannot see from
 * the outcome that a stand-in has decided. So the code says when it looks at a value, and once a stand-in has a part in
 * it, another one takes the place of the outcome: of a ? b : c, a && b, a || b and a ?? b, of a === b or !a if that is kept,
 * and of what an if or a switch statement sets or returns. Apart from that, everything goes on as it would without this.
 */
function careful(node: Node, code: string, part?: Part): string {
  // Around a?.b in a?.b.c(), a call would be in the way of ending early.
  if (part === 'asked') return FIXED.test(node.type) || endsEarly(node) ? careful(node, code) : ' __consult(' + careful(node, code, 'kept') + ')';
  if (node.operator === 'typeof') {
    const text = careful(node.argument, code);
    // There may be no such variable. A text in here would be taken for one of the rule, see constants.ts.
    return node.argument.type === 'Identifier' ? '(typeof ' + text + '==typeof __look?typeof __look(' + text + '):typeof ' + text + ')' : 'typeof __look(' + text + ')';
  }
  const outcome = (condition: string, rest: string) => '(__isKnown(__uses(),(' + condition + '))?__outcome()' + rest + ':__outcome())';
  if (node.type === 'ConditionalExpression') {
    const [test, one, other] = [careful(node.test, code, node.test.type === 'LogicalExpression' ? 'looked at' : undefined), careful(node.consequent, code, part), careful(node.alternate, code, part)];
    return outcome(test, '?(' + one + '):(' + other + ')');
  }
  if (node.type === 'LogicalExpression' && part !== 'looked at') return outcome(careful(node.left, code), node.operator + '(' + careful(node.right, code, part) + ')');
  if (node.type === 'IfStatement' || node.type === 'SwitchStatement') {
    const { test = node.discriminant, consequent, alternate, cases } = node;
    const { places, returns } = decided(cases ?? [consequent, alternate ?? []].flat(), code);
    if (returns || places.length) {
      const guess = places.map((place) => 'try{' + place + '=__unsure(__it' + (returns ? '' : ',' + place) + ')}catch{}').join('') + (returns ? 'return __unsure(__it)' : '');
      const seen = returns ? '__it' : '__known?__it:__look(__it)';
      const rest = cases ? 'switch(' + seen + '){' + cases.map((one: Node) => careful(one, code)).join('\n') + '}' : 'if(' + seen + ')' + careful(consequent, code) + (alternate ? ' else ' + careful(alternate, code) : '') + ';';
      const parts = ['if(!__known){' + guess + '}', rest];
      return '{const __known=__isKnown(__uses(),(' + careful(test, code, test.type === 'LogicalExpression' ? 'looked at' : undefined) + ')),__it=__outcome();' + (returns ? parts : parts.reverse()).join('') + '}';
    }
  }

  let [text, done] = ['', node.start];
  for (const child of children(node)) {
    // Both the name and the value in { name }.
    if (child.start < done) continue;
    text += code.slice(done, child.start) + careful(child, code, partOf(child, node, part));
    done = child.end;
  }
  text += code.slice(done, node.end);
  // Without the space, it can end up next to a word such as "in".
  if (part === 'looked at' && !SIMPLE.test(node.type) && node.name !== 'undefined') return ' __look(' + text + ')';
  return part === 'kept' && isOperation(node, code) ? '(__isKnown(__uses(),(' + text + ')),__outcome())' : text;
}

/** What is no stand-in, or what has been looked at further in. */
const SIMPLE = /^(?:Literal|TemplateLiteral|PrivateIdentifier|(?:Array|Object|New|Class|Function|ArrowFunction|Unary|Binary|Update|Logical|Sequence)Expression)$/;

/** What has no stand-in in it that one could ask for. */
const FIXED = /^(?:Literal|TemplateLiteral|Super|SpreadElement|(?:Function|ArrowFunction|Binary|Unary|Update)Expression)$/;

/** Operators that do not tell a stand-in that it is an operand. */
const SILENT = /^(?:[!=]==?|in|instanceof)$/;

/** Methods that do not tell a stand-in that it is in the list, in the pattern, or in whatever else they look into. */
const ASKING = /^(?:has|get|includes|indexOf|lastIndexOf|startsWith|endsWith|test|exec|match|matchAll|search|replace|replaceAll|split)$/;

/** Functions that make a number, a text or an answer out of anything. */
const MAKING = /^(?:Number|String|Boolean|BigInt|parseInt|parseFloat|(?:Math|Number)\.\w+)$/;

const isAsking = ({ type, callee }: Node): boolean => type === 'CallExpression' && callee.type === 'MemberExpression' && !callee.computed && ASKING.test(callee.property.name);

const endsEarly = ({ type, optional, object, callee }: Node): boolean => (type === 'MemberExpression' || type === 'CallExpression') && (optional || endsEarly(object ?? callee));

function partOf(child: Node, parent: Node, part: Part | undefined): Part | undefined {
  switch (parent.type) {
    case 'IfStatement':
    case 'ForStatement':
    case 'WhileStatement':
    case 'DoWhileStatement':
      return child === parent.test ? 'looked at' : undefined;
    case 'SwitchStatement':
      return child === parent.discriminant ? 'looked at' : undefined;
    case 'SwitchCase':
      return child === parent.test ? 'looked at' : undefined;
    case 'UnaryExpression':
      return parent.operator === '!' ? 'looked at' : undefined;
    case 'BinaryExpression':
      return SILENT.test(parent.operator) ? 'looked at' : undefined;
    case 'LogicalExpression':
      return part;
    // As in ready && start(), which is a condition.
    case 'ExpressionStatement':
      return child.type === 'LogicalExpression' ? 'looked at' : undefined;
    case 'MemberExpression':
      return child === parent.object && part === 'asking' ? 'asked' : undefined;
    case 'SequenceExpression':
      return child === parent.expressions.at(-1) ? part : undefined;
    case 'ArrowFunctionExpression':
      return child === parent.body ? 'kept' : undefined;
    case 'VariableDeclarator':
      return child === parent.init ? 'kept' : undefined;
    case 'AssignmentExpression':
      return child === parent.right ? 'kept' : undefined;
    case 'Property':
      return child === parent.value ? 'kept' : undefined;
    case 'CallExpression':
    case 'NewExpression':
      if (isAsking(parent)) return child === parent.callee ? 'asking' : child === parent.arguments[0] ? 'asked' : 'kept';
      return child === parent.callee ? undefined : 'kept';
    case 'ArrayExpression':
    case 'ReturnStatement':
      return 'kept';
    default:
      return undefined;
  }
}

/** Whether this makes a number, a text or an answer out of what may be a stand-in. */
function isOperation(node: Node, code: string): boolean {
  switch (node.type) {
    case 'BinaryExpression':
      return !isConstant(node);
    case 'UnaryExpression':
      return !/^(?:void|delete)$/.test(node.operator) && !isConstant(node);
    case 'CallExpression':
      return isAsking(node) || MAKING.test(code.slice(node.callee.start, node.callee.end));
    case 'MemberExpression':
      return !node.computed && /^(?:length|size)$/.test(node.property.name);
    case 'ChainExpression':
      return isOperation(node.expression, code);
    default:
      return false;
  }
}

function isConstant(node: Node): boolean {
  return node.type === 'Literal' || (node.type === 'UnaryExpression' && isConstant(node.argument)) || (node.type === 'BinaryExpression' && isConstant(node.left) && isConstant(node.right));
}

/** What depends on a condition: the variables and fields that the statements after it set, and what the function returns. */
function decided(statements: Node[], code: string): { places: string[]; returns: boolean } {
  const [places, own] = [[] as Node[], new Set<string>()];
  let returns = false;
  const visit = (node: Node) => {
    if (/^(?:Function|Class)Declaration$/.test(node.type)) own.add(node.id.name);
    if (/Function|Class/.test(node.type)) return;
    if (node.type === 'ReturnStatement') returns ||= !!node.argument;
    else if (node.type === 'AssignmentExpression') places.push(...targets(node.left));
    else if (node.type === 'UpdateExpression') places.push(...targets(node.argument));
    else if (node.type === 'VariableDeclaration') {
      const all = (node.declarations as Node[]).map(({ id }) => id);
      if (node.kind === 'var') places.push(...all.flatMap(targets));
      else for (const name of all.flatMap(variables)) own.add(name);
    }
    children(node).forEach(visit);
  };
  statements.forEach(visit);
  // The others mean something else outside of the statement, or have to be computed first.
  const isPlace = ({ type, name, object, property, computed }: Node): boolean => {
    if (type === 'MemberExpression') return isPlace(object) && (!computed || isPlace(property));
    return type === 'Identifier' ? !own.has(name) : type === 'ThisExpression' || type === 'Literal';
  };
  return { places: [...new Set(places.filter(isPlace).map(({ start, end }) => code.slice(start, end)))], returns };
}

/** The nodes in a node, in the order of the code. */
function children(node: Node): Node[] {
  return Object.values(node).flat().filter((value) => typeof value?.type === 'string').sort((a: Node, b: Node) => a.start - b.start);
}

function variables(pattern: Node): string[] {
  return targets(pattern).flatMap(({ type, name }) => (type === 'Identifier' ? [name as string] : []));
}

/** The variables and fields that an assignment sets. */
function targets(pattern: Node | null): Node[] {
  switch (pattern?.type) {
    case 'Identifier':
    case 'MemberExpression':
      return [pattern];
    case 'ObjectPattern':
      return pattern.properties.flatMap((property: Node) => targets(property.type === 'RestElement' ? property.argument : property.value));
    case 'ArrayPattern':
      return pattern.elements.flatMap(targets);
    case 'AssignmentPattern':
      return targets(pattern.left);
    case 'RestElement':
      return targets(pattern.argument);
    default:
      return [];
  }
}
