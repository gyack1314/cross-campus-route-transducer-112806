import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { continuity, diagnose } from './src/explain.mjs';
import { loadNetwork } from './src/network.mjs';
import { loadProject } from './src/project.mjs';
import { createSession } from './src/runtime.mjs';
import { collectStations } from './src/route-lang.mjs';
import { routeMatcher } from './src/synthesize.mjs';

const tourText = await readFile(fileURLToPath(new URL('./inputs/tour.route', import.meta.url)), 'utf8');
const netValue = JSON.parse(await readFile(fileURLToPath(new URL('./inputs/network.json', import.meta.url)), 'utf8'));

function makeCtx(routeName, profile = {}) {
  const project = loadProject([{ park: 'tour', text: tourText }]);
  const network = loadNetwork(netValue);
  const session = createSession({ project, network });
  const resolved = project.resolve(routeName);
  return {
    ...session.diagnoseContext(),
    profile,
    matcher: routeMatcher(resolved.ast),
    routeStations: collectStations(resolved.ast),
  };
}

test('无路径时指出可操作的放松方向：换班次、无障碍', () => {
  const hints = diagnose(makeCtx('combined', { accessible: true }));
  const kinds = hints.map((h) => h.kind);
  assert.ok(kinds.includes('换班次'), `应提示换班次：${kinds}`);
  assert.ok(kinds.includes('无障碍'), `应提示无障碍：${kinds}`);
  const missed = hints.find((h) => h.kind === '换班次');
  assert.match(missed.message, /service/);
});

test('未知标识：提示换标识', () => {
  const hints = diagnose(makeCtx('risky'));
  assert.equal(hints[0].kind, '换标识');
  assert.match(hints[0].message, /coupon/);
});

test('待批准边：提示等待运营方批准', () => {
  const hints = diagnose(makeCtx('emergency'));
  assert.ok(hints.some((h) => h.kind === '待批准'));
});

test('通道关闭：提示关闭的站点', () => {
  const project = loadProject([{ park: 'tour', text: tourText }]);
  const network = loadNetwork(netValue);
  const session = createSession({ project, network });
  session.close('shuttle', 18);
  const resolved = project.resolve('alternate');
  const hints = diagnose({
    ...session.diagnoseContext(),
    profile: {},
    matcher: routeMatcher(resolved.ast),
    routeStations: collectStations(resolved.ast),
  });
  const closed = hints.find((h) => h.kind === '通道关闭');
  assert.match(closed.message, /shuttle/);
});

test('入口可达条件：提示改变入口', () => {
  const project = loadProject([{
    park: 't',
    text: 'entry x side as Side stairs\nroute r = a x b',
  }]);
  const network = loadNetwork({
    legs: [
      { from: 'a', to: 'x', time: [0, 5], accessible: true, pass: null },
      { from: 'x', to: 'b', time: [6, 8], accessible: true, pass: null },
    ],
    readers: {},
  });
  const session = createSession({ project, network });
  const resolved = project.resolve('r');
  const hints = diagnose({
    ...session.diagnoseContext(),
    profile: { accessible: true },
    matcher: routeMatcher(resolved.ast),
    routeStations: collectStations(resolved.ast),
  });
  assert.ok(hints.some((h) => h.kind === '改变入口'), `应提示改变入口：${hints.map((h) => h.kind)}`);
});

test('逐段接续：已消费、须换走法、可继续', () => {
  const project = loadProject([{ park: 'tour', text: tourText }]);
  const network = loadNetwork(netValue);
  const session = createSession({ project, network });
  session.apply(network.events);
  const rows = session.continuityFor('T');
  assert.deepEqual(rows.map((r) => r.state), ['已消费', '须换走法', '须换走法']);
  assert.match(rows[0].reason, /17 于 service/);
  assert.match(rows[1].reason, /关闭/);
});

test('continuity 直接可用：时间断开也算须换走法', () => {
  const ticket = {
    itinerary: {
      legs: [
        { from: 'a', to: 'b', depart: 0, arrive: 5, pass: 'p1' },
        { from: 'b', to: 'c', depart: 4, arrive: 6, pass: null },
      ],
    },
    punches: [{ pass: 'p1', station: 'b', time: 5 }],
  };
  const rows = continuity(ticket, () => false);
  assert.equal(rows[0].state, '已消费');
  assert.equal(rows[1].state, '须换走法');
  assert.match(rows[1].reason, /错过启程/);
});
