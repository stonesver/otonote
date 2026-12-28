import { searchArenaTeams } from './arena-team-search.mjs';
import { createArenaCandidateEvaluator, createArenaLuckWorkers } from './arena-team-parallel.mjs';
import { batchArenaProgress, packArenaSamples } from './arena-team-transfer.mjs';
import { calculationParallelism } from './calculation-worker-pool.mjs';
import { createCalculationScheduler } from './calculation-scheduler.mjs';
import { createLuckEvaluator } from './arena-luck-evaluator.mjs';
let luck;
self.onmessage = async ({ data: { type, requestId, payload, workers = 1, compactResult = false } }) => {
  if (type === 'stop') { luck?.stop(); return; }
  const memory = globalThis.navigator?.deviceMemory;
  const size = memory <= 2 ? 1 : Math.max(1, Math.min(calculationParallelism(), workers));
  const candidates = createArenaCandidateEvaluator({ size,
    createWorker: () => new Worker(new URL('./arena-team-task-worker.mjs', import.meta.url), { type: 'module' }) });
  try {
    if (type === 'continue') {
      const result = await luck.run();
      self.postMessage({ type: 'result', requestId, result }); return;
    }
    luck?.close(); luck = null;
    const yieldControl = createCalculationScheduler();
    const result = await searchArenaTeams(payload, { onProgress: batchArenaProgress(progress => self.postMessage({ type: 'progress', requestId, progress })),
      yieldControl, onLuckSession: session => { luck = session; },
      onSnapshot: result => self.postMessage({ type: 'snapshot', requestId, result }),
      luckOptions: { snapshotIntervalMs: 250, createEvaluator: input => {
        if (size === 1) { const evaluate = createLuckEvaluator(input); return { run: task => evaluate(task, { yieldControl }), width: 1, close() {} }; }
        return createArenaLuckWorkers(input, { size: Math.min(4, size),
          createWorker: () => new Worker(new URL('./arena-luck-task-worker.mjs', import.meta.url), { type: 'module' }) });
      } },
      evaluateCandidates: candidates.evaluate });
    if (compactResult && !luck) result.sampleBuffers = packArenaSamples(result.candidates);
    self.postMessage({ type: 'result', requestId, result }, result.sampleBuffers?.map(values => values.buffer) ?? []);
  } catch (error) { luck?.close(); self.postMessage({ type: 'error', requestId, error: error.message }); }
  finally { candidates.close(); }
};
