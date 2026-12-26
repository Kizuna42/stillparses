import { parse } from 'acorn';

type Node = { type: string; start: number; end: number } & Record<string, any>;

/** These cannot fail. */
const HARMLESS = /^(?:Literal|FunctionExpression|ArrowFunctionExpression|FunctionDeclaration|ClassDeclaration|EmptyStatement|ReturnStatement)$/;

/**
 * Lets the modules of a compiled program go on where they would give up. Many projects look for their environment as soon
 * as they are loaded, and stop if it is not there. Most schemas do not care, so each statement of a module fails alone, and
 * a stand-in takes the place of what it should have defined. Modules without a label are left as they are.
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
  for (const { id, init } of variables) {
    const helper = HELPERS.get(id.name);
    if (helper) replace(init, helper(code.slice(init.start, init.end)));
    // The functions that load a module, which come last. One that has nothing to wait for can do that at once.
    if (init === variables.at(-1)!.init) for (const { value } of init.properties as Node[]) {
      const { callee, arguments: [then] } = value.body;
      if (callee.object.callee?.object?.name === 'Promise') replace(value.body, '(' + code.slice(then.body.start, then.body.end) + ')');
    }
    // var init_schemas = __esm({ "src/schemas.ts"() { ... } });
    if (init?.type !== 'CallExpression' || !/^__(?:esm|commonJS)\d*$/.test(init.callee.name)) continue;
    const module: Node | undefined = init.arguments[0]?.properties?.[0];
    const label = module?.key.type === 'Literal' ? labelOf(module.key.value) : undefined;
    if (label === undefined) continue;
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
  if (HARMLESS.test(statement.type) || statement.directive) return undefined;
  const source = ({ start, end }: Node) => code.slice(start, end);
  const attempt = (text: string, names: string[] = []) => 'try { globalThis.__step(); ' + text + ' } catch (__error) { ' + names.map((name) => name + ' = ').join('') + 'globalThis.__lost(' + file + ', __error); }';

  if (statement.type === 'ExpressionStatement') {
    const { expression } = statement;
    const parts: Node[] = expression.type === 'SequenceExpression' ? expression.expressions : [expression];
    return parts.map((part) => {
      const defines = part.type === 'AssignmentExpression' && part.operator === '=' ? targets(part.left) : [];
      return defines.length && isPlain(part.left, part.right) ? source(part) + ';' : attempt('(' + source(part) + ');', defines);
    }).join('\n');
  }
  // The modules that esbuild leaves as they are, because they use require().
  if (statement.type === 'VariableDeclaration') {
    return (statement.declarations as Node[]).map(({ id, init }) => {
      const names = targets(id);
      const kind = statement.kind === 'var' ? 'var ' : 'let ';
      if (!init || isPlain(id, init)) return kind + source(id) + (init ? ' = ' + source(init) : '') + ';';
      return (names.length ? kind + names.join(', ') + '; ' : '') + attempt('(' + source(id) + ' = (' + source(init) + '));', names);
    }).join('\n');
  }
  return attempt(source(statement));
}

/** Whether a variable gets a value that cannot fail. To take names out of one, as in const { a: { b } } = '', can. */
function isPlain(target: Node, value: Node): boolean {
  return target.type === 'Identifier' && HARMLESS.test(value.type);
}

/** The variables that an assignment sets. */
function targets(pattern: Node | null): string[] {
  switch (pattern?.type) {
    case 'Identifier':
      return [pattern.name];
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
