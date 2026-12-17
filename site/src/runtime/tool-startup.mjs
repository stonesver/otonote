import {deferredTeamCards,needsTeamCards} from '../lib/fixed-team-inputs.mjs';

export const toolTags = ['personal-growth-workbench', 'team-draft-workbench',
  'scoring-research-workbench', 'live2d-workbench', 'song-ranking',
  'event-efficiency-tool', 'team-center', 'arena-team-workbench', 'gacha-history-tool'];
// Component display:grid/flex rules must not override the initial hidden state.
export const toolPendingStyle = '[data-tool-pending] { display: none !important; }';

// Bootstrap and interaction modules are separate bundles; share parsed data
// through the owning DOM node without another stringify/parse of the rules.
const toolJson = Symbol.for('ournotes.tool.json.v1');
const directJson = '[data-team-draft-data],[data-scoring-research-data],[data-event-inputs],[data-ap-inputs],[data-arena-data],[data-personal-growth-data]';
// Browser-rendered templates and their workbenches share a document. Keep
// inputs out of HTML and bind them before custom elements can connect.
export function teamToolJson(locals, value) {
  if (!locals.teamInputs) return JSON.stringify(value).replaceAll('<', '\\u003c');
  locals.teamInputs.value = value;
  return '';
}

export function bindTeamInputs(container, inputs) {
  if (inputs.value) container.querySelector(directJson)[toolJson] = {...inputs.value};
}

export function readToolJson(node) {
  return node[toolJson] ?? JSON.parse(node.textContent || '{}');
}

/** All controls exist at interactive; unrelated deferred scripts may delay DCL. */
export function whenDocumentParsed(document,start) {
  if(document.readyState!=='loading'){start();return;}
  const parsed=()=>{
    if(document.readyState==='loading')return;
    document.removeEventListener('readystatechange',parsed);
    start();
  };
  document.addEventListener('readystatechange',parsed);
}

export function revealTool(region) {
  region.inert = false;
  region.hidden = false;
  region.removeAttribute('aria-busy');
  region.removeAttribute('data-tool-pending');
}

/** Cold client rendering has the same first-paint boundary as prerendered HTML. */
export function stageClientTools(document, locale) {
  const regions = [...document.querySelectorAll(toolTags.join(','))];
  if (!regions.length) return () => {};
  const style = document.createElement('style');
  style.textContent = toolPendingStyle;
  document.head.append(style);
  const gates = regions.map(region => {
    region.inert = region.hidden = true;
    region.setAttribute('data-tool-pending', '');
    region.setAttribute('aria-busy', 'true');
    const gate = document.createElement('p');
    gate.setAttribute('data-tool-gate', '');
    gate.setAttribute('role', 'status');
    gate.textContent = locale === 'en' ? 'Preparing your tool…' : '正在准备工具，马上就好…';
    region.before(gate);
    return gate;
  });
  return () => {
    regions.forEach(revealTool);
    gates.forEach(gate => gate.remove());
  };
}

/** Prepare controls automatically; expensive actions still belong to their own buttons. */
export async function prepareTool({document, readJson, importModule, locale, onReady, onError = console.error}) {
  const region = document.querySelector('[data-tool-pending]');
  if (!region) return;
  const status = document.querySelector('[data-tool-status]');
  const gate = document.querySelector('[data-tool-gate]');
  const en = locale === 'en';
  document.documentElement?.setAttribute?.('data-tool-hydrating', '');
  try {
    const payloads = await Promise.all([...region.querySelectorAll('script[data-deferred-json]')].map(async node => {
      const readCards = () => readJson(node.dataset.deferredCards, node.dataset.cardsSha256);
      const [value, rules, cards] = await Promise.all([
        readJson(node.dataset.deferredJson, node.dataset.sha256),
        node.dataset.deferredRules ? readJson(node.dataset.deferredRules, node.dataset.rulesSha256) : undefined,
        node.dataset.deferredCards && needsTeamCards(new URL(document.URL)) ? readCards() : undefined
      ]);
      if (node.dataset.deferredRules) value[node.dataset.rulesField] = rules;
      if (node.dataset.deferredCards) Object.assign(value, cards ?? deferredTeamCards(value, readCards));
      return { node, value };
    }));
    for (const {node, value} of payloads) {
      if (node.matches?.(directJson)) node[toolJson] = value;
      else node.textContent = JSON.stringify(value);
    }
    // These modules are preloaded together by the HTML. Evaluate concurrently once
    // all JSON is attached, so custom elements never see partial inputs.
    await Promise.all(
      [...document.querySelectorAll('script[data-deferred-module]')].map(script =>
        importModule(script.dataset.deferredModule)
      )
    );
    revealTool(region);
    gate?.remove();
    onReady();
  } catch (error) {
    onError(error);
    status.textContent = en ? 'Could not prepare this tool. Reload to try again.' : '工具准备失败，请重新加载后重试。';
    gate?.querySelector('[data-loading-interlude]')?.setAttribute('data-failed', '');
    const retry = document.querySelector('[data-tool-retry]');
    if (retry) retry.hidden = false;
    // Keep controls inert: ESM may already have partially initialized them.
    // A normal document reload gives retries a clean module/custom-element state.
  } finally {
    document.documentElement?.removeAttribute?.('data-tool-hydrating');
  }
}
