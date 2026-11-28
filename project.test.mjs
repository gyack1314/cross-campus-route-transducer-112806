import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadProject } from './src/project.mjs';
import { collectStations } from './src/route-lang.mjs';

test('载入多个园区并解析跨园区引用', () => {
  const project = loadProject([
    { park: 'beta', text: 'route loop = plaza hall theater' },
    { park: 'alpha', text: 'route visit = beta.loop lab' },
  ]);
  const resolved = project.resolve('alpha.visit');
  assert.equal(resolved.park, 'alpha');
  assert.deepEqual(collectStations(resolved.ast), ['plaza', 'hall', 'theater', 'lab']);
});

test('裸标识优先解析为本园区线路', () => {
  const project = loadProject([
    { park: 'a', text: 'route base = x y\nroute ext = base z' },
  ]);
  assert.deepEqual(collectStations(project.resolve('ext').ast), ['x', 'y', 'z']);
});

test('裸线路名按载入顺序跨园区查找，也可用 园区.线路 指定', () => {
  const project = loadProject([
    { park: 'a', text: 'route r = x' },
    { park: 'b', text: 'route r = y' },
  ]);
  assert.deepEqual(collectStations(project.resolve('r').ast), ['x']);
  assert.deepEqual(collectStations(project.resolve('b.r').ast), ['y']);
});

test('未知引用与循环引用报错', () => {
  const project = loadProject([{ park: 'a', text: 'route r = nowhere' }]);
  // nowhere 不是线路也不是站点时会按站点处理；真正的未知线路引用：
  const p2 = loadProject([{ park: 'a', text: 'route r = b.q' }]);
  assert.throws(() => p2.resolve('r'), /未知园区声明：b/);
  assert.throws(() => project.resolve('missing'), /未知线路/);

  const cyclic = loadProject([{ park: 'a', text: 'route x = y\nroute y = x' }]);
  assert.throws(() => cyclic.resolve('x'), /循环引用/);
});

test('入口合并：一致声明去重，冲突报错', () => {
  const ok = loadProject([
    { park: 'a', text: 'entry plaza as Gate stairs\nroute r = plaza' },
    { park: 'b', text: 'entry plaza as Gate stairs' },
  ]);
  assert.equal(ok.entries.get('plaza').length, 1);
  assert.equal(ok.entries.get('plaza')[0].stairs, true);

  assert.throws(
    () => loadProject([
      { park: 'a', text: 'entry plaza as Gate stairs' },
      { park: 'b', text: 'entry plaza as Gate' },
    ]),
    /入口声明冲突：plaza/,
  );
});

test('routeList 按载入顺序列出全部线路', () => {
  const project = loadProject([
    { park: 'a', text: 'route r1 = x\nroute r2 = y' },
    { park: 'b', text: 'route r3 = z' },
  ]);
  assert.deepEqual(
    project.routeList(),
    [{ park: 'a', name: 'r1' }, { park: 'a', name: 'r2' }, { park: 'b', name: 'r3' }],
  );
});
