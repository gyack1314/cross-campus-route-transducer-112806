// network.json 的校验与建模。
// legs：常规边；extra：经运营方批准后才上线的边；readers：检票目标（可识别的入口码与状态上限）；
// events：按序执行的事件（issue/punch/close/approve/replan/confirm）。

const EVENT_ARITY = {
  issue: [4, 5], // issue 票 线路 目标 [旅客条件]
  punch: [5, 5], // punch 票 票段 到达入口 时间
  close: [3, 3], // close 站点 起始时间
  approve: [2, 3], // approve 票段 | approve 起点 终点
  replan: [3, 3], // replan 票 目标
  confirm: [3, 3], // confirm 票 目标
};

export function loadNetwork(value, source = 'network.json') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source}：应为对象`);
  }
  const legs = (value.legs ?? []).map((leg, i) => normalizeLeg(leg, `legs[${i}]`, `L${i}`));
  const extra = (value.extra ?? []).map((leg, i) => normalizeLeg(leg, `extra[${i}]`, `X${i}`, true));
  if (!legs.length) throw new Error(`${source}：legs 不能为空`);

  const readers = {};
  for (const [name, reader] of Object.entries(value.readers ?? {})) {
    if (!reader || typeof reader !== 'object') throw new Error(`${source}：readers.${name} 应为对象`);
    if (!Array.isArray(reader.codes) || !reader.codes.every((code) => typeof code === 'string')) {
      throw new Error(`${source}：readers.${name}.codes 应为字符串数组`);
    }
    if (!Number.isInteger(reader.states) || reader.states < 1) {
      throw new Error(`${source}：readers.${name}.states 应为正整数`);
    }
    readers[name] = { codes: new Set(reader.codes), states: reader.states };
  }

  const events = (value.events ?? []).map((event, i) => normalizeEvent(event, i, source));

  const stations = new Set();
  for (const leg of [...legs, ...extra]) {
    stations.add(leg.from);
    stations.add(leg.to);
  }
  return { legs, extra, readers, events, stations };
}

function normalizeLeg(leg, where, id, isExtra = false) {
  if (!leg || typeof leg !== 'object') throw new Error(`${where}：应为对象`);
  const { from, to, time, accessible, pass } = leg;
  if (typeof from !== 'string' || !from) throw new Error(`${where}.from：应为非空字符串`);
  if (typeof to !== 'string' || !to) throw new Error(`${where}.to：应为非空字符串`);
  if (!Array.isArray(time) || time.length !== 2 || !time.every((t) => Number.isFinite(t))) {
    throw new Error(`${where}.time：应为 [启程, 到达] 两个数`);
  }
  const [depart, arrive] = time;
  if (arrive < depart) throw new Error(`${where}.time：到达早于启程`);
  if (typeof accessible !== 'boolean') throw new Error(`${where}.accessible：应为布尔值`);
  if (pass !== null && typeof pass !== 'string') throw new Error(`${where}.pass：应为字符串或 null`);
  return { id, from, to, depart, arrive, accessible, pass, extra: isExtra };
}

function normalizeEvent(event, index, source) {
  if (!Array.isArray(event) || !event.length) {
    throw new Error(`${source}：events[${index}] 应为非空数组`);
  }
  const [op, ...args] = event;
  const arity = EVENT_ARITY[op];
  if (!arity) throw new Error(`${source}：events[${index}] 未知事件：${String(op)}`);
  const total = event.length;
  if (total < arity[0] || total > arity[1]) {
    throw new Error(`${source}：events[${index}] ${op} 参数个数应为 ${arity[0]}..${arity[1]}`);
  }
  if (typeof op !== 'string' || args.some((arg) => arg === undefined)) {
    throw new Error(`${source}：events[${index}] 参数不完整`);
  }
  return [op, ...args];
}
