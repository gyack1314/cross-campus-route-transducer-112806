// 运行时：按序处理事件，维护联票台账与不可复活的消费记录。
//   issue   生成联票：合成行程 + 编译检票目标工件，各段入口都认凭证才出票；
//   punch   记一次已完成检票，已消费范围此后不得复活；
//   close   临时关闭移动通道；
//   approve 运营方批准 extra 边上线；
//   replan  未检票：整体更换行程；已检票：从最后真实到达点、有效票段与时间一起判断；
//   confirm 在任一目标上确认联票当前是否被各段入口接受。
// 无法继续时记录应补票还是撤销哪段。

import { compileArtifact } from './artifact.mjs';
import { continuity, diagnose } from './explain.mjs';
import { collectStations } from './route-lang.mjs';
import { makeItinerary, pointMatcher, routeMatcher, synthesize } from './synthesize.mjs';

function parseProfile(arg) {
  if (arg == null) return {};
  if (arg === 'accessible') return { accessible: true };
  if (typeof arg === 'object') return arg;
  throw new Error(`未知旅客条件：${String(arg)}`);
}

export function createSession({ project, network }) {
  const closures = [];
  const approvedPasses = new Set();
  const approvedEdges = new Set();
  const tickets = new Map();
  const records = [];

  const record = (rec) => {
    records.push(rec);
    return rec;
  };
  const recordT = (ticket, rec) => {
    ticket.records.push(rec);
    return record(rec);
  };

  const extraLive = (leg) => approvedPasses.has(leg.pass) || approvedEdges.has(`${leg.from}>${leg.to}`);

  function isClosed(leg) {
    return closures.some((c) => (
      (leg.from === c.station && leg.depart >= c.from)
      || (leg.to === c.station && leg.arrive >= c.from)
    ));
  }

  function liveLegs({ includeUnapproved = false, ignoreClosures = false } = {}) {
    const all = [
      ...network.legs,
      ...network.extra.filter((leg) => includeUnapproved || extraLive(leg)),
    ];
    return ignoreClosures ? all : all.filter((leg) => !isClosed(leg));
  }

  function diagnoseContext() {
    return {
      knownStations: network.stations,
      closedStations: closures.map((c) => c.station),
      legsLive: liveLegs(),
      legsWithExtra: liveLegs({ includeUnapproved: true }),
      legsNoClosure: liveLegs({ ignoreClosures: true }),
      entries: project.entries,
    };
  }

  function fail(ticket, message) {
    const rec = { type: '错误', ticket: ticket?.id ?? null, message };
    return ticket ? recordT(ticket, rec) : record(rec);
  }

  // ---------- 事件 ----------

  function issue(id, routeName, readerName, profileArg) {
    const reader = network.readers[readerName];
    if (!reader) return record({ type: '错误', ticket: id, message: `未知检票目标：${readerName}` });
    if (tickets.has(id)) return record({ type: '错误', ticket: id, message: `联票已存在：${id}` });
    const profile = parseProfile(profileArg);
    let resolved;
    try {
      resolved = project.resolve(routeName);
    } catch (error) {
      return record({ type: '错误', ticket: id, message: error.message });
    }
    const matcher = routeMatcher(resolved.ast);
    const itineraries = synthesize({
      legs: liveLegs(), entries: project.entries, profile, matcher,
      orders: ['time', 'legs', 'passes'],
    });
    if (!itineraries.length) {
      const hints = diagnose({
        ...diagnoseContext(), profile, matcher,
        routeStations: collectStations(resolved.ast),
      });
      return record({ type: '出票', ticket: id, ok: false, route: routeName, hints });
    }
    const itinerary = itineraries[0];
    const artifact = compileArtifact(itinerary, reader, readerName);
    if (!artifact.ok) {
      return record({
        type: '出票', ticket: id, ok: false, route: routeName, reader: readerName,
        reason: artifact.reason, artifact,
      });
    }
    const ticket = {
      id,
      route: routeName,
      profile,
      reader: readerName,
      itinerary,
      destination: itinerary.stations.at(-1) ?? null,
      segments: itinerary.legs
        .filter((leg) => leg.pass != null)
        .map((leg) => ({
          pass: leg.pass, from: leg.from, to: leg.to, status: 'fresh', supplementary: false,
        })),
      punches: [],
      records: [],
    };
    tickets.set(id, ticket);
    return recordT(ticket, {
      type: '出票', ticket: id, ok: true, route: routeName, reader: readerName,
      itinerary, artifact, alternatives: itineraries.slice(1),
    });
  }

  function punch(id, pass, station, time) {
    const ticket = tickets.get(id);
    if (!ticket) return record({ type: '错误', ticket: id, message: `未知联票：${id}` });
    const seg = ticket.segments.find((s) => s.pass === pass);
    if (!seg) return fail(ticket, `票段 ${pass} 不在联票 ${id} 内`);
    if (seg.status === 'punched') return fail(ticket, `票段 ${pass} 已检票，不能重复消费`);
    if (seg.status !== 'fresh') return fail(ticket, `票段 ${pass} 已${seg.status === 'revoked' ? '撤销' : '更换'}，不能检票`);
    const before = ticket.segments.slice(0, ticket.segments.indexOf(seg));
    if (before.some((s) => s.status === 'fresh')) {
      return fail(ticket, `票段 ${pass} 之前还有未检票的段，须按序检票`);
    }
    if (seg.to !== station) return fail(ticket, `票段 ${pass} 的到达入口是 ${seg.to}，不是 ${station}`);
    const leg = ticket.itinerary.legs.find((item) => item.pass === pass);
    if (leg && time < leg.arrive) return fail(ticket, `到达时间 ${leg.arrive} 之前不能检票`);
    seg.status = 'punched';
    ticket.punches.push({ pass, station, time });
    return recordT(ticket, { type: '检票', ticket: id, ok: true, pass, station, time });
  }

  function close(station, from) {
    closures.push({ station, from });
    return record({ type: '关闭', station, from });
  }

  function approve(a, b) {
    if (b === undefined) approvedPasses.add(a);
    else approvedEdges.add(`${a}>${b}`);
    return record({ type: '批准', target: b === undefined ? a : `${a}>${b}` });
  }

  // 用新行程（或已检票时的接续尾段）替换票面计划；目标不认凭证则不采用。
  function adoptItinerary(ticket, plan, readerName, rec, { replaceAll }) {
    const reader = network.readers[readerName];
    let legs;
    let entrance0;
    if (replaceAll) {
      legs = plan.legs;
      entrance0 = plan.entrance0;
    } else {
      const lastPunchedPass = ticket.punches.at(-1).pass;
      const cut = ticket.itinerary.legs.findIndex((leg) => leg.pass === lastPunchedPass);
      legs = [...ticket.itinerary.legs.slice(0, cut + 1), ...plan.legs];
      entrance0 = ticket.itinerary.entrance0;
    }
    const itinerary = makeItinerary(
      legs,
      entrance0,
      [entrance0, ...legs.map((leg) => leg.entrance)],
      plan.label,
      plan.supplyPasses,
    );
    const artifact = compileArtifact(itinerary, reader, readerName);
    if (!artifact.ok) {
      return recordT(ticket, {
        ...rec, ok: false, reason: `检票目标不认更新后的凭证：${artifact.reason}`, artifact,
      });
    }

    const usedPasses = new Set(plan.legs.filter((leg) => leg.pass != null).map((leg) => leg.pass));
    const dropped = [];
    for (const seg of ticket.segments) {
      if (seg.status === 'fresh' && !usedPasses.has(seg.pass)) {
        seg.status = replaceAll ? 'replaced' : 'revoked';
        dropped.push(seg.pass);
      }
    }
    for (const pass of usedPasses) {
      if (!ticket.segments.some((seg) => seg.pass === pass)) {
        const leg = plan.legs.find((item) => item.pass === pass);
        ticket.segments.push({
          pass, from: leg.from, to: leg.to, status: 'fresh',
          supplementary: plan.supplyPasses.includes(pass),
        });
      }
    }
    ticket.itinerary = itinerary;
    return recordT(ticket, {
      ...rec, ok: true, itinerary, artifact,
      ...(dropped.length ? { 撤销: dropped } : {}),
    });
  }

  function replan(id, readerName) {
    const ticket = tickets.get(id);
    if (!ticket) return record({ type: '错误', ticket: id, message: `未知联票：${id}` });
    const reader = network.readers[readerName];
    if (!reader) return fail(ticket, `未知检票目标：${readerName}`);

    const forbid = new Set(
      ticket.segments.filter((s) => s.status === 'punched' || s.status === 'revoked').map((s) => s.pass),
    );
    const fresh = ticket.segments.filter((s) => s.status === 'fresh');
    const lastPunch = ticket.punches.at(-1);

    if (!lastPunch) {
      // 未检票：可以整体更换行程。
      const resolved = project.resolve(ticket.route);
      const matcher = routeMatcher(resolved.ast);
      const itineraries = synthesize({
        legs: liveLegs(), entries: project.entries, profile: ticket.profile, matcher,
        forbid, orders: ['time', 'legs', 'passes'],
      });
      if (!itineraries.length) {
        const hints = diagnose({
          ...diagnoseContext(), profile: ticket.profile, matcher,
          routeStations: collectStations(resolved.ast), forbid,
        });
        return recordT(ticket, {
          type: '重排', ticket: id, ok: false, hints, 撤销建议: fresh.map((s) => s.pass),
        });
      }
      return adoptItinerary(ticket, itineraries[0], readerName, {
        type: '重排', ticket: id, 方式: '整体更换',
      }, { replaceAll: true });
    }

    // 已检票：从最后真实到达点、有效票段与时间一起判断。
    const anchor = lastPunch;
    const held = new Set(fresh.map((s) => s.pass));
    const base = {
      entries: project.entries,
      profile: ticket.profile,
      matcher: pointMatcher(anchor.station, ticket.destination),
      startTime: anchor.time,
      forbid,
    };
    let plan = synthesize({
      ...base, legs: liveLegs(), held, allowNew: false, orders: ['time'], limit: 1,
    })[0];
    let supplementary = [];
    if (!plan) {
      plan = synthesize({
        ...base, legs: liveLegs(), held, allowNew: true, orders: ['supply', 'time'], limit: 1,
      })[0];
      if (plan) supplementary = plan.supplyPasses;
    }
    if (!plan) {
      const proposal = synthesize({
        ...base, legs: liveLegs({ includeUnapproved: true }),
        held, allowNew: true, orders: ['supply', 'time'], limit: 1,
      })[0];
      if (proposal) {
        return recordT(ticket, {
          type: '建议', ticket: id, ok: false, message: '当前无法继续',
          补票: proposal.supplyPasses,
          待批准: proposal.legs.filter((leg) => leg.extra).map((leg) => `${leg.from}>${leg.to}`),
          或撤销: fresh.map((s) => s.pass),
        });
      }
      const hints = diagnose({
        ...diagnoseContext(), profile: ticket.profile, matcher: base.matcher,
        startTime: anchor.time, held, allowNew: true, forbid,
      });
      return recordT(ticket, {
        type: '重排', ticket: id, ok: false, hints, 撤销建议: fresh.map((s) => s.pass),
      });
    }
    return adoptItinerary(ticket, plan, readerName, {
      type: '重排', ticket: id, 方式: '接续重排',
      锚点: `${anchor.station}@${anchor.time}`,
      ...(supplementary.length ? { 补票: supplementary } : {}),
    }, { replaceAll: false });
  }

  function confirm(id, readerName) {
    const ticket = tickets.get(id);
    if (!ticket) return record({ type: '错误', ticket: id, message: `未知联票：${id}` });
    const reader = network.readers[readerName];
    if (!reader) return fail(ticket, `未知检票目标：${readerName}`);
    const artifact = compileArtifact(ticket.itinerary, reader, readerName);
    return recordT(ticket, {
      type: '确认', ticket: id, ok: artifact.ok, reader: readerName,
      reason: artifact.reason, artifact,
    });
  }

  function apply(events) {
    for (const event of events) {
      const [op, ...args] = event;
      switch (op) {
        case 'issue': issue(args[0], args[1], args[2], args[3]); break;
        case 'punch': punch(args[0], args[1], args[2], args[3]); break;
        case 'close': close(args[0], args[1]); break;
        case 'approve': approve(args[0], args[1]); break;
        case 'replan': replan(args[0], args[1]); break;
        case 'confirm': confirm(args[0], args[1]); break;
        default: record({ type: '错误', message: `未知事件：${String(op)}` });
      }
    }
    return records;
  }

  return {
    records,
    tickets,
    closures,
    liveLegs,
    isClosed,
    extraLive,
    diagnoseContext,
    issue,
    punch,
    close,
    approve,
    replan,
    confirm,
    apply,
    continuityFor: (id) => {
      const ticket = tickets.get(id);
      return ticket ? continuity(ticket, isClosed) : null;
    },
  };
}
