import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadNetwork } from './src/network.mjs';
import { loadProject } from './src/project.mjs';
import { createSession } from './src/runtime.mjs';

const tourText = await readFile(fileURLToPath(new URL('./inputs/tour.route', import.meta.url)), 'utf8');
const netValue = JSON.parse(await readFile(fileURLToPath(new URL('./inputs/network.json', import.meta.url)), 'utf8'));

function makeSession(value = netValue) {
  const project = loadProject([{ park: 'tour', text: tourText }]);
  const network = loadNetwork(value);
  return { session: createSession({ project, network }), network };
}

test('内置事件脚本：出票→检票→关闭→重排给出补票/撤销建议', () => {
  const { session, network } = makeSession();
  session.apply(network.events);
  assert.deepEqual(session.records.map((r) => r.type), ['出票', '检票', '关闭', '建议']);

  const issue = session.records[0];
  assert.equal(issue.ok, true);
  assert.deepEqual(issue.itinerary.passes, ['p1', 'p2']);

  const advice = session.records[3];
  assert.equal(advice.ok, false);
  assert.deepEqual(advice.补票, ['p3']);
  assert.deepEqual(advice.待批准, ['service>lab']);
  assert.deepEqual(advice.或撤销, ['p2']);

  const ticket = session.tickets.get('T');
  assert.equal(ticket.segments.find((s) => s.pass === 'p1').status, 'punched');
  assert.equal(ticket.segments.find((s) => s.pass === 'p2').status, 'fresh');
});

test('批准后重排：补票接续、旧段撤销、已消费范围不复活', () => {
  const { session } = makeSession();
  session.apply([
    ['issue', 'T', 'alternate', 'desk'],
    ['punch', 'T', 'p1', 'service', 17],
    ['close', 'shuttle', 18],
    ['approve', 'p3'],
    ['replan', 'T', 'desk'],
  ]);
  const replan = session.records.at(-1);
  assert.equal(replan.type, '重排');
  assert.equal(replan.ok, true);
  assert.equal(replan.锚点, 'service@17');
  assert.deepEqual(replan.补票, ['p3']);
  assert.deepEqual(replan.撤销, ['p2']);

  const ticket = session.tickets.get('T');
  assert.deepEqual(ticket.itinerary.legs.map((l) => `${l.from}>${l.to}`), ['north>service', 'service>lab']);
  assert.equal(ticket.itinerary.arrive, 39);
  assert.equal(ticket.segments.find((s) => s.pass === 'p1').status, 'punched');
  assert.equal(ticket.segments.find((s) => s.pass === 'p2').status, 'revoked');
  const p3 = ticket.segments.find((s) => s.pass === 'p3');
  assert.equal(p3.status, 'fresh');
  assert.equal(p3.supplementary, true);

  // 再次查询：已消费的 p1 不得复活，票台账中只有一条 p1
  session.replan('T', 'desk');
  assert.equal(ticket.segments.filter((s) => s.pass === 'p1').length, 1);
  assert.equal(ticket.segments.find((s) => s.pass === 'p1').status, 'punched');
  assert.ok(!ticket.itinerary.legs.some((l, i) => i > 0 && l.pass === 'p1'));
});

test('确认联票：各段入口都认凭证才通过', () => {
  const { session } = makeSession();
  session.apply([['issue', 'T', 'alternate', 'desk']]);
  let rec = session.confirm('T', 'tiny');
  assert.equal(rec.ok, false);
  assert.match(rec.reason, /shuttle/);

  session.apply([
    ['punch', 'T', 'p1', 'service', 17],
    ['close', 'shuttle', 18],
    ['approve', 'p3'],
    ['replan', 'T', 'desk'],
  ]);
  rec = session.confirm('T', 'tiny');
  assert.equal(rec.ok, true, '重排后行程落在 tiny 可识别范围内');
});

