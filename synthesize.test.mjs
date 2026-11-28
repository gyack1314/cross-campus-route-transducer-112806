import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadNetwork } from './src/network.mjs';
import { loadProject } from './src/project.mjs';
import { routeMatcher, synthesize } from './src/synthesize.mjs';

const root = new URL('./', import.meta.url);
const tourText = await readFile(fileURLToPath(new URL('./inputs/tour.route', import.meta.url)), 'utf8');
const netValue = JSON.parse(await readFile(fileURLToPath(new URL('./inputs/network.json', import.meta.url)), 'utf8'));

const project = loadProject([{ park: 'tour', text: tourText }]);
const network = loadNetwork(netValue);

function plan(routeName, overrides = {}) {
  return synthesize({
    legs: network.legs,
    entries: project.entries,
    profile: {},
    matcher: routeMatcher(project.resolve(routeName).ast),
    ...overrides,
  });
}

test('串接与可选其一：combined 只能经 bridge，ferry 分支错过末班', () => {
  const [itinerary] = plan('combined');
  assert.equal(itinerary.arrive, 30);
  assert.deepEqual(itinerary.legs.map((l) => l.to), ['bridge', 'lab']);
  assert.deepEqual(itinerary.passes, ['p1', 'p2']);
  // service→ferry 16 启程，而 17 才到 service：该分支不得出现
  assert.ok(!itinerary.legs.some((l) => l.to === 'ferry'));
});

test('alternate 全程接续，免段不计票段', () => {
  const [itinerary] = plan('alternate');
  assert.equal(itinerary.arrive, 38);
  assert.deepEqual(itinerary.passes, ['p1', 'p2']);
  assert.equal(itinerary.legs.length, 3);
  assert.equal(itinerary.legs[2].pass, null);
});

test('无障碍旅客：combined 无可行行程（台阶连廊与错过班次）', () => {
  assert.equal(plan('combined', { profile: { accessible: true } }).length, 0);
  // alternate 全程无障碍
  assert.equal(plan('alternate', { profile: { accessible: true } }).length, 1);
});

test('待批准边：emergency 批准前无解，批准后走通', () => {
  assert.equal(plan('emergency').length, 0);
  const withExtra = plan('emergency', { legs: [...network.legs, ...network.extra] });
  assert.equal(withExtra.length, 1);
  assert.equal(withExtra[0].arrive, 39);
  assert.deepEqual(withExtra[0].passes, ['p1', 'p3']);
});

test('未知标识的循环分支自然失效，不凭空生成行程', () => {
  assert.equal(plan('risky').length, 0);
});

test('重复结构：每轮须真实乘行，一次性票段限制轮数', () => {
  const net = loadNetwork({
    legs: [
      { from: 'a', to: 'x', time: [0, 5], accessible: true, pass: 'p1' },
      { from: 'x', to: 'b', time: [6, 8], accessible: true, pass: null },
    ],
    readers: {},
  });
  const proj = loadProject([{ park: 't', text: 'route loop = a x* b' }]);
  const found = synthesize({
    legs: net.legs, entries: proj.entries, profile: {},
    matcher: routeMatcher(proj.resolve('loop').ast),
  });
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].legs.map((l) => `${l.from}>${l.to}`), ['a>x', 'x>b']);

  // 循环回程存在时也不允许反复：p2 只能消费一次
  const net2 = loadNetwork({
    legs: [
      { from: 'a', to: 'x', time: [0, 5], accessible: true, pass: 'p1' },
      { from: 'x', to: 'x', time: [6, 7], accessible: true, pass: 'p2' },
      { from: 'x', to: 'b', time: [8, 10], accessible: true, pass: null },
    ],
    readers: {},
  });
  const found2 = synthesize({
    legs: net2.legs, entries: proj.entries, profile: {},
    matcher: routeMatcher(proj.resolve('loop').ast),
  });
  assert.ok(found2.length >= 1);
  for (const itinerary of found2) {
    const seen = itinerary.legs.filter((l) => l.pass != null).map((l) => l.pass);
    assert.equal(new Set(seen).size, seen.length, '一次性票段不得重复消费');
  }
});

test('空转接合法且不生成票段或优惠', () => {
  const proj = loadProject([{ park: 't', text: 'route promo = a (empty | coupon)* b' }]);
  const net = loadNetwork({
    legs: [{ from: 'a', to: 'b', time: [0, 5], accessible: true, pass: 'p1' }],
    readers: {},
  });
  const found = synthesize({
    legs: net.legs, entries: proj.entries, profile: {},
    matcher: routeMatcher(proj.resolve('promo').ast),
  });
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].passes, ['p1']);
  assert.equal(found[0].legs.length, 1, '空转接不得凭循环叠加');
});

test('走法需要重复使用一次性票段时无解', () => {
  const proj = loadProject([{ park: 't', text: 'route r = a x a b' }]);
  const net = loadNetwork({
    legs: [
      { from: 'a', to: 'x', time: [0, 5], accessible: true, pass: 'p1' },
      { from: 'x', to: 'a', time: [6, 9], accessible: true, pass: 'p1' },
      { from: 'a', to: 'b', time: [10, 12], accessible: true, pass: null },
    ],
    readers: {},
  });
  const found = synthesize({
    legs: net.legs, entries: proj.entries, profile: {},
    matcher: routeMatcher(proj.resolve('r').ast),
  });
  assert.equal(found.length, 0);
});

test('不同偏好给出不同有效行程', () => {
  const proj = loadProject([{ park: 't', text: 'route r = a (m | empty) b' }]);
  const net = loadNetwork({
    legs: [
      { from: 'a', to: 'b', time: [0, 20], accessible: true, pass: null },
      { from: 'a', to: 'm', time: [0, 5], accessible: true, pass: 'p1' },
      { from: 'm', to: 'b', time: [6, 10], accessible: true, pass: 'p2' },
    ],
    readers: {},
  });
  const found = synthesize({
    legs: net.legs, entries: proj.entries, profile: {},
    matcher: routeMatcher(proj.resolve('r').ast),
  });
  assert.equal(found.length, 2);
  const fastest = found.find((i) => i.label === '最快到达');
  assert.equal(fastest.arrive, 10);
  assert.deepEqual(fastest.passes, ['p1', 'p2']);
  const direct = found.find((i) => i !== fastest);
  assert.equal(direct.arrive, 20);
  assert.deepEqual(direct.passes, []);
});
