import test from 'node:test';
import assert from 'node:assert/strict';
import {
  packArenaSamples, restoreArenaResult, batchArenaProgress, createArenaResultCache
} from '../src/lib/arena-team-transfer.mjs';

function report(missionType, participants) {
  return { candidates: ['first', 'second'].map((id, i) => ({
    id,
    songs: [0, 1].map(s => {
      const sections = [1, 2, 3].map(index => ({
        index, missionType, noteScore: 2 ** 32 + i * 7 + s + index,
        just: missionType === 3 ? index : 0, combo: missionType === 1 ? 700 + index : 0,
        luckPoints: 0, perfectCount: 90,
        bonuses: Array.from({ length: participants }, (_, r) => 50000 - 50 * r)
      }));
      return {
        power: 999991, samples: Array.from({ length: 120 }, (_, k) => ({
          noteScore: 2 ** 34 + k, sections: k % 2 ? sections : [sections[0], { ...sections[1], perfectCount: 89 }, sections[2]]
        })), contest: { score: 1200000.25 }
      };
    })
  })) };
}

function transfer(data) {
  const result = structuredClone(data);
  result.sampleBuffers = packArenaSamples(result.candidates);
  return structuredClone(result, { transfer: result.sampleBuffers.map(values => values.buffer) });
}

test('COMBO and JUST reports retain every team, song, order and tie breaker after transfer', () => {
  for (const [mission, participants] of [[1, 5], [3, 2]]) {
    const source = report(mission, participants);
    const wire = transfer(source);
    const restored = restoreArenaResult(wire);
    assert.equal(JSON.stringify(restored), JSON.stringify(source));
    const samples = restored.candidates[0].songs[0].samples;
    assert.equal(samples[0].sections[0], samples[1].sections[0]);
    assert.notEqual(samples[0].sections[1], samples[1].sections[1]);
  }
});

test('only an identical completed request can reuse the last report, with independent visible data', () => {
  const request = createArenaResultCache();
  const payload = { rules: { release: 1 }, stage: { participantCount: 5 }, profile: { level: 1 },
    performanceScenario: { seed: 70 }, songs: [{ weight: 1, chart: { notes: [1, 2] } }], skillPreferences: { count: 1 } };
  const source = report(1, 5), current = request(payload).complete(transfer(source));
  current.candidates[0].songs[1].samples[50].sections[0].bonuses[0] = -1;
  current.candidates.reverse();
  assert.deepEqual(request(structuredClone(payload)).cached, source);
  for (const mutate of [
    p => p.rules.release++, p => p.profile.level++, p => p.stage.participantCount--,
    p => p.performanceScenario.seed++, p => p.songs[0].weight++, p => p.songs[0].chart.notes.reverse(),
    p => p.skillPreferences.count++
  ]) {
    request(payload).complete(transfer(source));
    const other = structuredClone(payload);
    mutate(other);
    assert.equal(request(other).cached, null);
    assert.equal(request(payload).cached, null);
  }
});

test('a late completion cannot replace a newer request', () => {
  const request = createArenaResultCache();
  const previous = request({ seed: 1 });
  const current = request({ seed: 2 });
  current.complete({ id: 'current' });
  previous.complete({ id: 'stale' });
  assert.deepEqual(request({ seed: 2 }).cached, { id: 'current' });
});

test('paused LUCK searches must resume in their worker before becoming reusable', () => {
  const request = createArenaResultCache(), payload = { stage: { missions: [2, 2, 2] } };
  for (const search of [{ stopped: true }, { canContinue: true }]) {
    request(payload).complete({ search });
    assert.equal(request(payload).cached, null);
  }
  const done = { search: { stopped: false, canContinue: false }, candidates: [{ id: 'first' }] };
  request(payload).complete(done).candidates.pop();
  assert.deepEqual(request(payload).cached, done);
});

test('progress coalesces within each round and preserves phase changes and completion', () => {
  const sent = [];
  let clock = 0;
  const progress = batchArenaProgress(p => sent.push(p.completed), () => clock);
  for (let completed = 1; completed <= 100; completed++) {
    clock++;
    progress({ completed, total: 100, phase: 'evaluate' });
  }
  progress({ phase: 'combo-refine', round: 1, completed: 2, total: 80 });
  progress({ phase: 'combo-refine', round: 2, completed: 3, total: 80 });
  assert.deepEqual(sent, [1, 51, 100, 2, 3]);
});
