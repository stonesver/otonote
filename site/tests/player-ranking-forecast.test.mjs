import assert from 'node:assert/strict';
import test from 'node:test';
import {cutoffProgress} from '../src/lib/player-ranking-points.mjs';
import {cutoffSeries} from '../src/lib/player-ranking-trends.mjs';

const now = Date.parse('2026-10-01T00:00:00Z');
const hour = 3_600_000;
const stamp = offset => new Date(now + offset * hour).toISOString();
function predict(history, remaining = 12) {
  const cutoffHistory = history.map(([offset, scores]) => ({
    observedAt:stamp(offset),
    cutoffs:Object.entries(scores).map(([rank, score]) => ({rank:Number(rank), score})),
  }));
  const cutoffs = cutoffHistory.at(-1).cutoffs.toReversed();
  return cutoffProgress({cutoffs, cutoffHistory, status:'available', observedAt:stamp(0), expiresAt:stamp(.25)},
    {startAt:stamp(-36), endAt:stamp(remaining)}, now);
}

test('longer measured trends damp a one-hour surge without changing the displayed hourly rate', () => {
  const history = Array.from({length:25}, (_, i) => [i - 24, {100:1000 + i * 10 + (i === 24 ? 90 : 0)}]);
  const [daily] = predict(history);
  const [medium] = predict(history.slice(-7));
  const [recent] = predict(history.slice(-2));
  for (const row of [daily, medium, recent]) assert.equal(row.hourly, 100);
  assert.equal(recent.projectedFinal, 1330 + 12 * 100);
  assert.equal(medium.projectedFinal, 1330 + 12 * 40);
  assert.equal(daily.projectedFinal, 1330 + 12 * 25);
  const [late] = predict(history, 1);
  assert.ok(late.projectedFinal - late.score > 25);
  assert.ok(late.projectedFinal - late.score < 100);
});

test('long windows gain weight gradually as observations fill their range', () => {
  const history = Array.from({length:10}, (_, i) => [i - 9, {100:1000 + i * 10 + (i === 9 ? 90 : 0)}]);
  const gain = hours => predict(history.slice(-hours - 1))[0].projectedFinal - 1180;
  assert.equal(gain(2), 12 * 100);
  // After three hours the 6h trend (40 PT/h) has just a quarter of its full weight.
  assert.equal(gain(3), 12 * 80);
  assert.equal(gain(6), 12 * 40);
  assert.equal(gain(8), gain(6));
  assert.ok(gain(9) < gain(8));
});

test('irregular samples use elapsed time, dropping pre-correction and out-of-range history', () => {
  const [row] = predict([[-25,{100:0}], [-20,{100:250}], [-8,{100:950}], [-6,{100:100}],
    [-3.25,{100:155}], [-2,{100:180}], [-.75,{100:205}], [-.2,{100:216}], [0,{100:220}]]);
  assert.equal(row.hourly, 20);
  assert.equal(row.projectedFinal, 460);
  assert.equal(row.samples[0].time, now - 20 * hour);
  const [flat] = predict([[-6,{100:100}], [-3,{100:180}], [-.5,{100:220}], [0,{100:220}]]);
  assert.equal(flat.hourly, 0);
  assert.equal(flat.projectedFinal, undefined);
});

test('rank correction pools cascading inversions across missing estimates and preserves actual readings', () => {
  const tiers = predict([[-1,{100:99, 500:80, 1000:79, 5000:10}], [0,{100:100, 500:90, 750:85, 1000:80, 5000:70}]], 2);
  assert.deepEqual(tiers.map(t => t.rank), [100, 500, 750, 1000, 5000]);
  assert.deepEqual(tiers.map(t => t.score), [100, 90, 85, 80, 70]);
  assert.deepEqual(tiers.map(t => t.hourly), [1, 10, undefined, 1, 60]);
  // Raw projections are 102, 110, missing, 82, 190.
  assert.deepEqual(tiers.map(t => t.projectedFinal), [121, 121, undefined, 121, 121]);
});

test('chart windows keep real timestamps and holes, and only project eligible ranks', () => {
  const tiers = predict([[-7,{100:300}], [-5,{100:340}], [-1,{100:420,500:120}],
    [-.5,{500:123}], [0,{100:440,500:130,1000:20}]]);
  const plot = period => cutoffSeries(tiers, now, now + 12 * hour, period);
  assert.deepEqual(plot(1)[0].samples.map(s => s.index), [2,4]);
  assert.deepEqual(plot(6)[0].samples.map(s => s.points), [340,420,440]);
  assert.equal(plot(24)[0].samples.length, 4);
  assert.deepEqual(plot('final').map(s => s.rank), [100,500]);
  assert.deepEqual(plot('final')[0].samples, [{time:now, points:440}, {time:now + 12 * hour, points:680}]);
  assert.equal(tiers[0].samples.length, 4);
});
