// 线路运营组命令行：载入各园区声明与网络资料，编译线路与检票目标，
// 按事件生成及确认联票，并给出逐段接续说明。
// 用法：node cli.mjs [资料目录] [--json] [--route=园区.线路] [--ticket=票号]

import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectInputs } from './inspect-inputs.mjs';
import { compileArtifact } from './src/artifact.mjs';
import { diagnose } from './src/explain.mjs';
import { loadNetwork } from './src/network.mjs';
import { loadProject } from './src/project.mjs';
import { createSession } from './src/runtime.mjs';
import { collectStations } from './src/route-lang.mjs';
import { routeMatcher, synthesize } from './src/synthesize.mjs';

function renderItinerary(itinerary, indent = '    ', legNote = null) {
  if (!itinerary.legs.length) return [`${indent}（空行程）`];
  const head = `${indent}[${itinerary.label}] ${itinerary.depart} 启程 → ${itinerary.arrive} 到达`
    + `，票段 ${itinerary.passes.length ? itinerary.passes.join('、') : '无'}`;
  const rows = itinerary.legs.map((leg) => {
    const to = leg.entrance?.alias && leg.entrance.alias !== leg.to ? `${leg.to}（${leg.entrance.alias}）` : leg.to;
    const pass = leg.pass != null ? `--${leg.pass}-->` : '--免段-->';
    const marks = `${leg.accessible ? '' : ' [台阶]'}${leg.extra ? (legNote?.(leg) ?? ' [待批准]') : ''}`;
    return `${indent}  ${leg.depart}→${leg.arrive}  ${leg.from} ${pass} ${to}${marks}`;
  });
  return [head, ...rows];
}

function renderHints(hints, indent = '    ') {
  return hints.map((hint) => `${indent}· ${hint.kind}：${hint.message}`);
}

function renderArtifact(key, artifact, indent = '    ') {
  if (artifact.ok) {
    return `${indent}${key}：可出票（状态 ${artifact.statesNeeded}/${artifact.statesLimit}）`;
  }
  const kept = artifact.partial ? `；可保留至 ${artifact.covered.at(-1).to}` : '';
  return `${indent}${key}：不能出票 —— ${artifact.reason}${kept}`;
}

function renderRecord(rec) {
  switch (rec.type) {
    case '出票':
      return rec.ok
        ? `出票 ${rec.ticket}：${rec.route} @ ${rec.reader}（状态 ${rec.artifact.statesNeeded}/${rec.artifact.statesLimit}）`
        : `出票 ${rec.ticket}：失败 —— ${rec.reason ?? rec.hints?.map((h) => `${h.kind}(${h.message})`).join('；')}`;
    case '检票':
      return `检票 ${rec.ticket}：${rec.pass} 于 ${rec.station}，时间 ${rec.time}`;
    case '关闭':
      return `关闭 ${rec.station}：自 ${rec.from} 起`;
    case '批准':
      return `批准 ${rec.target} 上线`;
    case '重排':
      return rec.ok
        ? `重排 ${rec.ticket}：${rec.方式}${rec.锚点 ? `（锚点 ${rec.锚点}）` : ''}`
          + `${rec.补票 ? `，补票 ${rec.补票.join('、')}` : ''}${rec.撤销 ? `，撤销 ${rec.撤销.join('、')}` : ''}`
        : `重排 ${rec.ticket}：失败 —— ${rec.reason ?? rec.hints?.map((h) => `${h.kind}(${h.message})`).join('；')}`
          + `${rec.撤销建议?.length ? `；建议撤销 ${rec.撤销建议.join('、')}` : ''}`;
    case '建议':
      return `建议 ${rec.ticket}：${rec.message}；补票 ${rec.补票.join('、') || '无'}`
        + `；待批准 ${rec.待批准.join('、') || '无'}；或撤销 ${rec.或撤销.join('、') || '无'}`;
    case '确认':
      return `确认 ${rec.ticket} @ ${rec.reader}：${rec.ok ? '各段入口均认凭证' : `不认 —— ${rec.reason}`}`;
    case '错误':
      return `错误：${rec.message}`;
    default:
      return `${rec.type}`;
  }
}

async function loadInputs(dir) {
  const files = await inspectInputs(dir);
  const sources = [];
  let networkValue = null;
  for (const file of files) {
    const text = await readFile(join(dir, file.name), 'utf8');
    if (file.name.endsWith('.route')) sources.push({ park: basename(file.name, '.route'), text });
    else if (file.name === 'network.json') networkValue = JSON.parse(text);
  }
  if (!sources.length) throw new Error('资料目录缺少 .route 线路声明');
  if (!networkValue) throw new Error('资料目录缺少 network.json');
  return { project: loadProject(sources), network: loadNetwork(networkValue) };
}

