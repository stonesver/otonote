import {createWorkbenchDialog} from './workbench-dialog.mjs';
import {node} from './playlist-song-view.mjs';

export function heading(type,text){
  const title=node('h2',text,'tc-section-title');
  const icons={
    goal:'M17 12a5 5 0 1 1-5-5M21 12a9 9 0 1 1-9-9M12 12l9-9m-5 1v4h4',
    song:'M9 17V6l11-3v13M9 9l11-3M9 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0M20 16a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    team:'M16 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17 4a4 4 0 0 1 0 7m1 4a5 5 0 0 1 4 5v1'
  };
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  const path=document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',icons[type]);path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');
  path.setAttribute('stroke-width','1.8');path.setAttribute('stroke-linecap','round');svg.append(path);
  title.prepend(svg);
  return title;
}

// Jump to the shared rank inputs so the summary always reflects the actual scoring scenario.
export function mountRankSummary(host,goals,adjust){
  const mode=host.querySelector('[data-pairing-mode],[data-scoring-mode]');
  const ranks=[...host.querySelectorAll('[data-gekisou-rank]')];
  const entry=node('button',null,'tc-rank-summary');
  entry.type='button';
  entry.setAttribute('aria-haspopup','dialog');
  entry.addEventListener('click',()=>{
    adjust.click();
    const row=ranks[0].closest('label');
    const active=row.querySelector('button[aria-pressed=true]')??ranks[0];
    active.focus({preventScroll:true});
    row.scrollIntoView({block:'center',behavior:'instant'});
  });
  goals.append(entry);
  return ()=>{
    entry.hidden=mode.value!=='gekisou';
    if(entry.hidden)return;
    const count=host.querySelectorAll('[data-opponent-enabled]:checked').length;
    const en=host.data.locale==='en';
    const summary=count?(en?'Opponents: ':'已设对手 · ')+count:(en?'Section ranks: ':'三段名次 · ')+ranks.map(field=>field.value).join(' / ');
    entry.textContent=summary+(en?'   Adjust →':'   调整 →');
  };
}

