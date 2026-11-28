import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectStations, parseRouteFile, RouteSyntaxError } from './src/route-lang.mjs';

const tourText = await readFile(fileURLToPath(new URL('./inputs/tour.route', import.meta.url)), 'utf8');

test('解析内置声明：入口与四条线路', () => {
  const { entries, routes } = parseRouteFile(tourText, 'tour.route');
  assert.equal(entries.length, 4);
  assert.deepEqual(entries[0], { station: 'north', gate: 'main', alias: 'Hall', flags: [], line: 1 });
  assert.deepEqual([...routes.keys()], ['combined', 'alternate', 'emergency', 'risky']);
});

test('表达式结构：串接、可选其一、重复、空转接', () => {
  const { routes } = parseRouteFile(tourText, 'tour.route');
  const combined = routes.get('combined').ast;
  assert.equal(combined.type, 'seq');
  assert.equal(combined.parts[0].type, 'station');
  assert.equal(combined.parts[1].type, 'choice');
  assert.equal(combined.parts[1].options.length, 2);

  const risky = routes.get('risky').ast;
  assert.equal(risky.parts[1].type, 'star');
  assert.equal(risky.parts[1].body.type, 'choice');
  assert.equal(risky.parts[1].body.options[0].type, 'empty');
});

test('入口可带入口名与可达条件', () => {
  const { entries } = parseRouteFile('entry lab south-door as Lab stairs', 't');
  assert.deepEqual(entries, [{ station: 'lab', gate: 'south-door', alias: 'Lab', flags: ['stairs'], line: 1 }]);
});

test('跨园区引用记号', () => {
  const { routes } = parseRouteFile('route visit = beta.loop lab', 't');
  const ref = routes.get('visit').ast.parts[0];
  assert.deepEqual(ref, { type: 'ref', park: 'beta', name: 'loop' });
});

test('语法错误带出行号', () => {
  for (const bad of [
    'entry north',
    'route x = (a | b',
    'route x = a |',
    'route x = a ) b',
    'route x = ',
    'route bad.name = a',
    'entry a as b unknownflag',
    'hello world',
  ]) {
    assert.throws(() => parseRouteFile(bad, '样例'), RouteSyntaxError, bad);
    assert.throws(() => parseRouteFile(bad, '样例'), /样例:1:/, bad);
  }
});

test('注释与空行被忽略', () => {
  const { routes } = parseRouteFile('# 注释\n\nroute a = x y # 尾部注释\n', 't');
  assert.equal(routes.size, 1);
});

test('collectStations 收集全部站点标识', () => {
  const { routes } = parseRouteFile(tourText, 'tour.route');
  assert.deepEqual(
    collectStations(routes.get('combined').ast).sort(),
    ['bridge', 'ferry', 'lab', 'north', 'service'],
  );
});