export async function run(dir, { routeFilter = null, ticketFilter = null } = {}) {
  const { project, network } = await loadInputs(dir);
  const session = createSession({ project, network });

  // 1) 线路编译：每条线路的候选行程或失败提示。
  const plans = new Map();
  for (const { park, name } of project.routeList()) {
    const key = `${park}.${name}`;
    if (routeFilter && key !== routeFilter && name !== routeFilter) continue;
    const resolved = project.resolve(key);
    const matcher = routeMatcher(resolved.ast);
    const itineraries = synthesize({
      legs: session.liveLegs(), entries: project.entries, profile: {}, matcher,
      orders: ['time', 'legs', 'passes'],
    });
    plans.set(key, {
      resolved,
      matcher,
      itineraries,
      hints: itineraries.length ? null : diagnose({
        ...session.diagnoseContext(), profile: {}, matcher,
        routeStations: collectStations(resolved.ast),
      }),
    });
  }

  // 2) 检票目标：每条线路的首选行程 × 每个目标的工件。
  const targets = [];
  for (const [key, plan] of plans) {
    for (const [readerName, reader] of Object.entries(network.readers)) {
      targets.push({
        route: key,
        reader: readerName,
        artifact: plan.itineraries.length
          ? compileArtifact(plan.itineraries[0], reader, readerName)
          : null,
      });
    }
  }

  // 3) 事件：生成及确认联票、关闭与重排。
  session.apply(network.events);

  // 4) 票面：逐段接续。
  const ticketViews = [];
  for (const [id, ticket] of session.tickets) {
    if (ticketFilter && id !== ticketFilter) continue;
    ticketViews.push({ id, ticket, continuity: session.continuityFor(id) });
  }

  return { project, network, session, plans, targets, ticketViews };
}

function print(report) {
  const lines = [];
  lines.push('== 线路与行程 ==');
  for (const [key, plan] of report.plans) {
    lines.push(`线路 ${key}`);
    if (plan.itineraries.length) {
      for (const itinerary of plan.itineraries) lines.push(...renderItinerary(itinerary));
    } else {
      lines.push('    无适用路径');
      lines.push(...renderHints(plan.hints));
    }
  }
  lines.push('== 检票目标 ==');
  for (const target of report.targets) {
    if (!target.artifact) lines.push(`    ${target.route} @ ${target.reader}：无行程，不能出票`);
    else lines.push(renderArtifact(`${target.route} @ ${target.reader}`, target.artifact));
  }
  lines.push('== 事件与联票 ==');
  for (const rec of report.session.records) lines.push(`    ${renderRecord(rec)}`);
  for (const { id, ticket, continuity } of report.ticketViews) {
    lines.push(`== 联票 ${id} 当前行程（${ticket.route} @ ${ticket.reader}）==`);
    const note = (leg) => (report.session.extraLive(leg) ? ' [已批准]' : ' [待批准]');
    lines.push(...renderItinerary(ticket.itinerary, '    ', note));
    for (const row of continuity) {
      const pass = row.pass != null ? ` ${row.pass}` : '';
      lines.push(`    [${row.state}] ${row.depart}→${row.arrive} ${row.from}→${row.to}${pass}${row.reason ? `：${row.reason}` : ''}`);
    }
    const last = ticket.punches.at(-1);
    if (last) lines.push(`    最后真实到达：${last.station} @ ${last.time}`);
  }
  return lines.join('\n');
}

function toJson(report) {
  return JSON.stringify({
    plans: [...report.plans.entries()].map(([key, plan]) => ({
      route: key,
      itineraries: plan.itineraries,
      hints: plan.hints,
    })),
    targets: report.targets,
    records: report.session.records,
    tickets: report.ticketViews.map(({ id, ticket, continuity }) => ({
      id,
      route: ticket.route,
      reader: ticket.reader,
      itinerary: ticket.itinerary,
      segments: ticket.segments,
      punches: ticket.punches,
      continuity,
    })),
  }, null, 2);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('--')).map((a) => a.split('=')[0]));
  const valueOf = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? null;
  const dir = args.find((a) => !a.startsWith('--')) ?? new URL('./inputs/', import.meta.url).pathname;
  try {
    const report = await run(dir, { routeFilter: valueOf('route'), ticketFilter: valueOf('ticket') });
    console.log(flags.has('--json') ? toJson(report) : print(report));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
