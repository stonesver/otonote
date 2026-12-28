// Replay a local Arena worker payload in Chromium. Only timings, counts and
// digests leave the browser. No game service or live content server is needed.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  input: { type: 'string' }, root: { type: 'string', default: resolve(import.meta.dirname, '..') },
  compare: { type: 'string' }, workers: { type: 'string' }, runs: { type: 'string', default: '1' }
} });
if (!values.input) throw Error('Supply --input with a local Arena search payload');
const runs = Number(values.runs), workers = values.workers && Number(values.workers);
if (!Number.isSafeInteger(runs) || runs < 1 || (values.workers && (!Number.isSafeInteger(workers) || workers < 1))) {
  throw Error('Expected positive integer counts for --runs and --workers');
}
const input = readFileSync(values.input);
const inputHash = createHash('sha256').update(input).digest('hex');
const baseline = values.compare && JSON.parse(readFileSync(values.compare));
if (baseline && baseline.inputHash !== inputHash) throw Error('Different Arena payloads');

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { buildSync } = createRequire(new URL('../site/package.json', import.meta.url))('esbuild');
const lib = resolve(values.root, 'site/src/lib');
const modules = ['arena-team-worker', 'arena-team-task-worker', 'arena-luck-task-worker', 'calculation-worker-pool'];
const compact = existsSync(resolve(lib, 'arena-team-transfer.mjs'));
if (compact) modules.push('arena-team-transfer');
const files = new Map(modules.map(name => {
  const file = name + '.mjs';
  const build = buildSync({ entryPoints: [resolve(lib, file)], write: false, platform: 'browser', bundle: true, format: 'esm', minify: true });
  return ['/' + file, build.outputFiles[0].contents];
}));

async function measure({ workers, compact, inputText }) {
  const payload = JSON.parse(inputText);
  const { calculationParallelism } = await import('/calculation-worker-pool.mjs');
  const cache = compact ? (await import('/arena-team-transfer.mjs')).createArenaResultCache() : null;
  workers ??= calculationParallelism();
  let progress = 0, snapshots = 0, firstMs;
  const start = performance.now();
  const lookup = cache?.(payload);
  const worker = new Worker('/arena-team-worker.mjs', { type: 'module' });
  const result = await new Promise((resolve, reject) => {
    worker.onerror = e => reject(Error(e.message));
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') progress++;
      if (data.type === 'error') reject(Error(data.error));
      if (data.type === 'snapshot' && data.result.candidates.length) {
        snapshots++;
        firstMs ??= performance.now() - start;
      }
      if (data.type === 'result') resolve(data.result);
    };
    worker.postMessage({ requestId: 1, payload, workers, compactResult: compact });
  });
  const { candidates, ...metadata } = lookup ? lookup.complete(result) : result;
  const totalMs = performance.now() - start;
  worker.terminate();
  let reuseMs;
  if (cache && !metadata.search?.canContinue && !metadata.search?.stopped) {
    const again = performance.now();
    const repeat = cache(payload).cached;
    if (repeat.candidates[0].id !== candidates[0].id) throw Error('Unexpected cached winner');
    reuseMs = performance.now() - again;
  }

  // Hash one candidate at a time. Large pools can exceed the maximum string
  // length if the whole report is serialized at once. Preserve sample order.
  const digest = async row => {
    const bytes = new TextEncoder().encode(JSON.stringify(row));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
  };
  if (metadata.search) delete metadata.search.elapsedMs;
  const rows = [];
  for (const candidate of candidates) rows.push(await digest(candidate));
  return { totalMs, reuseMs, firstMs: firstMs ?? totalMs, progress, snapshots, workers, cores: navigator.hardwareConcurrency,
    memory: navigator.deviceMemory, teams: rows.length, resultHash: await digest([metadata, rows]) };
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE });
// Nested module workers must also load their scripts. Serve only the bundles
// on loopback and send the private payload directly to the isolated page.
const server = createServer((request, response) => {
  if (request.url === '/') return response.end('<!doctype html>');
  if (!files.has(request.url)) return response.writeHead(404).end();
  response.writeHead(200, { 'Content-Type': 'text/javascript' });
  response.end(files.get(request.url));
});
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + server.address().port);
  const inputText = input.toString();
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const sample = await page.evaluate(measure, { workers, compact, inputText });
    const expected = baseline ?? samples[0];
    if (expected && sample.resultHash !== expected.resultHash) throw Error('Arena report differs from the reference run');
    samples.push(sample);
  }
  const { workers: requested, cores, memory, teams, resultHash } = samples[0];
  console.log(JSON.stringify({ browser: browser.version(), cores, memory, requested, teams, inputHash, resultHash,
    runs: samples.map(({ totalMs, firstMs, reuseMs, progress, snapshots }) => ({ totalMs, firstMs, reuseMs, progress, snapshots })) }, null, 2));
} finally {
  server.close();
  await browser.close();
}
