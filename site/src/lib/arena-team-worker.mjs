import { searchArenaTeams } from './arena-team-search.mjs';
import { createArenaCandidateEvaluator, createArenaLuckWorkers } from './arena-team-parallel.mjs';
import { createCalculationScheduler } from './calculation-scheduler.mjs';
import { createLuckEvaluator } from './arena-luck-evaluator.mjs';
let luck;
self.onmessage = async ({ data: { type, requestId, payload, workers = 1 } }) => {
  if (type === 'stop') { luck?.stop(); return; }
  const memory = globalThis.navigator?.deviceMemory;
  const size = memory <= 2 ? 1 : Math.max(1, Math.min(4, workers));
  const candidates = createArenaCandidateEvaluator({ size,
    createWorker: () => new Worker(new URL('./arena-team-task-worker.mjs', import.meta.url), { type: 'module' }) });
  try {
    if (type === 'continue') {
      const result = await luck.run();
      self.postMessage({ type: 'result', requestId, result }); return;
    }
    luck?.close(); luck = null;
    const yieldControl = createCalculationScheduler();
    const result = await searchArenaTeams(payload, { onProgress: progress => self.postMessage({ type: 'progress', requestId, progress }),
      yieldControl, onLuckSession: session => { luck = session; },
      onSnapshot: result => self.postMessage({ type: 'snapshot', requestId, result }),
      luckOptions: { createEvaluator: input => {
        if (size === 1) { const evaluate = createLuckEvaluator(input); return { run: task => evaluate(task, { yieldControl }), width: 1, close() {} }; }
        return createArenaLuckWorkers(input, { size,
          createWorker: () => new Worker(new URL('./arena-luck-task-worker.mjs', import.meta.url), { type: 'module' }) });
      } },
      evaluateCandidates: candidates.evaluate });
    self.postMessage({ type: 'result', requestId, result });
  } catch (error) { luck?.close(); self.postMessage({ type: 'error', requestId, error: error.message }); }
  finally { candidates.close(); }
};
