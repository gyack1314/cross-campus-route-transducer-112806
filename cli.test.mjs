import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const inputs = fileURLToPath(new URL('./inputs/', import.meta.url));
const examples = fileURLToPath(new URL('./examples/', import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

test('内置资料：完整报告与事件轨迹', () => {
  const got = run([inputs]);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /== 线路与行程 ==/);
  assert.match(got.stdout, /== 检票目标 ==/);
  assert.match(got.stdout, /== 事件与联票 ==/);
  assert.match(got.stdout, /线路 tour\.alternate/);
  assert.match(got.stdout, /建议 T：当前无法继续；补票 p3；待批准 service>lab；或撤销 p2/);
  assert.match(got.stdout, /最后真实到达：service @ 17/);
});

test('示例项目：跨园区引用、补票接续、确认联票', () => {
  const got = run([examples]);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /线路 alpha\.visit/);
  assert.match(got.stdout, /出票 W：失败 —— 设备不识别入口标识：lab/);
  assert.match(got.stdout, /重排 V：接续重排（锚点 hall@10），补票 a9，撤销 a2、a3/);
  assert.match(got.stdout, /确认 V @ booth：各段入口均认凭证/);
});

test('--json 输出可解析且结构完整', () => {
  const got = run([inputs, '--json']);
  assert.equal(got.status, 0, got.stderr);
  const report = JSON.parse(got.stdout);
  assert.ok(Array.isArray(report.plans));
  assert.ok(Array.isArray(report.targets));
  assert.ok(Array.isArray(report.records));
  const t = report.tickets.find((ticket) => ticket.id === 'T');
  assert.equal(t.route, 'alternate');
  assert.deepEqual(t.punches, [{ pass: 'p1', station: 'service', time: 17 }]);
  assert.deepEqual(t.continuity.map((row) => row.state), ['已消费', '须换走法', '须换走法']);
});

test('--route 只展开指定线路', () => {
  const got = run([inputs, '--route=tour.alternate']);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /tour\.alternate/);
  assert.ok(!got.stdout.includes('tour.combined'));
});

test('资料目录缺失或损坏时退出码为 1', () => {
  const got = run(['/no/such/dir']);
  assert.equal(got.status, 1);
  assert.ok(got.stderr.length > 0);
});
