// 路径合成：把线路表达式编译为自动机，在 (站点 × 自动机状态 × 已消费票段) 上搜索。
// 同时承接三类约束：
//   时间 —— 下一程启程不早于上一程到达（错过末班即断开）；
//   无障碍 —— 无障碍旅客只走 accessible 边与 stepfree 入口；
//   票段消费 —— 一次性票段在整条行程中至多消费一次，已打孔/已撤销的票段不得复活。
// 重复结构 x* 的每一轮都必须真实乘行至少一条边（进度条件），
// 因此空转接不会凭循环反复生成联票或优惠。

// ---------- 表达式 → 自动机 ----------

function buildNfa(ast) {
  const transitions = [];
  let count = 0;
  const fresh = () => { count += 1; return count - 1; };

  function build(node) {
    switch (node.type) {
      case 'station': {
        const s = fresh(); const e = fresh();
        transitions.push({ from: s, to: e, label: node.name });
        return [s, e];
      }
      case 'empty': {
        const s = fresh(); const e = fresh();
        transitions.push({ from: s, to: e, label: null });
        return [s, e];
      }
      case 'seq': {
        const parts = node.parts.map(build);
        for (let i = 0; i + 1 < parts.length; i += 1) {
          transitions.push({ from: parts[i][1], to: parts[i + 1][0], label: null });
        }
        return [parts[0][0], parts[parts.length - 1][1]];
      }
      case 'choice': {
        const s = fresh(); const e = fresh();
        for (const option of node.options) {
          const [a, b] = build(option);
          transitions.push({ from: s, to: a, label: null }, { from: b, to: e, label: null });
        }
        return [s, e];
      }
      case 'star': {
        const s = fresh(); const e = fresh();
        const [a, b] = build(node.body);
        transitions.push(
          { from: s, to: a, label: null },
          { from: s, to: e, label: null },
          { from: b, to: a, label: null },
          { from: b, to: e, label: null },
        );
        return [s, e];
      }
      default:
        throw new Error(`未知表达式节点：${node.type}`);
    }
  }

  const [start, accept] = build(ast);
  const closures = Array.from({ length: count }, (_, s) => {
    const seen = new Set([s]);
    const stack = [s];
    while (stack.length) {
      const u = stack.pop();
      for (const t of transitions) {
        if (t.from === u && t.label === null && !seen.has(t.to)) {
          seen.add(t.to);
          stack.push(t.to);
        }
      }
    }
    return [...seen].sort((a, b) => a - b);
  });
  return { start, accept, transitions, closures };
}

function unionSorted(a, b) {
  const out = new Set([...a, ...b]);
  return [...out].sort((x, y) => x - y);
}

// 线路表达式匹配器：自动机的一次转移对应“到访一个站点”。
export function routeMatcher(ast) {
  const nfa = buildNfa(ast);
  const startClosure = nfa.closures[nfa.start];
  const initial = new Map();
  for (const t of nfa.transitions) {
    if (t.label === null || !startClosure.includes(t.from)) continue;
    const merged = initial.has(t.label) ? unionSorted(initial.get(t.label), nfa.closures[t.to]) : nfa.closures[t.to];
    initial.set(t.label, merged);
  }
  return {
    kind: 'route',
    initial: [...initial.entries()].map(([station, mstate]) => ({ station, mstate })),
    initialAccept: startClosure.includes(nfa.accept),
    step(mstate, station) {
      const inSet = new Set(mstate);
      let out = [];
      for (const t of nfa.transitions) {
        if (t.label === station && inSet.has(t.from)) out = unionSorted(out, nfa.closures[t.to]);
      }
      return out;
    },
    accept(mstate) {
      return mstate.includes(nfa.accept);
    },
  };
}

// 点到点匹配器（重排时用）：从 from 自由接续到 to。
export function pointMatcher(from, to) {
  return {
    kind: 'point',
    initial: [{ station: from, mstate: [0] }],
    initialAccept: from === to,
    step: () => [0],
    accept: (_mstate, station) => station === to,
  };
}

// ---------- 入口 ----------

function entranceFor(station, entries, profile) {
  const list = entries.get(station);
  if (!list || !list.length) return { gate: null, alias: station };
  const usable = profile.accessible ? list.filter((entry) => !entry.stairs) : list;
  if (!usable.length) return null;
  return usable[0];
}

// ---------- 搜索 ----------

export const ORDERS = {
  time: { label: '最快到达', weigh: (c) => [c.time, c.legs, c.passes] },
  legs: { label: '最少换乘', weigh: (c) => [c.legs, c.time, c.passes] },
  passes: { label: '最少票段', weigh: (c) => [c.passes, c.time, c.legs] },
  supply: { label: '补票最少', weigh: (c) => [c.supply, c.time, c.legs] },
};

function lessTuple(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] < b[i]) return true;
    if (a[i] > b[i]) return false;
  }
  return false;
}

function stateKey(node) {
  return `${node.station}#${node.mstate.join(',')}#${[...node.used].sort().join('+')}`;
}

