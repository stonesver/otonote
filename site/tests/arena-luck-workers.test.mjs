import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { normalizePerformanceScenario } from '../../packages/scoring/scoring-rules/performance-scenarios.mjs';
import { createArenaLuckSearch } from '../src/lib/arena-luck-search.mjs';
import { createArenaLuckWorkers } from '../src/lib/arena-team-parallel.mjs';
import { fixture } from './fixtures/gekisou-skill-fixture.mjs';

function singleSong(samples) {
  const { rules, chart, draft } = fixture({ copies: 0 });
  return { rules, sourceRules: rules, fixedCandidate: { id: 'fixed', draft },
    context: { bandId: 1, musicType: 99, missions: [2, 2, 2], participantCount: 5 },
    songs: [{ trackId: chart.trackId, difficulty: chart.difficulty, weight: 1, chart }],
    performance: normalizePerformanceScenario({ profile: 'steady', samples }) };
}

function samplesFor({ candidate, start, end }, score) {
  const packed = new Float64Array((end - start) * 10);
  for (let i = start; i < end; i++) packed.set([score(i), 10, 100, 1, 10, 100, 1, 10, 100, 1], (i - start) * 10);
  return { id: candidate.id, rows: [{ power: 1, packed }] };
}

test('single-song workers preserve full serial reports including short final player blocks', async () => {
  const input = singleSong(5);
  const serial = createArenaLuckSearch(input, { now: () => 0 });
  const parallel = createArenaLuckSearch(input, { now: () => 0,
    createEvaluator: data => createArenaLuckWorkers(data, { size: 3, createWorker() {
      const worker = new Worker(new URL('./fixtures/arena-luck-worker.mjs', import.meta.url));
      return { postMessage: data => worker.postMessage(data), terminate: () => worker.terminate(),
        addEventListener: (type, fn) => worker.on(type, type === 'message' ? data => fn({ data }) : fn) };
    } }) });
  try {
    const result = await parallel.run();
    assert.deepEqual(result, await serial.run());
    assert.equal(result.sampling.total, 150);
    assert.equal(result.validation.status, 'agrees');
  } finally { parallel.close(); serial.close(); }
});

test('single-song refinement drains out-of-order tasks before pausing and resumes without repeats', async () => {
  const input = singleSong(3);
  const options = { now: () => 0 };
  const jobs = [], expected = [];
  let release, stopped = false;
  function createEvaluator(width, log) {
    return { width, close() {}, run(task) {
      const { phase, start, end } = task;
      log.push([phase, start, end]);
      const result = samplesFor(task, i => 1000 + i);
      if (width > 1 && !phase && start === 12) return new Promise(resolve => { release = () => resolve(result); });
      return Promise.resolve(result);
    } };
  }
  const serial = createArenaLuckSearch(input, { ...options, createEvaluator: () => createEvaluator(1, expected) });
  const parallel = createArenaLuckSearch(input, { ...options, createEvaluator: () => createEvaluator(4, jobs),
    yieldControl: async () => {
      if (release && !stopped) {
        assert.deepEqual(jobs.slice(-4).map(job => job[1]), [12, 18, 24, 30]);
        stopped = true;
        parallel.stop();
        release();
      }
    } });
  try {
    const paused = await parallel.run();
    assert.ok(paused.search.stopped);
    assert.equal(paused.sampling.total, 36);
    const continued = await parallel.run();
    assert.deepEqual(continued, await serial.run());
    assert.deepEqual(jobs, expected);
    assert.deepEqual(continued.candidates[0].songs[0].samples.slice(0, 36), paused.candidates[0].songs[0].samples);
  } finally { parallel.close(); serial.close(); }
});

test('pausing while teams fall out of contention finishes both shortlists and independent validation', async () => {
  const input = { ...singleSong(3), fixedCandidate: null, cardScope: 'reference' };
  const teams = new Map(), pauses = new Set();
  async function run(width) {
    const jobs = [];
    let stage;
    const session = createArenaLuckSearch(input, { candidateLimit: 1, neighbourLimit: 8, now: () => 0,
      createEvaluator: () => ({ width, close() {}, async run(task) {
        const { candidate, phase, start, end } = task;
        if (!teams.has(candidate.id)) teams.set(candidate.id, teams.size + 1);
        const order = teams.get(candidate.id);
        stage = phase === 1 ? 'validation' : start >= 36 ? 'finalists' : 'discovery';
        jobs.push([phase, order, start, end]);
        // New samples overturn the initial order at both refinement depths.
        return samplesFor(task, i => (i >= 12 && order % 4 === 0) || (i >= 36 && order % 3 === 0) ? 200 : 2000 - order);
      } }),
      onProgress({ phase, candidates, completed, total }) {
        if (width > 1 && candidates > 12 && ['luck-refine', 'luck-validate'].includes(phase) &&
            completed < total && !pauses.has(stage)) {
          pauses.add(stage);
          session.stop();
        }
      } });
    try {
      let result;
      do { result = await session.run(); } while (result.search.stopped);
      return { jobs: jobs.sort(), result };
    } finally { session.close(); }
  }
  const serial = await run(1), resumed = await run(4);
  assert.deepEqual([...pauses], ['discovery', 'finalists', 'validation']);
  assert.deepEqual(resumed, serial);
});

test('a failed parallel block aborts the search and closes the pool', async () => {
  let closed = false;
  const session = createArenaLuckSearch(singleSong(3), { comparisonMode: 'legacy',
    createEvaluator: () => ({ width: 4, close() { closed = true; }, async run(task) {
      if (task.start === 18) throw Error('invalid replay');
      return samplesFor(task, () => 1000);
    } }) });
  await assert.rejects(session.run(), /invalid replay/);
  assert.ok(closed);
});
