// 可解释性：
//  diagnose —— 合成失败时逐项放松约束，让乘客看出是换标识、改变入口还是换班次才能走通；
//  continuity —— 逐段查看行程如何从真实入口接续、当前为何能继续或必须换走法。

import { synthesize } from './synthesize.mjs';

function missedConnections(itinerary) {
  const out = [];
  for (let i = 1; i < itinerary.legs.length; i += 1) {
    const prev = itinerary.legs[i - 1];
    const next = itinerary.legs[i];
    if (next.depart < prev.arrive) {
      out.push(`在 ${prev.to}：${prev.arrive} 才到达，下一班 ${next.depart} 已启程`);
    }
  }
  return out;
}

// ctx: {
//   knownStations, routeStations, closedStations,
//   legsLive, legsWithExtra, legsNoClosure,
//   entries, profile, matcher, startTime, held, allowNew, forbid,
// }
export function diagnose(ctx) {
  const hints = [];
  const unknown = (ctx.routeStations ?? []).filter((name) => !ctx.knownStations.has(name));
  if (unknown.length) {
    hints.push({ kind: '换标识', message: `标识 ${unknown.join('、')} 没有对应站点，请核对站点码或更换标识` });
  }

  const base = {
    entries: ctx.entries,
    profile: ctx.profile,
    matcher: ctx.matcher,
    startTime: ctx.startTime ?? 0,
    held: ctx.held ?? new Set(),
    allowNew: ctx.allowNew ?? true,
    forbid: ctx.forbid ?? new Set(),
    orders: ['time'],
    limit: 1,
  };
  const attempt = (overrides) => synthesize({ ...base, ...overrides }).length > 0;

  if (attempt({ legs: ctx.legsNoClosure })) {
    hints.push({ kind: '通道关闭', message: `移动通道临时关闭：${(ctx.closedStations ?? []).join('、')}` });
  }
  if (attempt({ legs: ctx.legsWithExtra })) {
    hints.push({ kind: '待批准', message: '存在待运营方批准的边，批准后可走通' });
  }
  const relaxedTime = synthesize({ ...base, legs: ctx.legsLive, ignoreTime: true });
  if (relaxedTime.length) {
    const missed = missedConnections(relaxedTime[0]);
    hints.push({
      kind: '换班次',
      message: missed.length
        ? `接续错过班次：${missed.join('；')}`
        : '按当前班次走不通，调整出发时刻可接续',
    });
  }
  if (ctx.profile?.accessible && attempt({ legs: ctx.legsLive, profile: { accessible: false } })) {
    hints.push({ kind: '无障碍', message: '无障碍走法不接，经台阶连廊的走法可用' });
  }
  if (attempt({ legs: ctx.legsLive, entries: new Map() })) {
    hints.push({ kind: '改变入口', message: '当前入口不满足可达条件，同站其他入口可走通' });
  }
  if (attempt({ legs: ctx.legsLive, singleUse: false, forbid: new Set() })) {
    hints.push({ kind: '票段冲突', message: '走法需要重复使用一次性票段，考虑补票或撤销后重排' });
  }
  if (!hints.length) hints.push({ kind: '无解', message: '当前声明下没有可走通的行程' });
  return hints;
}

// 逐段连续性：结合真实检票记录与当前通道状态。
// ticket: { itinerary, punches }；isClosed(leg) 判断边当前是否不可用。
export function continuity(ticket, isClosed) {
  const punchedByPass = new Map(ticket.punches.map((p) => [p.pass, p]));
  const rows = [];
  let cursor = 0;
  for (const [index, leg] of ticket.itinerary.legs.entries()) {
    const punch = leg.pass != null ? punchedByPass.get(leg.pass) : null;
    let state;
    let reason;
    if (punch) {
      state = '已消费';
      reason = `${punch.time} 于 ${punch.station} 完成检票`;
      cursor = Math.max(cursor, punch.time);
    } else if (isClosed(leg)) {
      state = '须换走法';
      reason = '移动通道临时关闭';
    } else if (leg.depart < cursor) {
      state = '须换走法';
      reason = `已错过启程（${leg.depart} 早于 ${cursor}）`;
    } else {
      state = '可继续';
      reason = '';
      cursor = Math.max(cursor, leg.arrive);
    }
    rows.push({
      index,
      from: leg.from,
      to: leg.to,
      pass: leg.pass,
      depart: leg.depart,
      arrive: leg.arrive,
      state,
      reason,
    });
  }
  return rows;
}
