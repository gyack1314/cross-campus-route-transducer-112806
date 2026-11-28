// 联票工件编译：把行程编码为某个检票目标（展台/离线检票器）可消费的凭证。
// 目标只识别有限入口码、承载有限状态数。工件允许只保留一部分行程，
// 但能否出票取决于覆盖范围内每一段入口都认这个凭证 —— 不能只看起点设备能否展示。
// 状态数口径：行程到访站数 + 一次性票段数（每段打孔是一次状态迁移）。

export function statesOf(legs) {
  const stations = legs.length + (legs.length ? 1 : 0);
  const passLegs = legs.filter((leg) => leg.pass != null).length;
  return stations + passLegs;
}

function codesOf(legs) {
  if (!legs.length) return [];
  return [legs[0].from, ...legs.map((leg) => leg.to)];
}

export function compileArtifact(itinerary, reader, readerName = '') {
  const legs = itinerary.legs;
  const statesNeeded = statesOf(legs);
  const missing = [...new Set(codesOf(legs).filter((code) => !reader.codes.has(code)))];
  const fits = statesNeeded <= reader.states;

  if (!missing.length && fits) {
    return {
      reader: readerName,
      ok: true,
      partial: false,
      covered: legs,
      uncovered: [],
      statesNeeded,
      statesLimit: reader.states,
      missing: [],
      reason: null,
    };
  }

  // 最长可保留前缀：入口码全部被识别且状态数不超限。
  let keep = 0;
  for (let k = 1; k <= legs.length; k += 1) {
    const prefix = legs.slice(0, k);
    const prefixCodes = codesOf(prefix);
    if (prefixCodes.some((code) => !reader.codes.has(code))) break;
    if (statesOf(prefix) > reader.states) break;
    keep = k;
  }

  const reasons = [];
  if (missing.length) reasons.push(`设备不识别入口标识：${missing.join('、')}`);
  if (!fits) reasons.push(`状态数超出：需要 ${statesNeeded}，上限 ${reader.states}`);

  return {
    reader: readerName,
    ok: false,
    partial: keep > 0,
    covered: legs.slice(0, keep),
    uncovered: legs.slice(keep),
    statesNeeded,
    statesLimit: reader.states,
    missing,
    reason: reasons.join('；'),
  };
}
