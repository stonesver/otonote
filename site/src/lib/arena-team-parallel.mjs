import { createCalculationWorkerPool } from './calculation-worker-pool.mjs';
import { evaluateArenaCandidates } from './arena-team-search.mjs';

/** One pool per search. Only teams and precision change between COMBO rounds. */
export function createArenaCandidateEvaluator({ size, createWorker }) {
  let pool;
  async function evaluate(input, { onProgress, yieldControl } = {}) {
    if (size < 2) return evaluateArenaCandidates(input, { onProgress, yieldControl });
    const { candidates, scorePrecision, ...setup } = input;
    // The search worker can score one chunk itself. Bound the extra chart
    // and replay heaps while COMBO retains incumbents across refinements.
    const threads = input.mission === 1 ? 2 : size;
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
        ? evaluateArenaCandidates({ ...input, candidates: teams }, { onProgress: update, yieldControl })
        : pool.run({ candidates: teams, scorePrecision }, update);
    }));
    return { evaluated: results.flatMap(r => r.evaluated), omitted: results.flatMap(r => r.omitted) };
  }
  return { evaluate, close: () => pool?.close() };
}
