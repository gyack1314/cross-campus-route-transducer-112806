// 项目：把若干园区的 .route 声明载入为一个整体。
// 裸标识先解析为本园区线路，其次按载入顺序查找其他园区；
// `园区.线路` 显式引用其他运营方的声明。入口别名跨园区合并。

import { parseRouteFile } from './route-lang.mjs';

export function loadProject(sources) {
  if (!Array.isArray(sources) || !sources.length) throw new Error('项目至少需要一个园区的声明');
  const parks = new Map();
  for (const { park, text } of sources) {
    if (!park || typeof park !== 'string') throw new Error('园区声明缺少名称');
    if (parks.has(park)) throw new Error(`园区声明重复：${park}`);
    parks.set(park, parseRouteFile(text, park));
  }

  const cache = new Map();
  const resolving = [];

  function resolveQualified(park, name) {
    const key = `${park}.${name}`;
    if (cache.has(key)) return cache.get(key);
    const def = parks.get(park);
    if (!def) throw new Error(`未知园区声明：${park}`);
    const route = def.routes.get(name);
    if (!route) throw new Error(`未知线路：${key}`);
    if (resolving.includes(key)) {
      throw new Error(`线路循环引用：${[...resolving, key].join(' → ')}`);
    }
    resolving.push(key);
    const ast = inlineRefs(route.ast, park);
    resolving.pop();
    cache.set(key, ast);
    return ast;
  }

  function inlineRefs(node, park) {
    switch (node.type) {
      case 'ref':
        return resolveQualified(node.park ?? park, node.name);
      case 'station': {
        // 与本园区线路同名的裸标识视为线路引用。
        if (parks.get(park).routes.has(node.name)) return resolveQualified(park, node.name);
        return node;
      }
      case 'seq':
        return { type: 'seq', parts: node.parts.map((part) => inlineRefs(part, park)) };
      case 'choice':
        return { type: 'choice', options: node.options.map((opt) => inlineRefs(opt, park)) };
      case 'star':
        return { type: 'star', body: inlineRefs(node.body, park) };
      default:
        return node;
    }
  }

  // 入口合并：同一 (站点, 入口) 的完全一致声明去重，冲突则报错。
  const entries = new Map();
  for (const [park, def] of parks) {
    for (const entry of def.entries) {
      const list = entries.get(entry.station) ?? [];
      const stairs = entry.flags.includes('stairs');
      const dup = list.find((item) => item.gate === entry.gate);
      if (dup) {
        if (dup.alias !== entry.alias || dup.stairs !== stairs) {
          throw new Error(`入口声明冲突：${entry.station} ${entry.gate}`);
        }
      } else {
        list.push({ gate: entry.gate, alias: entry.alias, stairs, park });
      }
      entries.set(entry.station, list);
    }
  }

  function resolve(name) {
    if (typeof name !== 'string' || !name) throw new Error('线路名应为非空字符串');
    if (name.includes('.')) {
      const [park, route] = name.split('.');
      return { park, name: route, ast: resolveQualified(park, route) };
    }
    for (const [park, def] of parks) {
      if (def.routes.has(name)) return { park, name, ast: resolveQualified(park, name) };
    }
    throw new Error(`未知线路：${name}`);
  }

  function routeList() {
    const out = [];
    for (const [park, def] of parks) {
      for (const name of def.routes.keys()) out.push({ park, name });
    }
    return out;
  }

  return { parks, entries, resolve, routeList };
}
