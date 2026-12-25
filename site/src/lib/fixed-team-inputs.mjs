import {scopedStorageKey} from './game-servers.mjs';

// A shared draft or a restored workspace needs the complete skill and
// presentation records immediately. An empty roster only needs catalog IDs.
export function needsTeamCards(url) {
 const draft=new URLSearchParams(url.hash.slice(1)).get('team-draft');
 for(const params of [url.searchParams,new URLSearchParams(draft)]) {
  if (['members','supports','member','support'].some(key=>params.get(key)?.replaceAll(',',''))) return true;
 }
 try { return Boolean(localStorage.getItem(scopedStorageKey('team-workspace'))); }
 catch { return true; }
}

// Empty lineups still parse share links against the release's catalog IDs.
// The workspace fills the same input object before the first card selection.
export function deferredTeamCards({memberCards,supportCards}, read) {
 let pending;
 return {memberCards,supportCards,async loadCards() {
  pending ??= read();
  try {
   Object.assign(this,await pending);
   delete this.loadCards;
  } finally {
   pending=undefined;
  }
 }};
}
