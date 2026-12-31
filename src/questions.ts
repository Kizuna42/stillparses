/**
 * A package that is not loaded can still decide something while a module loads, as in "limits.wide ? 100 : 50". Its
 * stand-in does not notice that it is a condition, or that it is compared with something. So this finds the places where
 * code asks something of a value, and puts a call around each. The code goes on as it would without that. But the part of a
 * statement that has such a place in it, for example a field of an object, gets a call as well, and if a stand-in was asked
 * in there, then another stand-in takes the place of what came of it. See decisions.ts for these calls.
 */

export type Node = { type: string; start: number; end: number } & Record<string, any>;

/** What a module knows by which name. */
export interface Names {
  /** Packages, and what comes from one. */
  packages: Pick<ReadonlySet<string>, 'has'>;
  /** The same for what is a part of Node.js, which is always there. */
  natives: Pick<ReadonlySet<string>, 'has'>;
  /** Variables of the project, which another value can be given to. */
  variables: Pick<ReadonlySet<string>, 'has'>;
  /** Functions whose answer is a condition somewhere. */
  judges: Pick<ReadonlySet<string>, 'has'>;
  /** Variables that may be asked for before their module has run, and the name of the function that runs it. See forgiving.ts. */
  early: Pick<ReadonlyMap<string, string>, 'get'>;
  /** The same function for the module itself. */
  own: string;
}

interface Edit {
  at: number;
  text: string;
}

export interface Questions {
  /** The code of the whole or of a part of it, with the calls. */
  source(node: Node): string;
  /** Variables that a statement may give another value to, or change the value of, and that no part of it speaks for. */
  assigned: string[];
  changed: string[];
}

const FUNCTION = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;

/** What comes of these is no stand-in, whatever is in them. */
const CERTAIN = /^(?:Literal|FunctionExpression|ArrowFunctionExpression|ClassExpression|ObjectExpression|ArrayExpression|UnaryExpression|UpdateExpression|ThisExpression|MetaProperty|PrivateIdentifier|Super)$/;

/** Functions of the language that make something else out of a value, or go through it. A stand-in does not show in that. */
const CONVERT = /^(?:Array|Boolean|Number|BigInt|parseInt|parseFloat|isNaN|isFinite|Date|RegExp|Set|Map|WeakSet|WeakMap|Math\.\w+|Number\.\w+|Date\.\w+|BigInt\.\w+|Array\.(?:isArray|from)|Object\.(?:is|hasOwn|fromEntries))$/;

/** The ones among them that something is looked up in later. */
const KEYED = /^(?:(?:Weak)?(?:Set|Map)|Object\.fromEntries)$/;

/** Methods that look for what they are given. */
const SEARCH = /^(?:has|get|includes|indexOf|lastIndexOf|startsWith|endsWith|test|exec|match|matchAll|search|replace|replaceAll|split)$/;

/** The ones among them that look for it in a list or in a set. */
const INSIDE = /^(?:has|get|includes|indexOf|lastIndexOf)$/;

/** Methods that take what another one looks for later. */
const KEEP = /^(?:set|add)$/;

/** Methods that take apart what they are given. */
const JOIN = /^(?:concat|union|intersection|difference|symmetricDifference|is(?:Subset|Superset|Disjoint)\w+)$/;

/** Methods that are given numbers. */
const COUNT = /^(?:at|charAt|charCodeAt|codePointAt|slice|splice|substring|substr|repeat|padStart|padEnd|toFixed|toPrecision)$/;

/** Methods that write a text in another way. Like the others above, they can leave nothing in it that shows a stand-in. */
const CASE = /^to(?:Locale)?(?:Upper|Lower)Case$/;

/** Methods that are given a function to ask about each item. */
const FILTERS = 'filter|some|every|find(?:Last)?(?:Index)?';
const FILTER = new RegExp(`^(?:${FILTERS})$`);

