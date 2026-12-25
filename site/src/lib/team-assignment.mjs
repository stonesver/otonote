import {chartKey} from './calculation-scope.mjs';
import {teamHref} from './team-center-navigation.mjs';
import {normalizeGekisouScenario} from './scoring-rules/gekisou-song-score.mjs';
import {createWorkbenchTeamView} from './workbench-team-view.mjs';
import {requestTeamSave} from './shared-team-context.mjs';

const format='otonote-team-assignment';
export function assignmentSnapshot(result,store) {
  const {region,serverId}=store.empty();
  const {portfolio,matrix,mode,performanceScenario,scenario,sourceReleaseId}=result;
  const teams=portfolio.selectedIds.map(id=>{
    const {name,draft}=matrix.candidates.find(c=>c.id===id);
    const copy=structuredClone(draft);
    const selected=new Set(copy.slots.flatMap(s=>[s.memberCardId,s.supportCardId]));
    const modifiers=copy.modifiers;
    if(modifiers.growth)modifiers.growth=Object.fromEntries(Object.entries(modifiers.growth).filter(([id])=>selected.has(id)));
    delete modifiers.event;
    delete modifiers.apTimingPlan;
    if (performanceScenario) modifiers.performanceScenario=performanceScenario;
    else delete modifiers.performanceScenario;
    return {id,name,draft:copy};
  });
  const rows=portfolio.rows.map(({trackId,difficulty,candidateId,expectedScore,weight})=>({
    trackId,difficulty,candidateId,expectedScore,weight
  }));
  return {format,version:1,region,serverId,sourceReleaseId,mode,scenario,teams,rows};
}

// Assignments are read-only snapshots. Never import their scores into the
// optimizer or replace a team, inventory or playlist on opening a file.
export function readAssignment(snapshot,store,charts) {
  const {region,serverId,sourceReleaseId}=store.empty();
  if(snapshot?.format!==format||snapshot.version!==1)throw Error('请选择配队中心导出的队伍组合文件。');
  if(region!==snapshot.region||serverId!==snapshot.serverId)throw Error('该队伍组合属于其他区服。');
  if(sourceReleaseId!==snapshot.sourceReleaseId)throw Error('该队伍组合来自另一版资料，请重新比较。');
  const {teams,rows,mode}=snapshot;
  if(!['ordinary','gekisou'].includes(mode)||!Array.isArray(teams)||!teams.length||teams.length>5||
     !Array.isArray(rows)||!rows.length||rows.length>12)throw Error('组合的模式、队伍数或谱面数无效。');
  const ids=new Set(), keys=new Set(charts.map(chartKey));
  const checked=teams.map(team=>{
    if(typeof team.id!=='string'||ids.has(team.id)||typeof team.name!=='string')throw Error('组合中存在重复或无效队伍。');
    ids.add(team.id);
    return {id:team.id,name:team.name,draft:store.validateDraft(team.draft)};
  });
  for(const row of rows){
    if(!keys.delete(chartKey(row))||!ids.has(row.candidateId)||!Number.isFinite(row.expectedScore))
      throw Error('组合包含重复谱面、不可用谱面或无法对应的队伍。');
  }
  return {...snapshot,teams:checked,scenario:mode==='gekisou'?normalizeGekisouScenario(snapshot.scenario):null};
}

export function showAssignments(host,target,snapshot,saveFile) {
  const node=(tag,text)=>{const n=document.createElement(tag);if(text)n.textContent=text;return n;};
  const button=(text,action)=>{const b=node('button',text);b.type='button';b.addEventListener('click',action);return b;};
  const teams=new Map(snapshot.teams.map(team=>[team.id,team]));
  const list=node('section');list.className='tc-assignments';list.assignment=snapshot;
  list.append(node('h4',`${snapshot.mode==='gekisou'?'激奏':'普通'} · ${teams.size} 支队伍覆盖 ${snapshot.rows.length} 张谱面`));
  for(const row of snapshot.rows){
    const team=teams.get(row.candidateId);
    const title=host.data.tracks.find(t=>t.id===row.trackId)?.title??row.trackId;
    const draft={...team.draft,selectedSongId:row.trackId,selectedDifficulty:row.difficulty};
    const item=node('details'),summary=node('summary',`${title} · ${row.difficulty.toUpperCase()}`);
    summary.append(node('strong',`${team.name} · ${Math.round(row.expectedScore).toLocaleString()}`));
    item.append(summary);
    item.addEventListener('toggle',()=>{
      if(!item.open||item.childElementCount>1)return;
      const link=node('a','单曲估分');
      link.href=teamHref('single',{draft,params:snapshot.scenario?{scoreMode:snapshot.mode,gekisouScenario:JSON.stringify(snapshot.scenario)}:{}});
      const actions=node('div');
      actions.className='tc-actions';
      actions.append(link,button('另存队伍',()=>requestTeamSave(draft,team.name)));
      item.append(createWorkbenchTeamView(host,draft),actions);
    });
    list.append(item);
  }
  const actions=node('div');
  actions.className='tc-actions';
  actions.append(button('保存队伍组合',()=>saveFile(snapshot)),button('另存为歌单',()=>host.calculationScope.saveCharts(snapshot.rows)));
  list.append(actions);
  target.append(list);
}
