import {toolNavigationHref, toolRoute} from './tool-route.mjs';

export const teamRoutes = {
  event: '/tools/event-efficiency/',
  auto: '/tools/deck-builder/',
  single: '/tools/song-calculator/',
  batch: '/tools/team/',
  stage: '/tools/arena/',
};

export function teamSection(screen, params) {
  if (screen === 'stage') return 'stage';
  if (screen === 'event' || (screen === 'batch' && params.get('eventMode') === 'challenge')) return 'event';
  return 'free';
}

// A tab switch restores the destination context. Only an explicit row action
// carries a formation. Never put growth data in the server request.
export function teamHref(screen, {params = {}, draft} = {}, current = globalThis.location) {
  const path = teamRoutes[screen];
  const url = new URL(draft ? toolNavigationHref(path, draft, current) : toolRoute(path, current.pathname), current.href);
  const server = new URLSearchParams(current.search).get('server');
  if (server) url.searchParams.set('server', server);
  for (const [key, value] of Object.entries(params)) {
    if (value != null) url.searchParams.set(key, value);
  }
  return url.pathname + url.search + url.hash;
}

export function chartDestination(screen, draft, row, current, {gekisou = false, boost, cost} = {}) {
  const params = {};
  const modifiers = {...draft.modifiers};
  delete modifiers.event;
  if (screen === 'event' || gekisou) {
    delete modifiers.apTimingPlan;
    delete modifiers.performanceScenario;
  }
  if (screen === 'event') {
    params.eventMode = row.mode;
    if (row.mode === 'challenge') params.eventId = row.eventId;
    params.fromChart = 1;
    params.apBasis = row.scoreBasis === 'ap_timing' ? 'expectedScore' : row.scoreBasis;
    params.boost = boost;
    params.cost = cost;
  }
  if (gekisou) params.scoreMode = 'gekisou';
  return teamHref(screen, {
    params, draft: {...draft, modifiers, selectedSongId: row.trackId, selectedDifficulty: row.difficulty}
  }, current);
}

export function repairTeamHref(draft,mode,current=globalThis.location) {
  return teamHref('auto',{draft,params:{scoreMode:mode==='gekisou'?'gekisou':'ordinary',formation:'selected'}},current);
}