// Reuse the existing fields. The optimizer and saved scenarios own their values.
export function mountTeamSettings({host,context,grid,goals,profile,song,cards,growth,footer,adjust,cardActions,kind,button,listen}) {
  const q=selector=>host.querySelector(selector);
  const english=host.data.locale==='en';
  const label=(zh,en)=>english?en:zh;
  context.classList.add('tc-free-sheet');
  grid.classList.add('tc-fields');
  const target=q('[data-pairing-objective]');
  const direction=q('[data-recommendation-goal]').closest('label');
  const objective=target.closest('label');
  const performance=profile.closest('label');
  objective.querySelector('span').textContent=label('出分目标','Score goal');
  performance.querySelector('span').textContent=label('参考发挥','Performance');
  const names=english?['Average','Lowest','Highest','Power']:['平均分','最低分','最高分','综合力'];
  for(const opt of target.options)opt.textContent=names[opt.index]??opt.textContent;
  goals.querySelector('h3').remove();
  goals.prepend(heading('goal',label('演出目标','Performance goals')));
  goals.append(performance);
  const updateRanks=mountRankSummary(host,goals,adjust);

  const music=node('section',null,'tc-music');
  const task=q('[data-playlist-task]');
  const row=node('div',null,'tc-section-head');
  const choices=task.querySelector('.tool-options');
  const labels=english?['Pick a song','Shortlist','Auto pick']:['指定歌曲','卡池初筛','自动选歌'];
  // Keep the selected option and dispatch through the original task control.
  for(const [i,b] of [...choices.children].entries()){
    b.querySelector('span').textContent=labels[i];
    b.setAttribute('aria-label',labels[i]);
    b.style.order=String([3,2,1][i]);
  }
  const note=task.querySelector('small');
  const howTo=note.textContent;
  task.firstChild.remove();
  row.append(heading('song',label('歌曲','Songs')),task);
  const scope=host.calculationScope.root;
  const updateRange=mountRange(host,scope,note);
  const difficulty=q('[data-shortlist-difficulty]');
  difficulty.firstChild.remove();
  music.append(row,song,scope.parentElement,difficulty);

  const team=node('section',null,'tc-lineup');
  const top=node('div',null,'tc-section-head');
  const switcher=node('div',null,'tc-switcher');
  top.append(heading('team',label('队伍','Team')),switcher);
  const source=kind.closest('label');
  source.querySelector('span').textContent=label('卡库范围','Card pool');
  const trainingTitle=label('编成与培养','Lineup & growth');
  const options=createWorkbenchDialog(host,trainingTitle,{className:'tc-growth-dialog'});
  const trigger=button(null,'tc-training-entry');
  trigger.setAttribute('aria-haspopup','dialog');
  listen(trigger,'click',()=>options.open());
  const hint=node('span',null,'tc-edit');
  trigger.append(node('strong',trainingTitle),hint);
  const bands=q('[data-search-card-bands]');
  const account=growth.querySelector('.task-account-entry');
  const shortcuts=node('div',null,'tc-growth-shortcuts');
  const training=button(label('培养计划','Upgrades')),trial=button(label('试用卡','Try cards'));
  shortcuts.append(training,trial);
  for(const [tab,key] of [[training,'training'],[trial,'trial']]){
    listen(tab,'click',()=>{
      kind.value=key;
      kind.dispatchEvent(new Event('change',{bubbles:true}));
    });
  }
  const done=button(label('完成','Done'),'ui-btn-primary');
  listen(done,'click',()=>options.close());
  listen(cardActions,'click',e=>{if(e.target.closest('[data-open-team-workspace]'))options.close();});
  listen(kind,'change',()=>{
    if(['training','trial'].includes(kind.value)&&!options.dialog.open)options.open();
  });
  const limits=node('details',null,'tc-growth-constraints');
  limits.append(node('summary',label('乐队限制与推荐方向','Band limits and priorities')),bands,direction);
  options.body.append(shortcuts,growth,limits,cardActions);
  options.dialog.append(done);
  cards.append(trigger);
  team.append(top,cards);
  const desktop=matchMedia('(min-width:980px)');
  const limitsTitle=limits.querySelector('summary');
  function layoutLimits(){
    if(desktop.matches)trigger.before(bands);
    else direction.before(bands);
    limitsTitle.textContent=desktop.matches?label('推荐方向','Priorities'):label('乐队限制与推荐方向','Band limits and priorities');
  }
  layoutLimits();
  listen(desktop,'change',layoutLimits);
  const cover=button(label('多队覆盖','Coverage'),'tc-coverage');
  listen(cover,'click',()=>{
    footer.querySelector('[data-method=compare]').click();
    openCoverage(host);
  });
  adjust.textContent=label('其他设置','Settings');
  footer.append(account);
  const showMethods=mountMethods(host,switcher,footer);
  grid.append(goals,music,team);

  listen(host,'calculator-edit-planning',()=>{if(!options.dialog.open)options.open();});
  return ({state,expanded,limited,songTask,isManual})=>{
    showMethods(state==='setup'||expanded);
    updateRanks();
    if(footer.lastElementChild!==cover)footer.append(cover);
    training.setAttribute('aria-pressed',String(kind.value==='training'));
    trial.setAttribute('aria-pressed',String(kind.value==='trial'));

    hint.textContent=kind.value==='training'?label('培养计划','Upgrades'):kind.value==='trial'?label('试用卡','Try cards'):limited?label('已设限制','Limits set'):label('限制、培养、试用卡','Limits & trials');
    host.toggleAttribute('data-show-roster',isManual||state==='compare'||host.draft.slots.some(slot=>slot.memberCardId||slot.supportCardId));
    note.textContent=songTask==='shortlist'?howTo:label('在选定范围内逐曲推荐队伍。','Build a separate team for each selected chart.');
    updateRange(songTask);
  };
}