/** What one of these is given by name, as in roles.filter(isKnown). */
const NAMED = new RegExp(`\\.(?:${FILTERS})\\(([\\w$]+)[,)]`, 'g');
export const judgesIn = (code: string): string[] => Array.from(code.matchAll(NAMED), ([, name]) => name!);

/** Methods of a schema that are given names of fields. */
const MASK = /^(?:pick|omit|partial|required|deepPartial)$/;

/** Methods that leave what they are called on as it is. */
const READ = /^(?:(?:safe)?parse(?:Async)?|safeParseAsync|map|flatMap|filter|forEach|find|findIndex|findLast|some|every|reduce|includes|indexOf|has|get|at|keys|values|entries|slice|concat|join|bind|call|apply)$/i;

/** Methods of a schema that take an object with fields as it is written. */
const FIELDS = /^(?:object|strictObject|looseObject|interface|extend|safeExtend|merge)$/;

/** Those that cannot do with a stand-in instead of an object. */
const WHOLE = /^(?:extend|safeExtend|merge|pick|omit|partial|required|deepPartial)$/;

/** Those for which a list may be longer than it looks. */
const CHOICES = /^(?:enum|nativeEnum|literal|union|discriminatedUnion)$/;

/** Variables with this name are Zod, also if another module passes it on. The number is from esbuild. */
const ZOD = /^z(?:od)?\d*$/i;

