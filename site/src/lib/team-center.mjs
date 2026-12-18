import {mountFixedSettings} from './team-settings.mjs';
import {planningUiText,translatePlanningSubtree} from './team-planning-translations.mjs';
import {readToolJson} from '../runtime/tool-startup.mjs';
import {createTeamDraft, parseTeamDraftSearch} from './team-draft.mjs';
import {createPersonalGrowthStore, applyPersonalGrowth} from './personal-growth-store.mjs';
import {registerToolTeamContext, assertToolTeamCompatible, requestTeamSave} from './shared-team-context.mjs';
import {preparePresetDraft} from './preset-portfolio.mjs';
import {createCalculationScopeControl} from './calculation-scope-ui.mjs';
import {chartKey,selectedChartScope} from './calculation-scope.mjs';
import {AP_BASES, withAPTimingBasis} from './ap-grade.mjs';
import {fixedTeamBasis, fixedTeamDraft} from './fixed-team-score.mjs';
import {readScoringScenarioSearch} from './scoring-rules/scenario-search.mjs';
import {hasApTimingInstructions} from './ap-timing-presentation.mjs';
import {createWorkbenchDialog} from './workbench-dialog.mjs';
import {createAccountEditor} from './workbench-account-ui.mjs';
import {createWorkbenchTeamView} from './workbench-team-view.mjs';
import {node, songArtwork} from './playlist-song-view.mjs';
import {skillActivation} from './skill-activation-view.mjs';
import {chartDestination, repairTeamHref, teamHref} from './team-center-navigation.mjs';

const fmt = value => value.toLocaleString('zh-CN',{maximumFractionDigits:0});
const grade = rank => ['D','C','B','A','S','SS'][rank-2];
const pageSize = 10;
function button(label, click) {
  const item = node('button',label);
  item.type = 'button';
  item.addEventListener('click',click);
  return item;
}

