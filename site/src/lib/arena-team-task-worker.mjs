import { createArenaEvaluationCache, evaluateArenaCandidates } from './arena-team-search.mjs';
import { batchArenaProgress, packArenaSamples } from './arena-team-transfer.mjs';

let setup, cache;
self.onmessage = async ({ data }) => {
  if (data.type === 'initialize') { setup = data.setup; cache = createArenaEvaluationCache(); return; }
  const { id, task } = data;
  const { screenRooms, ...batch } = task;
  try {
    // The pool sends one batch at a time. Cancellation terminates this worker.
    const result = await evaluateArenaCandidates({ ...setup, ...batch }, { screenRooms, cache,
      onProgress: batchArenaProgress(progress => self.postMessage({ id, type: 'progress', progress })) });
    if (!screenRooms) result.sampleBuffers = packArenaSamples(result.evaluated);
    self.postMessage({ id, type: 'result', result }, result.sampleBuffers?.map(values => values.buffer) ?? []);
  } catch (error) { self.postMessage({ id, type: 'error', message: error.message }); }
};
