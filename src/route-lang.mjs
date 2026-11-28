// 线路声明语言（.route）的词法与语法。
// 支持：可选其一 `a | b`、串接 `a b`、按条件重复 `x*`、空转接 `empty`、
// 引用其他运营方声明 `园区.线路`，以及入口别名声明 `entry 站 [入口] as 标识 [stepfree]`。

export class RouteSyntaxError extends Error {
  constructor(source, line, message) {
    super(`${source}:${line}: ${message}`);
    this.name = 'RouteSyntaxError';
    this.source = source;
    this.line = line;
  }
}

const TOKEN_RE = /[()|*=]|[^\s()|*=]+/g;
const KEYWORDS = new Set(['entry', 'as', 'route', 'empty']);
// 入口可达条件：stairs 表示该入口有台阶（无障碍旅客不可用）；未声明即无额外条件。
const ENTRY_FLAGS = new Set(['stairs']);

// 解析一份声明文件，返回 { entries, routes }。
// entries: [{ station, gate, alias, flags, line }]
// routes: Map(name -> { name, ast, line })
export function parseRouteFile(text, source = '声明') {
  if (typeof text !== 'string') throw new RouteSyntaxError(source, 0, '声明应为文本');
  const entries = [];
  const routes = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const body = lines[i].replace(/#.*/, '');
    if (!body.trim()) continue;
    const tokens = body.match(TOKEN_RE) ?? [];
    if (!tokens.length) continue;
    if (tokens[0] === 'entry') {
      entries.push(parseEntry(tokens, source, lineNo));
    } else if (tokens[0] === 'route') {
      const { name, ast } = parseRoute(tokens, source, lineNo);
      if (routes.has(name)) throw new RouteSyntaxError(source, lineNo, `线路重复定义：${name}`);
      routes.set(name, { name, ast, line: lineNo });
    } else {
      throw new RouteSyntaxError(source, lineNo, `无法识别的声明：${tokens[0]}`);
    }
  }
  return { entries, routes };
}

function parseEntry(tokens, source, lineNo) {
  const asAt = tokens.indexOf('as', 1);
  if (asAt < 0) throw new RouteSyntaxError(source, lineNo, 'entry 声明缺少 as');
  const before = tokens.slice(1, asAt);
  const after = tokens.slice(asAt + 1);
  if (before.length < 1 || before.length > 2) {
    throw new RouteSyntaxError(source, lineNo, 'entry 需要形如：entry 站点 [入口] as 标识 [条件]');
  }
  if (!after.length) throw new RouteSyntaxError(source, lineNo, 'entry 缺少展示标识');
  const [station, gate = 'main'] = before;
  const [alias, ...flags] = after;
  for (const word of [station, gate, alias]) {
    if (KEYWORDS.has(word)) throw new RouteSyntaxError(source, lineNo, `关键字不能用作名称：${word}`);
  }
  for (const flag of flags) {
    if (!ENTRY_FLAGS.has(flag)) throw new RouteSyntaxError(source, lineNo, `未知入口条件：${flag}`);
  }
  return { station, gate, alias, flags, line: lineNo };
}

function parseRoute(tokens, source, lineNo) {
  if (tokens.length < 4) throw new RouteSyntaxError(source, lineNo, 'route 需要形如：route 名称 = 表达式');
  const name = tokens[1];
  if (KEYWORDS.has(name) || name.includes('.')) {
    throw new RouteSyntaxError(source, lineNo, `非法线路名：${name}`);
  }
  if (tokens[2] !== '=') throw new RouteSyntaxError(source, lineNo, 'route 缺少 =');
  const parser = new ExprParser(tokens.slice(3), source, lineNo);
  const ast = parser.parseChoice();
  if (!parser.done()) parser.fail(`多余的记号：${parser.peek()}`);
  return { name, ast };
}

class ExprParser {
  constructor(tokens, source, lineNo) {
    this.tokens = tokens;
    this.pos = 0;
    this.source = source;
    this.lineNo = lineNo;
  }

  done() { return this.pos >= this.tokens.length; }

  peek() { return this.tokens[this.pos]; }

  next() { return this.tokens[this.pos++]; }

  fail(message) { throw new RouteSyntaxError(this.source, this.lineNo, message); }

  parseChoice() {
    const options = [this.parseSeq()];
    while (this.peek() === '|') {
      this.next();
      options.push(this.parseSeq());
    }
    return options.length === 1 ? options[0] : { type: 'choice', options };
  }

  parseSeq() {
    const parts = [];
    while (!this.done() && this.peek() !== '|' && this.peek() !== ')') {
      parts.push(this.parseRepeat());
    }
    if (!parts.length) this.fail('空分支请显式写作 empty');
    return parts.length === 1 ? parts[0] : { type: 'seq', parts };
  }

  parseRepeat() {
    let node = this.parseAtom();
    while (this.peek() === '*') {
      this.next();
      node = { type: 'star', body: node };
    }
    return node;
  }

  parseAtom() {
    if (this.done()) this.fail('表达式意外结束');
    const tok = this.next();
    if (tok === '(') {
      const inner = this.parseChoice();
      if (this.peek() !== ')') this.fail('缺少 )');
      this.next();
      return inner;
    }
    if (tok === ')' || tok === '|' || tok === '*' || tok === '=') this.fail(`意外的记号：${tok}`);
    if (tok === 'empty') return { type: 'empty' };
    if (tok === 'entry' || tok === 'as' || tok === 'route') this.fail(`关键字不能用作站点：${tok}`);
    if (tok.includes('.')) {
      const parts = tok.split('.');
      if (parts.length !== 2 || !parts[0] || !parts[1]) this.fail(`非法引用：${tok}`);
      return { type: 'ref', park: parts[0], name: parts[1] };
    }
    return { type: 'station', name: tok };
  }
}

// 收集（已解析引用的）表达式中提到的全部站点标识。
export function collectStations(ast) {
  const out = new Set();
  const walk = (node) => {
    if (!node) return;
    if (node.type === 'station') out.add(node.name);
    else if (node.type === 'seq') node.parts.forEach(walk);
    else if (node.type === 'choice') node.options.forEach(walk);
    else if (node.type === 'star') walk(node.body);
  };
  walk(ast);
  return [...out];
}
