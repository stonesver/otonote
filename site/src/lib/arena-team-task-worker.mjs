import { evaluateArenaCandidates } from './arena-team-search.mjs';
import { createCalculationScheduler } from './calculation-scheduler.mjs';

let setup;
self.onmessage = async ({ data }) => {
  if (data.type === 'initialize') { setup = data.setup; return; }
  const { id, task } = data;
  const { screenRooms, ...batch } = task;
  try {
    const result = await evaluateArenaCandidates({ ...setup, ...batch }, { screenRooms, yieldControl: createCalculationScheduler(),
      onProgress: progress => self.postMessage({ id, type: 'progress', progress }) });
    self.postMessage({ id, type: 'result', result });
  } catch (error) { self.postMessage({ id, type: 'error', message: error.message }); }
};
