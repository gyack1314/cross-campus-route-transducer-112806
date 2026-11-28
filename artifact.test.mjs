import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileArtifact, statesOf } from './src/artifact.mjs';
import { loadNetwork } from './src/network.mjs';
import { loadProject } from './src/project.mjs';
import { routeMatcher, synthesize } from './src/synthesize.mjs';

const tourText = await readFile(fileURLToPath(new URL('./inputs/tour.route', import.meta.url)), 'utf8');
const netValue = JSON.parse(await readFile(fileURLToPath(new URL('./inputs/network.json', import.meta.url)), 'utf8'));
const project = loadProject([{ park: 'tour', text: tourText }]);
const network = loadNetwork(netValue);

function firstItinerary(routeName) {
  return synthesize({
    legs: network.legs,
    entries: project.entries,
    profile: {},
    matcher: routeMatcher(project.resolve(routeName).ast),
  })[0];
}

test('状态数口径：到访站数 + 一次性票段数', () => {
  const alternate = firstItinerary('alternate');
  assert.equal(statesOf(alternate.legs), 4 + 2);
});

test('展台认全部入口且状态充足：可出票', () => {
  const artifact = compileArtifact(firstItinerary('alternate'), network.readers.desk, 'desk');
  assert.equal(artifact.ok, true);
  assert.equal(artifact.partial, false);
  assert.equal(artifact.statesNeeded, 6);
  assert.equal(artifact.statesLimit, 20);
});

test('离线检票器：可保留一部分行程，但不能出票', () => {
  const artifact = compileArtifact(firstItinerary('alternate'), network.readers.tiny, 'tiny');
  assert.equal(artifact.ok, false);
  assert.equal(artifact.partial, true);
  assert.deepEqual(artifact.covered.map((l) => l.to), ['service']);
  assert.equal(artifact.uncovered.length, 2);
  assert.match(artifact.reason, /shuttle/);
  assert.match(artifact.reason, /状态数超出/);
});

test('不能只看起点设备：中间入口不认即不能出票', () => {
  // combined 经 bridge；tiny 认 north 但不认 bridge
  const artifact = compileArtifact(firstItinerary('combined'), network.readers.tiny, 'tiny');
  assert.equal(artifact.ok, false);
  assert.equal(artifact.partial, false, '第二站就不认，连前缀也保不住');
  assert.deepEqual(artifact.missing, ['bridge']);
});

test('状态数恰好等于上限仍可出票', () => {
  const proj = loadProject([{ park: 't', text: 'route r = a b' }]);
  const net = loadNetwork({
    legs: [{ from: 'a', to: 'b', time: [0, 5], accessible: true, pass: 'p1' }],
    readers: { r: { codes: ['a', 'b'], states: 3 } },
  });
  const itinerary = synthesize({
    legs: net.legs, entries: proj.entries, profile: {},
    matcher: routeMatcher(proj.resolve('r').ast),
  })[0];
  const artifact = compileArtifact(itinerary, net.readers.r, 'r');
  assert.equal(artifact.ok, true);
  assert.equal(artifact.statesNeeded, 3);
});
