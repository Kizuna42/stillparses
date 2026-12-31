/**
 * A package that is not loaded can still decide something while a module loads, as in "limits.wide ? 100 : 50". Its
 * stand-in does not notice that it is a condition, or that it is compared with something. So this finds the places where
 * code asks something of a value, and puts a call around each. The code goes on as it would without that. But the part of a
 * statement that has such a place in it, for example a field of an object, gets a call as well, and if a stand-in was asked
 * in there, then another stand-in takes the place of what came of it. See decisions.ts for these calls.
 *
 * Whether a function is called can be up to a stand-in as well. So a statement also has to speak for the variables that
 * the functions in it give another value to, see effectsOf().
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
  /** For a variable that may be asked for before its module has run, the code that lets the module go on and reads it again. See forgiving.ts. */
  early: Pick<ReadonlyMap<string, string>, 'get'>;
  /** What the functions behind a name do to variables. */
  effects: Pick<ReadonlyMap<string, Effect>, 'get'>;
}

/** Variables that get another value, and those whose value changes. */
export interface Effect {
  assigned: Set<string>;
  changed: Set<string>;
}

interface Edit {
  at: number;
  text: string;
  /** Where the code goes on, if the text takes the place of some of it. */
  to?: number;
}

export interface Questions {
  /** The code of the whole or of a part of it, with the calls. */
  source(node: Node): string;
  /** Variables that a statement may give another value to, or change the value of, and that no part of it speaks for. */
  assigned: string[];
  changed: string[];
  /** The same for the functions that it may call, and for what is written to within a part of it. */
  later: Map<string, Later>;
}

export interface Later {
  isAssigned: boolean;
  /** The numbers of the parts that this depends on. */
  places: Set<number>;
}

const FUNCTION = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;

/** What comes of these is no stand-in, whatever is in them. */
const CERTAIN = /^(?:Literal|FunctionExpression|ArrowFunctionExpression|ClassExpression|ObjectExpression|ArrayExpression|UnaryExpression|UpdateExpression|ThisExpression|MetaProperty|PrivateIdentifier|Super)$/;

/** Functions of the language that make something else out of a value, or go through it. A stand-in does not show in that. */
const CONVERT = /^(?:Array|Boolean|Number|BigInt|parseInt|parseFloat|isNaN|isFinite|Date|RegExp|Set|Map|WeakSet|WeakMap|Math\.\w+|Number\.\w+|Date\.\w+|BigInt\.\w+|Array\.(?:isArray|from)|Object\.(?:is|hasOwn|fromEntries))$/;

/** The ones among them that something is looked up in later. */
const KEYED = /^(?:Weak)?(?:Set|Map)$/;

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

/** Methods that change what they are called on, and functions that change the first thing that they are given. */
const CHANGE = /^(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear|append)$/;
const CHANGE_FIRST = /^(?:Object\.(?:assign|definePropert(?:y|ies))|Reflect\.(?:set|defineProperty|deleteProperty))$/;

/** Functions of the language that are given an object and then the name of a field. */
const FIELD = /^(?:Object\.(?:defineProperty|getOwnPropertyDescriptor)|Reflect\.(?:get|set|has|defineProperty|deleteProperty|getOwnPropertyDescriptor))$/;

/** Methods of a schema that take an object with fields as it is written. */
const FIELDS = /^(?:object|strictObject|looseObject|interface|extend|safeExtend|merge)$/;

/** Those that cannot do with a stand-in instead of an object. */
const WHOLE = /^(?:extend|safeExtend|merge|pick|omit|partial|required|deepPartial)$/;

/** Those for which a list may be longer than it looks. */
const CHOICES = /^(?:enum|nativeEnum|literal|union|discriminatedUnion)$/;

/** Variables with this name are Zod, also if another module passes it on. The number is from esbuild. */
const ZOD = /^z(?:od)?\d*$/i;