class TeamCenter extends HTMLElement {
  rows = [];
  checked = new Set();
  page = 0;
  q = key => this.querySelector(`[data-tc-${key}]`);
  connectedCallback() {
    if (this.controller) return;
    this.controller = new AbortController();
    const on = (target,type,fn) => target.addEventListener(type,fn,{signal:this.controller.signal});
    const data = this.data = readToolJson(this.querySelector('[data-ap-inputs]'));
    this.tracks = new Map(data.tracks.map(t=>[t.id,t]));
    const params = this.params = new URLSearchParams(location.search);
    const parsed = parseTeamDraftSearch(location.search,{
      memberCardIds:new Set(data.memberCards.map(c=>c.id)),
      supportCardIds:new Set(data.supportCards.map(c=>c.id)),
      musicTrackIds:new Set(this.tracks.keys())
    },location.hash);
    this.draft = createTeamDraft(parsed.draft);
    delete this.draft.modifiers.event;
    try {
      applyPersonalGrowth(this.draft,createPersonalGrowthStore({rules:data.rules,vipRanks:data.vipRanks}).read());
    } catch (error) { this.status('个人养成未载入。'+error.message); }
    this.mode = params.get('eventMode') === 'challenge' ? 'challenge' : 'ordinary';
    if (this.mode==='ordinary' && params.get('scoreMode')==='gekisou') {
      try {
        this.applyPerformance('gekisou');
      } catch(error) {
        this.status('激奏条件不可用。'+error.message);
        this.q('run').disabled=true;
        return;
      }
    }
    if (this.mode === 'challenge') {
      this.q('range').hidden=true;
      this.q('goal').textContent = '挑战演出 · 固定队伍预测 AP 档位';
      this.q('event-label').hidden = false;
      if (params.has('eventId')) this.q('event').value = params.get('eventId');
    }
    const basis = params.get('apBasis');
    on(this.q('single'),'click',()=>{
      const draft=this.draft;
      location.assign(teamHref('single',{draft,params:this.scenarioParams()}));
    });
    if (AP_BASES.includes(basis) && !(this.scenario && basis==='ap_timing')) this.q('basis').value = basis;
    else if (!this.scenario && this.draft.modifiers.performanceScenario?.profile === 'ap_timing') this.q('basis').value = 'ap_timing';
    const difficulties = this.querySelectorAll('[data-tc-difficulty]');
    if (params.has('apLevel')) this.q('level').value=params.get('apLevel');
    if (params.has('apDifficulties')) {
      const selected=params.get('apDifficulties').split(',');
      for (const d of difficulties) d.checked=selected.includes(d.value);
    } else if ([...difficulties].some(d=>d.value===this.draft.selectedDifficulty)) {
      for (const d of difficulties) d.checked = d.value===this.draft.selectedDifficulty;
    }
    const exact=params.get('onlyChart')==='1';
    if(exact) {
      this.q('scope').textContent=[this.tracks.get(this.draft.selectedSongId)?.title??'本曲不可用',this.draft.selectedDifficulty?.toUpperCase()].join(' · ');
      this.querySelector('.tc-difficulties').hidden=true;
      this.q('level').closest('label').hidden=true;
      this.q('run').textContent='计算本曲档位';
    }
    this.calculationScope = createCalculationScopeControl({
      host:this,mount:this.q('scope'),data,toolKey:'ap-grade',getMode:()=>this.mode,
      getEnabled:()=>!exact,getFixedTitle:()=>'当前谱面',
      getFilters:()=>this.filters(),onChange:()=>this.invalidate()
    });
    this.cleanup = registerToolTeamContext(this,{
      data,rules:data.rules,label:'固定队伍',getDraft:()=>this.draft,
      applyDraft:draft=>{this.draft=createTeamDraft(draft);},
      invalidate:()=>this.invalidate()
    });
    for (const input of [this.q('level'),this.q('event'),...difficulties]) {
      on(input,'change',()=>this.invalidate());
    }
    on(this.q('basis'),'change',()=>{
      if (this.worker || (this.basis==='ap_timing' && this.rows.some(row=>!row.apTimingPlan))) this.invalidate();
      else if (this.rows.length) this.render();
    });
    const account=createAccountEditor(this,modifiers=>{
      this.draft.modifiers=modifiers;
      this.invalidate();
    });
    on(this.q('account'),'click',()=>account.open());
    on(this.q('repair'),'click',()=>{
      if (this.draft.slots.some(s=>!s.memberCardId||!s.supportCardId)) {
        this.status('请先选齐五张成员和五张留影。');
        this.scrollToPanel();
        return;
      }
      location.assign(repairTeamHref(this.draft,this.mode));
    });
    on(this.q('run'),'click',()=>this.run());
    on(this.q('stop'),'click',()=>this.finish('已停止'));
    on(this.q('adjust'),'click',()=>{this.settings(true);this.scrollToPanel();});
    on(this.q('close'),'click',()=>{this.settings(false);this.scrollToPanel();});
    for (const tab of this.querySelectorAll('[data-view]')) on(tab,'click',()=>{
      if (tab.dataset.view==='rows' && this.fromList) return history.back();
      this.view=tab.dataset.view;
      this.render();
    });
    for (const field of ['query','sort','rank']) on(this.q(field),field==='query'?'input':'change',()=>{
      this.page=0;
      this.render();
    });
    for (const [key,delta] of [['prev',-1],['next',1]]) on(this.q(key),'click',()=>{
      this.page+=delta;
      this.render();
      this.q('list').scrollIntoView({block:'start'});
    });
    on(this.q('select'),'click',()=>{
      this.selecting=!this.selecting;
      this.checked.clear();
      this.render();
    });
    on(this.q('playlist'),'click',()=>this.calculationScope.saveCharts(this.selecting?
      this.rows.filter(r=>this.checked.has(chartKey(r))):this.filtered));
    on(this.q('add'),'click',()=>this.calculationScope.addCharts(this.rows.filter(r=>this.checked.has(chartKey(r)))));
    on(this.q('return'),'click',()=>history.back());
    const path=location.pathname;
    on(window,'popstate',event=>{
      if (location.pathname===path) this.restoreView(event.state?.teamResult);
    });
    on(document,'click',event=>{
      if (this.rows.length && !this.worker && event.target.closest('a[href]')) this.saveReturn();
    });
    translatePlanningSubtree(this.querySelector('.tc-settings'),data.locale);
    if(this.mode!=='challenge'){
      const sheet=this.querySelector('.tc-settings');
      const [goal,music,team]=sheet.querySelectorAll(':scope > section');
      for(const section of [goal,music,team])section.querySelector('h2').remove();
      const footer=node('div');
      footer.append(this.q('repair'));
      this.showSettings=mountFixedSettings(this,{sheet,goal,music,team,tabs:this.q('range'),account:this.q('account'),footer,batch:!exact});
    }
    this.settings(true);
    this.resume();
  }
  disconnectedCallback() {
    this.controller.abort();
    this.controller=null;
    this.stop();
    this.cleanup?.();
    this.calculationScope?.destroy();
  }
  applyPerformance(mode) {
    const gekisou=mode==='gekisou';
    const s=readScoringScenarioSearch(location.search).scenario;
    this.scenario=s;
    this.mode=mode;
    const basis=this.q('basis'), sort=this.q('sort');
    if (gekisou && basis.value==='ap_timing') basis.value='expectedScore';
    for (const option of [basis.querySelector('[value=ap_timing]'),sort.querySelector('[value=grade]')]) {
      option.hidden=option.disabled=gekisou;
    }
    this.q('basis-label').textContent=gekisou?'比较依据':'判档依据';
    const labels=gekisou?['平均分','样本最低分','样本最高分']:['正拍平均分','正拍最低分','正拍最高分'];
    labels.forEach((label,index)=>basis.options[index].textContent=label);
    sort.value=gekisou?'score':'grade';
    this.q('rank').hidden=gekisou;
    this.q('rank').value='0';
    this.q('run').textContent=this.params.get('onlyChart')==='1'?'计算本曲档位':gekisou?'为队伍选曲':'开始判档';
    this.q('goal').textContent=gekisou?`激奏演出 · ${s.opponents.length?s.opponents.length+' 名对手':'三段名次 '+s.ranks.join(' / ')} · ${s.frameRate} FPS · ${s.batches} 批。可在单曲估分中调整条件。`:'普通演出 · 固定队伍预测 AP 档位';
    if (gekisou) this.status('按同一队伍与激奏条件逐曲比较个人得分。团队结算档位取决于全队表现。');
  }
  switchPerformance(mode) {
    this.applyPerformance(mode);
    this.invalidate();
    translatePlanningSubtree(this.querySelector('.tc-settings'),this.data.locale);
  }
  scenarioParams() {
    return this.scenario?{scoreMode:'gekisou',gekisouScenario:JSON.stringify(this.scenario)}:{};
  }
  get basis() {return this.q('basis').value;}
  filters() {
    const eventId = Number(this.q('event').value);
    return {
      allowedTrackIds:this.mode==='challenge'?this.data.rules.tables.ChallengeMusic.filter(r=>r._eventId===eventId).map(r=>'music-'+r._liveMusicId):null,
      difficulty:[...this.querySelectorAll('[data-tc-difficulty]:checked')].map(d=>d.value),
      maxLevel:Number(this.q('level').value)
    };
  }
  ui(text) {return planningUiText(text,this.data.locale);}
  status(text) {this.q('status').textContent=this.ui(text);}
  get returnKey() {return this.calculationScope.store.key+':ap-return:'+this.mode;}
  saveReturn() {
    const fields=['event','basis','level','sort','rank','query'];
    const state={
      batch:this.batch,release:this.data.sourceReleaseId,inputs:JSON.stringify(this.draft),
      scope:this.calculationScope.snapshot.fingerprint,difficulty:this.filters().difficulty,
      controls:Object.fromEntries(fields.map(k=>[k,this.q(k).value])),
      page:this.page,view:this.view,selected:this.selected,fromList:this.fromList,
      selecting:this.selecting,checked:[...this.checked],
      status:this.q('status').textContent,scroll:scrollY,total:this.total,failures:this.failures
    };
    // Keep at most one batch per server and mode. Large timing plans may
    // exceed storage limits. Preserve the inputs even when results won't fit.
    history.replaceState({...history.state,teamReturn:state},'');
    try {
      sessionStorage.setItem(this.returnKey,JSON.stringify({batch:this.batch,rows:this.rows}));
    } catch { /* resume offers a fresh calculation with the same inputs */ }
  }
  resume() {
    const state=history.state?.teamReturn;
    if (!state || state.release!==this.data.sourceReleaseId) return;
    for (const [key,value] of Object.entries(state.controls)) this.q(key).value=value;
    for (const input of this.querySelectorAll('[data-tc-difficulty]')) input.checked=state.difficulty.includes(input.value);
    this.calculationScope.refresh();
    if (state.inputs!==JSON.stringify(this.draft) || this.calculationScope.snapshot?.fingerprint!==state.scope) {
      this.status('队伍或曲池已变化，请重新计算。');
      return;
    }
    let cached;
    try {cached=JSON.parse(sessionStorage.getItem(this.returnKey));} catch {}
    if (cached?.batch!==state.batch) {
      this.status('已恢复上次条件，结果缓存不可用，请重新计算。');
      return;
    }
    this.rows=cached.rows;
    this.checked=new Set(state.checked);
    this.selecting=state.selecting;
    for (const key of ['batch','page','view','selected','fromList','total','failures']) this[key]=state[key];
    this.status(state.status);
    for (const failure of this.failures) this.showFailure(failure);
    this.settings(false);
    this.render();
    requestAnimationFrame(()=>window.scrollTo({top:state.scroll,behavior:'instant'}));
  }
  showFailure(f) {
    this.q('failures').hidden=false;
    this.q('failures').querySelector('ul').append(node('li',`${f.title} ${f.difficulty} · ${f.message}`));
  }
  settings(open) {
    this.showSettings?.(open);
    this.dataset.panel = open?'settings':'results';
    this.q('close').hidden = !this.rows.length || !!this.worker;
    this.q('actions').hidden = !this.rows.length || !!this.worker;
  }
  scrollToPanel() {
    if (matchMedia('(max-width:760px)').matches) this.scrollIntoView({block:'start',behavior:'instant'});
  }
  invalidate() {
    this.stop();
    this.calculationScope.refresh();
    this.clearResults();
    this.settings(true);
    this.status('条件已更新，请重新计算。');
  }
  clearResults() {
    if (history.state?.teamReturn) history.replaceState({...history.state,teamReturn:null},'');
    this.popup?.close();
    this.rows=[];
    this.checked.clear();
    this.selecting=false;
    this.failures=[];
    this.filtered=[];
    this.page=0;
    this.selected=null;
    this.fromList=false;
    this.view='rows';
    this.batch=null;
    this.q('output').hidden=true;
    this.q('failures').hidden=true;
    this.q('failures').querySelector('ul').replaceChildren();
    this.q('detail').replaceChildren();
    this.q('rows').replaceChildren();
  }
  stop() {
    this.worker?.terminate();
    this.worker=null;
    this.q('run').disabled=false;
    this.q('stop').hidden=true;
    this.removeAttribute('aria-busy');
  }
  finish(label) {
    this.stop();
    this.status(`${label} · 成功 ${this.rows.length} / ${this.total} 张谱面 · 失败 ${this.failures.length} 张`);
    this.settings(!this.rows.length);
    this.scrollToPanel();
    if (this.rows.length) {
      this.view=this.rows.length===1?'best':'rows';
      this.render();
    }
  }
  run() {
    if (this.worker) return;
    try {
      assertToolTeamCompatible(this.teamWorkspaceContext);
      preparePresetDraft(this.data.rules,this.draft,{maximizeTrainable:false});
      const filters=this.filters();
      if (!filters.difficulty.length) throw Error('至少选择一个难度。');
      if (!this.q('level').validity.valid || !filters.maxLevel) throw Error('等级上限需为 1–40 的整数。');
      if (this.mode==='challenge' && !this.q('event').value) throw Error('请选择可用的挑战活动。');
      const scope=this.calculationScope.require(filters);
      const {candidates}=this.params.get('onlyChart')==='1'?selectedChartScope(scope,this.draft):scope;
      this.clearResults();
      this.batch=crypto.randomUUID();
      this.total=candidates.length;
      this.q('query').value='';
      this.q('rank').value='0';
      const worker=this.worker=new Worker(new URL('./ap-grade-worker.mjs',import.meta.url),{type:'module'});
      this.settings(true);
      this.q('run').disabled=true;
      this.q('stop').hidden=false;
      this.setAttribute('aria-busy','true');
      this.status(`正在准备 ${this.total} 张谱面…`);
      worker.addEventListener('message',({data})=>{
        if (worker!==this.worker) return;
        if (data.type!=='progress') return this.finish(data.type==='result'?(this.failures.length?'结果不完整':'计算完成'):data.message);
        if (data.row) this.rows.push(data.row);
        if (data.failure) {
          this.failures.push(data.failure);
          this.showFailure(data.failure);
        }
        this.status(`正在估分 ${data.done} / ${data.total} · 失败 ${this.failures.length} 张`);
      });
      worker.addEventListener('error',()=>{if (this.worker===worker) this.finish('计算中断，请重试');});
      worker.postMessage({rules:this.data.rules,draft:this.draft,candidates,mode:this.mode,scenario:this.scenario,
        eventId:this.mode==='challenge'?Number(this.q('event').value):undefined,basis:this.basis,stream:true});
    } catch (error) {
      this.stop();
      this.status(error.message);
      this.scrollToPanel();
    }
  }
  // Keep the full list in this document. History owns just its position and
  // the selected chart key, never the calculation payload or the inventory.
  openRow(row,view) {
    const state = {batch:this.batch,scroll:window.scrollY,chart:chartKey(row)};
    history.replaceState({...history.state,teamResult:{...state,view:'rows'}},'');
    const detail={...state,view};
    history.pushState({...history.state,teamResult:detail},'');
    this.restoreView(detail);
  }
  restoreView(state) {
    if (!state || state.batch!==this.batch) return;
    this.selected=state.chart;
    this.view=state.view;
    this.fromList=state.view!=='rows';
    this.settings(false);
    this.render();
    if (this.fromList) this.q('output').scrollIntoView({block:'start'});
    else {
      const row=[...this.q('rows').children].find(child=>child.dataset.chart===state.chart);
      row?.focus({preventScroll:true});
      window.scrollTo({top:state.scroll,behavior:'instant'});
    }
  }
  render() {
    const sort=this.q('sort').value;
    const query=this.q('query').value.trim().toLocaleLowerCase();
    const rank=Number(this.q('rank').value);
    const all=this.rows.map(row=>fixedTeamBasis(row,this.basis)).sort((a,b)=>
      (sort==='grade'?b.scoreRank-a.scoreRank:sort==='score'?b.estimatedScore-a.estimatedScore:0)||
      (a.seconds??Infinity)-(b.seconds??Infinity)||a.level-b.level||chartKey(a).localeCompare(chartKey(b)));
    const rows=this.filtered=all.filter(r=>r.title.toLocaleLowerCase().includes(query)&&(!rank||r.scoreRank>=rank));
    const selected=all.find(r=>chartKey(r)===this.selected)??rows[0]??all[0];
    const list=this.view==='rows';
    this.q('output').hidden=false;
    for (const tab of this.querySelectorAll('[data-view]')) {
      tab.hidden=tab.dataset.view==='rows' && all.length===1;
      tab.setAttribute('aria-pressed',String(tab.dataset.view===this.view));
      if (tab.dataset.view==='best') tab.textContent=this.ui(this.selected || all.length===1?'单曲估分':'推荐方案');
    }
    this.q('detail').replaceChildren();
    this.q('actions').querySelector('[data-save-result]')?.remove();
    this.q('detail').hidden=list;
    this.q('detail').toggleAttribute('data-overview',this.view==='best');
    this.q('list').hidden=!list;
    this.q('playlist').hidden=!list;
    this.q('select').textContent=this.ui(this.selecting?'取消选择':'选择谱面');
    this.updateSelection();
    this.q('return').hidden=!this.fromList;
    if (!list) {
      if(!this.scenario && !this.selected && this.view==='best' && all.length>1){
        const ss=all.filter(row=>row.scoreRank===7).length;
        const stable=all.filter(row=>row.minimumRank===7).length;
        const recap=node('div',null,'tc-grade-recap');
        const en=this.data.locale==='en';
        recap.append(node('span',en?'SS charts':'SS 谱面'),node('strong',ss+' / '+all.length),
          node('small',en?'SS at minimum score · '+stable:'最低分也达 SS · '+stable+' 张'));
        this.q('detail').append(recap);
      }
      this.detail(this.q('detail'),selected,this.view==='analysis');
      return;
    }
    const pages=Math.max(1,Math.ceil(rows.length/pageSize));
    this.page=Math.min(this.page,pages-1);
    this.q('prev').disabled=!this.page;
    this.q('next').disabled=this.page===pages-1;
    this.q('page').textContent=`${rows.length} ${this.data.locale==='en'?'charts':'张'} · ${this.page+1} / ${pages}`;
    const root=this.q('rows');
    root.replaceChildren();
    if (!rows.length) root.append(node('p','没有符合筛选的谱面。'));
    for (const r of rows.slice(this.page*pageSize,(this.page+1)*pageSize)) {
      const entry=button('',()=>this.inspect(r));
      entry.dataset.chart=chartKey(r);
      this.heading(entry,r);
      if (this.selecting) {
        const option=node('div',null,'tc-option'), check=node('input');
        check.type='checkbox';
        check.setAttribute('aria-label',`选择 ${r.title} ${r.difficulty}`);
        check.checked=this.checked.has(chartKey(r));
        check.addEventListener('change',()=>{
          if (check.checked) this.checked.add(chartKey(r));
          else this.checked.delete(chartKey(r));
          this.updateSelection();
        });
        option.append(check,entry);
        root.append(option);
      } else root.append(entry);
    }
  }
  updateSelection() {
    this.q('count').textContent=this.selecting?`跨页已选 ${this.checked.size} 张`:'';
    this.q('add').hidden=!this.selecting;
    this.q('add').disabled=!this.checked.size;
    this.q('playlist').disabled=this.selecting?!this.checked.size:!this.filtered.length;
    this.q('playlist').textContent=this.ui(this.selecting?'保存所选歌单':'保存筛选歌单');
  }
  heading(root,row) {
    root.classList.add('tc-chart');
    const info=node('span'), score=node('span');
    info.append(node('strong',row.title),node('small',`${row.difficulty.toUpperCase()} ${row.level}${row.seconds==null?'':' · '+fmt(row.seconds)+(this.data.locale==='en'?' s':' 秒')}`));
    score.append(node('strong',fmt(row.estimatedScore)),node('small',this.scenario?this.ui('激奏得分'):grade(row.scoreRank)+(this.data.locale==='en'?'':' 档')));
    root.append(songArtwork(this.tracks.get(row.trackId),'tc-jacket'),info,score);
  }
  inspect(row) {
    const popup=this.popup=createWorkbenchDialog(this,this.ui('歌曲与队伍'),{className:'tc-popup',onClose:()=>{
      popup.dialog.remove();
      if (this.popup===popup) this.popup=null;
    }});
    this.detail(popup.body,row,false,popup);
    popup.open();
  }
  detail(root,row,analysis,popup) {
    const draft=withAPTimingBasis(fixedTeamDraft(this.draft,row),this.basis,row.apTimingPlan);
    const heading=node('div');
    this.heading(heading,row);
    const summary=this.scenario?`名次奖励均值 ${fmt(row.rankingBonus)} 分`:row.nextRank==null?'已达最高档':`距 ${grade(row.nextRank)} 档差 ${fmt(row.nextRankGap)} 分`;
    root.append(heading,node('p',this.q('basis').selectedOptions[0].textContent+' · '+this.ui(summary)));
    if(!popup){
      const save=button(this.ui('保存队伍'),()=>requestTeamSave(draft,row.title));
      save.dataset.saveResult='';
      save.classList.add('tc-primary');
      this.q('actions').append(save);
    }
    if (analysis) {
      root.append(node('p',`综合力 ${fmt(row.power)} · ${row.orderCount} 种技能顺序`));
      if (this.scenario) {
        const error=row.standardError==null?'标准误暂不可估计':'标准误 '+fmt(row.standardError);
        root.append(node('p',`${row.sampleCount} 次计算 · ${row.randomSampling?error:'全部顺序'} · ${fmt(row.minimumScore)}–${fmt(row.maximumScore)} 分`));
        for (const section of row.sections) {
          const mission=['','COMBO','LUCK','JUST'][section.missionType];
          root.append(node('p',`第 ${section.index} 段 · ${mission} · 平均名次 ${section.rank.toFixed(2)} · 奖励 ${fmt(section.rankingBonus)} 分`));
        }
        for (const warning of row.warnings) root.append(node('p',warning));
      } else if (this.basis==='ap_timing') {
        const plan=row.apTimingPlan;
        root.append(node('p',`已检查范围 ${fmt(plan.minimumScore)}–${fmt(plan.maximumScore)}`));
        if (hasApTimingInstructions(plan)) root.append(node('p',`调整 ${plan.adjustments.length} 个音符 · 60 / 120 帧通用`));
      } else {
        root.append(node('p',`正拍范围 ${grade(row.minimumRank)}–${grade(row.maximumRank)} · ${fmt(row.minimumScore)}–${fmt(row.maximumScore)} 分`));
        if (row.gradeProbabilities) {
          root.append(node('p',`P10 ${fmt(row.scoreDistribution.p10)} 分 · 假设技能顺序等可能，以下为达档顺序占比。`));
          for (const g of row.gradeProbabilities.filter(g=>g.rank>2)) root.append(node('p',`${grade(g.rank)} 及以上 · ${fmt(g.atLeastProbability*100)}%`));
        }
      }
      root.append(skillActivation(this,draft,{mode:row.mode,eventId:row.eventId,scenario:this.scenario}));
      return;
    }
    root.append(createWorkbenchTeamView(this,draft));
    const actions=node('div',null,'tc-actions');
    const link=(label,href)=>{const a=node('a',label);a.href=href;actions.append(a);};
    const select=view=>{
      if (popup) {
        popup.close();
        this.openRow(row,view);
      } else {
        this.view=view;
        this.render();
      }
    };
    if (popup) actions.append(button('单曲估分',()=>select('best')));
    if(popup)actions.append(button('查看分析',()=>select('analysis')));
    if (!this.scenario) {
      link('带入活动收益',chartDestination('event',draft,row,location,{boost:this.params.get('boost'),cost:this.params.get('cost')}));
      link('激奏演出',chartDestination('single',draft,row,location,{gekisou:true}));
    }
    if (row.mode!=='challenge') link('分数明细',teamHref('single',{draft,params:this.scenarioParams()}));
    link('用此曲自动配队',teamHref('auto',{draft,params:{scoreMode:this.scenario?'gekisou':null}}));
    if(popup)actions.append(button('保存队伍',()=>{popup.close();requestTeamSave(draft,row.title);}));
    actions.append(button('加入歌单',()=>{popup?.close();this.calculationScope.addCharts([row]);}));
    root.append(actions);
    if (popup) actions.append(button('返回列表',()=>popup.close()));
    translatePlanningSubtree(actions,this.data.locale);
  }
}

if (!customElements.get('team-center')) customElements.define('team-center',TeamCenter);