test('出票取决于各段入口：目标不认即不出票', () => {
  const { session } = makeSession();
  const rec = session.issue('W', 'combined', 'tiny');
  assert.equal(rec.ok, false);
  assert.match(rec.reason, /bridge/);
  assert.equal(session.tickets.has('W'), false);
});

test('未检票的票可以整体更换行程', () => {
  const network = {
    legs: [
      { from: 'a', to: 'b', time: [0, 5], accessible: true, pass: 'p1' },
      { from: 'b', to: 'c', time: [6, 8], accessible: true, pass: 'p2' },
      { from: 'a', to: 'd', time: [0, 4], accessible: true, pass: 'p3' },
      { from: 'd', to: 'c', time: [5, 7], accessible: true, pass: 'p4' },
    ],
    readers: { desk: { codes: ['a', 'b', 'c', 'd'], states: 10 } },
    events: [],
  };
  const project = loadProject([{ park: 't', text: 'route r = a (b | d) c' }]);
  const session = createSession({ project, network: loadNetwork(network) });
  session.apply([['issue', 'U', 'r', 'desk']]);
  assert.deepEqual(session.tickets.get('U').itinerary.passes, ['p3', 'p4']);

  session.apply([['close', 'd', 0], ['replan', 'U', 'desk']]);
  const rec = session.records.at(-1);
  assert.equal(rec.ok, true);
  assert.equal(rec.方式, '整体更换');
  const ticket = session.tickets.get('U');
  assert.deepEqual(ticket.itinerary.passes, ['p1', 'p2']);
  assert.equal(ticket.segments.find((s) => s.pass === 'p3').status, 'replaced');
  assert.equal(ticket.segments.find((s) => s.pass === 'p4').status, 'replaced');
});

test('检票校验：按序、入口、时间、不得重复消费', () => {
  const { session } = makeSession();
  session.apply([['issue', 'T', 'alternate', 'desk']]);
  assert.match(session.punch('T', 'p2', 'shuttle', 30).message, /按序/);
  assert.match(session.punch('T', 'p1', 'lab', 17).message, /到达入口是 service/);
  assert.match(session.punch('T', 'p1', 'service', 16).message, /之前不能检票/);
  assert.equal(session.punch('T', 'p1', 'service', 17).ok, true);
  assert.match(session.punch('T', 'p1', 'service', 17).message, /不能重复消费/);
  assert.match(session.punch('T', 'p9', 'service', 17).message, /不在联票/);
  assert.match(session.punch('X', 'p1', 'service', 17).message, /未知联票/);
});

test('重排后的凭证若目标不认则不采用', () => {
  const network = {
    legs: [
      { from: 'a', to: 'b', time: [0, 5], accessible: true, pass: 'p1' },
      { from: 'b', to: 'c', time: [6, 8], accessible: true, pass: 'p2' },
      { from: 'a', to: 'z', time: [0, 4], accessible: true, pass: 'p9' },
      { from: 'z', to: 'c', time: [5, 9], accessible: true, pass: null },
    ],
    readers: {
      desk: { codes: ['a', 'b', 'c'], states: 10 },
      wide: { codes: ['a', 'b', 'c', 'z'], states: 10 },
    },
    events: [],
  };
  const project = loadProject([{ park: 't', text: 'route r = a (b | z) c' }]);
  const session = createSession({ project, network: loadNetwork(network) });
  // 在 wide 出票（认 z），再在只认 a,b,c 的 desk 上重排：绕行 z 的方案不能采用
  session.apply([['issue', 'U', 'r', 'wide']]);
  assert.deepEqual(session.tickets.get('U').itinerary.passes, ['p1', 'p2']);
  session.apply([['close', 'b', 0]]);
  const rec = session.replan('U', 'desk');
  assert.equal(rec.ok, false);
  assert.match(rec.reason, /不认/);
  assert.deepEqual(session.tickets.get('U').itinerary.passes, ['p1', 'p2'], '原行程保持不变');
});