/** Finds the questions in a statement, in a function or in an expression. In a function, a value is not divided into parts. */
export function questions(root: Node, code: string, { packages, natives, variables, judges: known, early, own: itself }: Names): Questions {
  const all: { node: Node; parent: number }[] = [];
  /** Which function to call with a value: __look() if a stand-in would not show in what comes of it, and otherwise __own(). */
  const asked = new Map<Node, string>();
  const parts = new Set<Node>();
  /** Conditions within a condition, places that get a value, and lists and patterns of which Zod knows what to do. */
  const passed = new Set<Node>();
  /** What is spread into a list that Zod gets. */
  const spread = new Set<Node>();
  /** What stands behind "new". A call around a part of it would take its place. */
  const fixed = new Set<Node>();
  /** What comes of a statement. Nobody takes that, so in a || b it cannot show who decided whether b runs. */
  const dropped = new Set([root]);
  /** Functions whose answer is a condition. */
  const judges = new Set<Node>();
  const [assigned, changed] = [new Set<string>(), new Set<string>()];
  const roots = new Map<Node, Node>();

  /** What a chain such as a.b().c begins with. */
  const rootOf = (node: Node): Node => {
    const path: Node[] = [];
    let here = node;
    for (let next: Node | undefined = here; next && !roots.has(here); next = innerOf(here)) path.push((here = next));
    const found = roots.get(here) ?? here;
    for (const one of path) roots.set(one, found);
    return found;
  };
  const isForeign = (node: Node) => {
    const { type, name } = rootOf(node);
    return type === 'Identifier' && (packages.has(name) || ZOD.test(name));
  };
  /** What the language and Node.js have, other than the console. That stays as it is. */
  const isNative = (node: Node): boolean => {
    const { type, name, callee } = rootOf(node);
    if (type === 'NewExpression') return isNative(callee);
    return type === 'Identifier' && (natives.has(name) || (name !== 'console' && name in globalThis && !variables.has(name) && !packages.has(name)));
  };
  /** What is in front of a dot. In a?.b.c, that has to stay together. */
  const canAsk = (owner: Node) => {
    for (let here: Node | undefined = owner; here && here.type !== 'ChainExpression'; here = innerOf(here)) if (here.optional) return false;
    return true;
  };
  const ask = (node: Node, by = '__look') => {
    const { type, operator, expressions, name, object } = node;
    // What is in a list only matters if something looks for it.
    if (by === '__lookIn' && node.elements?.some((one: Node | null) => one && one.type !== 'Literal')) return void asked.set(node, by);
    if (fixed.has(node) || CERTAIN.test(type) || (type === 'BinaryExpression' && operator !== '+') || (type === 'TemplateLiteral' && !expressions.length) || name === 'undefined' || (isLength(node) && canAsk(object))) return;
    // A sum and a text are what they are, and only one of these can take care of a value.
    if (by === OWN && (/^(?:BinaryExpression|TemplateLiteral)$/.test(type) || asked.has(node))) return;
    asked.set(node, by);
  };
  const askOwner = (owner: Node, by?: string) => void (canAsk(owner) && ask(owner, by));
  /** The same for what can be an object with options. */
  const askEach = (node: Node) => {
    if (node.type !== 'ObjectExpression') return ask(node);
    for (const { type, computed, shorthand, key, value } of node.properties as Node[]) {
      if (type === 'SpreadElement') continue;
      if (computed) ask(key);
      ask(value, shorthand ? key.name + ':__look' : '__look');
    }
  };
  const condition = (test: Node) => {
    const waiting = [test];
    for (const one of waiting) {
      if (one.type === 'LogicalExpression') {
        passed.add(one);
        waiting.push(one.left, one.right);
      } else if (one.type === 'ConditionalExpression') waiting.push(one.consequent, one.alternate);
      else ask(one);
    }
  };
  const askJudge = (one: Node) => void (!FUNCTION.test(one.type) ? ask(one) : one.expression ? condition(one.body) : judges.add(one));
  const define = (target: Node | null, value: Node | null) => void (value && FUNCTION.test(value.type) && known.has(target?.name) && askJudge(value));
  // Nothing is asked in a function before somebody calls it. What a class is called comes from the variable, unless there is a call in between.
  const divide = (node: Node) => void (!FUNCTION.test(node.type) && node.type !== 'ClassExpression' && parts.add(node));
  const changes = (node: Node) => {
    const { type, name } = rootOf(node);
    if (type === 'Identifier' && variables.has(name)) changed.add(name);
  };
  const writes = (target: Node) => {
    for (const name of targets(target)) if (variables.has(name)) assigned.add(name);
    if (target.type !== 'MemberExpression') return;
    passed.add(target);
    changes(target);
  };

  const call = (node: Node, owner: Node | undefined) => {
    const callee: Node = node.callee.type === 'SequenceExpression' ? node.callee.expressions.at(-1) : node.callee;
    const name: string | undefined = callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : undefined;
    const [isOut, given] = [isForeign(callee), (node.arguments as Node[]).filter(({ type }) => type !== 'SpreadElement')];
    const full = callee.type === 'Identifier' ? callee.name : callee.object?.name + '.' + name;
    if (node.optional && callee.type === 'Identifier') ask(callee, OWN);
    if (callee.type === 'MemberExpression' && !READ.test(name ?? '')) changes(callee.object);
    // What is written to the console stays as it is.
    if (callee.object?.name !== 'console') for (const one of given) if (one.type === 'Identifier') changes(one);
    if (KEYED.test(full)) return given.slice(0, 1).forEach((one) => asked.set(one, '__ownKeys'));
    if (CONVERT.test(full)) return passed.has(node) ? undefined : given.forEach(askEach);
    if (isNative(callee)) given.forEach((one) => ask(one, OWN));
    if (name !== undefined && MASK.test(name)) given.forEach(askEach);
    if (name === 'forEach') {
      askOwner(callee.object);
      if (given[0]?.expression) dropped.add(given[0].body);
    }
    if (!isOut && name !== undefined) {
      if (SEARCH.test(name)) given.slice(0, 1).forEach((one) => ask(one));
      if (FILTER.test(name)) given.slice(0, 1).forEach(askJudge);
      if (KEEP.test(name)) given.slice(0, 1).forEach((one) => ask(one, OWN));
      if (JOIN.test(name)) given.forEach((one) => ask(one, OWN));
      if (COUNT.test(name)) given.forEach((one) => ask(one));
      // Not each one in a chain of routes, as in app.get(...).get(...)
      const isChain = callee.object.callee?.property?.name === name;
      if (!isChain && (SEARCH.test(name) || COUNT.test(name) || CASE.test(name))) askOwner(callee.object, INSIDE.test(name) ? '__lookIn' : '__look');
    }
    for (const one of given) {
      // The rule that uses a pattern shows what is in it.
      if (name === 'regex' && one.type === 'NewExpression') passed.add(one);
      if (one.type === 'ObjectExpression' && FIELDS.test(name ?? '')) passed.add(one);
      if (one.type === 'ArrayExpression' && isOut && CHOICES.test(name ?? '')) passed.add(one);
      if (isOut && !owner && !WHOLE.test(name ?? '')) divide(one);
    }
  };

  /** Takes a node and the function that it is in. */
  const visit = (node: Node, owner: Node | undefined) => {
    /** For n++ and the like, which need the value that there was in a variable or in a field. After the statement it becomes a guess again. */
    const askSelf = ({ type, name, object, property, computed }: Node, by: string) => {
      if (type === 'Identifier' && variables.has(name)) asked.set(node, '__ready(' + name + '=' + by + '(' + name + '))');
      if (type !== 'MemberExpression' || object.type === 'Super') return;
      if (property.type === 'PrivateIdentifier') {
        askOwner(object, OWN);
        const place = (object.type === 'ThisExpression' ? 'this' : object.type === 'Identifier' ? '__own(' + object.name + ')' : '') + '.#' + property.name;
        if (place[0] !== '.') asked.set(node, '__ready(' + place + '===' + by + '(' + place + ')||(' + place + '=' + by + '(' + place + ')))');
      } else if (!computed || /^(?:Identifier|Literal)$/.test(property.type)) {
        asked.set(object, '__field(' + (computed ? code.slice(property.start, property.end) : JSON.stringify(property.name)) + ',' + by + ')');
      }
    };

    switch (node.type) {
      case 'FunctionDeclaration':
        return define(node.id, node);
      case 'IfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'ForStatement':
      case 'ConditionalExpression':
        if (node.test) condition(node.test);
        return;
      case 'ExpressionStatement':
        return void dropped.add(node.expression);
      case 'LogicalExpression':
        if (passed.has(node)) return;
        if (dropped.has(node)) dropped.add(node.right);
        if (node.operator === '&&' || dropped.has(node)) return condition(node.left);
        // What comes of the others is one of the values itself. In a || b || c, there is no need for a call around a || b.
        for (let left: Node = node.left; ; left = left.right) if (left.type !== 'LogicalExpression') return ask(left, OWN);
      case 'UnaryExpression':
        if (node.operator === '!') condition(node.argument);
        else if (node.operator === 'delete') writes(node.argument.expression ?? node.argument);
        else if (node.operator !== 'void' && !(node.operator === 'typeof' && node.argument.type === 'Identifier')) ask(node.argument);
        return;
      case 'BinaryExpression':
        return [node.left, node.right].forEach((one) => ask(one, node.operator === '+' ? OWN : undefined));
      case 'TemplateLiteral':
        return passed.has(node) ? undefined : node.expressions.forEach((one: Node) => ask(one, OWN));
      case 'TaggedTemplateExpression':
        return void passed.add(node.quasi);
      case 'SwitchStatement':
        return ask(node.discriminant);
      case 'SwitchCase':
        return void (node.test && ask(node.test));
      case 'ForInStatement':
      case 'ForOfStatement':
        if (node.left.type !== 'VariableDeclaration') writes(node.left);
        return ask(node.right, node.type === 'ForInStatement' ? OWN : undefined);
      case 'UpdateExpression':
        askSelf(node.argument, '__look');
        return writes(node.argument);
      case 'AssignmentExpression': {
        define(node.left, node.right);
        writes(node.left);
        if (isPattern(node.left)) return ask(node.right, OWN);
        if (node.operator === '=') return void ((!owner || variables.has(rootOf(node.left).name)) && divide(node.right));
        const by = /^(?:\+|&&|\|\||\?\?)=$/.test(node.operator) ? OWN : '__look';
        askSelf(node.left, by);
        return /^(?:&&|\|\||\?\?)=$/.test(node.operator) ? undefined : ask(node.right, by);
      }
      case 'VariableDeclarator':
        define(node.id, node.init);
        writes(node.id);
        if (!node.init) return;
        if (isPattern(node.id)) return ask(node.init, OWN);
        return void (!owner && divide(node.init));
      case 'ArrayExpression':
        for (const one of node.elements as (Node | null)[]) {
          if (one?.type !== 'SpreadElement') one && !owner && divide(one);
          else if (!passed.has(node)) ask(one.argument);
          else {
            spread.add(one.argument);
            if (!owner) divide(one.argument);
          }
        }
        return;
      case 'ObjectExpression':
        for (const one of node.properties as Node[]) {
          if (one.type === 'SpreadElement') passed.has(node) && !owner ? divide(one.argument) : ask(one.argument);
          else if (one.kind === 'init' && !one.method && !owner) divide(one.value);
          // Zod can do with a field whose name is not known, but nobody finds anything else by such a name.
          if (one.computed) !passed.has(node) ? ask(one.key, OWN) : owner || divide(one.key);
        }
        return;
      case 'MemberExpression':
        if (node.computed) ask(node.property, passed.has(node) ? OWN : undefined);
        if (node.optional) ask(node.object, OWN);
        // Nothing but the object itself has a private field.
        if (node.property.type === 'PrivateIdentifier') askOwner(node.object, OWN);
        return isLength(node) ? askOwner(node.object, passed.has(node) ? undefined : '__count') : undefined;
      case 'ClassDeclaration':
      case 'ClassExpression':
        if (node === root && node.id) assigned.add(node.id.name);
        return void (node.superClass && ask(node.superClass, OWN));
      case 'NewExpression':
      case 'CallExpression':
        if (node.type === 'NewExpression') for (let here: Node | undefined = node.callee; here; here = innerOf(here)) fixed.add(here);
        for (const one of node.arguments as Node[]) if (one.type === 'SpreadElement') ask(one.argument);
        return call(node, owner);
      case 'ReturnStatement':
        return void (node.argument && owner && judges.has(owner) && condition(node.argument));
    }
  };

  const waiting: { node: Node; parent: number; owner: Node | undefined }[] = [{ node: root, parent: -1, owner: undefined }];
  while (waiting.length) {
    const one = waiting.pop()!;
    const parent = all.push(one) - 1;
    visit(one.node, one.owner);
    const owner = FUNCTION.test(one.node.type) ? one.node : one.owner;
    const add = (node: Node | null) => void (typeof node?.type === 'string' && waiting.push({ node, parent, owner }));
    for (const key in one.node) {
      const value = one.node[key];
      if (typeof value === 'object') Array.isArray(value) ? value.forEach(add) : add(value);
    }
  }

  // From the inside out: where there is a question that no smaller part has around it.
  const isOpen = new Array<boolean>(all.length).fill(false);
  const isPart = (index: number) => isOpen[index]! && parts.has(all[index]!.node);
  /** For a variable that may have no value yet, the module that gives it one. */
  const moduleOf = (index: number) => {
    const { node, parent } = all[index]!;
    const module = node.type === 'Identifier' ? early.get(node.name) : undefined;
    return module && parent >= 0 && isRead(node, all[parent]!.node, all[all[parent]!.parent]?.node) ? module : undefined;
  };
  const isShort = (index: number) => {
    const { node, parent } = all[index]!;
    return all[parent]!.node.shorthand && !asked.get(node)?.startsWith(node.name + ':');
  };
  const ends: Edit[] = [];
  for (let index = all.length; index--; ) {
    const { node: { type, end, callee, tag, operator, argument }, node, parent } = all[index]!;
    const isType = operator === 'typeof' && argument.type === 'Identifier';
    if (isType || asked.has(node) || ((callee ?? tag) && !isForeign(callee ?? tag))) isOpen[index] = true;
    const module = moduleOf(index);
    if (module) ends.push({ at: end, text: '??' + (module === itself ? '(' + module + '.early(),' + node.name + ')' : module + '.early(()=>' + node.name + ')') + ')' });
    // A variable that does not exist has a type, but it cannot be read.
    if (isType) ends.push({ at: end, text: ',()=>' + argument.name + ')' });
    if (asked.has(node) || isPart(index)) ends.push({ at: end, text: '))' });
    if (spread.has(node)) ends.push({ at: end, text: '))' });
    if (parent >= 0 && isOpen[index] && !isPart(index) && !FUNCTION.test(type)) isOpen[parent] = true;
  }
  const starts = all.flatMap(({ node }, index): Edit[] => {
    const text = (spread.has(node) ? '__items((' : '') + (asked.has(node) ? asked.get(node) + '((' : isPart(index) ? '__part(__open(),(' : '') + (node.operator === 'typeof' && node.argument.type === 'Identifier' ? '__typeOf(' : '') + (moduleOf(index) ? (isShort(index) ? node.name + ':' : '') + '(' : '');
    return text ? [{ at: node.start, text: (/[\w$]/.test(code[node.start - 1] ?? '') ? ' ' : '') + text }] : [];
  });
  // Where one ends and another one begins, the first one comes first. This keeps the order of those at the same place.
  const edits = [...ends, ...starts].sort((a, b) => a.at - b.at);
  const isEnd = new Set(ends);

  const source = ({ start, end }: Node) => {
    let [text, done] = ['', start];
    for (const edit of edits) {
      if (edit.at < start || edit.at > end || edit.at === (isEnd.has(edit) ? start : end)) continue;
      text += code.slice(done, edit.at) + edit.text;
      done = edit.at;
    }
    return text + code.slice(done, end);
  };
  return isOpen[0] ? { source, assigned: [...assigned], changed: [...changed].filter((name) => !assigned.has(name)) } : { source, assigned: [], changed: [] };
}