/** Finds the questions in a statement, in a function or in an expression. In a function, a value is not divided into parts. */
export function questions(root: Node, code: string, { packages, natives, variables, judges: known, effects, early }: Names): Questions {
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
  /** Functions that a node may call, by name, and objects that have such functions. */
  const called = new Map<Node, string[]>();
  /** What a node itself does to variables, as far as that is certain. A function may only read what it is handed. */
  const written = new Map<Node, Effect>();
  /** What can run code of the project that has no call around it: a getter, a generator, or a block that goes on after an error. */
  const running = new Set<Node>();
  /** The bodies of getters. Zod can ask for a field long after the statement, so each one keeps track of what has decided about it. */
  const getters = new Set<Node>();
  const rootOf = rootFinder();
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
  /** The same for the node that is being looked at. */
  let own: Effect = { assigned: new Set(), changed: new Set() };
  const changes = (node: Node) => {
    const { type, name } = rootOf(node);
    if (type === 'Identifier' && variables.has(name)) changed.add(name);
  };

  const call = (node: Node, owner: Node | undefined) => {
    const callee: Node = node.callee.type === 'SequenceExpression' ? node.callee.expressions.at(-1) : node.callee;
    const name: string | undefined = callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : undefined;
    const [isOut, given] = [isForeign(callee), (node.arguments as Node[]).filter(({ type }) => type !== 'SpreadElement')];
    const full = callee.type === 'Identifier' ? callee.name : callee.object?.name + '.' + name;
    called.set(node, calledBy(node, rootOf));
    // What a function of the project is given shows what a stand-in has decided, so that does not count for all that it does.
    if (!owner && !isOut && callee.type === 'Identifier' && !isNative(callee)) given.forEach(divide);
    if (node.optional && callee.type === 'Identifier') ask(callee, OWN);
    if (callee.type === 'MemberExpression' && !READ.test(name ?? '')) changes(callee.object);
    // What is written to the console stays as it is.
    if (callee.object?.name !== 'console') for (const one of given) if (one.type === 'Identifier') changes(one);
    // A promise may have asked for something since its own statement was done.
    if (/^Promise\.(?:all|allSettled|any|race)$/.test(full)) given.slice(0, 1).forEach((one) => asked.set(one, '__waitEach'));
    if (!isOut && /^(?:then|catch|finally)$/.test(name ?? '')) askOwner(callee.object, '__waitOwner');
    if (full === 'Object.fromEntries') return given.slice(0, 1).forEach((one) => asked.set(one, '__lookKeys'));
    if (KEYED.test(full)) return given.slice(0, 1).forEach((one) => asked.set(one, '__ownKeys'));
    if (CONVERT.test(full)) return passed.has(node) ? undefined : given.forEach(askEach);
    if (isAssign(node) && isNative(callee) && !passed.has(node)) asked.set(callee, '__assign');
    else if (isNative(callee)) {
      given.forEach((one) => ask(one, OWN));
      const field: Node | undefined = FIELD.test(full) && node.arguments[0]?.type !== 'SpreadElement' ? node.arguments[1] : undefined;
      if (field && field.type !== 'SpreadElement') ask(field, CHANGE_FIRST.test(full) ? '__lookName' : undefined);
    }
    if (name !== undefined && MASK.test(name)) given.forEach(askEach);
    // How often something is called can be all that comes of it.
    if (name === 'reduce' || name === 'reduceRight') askOwner(callee.object, '__count');
    if (name === 'forEach') {
      askOwner(callee.object, '__count');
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
      if ((one.type === 'ObjectExpression' || isAssign(one)) && FIELDS.test(name ?? '')) passed.add(one);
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

    const target = write(node, own, variables, rootOf);
    alter(node, own, variables, rootOf);
    if (target?.type === 'MemberExpression') passed.add(target);
    switch (node.type) {
      case 'FunctionDeclaration':
        return define(node.id, node);
      case 'TryStatement':
        return void (node.handler && node.block.body.length && goesOn(node.handler) && !isShown(node, isForeign) && running.add(node));
      case 'Property':
      case 'PropertyDefinition':
      case 'MethodDefinition':
        // The key of a method, or of what an object of the class has, is mostly a symbol that the package itself looks for. If
        // that counted, everything made of such a class would be up to the package.
        if (node.static && node.computed && node.kind !== 'method') ask(node.key, '__lookName');
        return void (node.kind === 'get' && getters.add(node.value.body));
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
        else if (node.operator !== 'void' && node.operator !== 'delete' && !(node.operator === 'typeof' && node.argument.type === 'Identifier')) ask(node.argument);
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
        return ask(node.right, node.type === 'ForInStatement' ? OWN : '__count');
      case 'UpdateExpression':
        return askSelf(node.argument, '__look');
      case 'AssignmentExpression': {
        define(node.left, node.right);
        if (isPattern(node.left)) return ask(node.right, OWN);
        if (node.operator === '=') return void ((!owner || variables.has(rootOf(node.left).name)) && divide(node.right));
        const by = /^(?:\+|&&|\|\||\?\?)=$/.test(node.operator) ? OWN : '__look';
        askSelf(node.left, by);
        return /^(?:&&|\|\||\?\?)=$/.test(node.operator) ? undefined : ask(node.right, by);
      }
      case 'VariableDeclarator':
        define(node.id, node.init);
        if (!node.init) return;
        if (isPattern(node.id)) return ask(node.init, OWN);
        return void (!owner && divide(node.init));
      case 'ArrayExpression':
        for (const one of node.elements as (Node | null)[]) {
          if (one?.type !== 'SpreadElement') one && !owner && divide(one);
          else if (!passed.has(node)) ask(one.argument);
          else {
            spread.add(one.argument);
            running.add(one.argument);
            if (!owner) divide(one.argument);
          }
        }
        return;
      case 'ObjectExpression':
        for (const one of node.properties as Node[]) {
          if (one.type === 'SpreadElement') passed.has(node) && !owner ? divide(one.argument) : ask(one.argument, '__lookSpread');
          else if (one.kind === 'init' && !one.method && !owner) divide(one.value);
          // Zod can do with a field whose name is not known, but nobody finds anything else by such a name.
          if (one.computed) !passed.has(node) ? ask(one.key, '__lookName') : owner || divide(one.key);
        }
        return;
      case 'ObjectPattern':
        for (const one of node.properties as Node[]) if (one.computed) ask(one.key);
        return;
      case 'MemberExpression':
        if (node.computed) ask(node.property, passed.has(node) ? '__lookName' : undefined);
        if (node.optional) ask(node.object, OWN);
        // Nothing but the object itself has a private field.
        if (node.property.type === 'PrivateIdentifier') askOwner(node.object, OWN);
        if (!owner && !isForeign(node) && !isNative(node)) running.add(node);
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
    if (own.assigned.size || own.changed.size) {
      written.set(one.node, own);
      for (const name of own.assigned) assigned.add(name);
      for (const name of own.changed) changed.add(name);
      own = { assigned: new Set(), changed: new Set() };
    }
    const owner = FUNCTION.test(one.node.type) ? one.node : one.owner;
    const add = (node: Node | null) => void (typeof node?.type === 'string' && waiting.push({ node, parent, owner }));
    for (const key in one.node) {
      const value = one.node[key];
      if (typeof value === 'object') Array.isArray(value) ? value.forEach(add) : add(value);
    }
  }

  // From the inside out: where there is a question that no smaller part has around it.
  const isOpen = new Array<boolean>(all.length).fill(false);
  const isPart = (index: number) => isOpen[index]! && parts.has(all[index]!.node) && !asked.has(all[index]!.node);
  const isTypeOf = ({ operator, argument }: Node) => operator === 'typeof' && argument.type === 'Identifier';
  for (let index = all.length; index--; ) {
    const { node: { type, callee, tag }, node, parent } = all[index]!;
    if (isTypeOf(node) || type === 'AwaitExpression' || asked.has(node) || running.has(node) || ((callee ?? tag) && !isForeign(callee ?? tag))) isOpen[index] = true;
    if (parent >= 0 && isOpen[index] && !isPart(index) && !FUNCTION.test(type)) isOpen[parent] = true;
  }
  /** For a variable that may have no value yet, how to get it. */
  const againOf = (index: number) => {
    const { node, parent } = all[index]!;
    const again = node.type === 'Identifier' ? early.get(node.name) : undefined;
    return again && parent >= 0 && isRead(node, all[parent]!.node, all[all[parent]!.parent]?.node) ? again : undefined;
  };
  const isShort = (index: number) => {
    const { node, parent } = all[index]!;
    return all[parent]!.node.shorthand && !asked.get(node)?.startsWith(node.name + ':');
  };
  // From the outside in: which part has to speak for what a node does to variables. The statement itself is number 0.
  const later = new Map<string, Later>();
  const places = new Array<number>(all.length).fill(0);
  const numbered = new Set<number>();
  const speak = (names: Iterable<string>, isAssigned: boolean, place: number) => {
    for (const name of names) {
      const one = later.get(name) ?? { isAssigned, places: new Set() };
      later.set(name, one);
      one.isAssigned ||= isAssigned;
      one.places.add(place);
      numbered.add(place);
    }
  };
  all.forEach(({ node, parent }, index) => {
    const place = (places[index] = isPart(index) ? index : (places[parent] ?? 0));
    if (!place && !isOpen[0]) return;
    for (const name of called.get(node) ?? []) {
      const effect = effects.get(name);
      if (effect) speak(effect.assigned, true, place), speak(effect.changed, false, place);
    }
    const effect = place ? written.get(node) : undefined;
    if (effect) speak(effect.assigned, true, place), speak(effect.changed, false, place);
  });

  const ends: Edit[] = [];
  for (let index = all.length; index--; ) {
    const { node: { type, end, argument, block }, node } = all[index]!;
    const again = againOf(index);
    if (again) ends.push({ at: end, text: '??' + again + ')' });
    if (type === 'AwaitExpression') ends.push({ at: end, text: ')),await __awaited())' });
    // A variable that does not exist has a type, but it cannot be read.
    if (isTypeOf(node)) ends.push({ at: end, text: ',()=>' + argument.name + ')' });
    if (spread.has(node)) ends.push({ at: end, text: '))' });
    if (getters.has(node) && isOpen[index]) ends.push({ at: end - 1, text: '})' });
    if (type === 'TryStatement' && running.has(node)) ends.push({ at: block.end - 1, text: '}finally{__dared(__tried)}' });
    if (asked.has(node) || isPart(index)) ends.push({ at: end, text: isPart(index) && numbered.has(index) ? '),' + index + ')' : '))' });
    if (spread.has(node)) ends.push({ at: end, text: '))' });
  }
  const starts = all.flatMap(({ node }, index): Edit[] => {
    if (getters.has(node) && isOpen[index]) return [{ at: node.start + 1, text: 'return __got(()=>{' }];
    if (node.type === 'TryStatement' && running.has(node)) return [{ at: node.block.start + 1, text: 'const __tried=__dare();try{' }];
    const isAwait = node.type === 'AwaitExpression';
    const text = (spread.has(node) ? '__items((' : '') + (asked.has(node) ? asked.get(node) + '((' : isPart(index) ? '__part(__open(),(' : '') + (spread.has(node) ? '__all((' : '') + (node.operator === 'typeof' && node.argument.type === 'Identifier' ? '__typeOf(' : '') + (againOf(index) ? (isShort(index) ? node.name + ':' : '') + '(' : '') + (isAwait ? '__waited(__wait((' : '');
    return text ? [{ at: node.start, text: (/[\w$]/.test(code[node.start - 1] ?? '') ? ' ' : '') + text, to: isAwait ? node.start + 'await'.length : undefined }] : [];
  });
  // Where one ends and another one begins, the first one comes first. This keeps the order of those at the same place.
  const edits = [...ends, ...starts].sort((a, b) => a.at - b.at);
  const isEnd = new Set(ends);

  const source = ({ start, end }: Node) => {
    let [text, done] = ['', start];
    for (const edit of edits) {
      if (edit.at < start || edit.at > end || edit.at === (isEnd.has(edit) ? start : end)) continue;
      text += code.slice(done, edit.at) + edit.text;
      done = edit.to ?? edit.at;
    }
    return text + code.slice(done, end);
  };
  if (!isOpen[0]) return { source, assigned: [], changed: [], later };
  return { source, assigned: [...assigned], changed: [...changed].filter((name) => !assigned.has(name)), later };
}

/** Finds out what the functions behind each name do to variables, also by way of others that they call. */
export function effectsOf(defined: Iterable<[name: string, node: Node]>, variables: Names['variables']): Map<string, Effect> {
  const effects = new Map<string, Effect>();
  const callers = new Map<string, Set<string>>();
  for (const [name, root] of defined) {
    const rootOf = rootFinder();
    // Another name for the same thing, or an object of a class.
    const from = /^(?:Identifier|MemberExpression|NewExpression)$/.test(root.type) ? rootOf(root.type === 'NewExpression' ? root.callee : root) : undefined;
    if (from?.type === 'Identifier') callers.set(from.name, (callers.get(from.name) ?? new Set()).add(name));
    const effect = effects.get(name) ?? { assigned: new Set(), changed: new Set() };
    effects.set(name, effect);
    const waiting = [{ node: root, isInside: false }];
    while (waiting.length) {
      const { node, isInside } = waiting.pop()!;
      if (isInside) {
        write(node, effect, variables, rootOf);
        alter(node, effect, variables, rootOf);
        if (node.type === 'CallExpression' || node.type === 'NewExpression') {
          for (const one of calledBy(node, rootOf)) callers.set(one, (callers.get(one) ?? new Set()).add(name));
        }
      }
      const isNext = isInside || FUNCTION.test(node.type);
      for (const key in node) {
        const value = node[key];
        if (typeof value === 'object') for (const one of Array.isArray(value) ? value : [value]) if (typeof one?.type === 'string') waiting.push({ node: one, isInside: isNext });
      }
    }
  }
  for (const kind of ['assigned', 'changed'] as const) {
    const direct = new Map<string, string[]>();
    for (const [name, effect] of effects) for (const variable of effect[kind]) direct.set(variable, [...(direct.get(variable) ?? []), name]);
    for (const [variable, waiting] of direct) {
      for (const name of waiting) {
        for (const caller of callers.get(name) ?? []) {
          const known = effects.get(caller)![kind];
          if (known.has(variable)) continue;
          known.add(variable);
          waiting.push(caller);
        }
      }
    }
  }
  return effects;
}

/** Whether the code goes on after an error, and not only with another one. */
function goesOn({ body: { body } }: Node): boolean {
  return body.at(-1)?.type !== 'ThrowStatement' || body.slice(0, -1).some(({ type }: Node) => !/^(?:ExpressionStatement|VariableDeclaration)$/.test(type));
}

/**
 * Whether nothing depends on an error in a block, other than what a package gives. That goes for a call that writes to a
 * log, and for one like "try { return t(key); } catch { return key; }", where whoever uses it sees a stand-in.
 */
function isShown({ block, handler }: Node, isForeign: (node: Node) => boolean): boolean {
  const valueOf = (node: Node): Node => (node.type === 'AwaitExpression' ? node.argument : node);
  const last = block.body.at(-1);
  const isGiven = last.type === 'ReturnStatement' && !!last.argument && isForeign(valueOf(last.argument));
  const isCall = (one: Node) => one.type === 'ExpressionStatement' && valueOf(one.expression).type === 'CallExpression' && isForeign(valueOf(one.expression));
  const [first, ...others] = handler.body.body as Node[];
  if (others.length || (first && !(first.type === 'ReturnStatement' && isGiven))) return false;
  return (block.body as Node[]).every((one) => isCall(one) || (one === last && isGiven));
}

/** The names of what a call may run: the function itself, or the object that has it, and functions that it is given. */
function calledBy({ callee, arguments: given }: Node, rootOf: (node: Node) => Node): string[] {
  return [rootOf(callee), ...given].filter(({ type }) => type === 'Identifier').map(({ name }) => name);
}

/** Takes note of the variables that a node itself gives another value to, or changes the value of. The result is where it writes to. */
function write(node: Node, { assigned, changed }: Effect, variables: Names['variables'], rootOf: (node: Node) => Node): Node | undefined {
  const target = targetOf(node);
  if (!target) return undefined;
  for (const name of targets(target)) if (variables.has(name)) assigned.add(name);
  const { type, name } = target.type === 'MemberExpression' ? rootOf(target) : target;
  if (target.type === 'MemberExpression' && type === 'Identifier' && variables.has(name)) changed.add(name);
  return target;
}

/** The same for a call of something that is there to change a value, such as push(). */
function alter({ type, callee, arguments: given }: Node, { changed }: Effect, variables: Names['variables'], rootOf: (node: Node) => Node): void {
  if (type !== 'CallExpression' || callee.type !== 'MemberExpression' || callee.computed) return;
  const method = callee.property.name;
  // Reflect.set() has the name of a method that changes what it is called on.
  const altered = CHANGE_FIRST.test(callee.object.name + '.' + method) ? given[0] : CHANGE.test(method) ? callee.object : undefined;
  const owner = altered && rootOf(altered);
  if (owner?.type === 'Identifier' && variables.has(owner.name)) changed.add(owner.name);
}

function targetOf(node: Node): Node | undefined {
  switch (node.type) {
    case 'AssignmentExpression':
      return node.left;
    case 'VariableDeclarator':
      return node.id;
    case 'UpdateExpression':
      return node.argument;
    case 'UnaryExpression':
      return node.operator === 'delete' ? node.argument.expression ?? node.argument : undefined;
    case 'ForInStatement':
    case 'ForOfStatement':
      return node.left.type === 'VariableDeclaration' ? undefined : node.left;
  }
  return undefined;
}

/** Finds what a chain such as a.b().c begins with. It remembers that for each part of one, as some are very long. */
function rootFinder(): (node: Node) => Node {
  const roots = new Map<Node, Node>();
  return (node) => {
    const path: Node[] = [];
    let here = node;
    for (let next: Node | undefined = here; next && !roots.has(here); next = innerOf(here)) path.push((here = next));
    const found = roots.get(here) ?? here;
    for (const one of path) roots.set(one, found);
    return found;
  };
}

const OWN = '__own';

/** Whether it is a call of Object.assign(). */
const isAssign = ({ type, callee }: Node): boolean => type === 'CallExpression' && callee.object?.name === 'Object' && !callee.computed && callee.property.name === 'assign';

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