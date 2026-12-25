// Disposable, local-only acceleration. Failure or eviction never blocks a run.
// Bump when candidate generation or scoring behaviour changes.
import {SCORE_MODEL_VERSION} from './scoring-rules/model-version.mjs';
export const EVENT_SEARCH_VERSION = 6;
const ruleKeys=new WeakMap();
const preparationKeys=new WeakMap();
export async function searchDigest(value){
  const bytes=new TextEncoder().encode(JSON.stringify(value));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(n=>n.toString(16).padStart(2,'0')).join('');
}
export async function bindEventCandidateCache(cache,rules){
  if(!cache)return false;
  // Rules are immutable within a worker. Pair preparation is independent of
  // the chart's scoring table; all other rule content still invalidates it.
  if(!preparationKeys.has(rules)){
    const {LiveMusicScore,...tables}=rules.tables;
    preparationKeys.set(rules,searchDigest({...rules,tables}));
  }
  const context=await preparationKeys.get(rules);
  if(cache.get('$preparation-rules')===context)return false;
  cache.clear();cache.set('$preparation-rules',context);return true;
}
function rulesKey(rules){
  // Release rules are immutable for the lifetime of a worker.
  if(!ruleKeys.has(rules))ruleKeys.set(rules,searchDigest(rules));
  return ruleKeys.get(rules);
}
export async function eventSearchPartition(rules,eventId,input){
  const {selectedSongId,selectedDifficulty,...draft}=input.draft;
  return searchDigest({version:EVENT_SEARCH_VERSION,modelVersion:SCORE_MODEL_VERSION,rules:await rulesKey(rules),eventId,scope:input.scope,inventory:input.inventory,constraints:input.constraints??{},rewardCards:input.rewardCards,rewardGrowth:input.rewardGrowth,rewardGrowthOverride:input.rewardGrowthOverride??false,draft});
}
export async function createEventScoreCacheBinding({rules,chart,draft}){
  // The owner freezes this context for one chart job. Reuse its digest while
  // still checking the actual cache marker on every access (a caller may
  // reuse the same Map for another chart between accesses).
  const context=await searchDigest({version:EVENT_SEARCH_VERSION,modelVersion:SCORE_MODEL_VERSION,rules:await rulesKey(rules),chart,draft});
  return cache=>{if(cache.get('$context')!==context){cache.clear();cache.set('$context',context);}};
}
export async function bindEventScoreCache(cache,input){
  (await createEventScoreCacheBinding(input))(cache);
}

export function createEventSearchStore({indexedDB=globalThis.indexedDB,maxBytes=48*1024*1024,maxEntries=512}={}){
  let connection;
  const open=()=>connection??=(new Promise(resolve=>{
    if(!indexedDB)return resolve(null);
    const request=indexedDB.open('ournotes-event-search',1);
    request.onupgradeneeded=()=>{request.result.createObjectStore('entries',{keyPath:'key'});request.result.createObjectStore('metadata',{keyPath:'key'});};
    request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>db.close();resolve(db);};
    request.onerror=request.onblocked=()=>resolve(null);
  })).catch(()=>null);
  // Read a chart's shared scores and its goal-specific scores in the same
  // transaction. IndexedDB completes requests in insertion order.
  async function getMany(keys){
    try{
      const db=await open();if(!db)return [];
      return await new Promise(resolve=>{
        const tx=db.transaction(['entries','metadata'],'readwrite');
        const store=tx.objectStore('entries'),metadata=tx.objectStore('metadata');
        const requests=keys.map(key=>{
          const value=store.get(key),meta=metadata.get(key);
          meta.onsuccess=()=>{if(meta.result&&value.result)metadata.put({...meta.result,touched:Date.now()});};
          return value;
        });
        tx.oncomplete=()=>resolve(requests.map(v=>v.result?.value));
        tx.onerror=tx.onabort=()=>resolve([]);
      });
    }catch{return [];}
  }
  const get=async key=>(await getMany([key]))[0]??null;
  async function put(key,value){
    try{
      const bytes=new TextEncoder().encode(JSON.stringify(value)).length;if(bytes>maxBytes)return false;
      const db=await open();if(!db)return false;
      return await new Promise(resolve=>{
        const tx=db.transaction(['entries','metadata'],'readwrite'),store=tx.objectStore('entries');
        store.put({key,value});const metadata=tx.objectStore('metadata');metadata.put({key,bytes,touched:Date.now()});
        // Read only metadata in one request. Equal timestamps retain key order.
        const scan=metadata.getAll();
        scan.onsuccess=()=>{
          const entries=scan.result;
          let size=0;for(const row of entries)size+=row.bytes;
          if(size<=maxBytes&&entries.length<=maxEntries)return;
          entries.sort((a,b)=>a.touched-b.touched);let count=entries.length;
          for(const row of entries){if(size<=maxBytes&&count<=maxEntries)break;store.delete(row.key);metadata.delete(row.key);size-=row.bytes;count--;}
        };
        tx.oncomplete=()=>resolve(true);tx.onerror=tx.onabort=()=>resolve(false);
      });
    }catch{return false;}
  }
  return {get,put,getMany};
}