function runSearch(cfg, order) {
  const {
    legsByFrom, matcher, entries, profile, startTime,
    held, allowNew, forbid, ignoreTime, singleUse,
  } = cfg;
  const weigh = ORDERS[order].weigh;
  const frontier = [];
  const best = new Map();

  for (const init of matcher.initial) {
    const entrance = entranceFor(init.station, entries, profile);
    if (!entrance) continue;
    frontier.push({
      station: init.station,
      mstate: init.mstate,
      cost: { time: startTime, legs: 0, passes: 0, supply: 0 },
      used: new Set(),
      supplyPasses: new Set(),
      legs: [],
      entrances: [{ station: init.station, gate: entrance.gate, alias: entrance.alias }],
    });
  }

  while (frontier.length) {
    let bi = 0;
    for (let i = 1; i < frontier.length; i += 1) {
      if (lessTuple(weigh(frontier[i].cost), weigh(frontier[bi].cost))) bi = i;
    }
    const node = frontier.splice(bi, 1)[0];
    const key = stateKey(node);
    const w = weigh(node.cost);
    const prev = best.get(key);
    if (prev && !lessTuple(w, prev)) continue;
    best.set(key, w);
    if (matcher.accept(node.mstate, node.station)) return node;

    for (const leg of legsByFrom.get(node.station) ?? []) {
      if (!ignoreTime && leg.depart < node.cost.time) continue;
      if (profile.accessible && !leg.accessible) continue;
      let supply = node.cost.supply;
      const supplyPasses = new Set(node.supplyPasses);
      if (leg.pass != null) {
        if (forbid.has(leg.pass)) continue; // 已打孔/已撤销：不得复活
        if (singleUse && node.used.has(leg.pass)) continue; // 一次性票段
        if (!held.has(leg.pass)) {
          if (!allowNew) continue;
          supply += 1;
          supplyPasses.add(leg.pass);
        }
      }
      const entrance = entranceFor(leg.to, entries, profile);
      if (!entrance) continue;
      const mstate = matcher.step(node.mstate, leg.to);
      if (!mstate.length) continue;
      const used = leg.pass != null && singleUse ? new Set([...node.used, leg.pass]) : node.used;
      frontier.push({
        station: leg.to,
        mstate,
        cost: {
          time: Math.max(leg.arrive, node.cost.time),
          legs: node.cost.legs + 1,
          passes: node.cost.passes + (leg.pass != null ? 1 : 0),
          supply,
        },
        used,
        supplyPasses,
        legs: [...node.legs, leg],
        entrances: [...node.entrances, { station: leg.to, gate: entrance.gate, alias: entrance.alias }],
      });
    }
  }
  return null;
}

// 由搜索节点组装行程。legs 中每条边带到达入口；entrance0 为出发入口。
export function makeItinerary(legs, entrance0, entrances, label, supplyPasses = []) {
  const stations = legs.length ? [legs[0].from, ...legs.map((leg) => leg.to)] : [];
  const passes = [];
  for (const leg of legs) {
    if (leg.pass != null && !passes.includes(leg.pass)) passes.push(leg.pass);
  }
  return {
    legs,
    entrance0: entrance0 ?? null,
    entrances: entrances ?? [],
    stations,
    passes,
    supplyPasses: [...supplyPasses],
    depart: legs.length ? legs[0].depart : null,
    arrive: legs.length ? legs[legs.length - 1].arrive : null,
    label,
    signature: legs.map((leg) => leg.id ?? `${leg.from}>${leg.to}@${leg.depart}`).join('|'),
  };
}

// 主入口：返回按偏好去重后的若干有效行程（可能为空数组）。
export function synthesize(options) {
  const {
    legs,
    entries = new Map(),
    profile = {},
    matcher,
    startTime = 0,
    held = new Set(),
    allowNew = true,
    forbid = new Set(),
    orders = ['time', 'legs', 'passes'],
    limit = 3,
    ignoreTime = false,
    singleUse = true,
  } = options;
  if (!matcher) throw new Error('synthesize 需要 matcher');

  if (matcher.initialAccept) {
    return [makeItinerary([], null, [], '空行程')];
  }

  const legsByFrom = new Map();
  for (const leg of legs) {
    const list = legsByFrom.get(leg.from) ?? [];
    list.push(leg);
    legsByFrom.set(leg.from, list);
  }
  const cfg = {
    legsByFrom, matcher, entries, profile, startTime, held, allowNew, forbid, ignoreTime, singleUse,
  };

  const found = [];
  const seen = new Set();
  for (const order of orders) {
    const node = runSearch(cfg, order);
    if (!node) continue;
    const itinerary = makeItinerary(
      node.legs.map((leg, i) => ({ ...leg, entrance: node.entrances[i + 1] })),
      node.entrances[0] ?? null,
      node.entrances,
      ORDERS[order].label,
      node.supplyPasses,
    );
    if (seen.has(itinerary.signature)) continue;
    seen.add(itinerary.signature);
    found.push(itinerary);
    if (found.length >= limit) break;
  }
  return found;
}