const OWN = '__own';

const isLength = ({ type, computed, property }: Node): boolean => type === 'MemberExpression' && !computed && /^(?:length|size)$/.test(property.name);

/** Whether a name stands for the value of a variable, and not for a field or a label, or for a variable that gets a value. */
function isRead(node: Node, parent: Node, around: Node | undefined): boolean {
  switch (parent.type) {
    case 'MemberExpression':
      return parent.object === node || parent.computed;
    case 'Property':
      return (parent.value === node && around?.type !== 'ObjectPattern') || (parent.key === node && parent.computed);
    case 'PropertyDefinition':
    case 'MethodDefinition':
      return parent.value === node || parent.computed;
    case 'AssignmentExpression':
    case 'AssignmentPattern':
    case 'ForInStatement':
    case 'ForOfStatement':
      return parent.left !== node;
  }
  return !/^(?:UpdateExpression|ArrayPattern|RestElement|MetaProperty|LabeledStatement|BreakStatement|ContinueStatement)$/.test(parent.type);
}

/** What takes a value apart. All that it finds there depends on whatever has decided about the value. */
const isPattern = ({ type }: Node): boolean => type === 'ObjectPattern' || type === 'ArrayPattern';

/** What comes right before the last step of a chain. */
function innerOf(node: Node): Node | undefined {
  switch (node.type) {
    case 'MemberExpression':
      return node.object;
    case 'CallExpression':
      return node.callee;
    case 'ChainExpression':
      return node.expression;
    // This is how esbuild calls a function of a package: (0, import_kit.one)()
    case 'SequenceExpression':
      return node.expressions.at(-1);
  }
  return undefined;
}

/** The variables that an assignment sets. */
export function targets(pattern: Node | null): string[] {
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