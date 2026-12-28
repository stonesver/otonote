import { createCalculationWorkerPool } from './calculation-worker-pool.mjs';
import { restoreArenaBatch } from './arena-team-transfer.mjs';
import { createArenaEvaluationCache, evaluateArenaCandidates } from './arena-team-search.mjs';

/** One pool per search. Only teams and precision change between COMBO rounds. */
export function createArenaCandidateEvaluator({ size, createWorker }) {
  const cache = createArenaEvaluationCache();
  let pool;
  async function evaluate(input, { onProgress, yieldControl, screenRooms } = {}) {
    if (size < 2) return evaluateArenaCandidates(input, { onProgress, yieldControl, screenRooms, cache });
    const { candidates, scorePrecision, ...setup } = input;
    // One thread is the search worker. Keep the lower memory cap when
    // retaining more than 32 chart/player combinations across refinements.
    const large = input.songs.length * input.performance.samples > 32;
    const threads = input.mission === 1 ? Math.min(size, large ? 2 : 8) : Math.min(size, large ? 3 : 6);
    pool ??= createCalculationWorkerPool({ size: threads - 1, createWorker: () => {
      const worker = createWorker();
      worker.postMessage({ type: 'initialize', setup });
      return worker;
    } });
    const width = Math.ceil(candidates.length / threads), chunks = [];
    for (let i = 0; i < candidates.length; i += width) chunks.push(candidates.slice(i, i + width));
    const completed = chunks.map(() => 0);
    const results = await Promise.all(chunks.map((teams, i) => {
      const update = progress => {
        completed[i] = progress.completed;
        onProgress?.({ ...progress, completed: completed.reduce((a, b) => a + b, 0),
          total: candidates.length * input.songs.length, candidates: candidates.length, workers: chunks.length });
      };
      return i === chunks.length - 1
        ? evaluateArenaCandidates({ ...input, candidates: teams }, { onProgress: update, yieldControl, screenRooms, cache })
        : pool.run({ candidates: teams, scorePrecision, screenRooms }, update).then(restoreArenaBatch);
    }));
    return { evaluated: results.flatMap(r => r.evaluated), omitted: results.flatMap(r => r.omitted) };
  }
  return { evaluate, close: () => pool?.close() };
}

// Keep the original song indices for the seeded sample plan. Assign each
// chart to a fixed pool so long searches cannot warm every chart in every
// worker. A single-song stage can still use all available workers.
export function createArenaLuckWorkers({ rules, context, songs, performance }, { size, createWorker }) {
  const count = Math.min(songs.length, size);
  const pools = Array.from({ length: count }, (_, index) => {
    const selected = songs.map((song, i) => i % count === index ? song : null);
    return createCalculationWorkerPool({
      size: Math.ceil((size - index) / count),
      createWorker: () => {
        const worker = createWorker();
        worker.postMessage({ type: 'initialize', input: { rules, context, songs: selected, performance } });
        return worker;
      }
    });
  });
  return {
    width: size,
    run: task => pools[task.songIndex % count].run(task),
    close: () => pools.forEach(pool => pool.close())
  };
}