// Fixed-team and automatic views place the same links inside the lineup section.
// Move them back above the results when settings are collapsed.
function mountMethods(host,switcher,footer) {
  const methods=host.closest('.content-shell').querySelector('.tc-methods');
  const auto=methods.querySelector('[data-method=auto]');
  const fixed=methods.querySelector('[data-method=single]');
  const compare=methods.querySelector('[data-method=compare]');
  return visible=>{
    if(visible===methods.hidden)return;
    if(visible){
      switcher.append(auto,fixed);
      footer.append(compare);
    }else methods.append(auto,fixed,compare);
    methods.hidden=visible;
  };
}

export function mountFixedSettings(host,{sheet,goal,music,team,tabs,footer,account,batch}){
  const en=document.documentElement.lang==='en';
  sheet.classList.add('tc-free-sheet','tc-fixed');
  const fields=node('div',null,'tc-fields');
  sheet.prepend(fields);
  fields.append(goal,music,team);
  goal.classList.add('team-primary-goals');
  music.classList.add('tc-music');
  team.classList.add('tc-lineup');
  goal.prepend(heading('goal',en?'Performance goals':'演出目标'));
  const songHead=node('div',null,'tc-section-head');
  const teamHead=node('div',null,'tc-section-head');
  const switcher=node('div',null,'tc-switcher');
  tabs.classList.add('tc-switcher');
  songHead.append(heading('song',en?'Songs':'歌曲'),tabs);
  teamHead.append(heading('team',en?'Team':'队伍'),switcher);
  music.prepend(songHead);
  team.prepend(teamHead);
  footer.classList.add('team-setup-actions');
  footer.prepend(account);
  fields.after(footer);
  const show=mountMethods(host,switcher,footer);
  const more=node('a',en?'Coverage':'多队覆盖','tc-coverage');
  const updateRange=batch?mountRange(host,music.querySelector('[data-tc-scope]')):null;
  return visible=>{
    show(visible);
    if(visible){
      const compare=footer.querySelector('[data-method=compare]');
      const url=new URL(compare.href||'../deck-builder/',location.href);
      url.searchParams.set('compare','1');
      url.searchParams.set('coverage','1');
      more.href=url.href;
      if(!more.isConnected)footer.append(more);
      updateRange?.();
    }
    host.toggleAttribute('data-has-cards',host.draft.slots.some(slot=>slot.memberCardId||slot.supportCardId));
  };
}

export function mountRange(host,scope,note){
  const en=host.data.locale==='en';
  const range=node('details',null,'tc-range');
  const rangeInfo=node('summary');
  const jackets=node('div',null,'tc-jackets');
  const copy=node('div');
  const title=node('strong'),count=node('small');
  copy.append(title,count);
  rangeInfo.append(jackets,copy,node('span',en?'Edit':'编辑','tc-edit'));
  scope.before(range);
  range.append(rangeInfo,scope);
  if(note)range.append(note);
  let lastPool='';
  return (task)=>{
    range.hidden=task==='single';
    if(range.hidden)return;
    const pool=host.calculationScope.snapshot;
    const tracks=[...new Set(pool?.candidates.slice(0,16).map(c=>c.trackId))].slice(0,3);
    if(lastPool!==tracks.join(',')){
      lastPool=tracks.join(',');
      jackets.replaceChildren();
      for(const id of tracks){
        const src=host.data.tracks.find(track=>track.id===id)?.jacketUrl;
        if(src){const img=node('img');img.alt='';img.loading='lazy';img.src=src;jackets.append(img);}
      }
    }
    title.textContent=pool?.title??(en?'Adjust song pool':'请调整范围');
    const scopeText=task==='shortlist'?(en?'Shortlist':'按卡池初筛'):task==='playlist'?(en?'By chart':'歌单逐曲'):(en?'Filters':'歌单与筛选');
    count.textContent=(pool?.chartCount??0)+(en?' charts · ':' 张谱面 · ')+scopeText;
    if(!pool?.chartCount)range.open=true;
  };
}

export function openCoverage(host){
  const useList=host.querySelector('[data-preset-use-list]');
  if(!useList.checked)useList.click();
  useList.closest('details').open=true;
  useList.scrollIntoView({block:'center'});
}
