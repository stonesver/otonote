import {readToolJson} from '../runtime/tool-startup.mjs';
import { heading } from './team-settings.mjs';
import {teamEntryId} from './team-center-navigation.mjs';
import {bindStageTrials} from './trial-stage.mjs';
import {arenaMissionFields,singleSectionResults} from './arena-section-target.mjs';
import { createPersonalGrowthStore } from './personal-growth-store.mjs';
import { createTeamWorkspaceStore } from './team-workspace-store.mjs';
import { buildArenaTeamSkills, arenaMissionNames } from './arena-team-skills.mjs';
import { createArenaResultCache } from './arena-team-transfer.mjs';
import { calculationParallelism } from './calculation-worker-pool.mjs';
import { createBoundedChartLoader } from './bounded-chart-loader.mjs';
import { arenaCandidateScore, arenaSongPreview } from './arena-team-preview.mjs';
import { createArenaCandidatePicker } from './arena-candidate-picker.mjs';
import { createArenaLuckDistribution } from './arena-luck-distribution-ui.mjs';
import { createArenaTeamReplay } from './arena-team-replay-ui.mjs';
import { createTeamCardView } from './team-card-view.mjs';
import { skillPeek, closeSkillPopover, destroySkillPopover } from './calculator-card-ui.mjs';
import { arenaStageTracks, createArenaSongPicker, addArenaSongs } from './arena-song-picker.mjs';
import { arenaSkillRoles, normalizeArenaSkillPreferences } from './arena-skill-policy.mjs';
import { setupQuickOptions } from './tool-quick-options.mjs';
import { enhanceNumericInputs } from './workbench-dialog.mjs';
import { artifact } from '../runtime/content.mjs';
import { currentServerContext } from './game-servers.mjs';
import { resolveArenaStage, arenaStageTime } from './arena-stage-config.mjs';

const el = (tag, text = '', className = '') => { const node = document.createElement(tag); node.textContent = text; node.className = className; return node; };
const number = value => value.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
const mean = (samples, fn) => samples.reduce((sum, sample) => sum + fn(sample), 0) / samples.length;

class ArenaTeamWorkbench extends HTMLElement {
  connectedCallback() {
    this.data = readToolJson(this.querySelector('[data-arena-data]'));
    this.rules = this.data.formalRules;
    this.store = createPersonalGrowthStore({ rules: this.rules, vipRanks: this.data.vipRanks });
    this.teams = createTeamWorkspaceStore({ rules: this.rules });
    this.songs = []; this.generation = 0;
    this.resultCache = createArenaResultCache();
    this.cards = new Map([...this.data.memberCards, ...this.data.supportCards].map(card => [card.id, card]));
    this.events = new AbortController();
    const listen = (target, type, fn) => target.addEventListener(type, fn, { signal: this.events.signal });
    listen(this.q('form'), 'submit', event => { event.preventDefault(); this.run(); });
    listen(this.q('form'), 'input', event => { if (!this.q('goals').contains(event.target) && !this.q('limits-dialog').contains(event.target)) this.invalidate(); });
    this.q('form').addEventListener('invalid', event => {
      this.q('settings').open = true;
      const details = event.target.closest('details'); if (details) details.open = true;
    }, { capture: true, signal: this.events.signal });
    const desktop = matchMedia('(min-width:980px)');
    const showSkills = () => { this.q('skills').open=desktop.matches; };
    showSkills();
    listen(desktop,'change',showSkills);
    const performanceControl = this.querySelector('.arena-performance');
    listen(document, 'click', event => { if (!performanceControl.contains(event.target)) performanceControl.open = false; });
    listen(performanceControl, 'keydown', event => { if (event.key === 'Escape') { performanceControl.open = false; performanceControl.querySelector('summary').focus(); } });
    listen(this.q('cancel'), 'click', () => {
      if (!this.luckRunning || !this.worker) { this.invalidate('已取消，可重新开始。'); return; }
      this.stopRequested = true; this.q('cancel').disabled = true;
      this.worker.postMessage({ type: 'stop' }); this.status('正在停止，保留已完成的整队比较…');
    });
    listen(this.q('continue'), 'click', () => {
      this.syncStage(); if (!this.resumeWorker) return;
      this.worker = this.resumeWorker; this.resumeWorker = null; this.luckRunning = true;
      this.q('continue').hidden = true; this.q('run').disabled = true; this.q('cancel').hidden = false; this.q('progress').hidden = false;
      if (this.report?.candidates.length) this.renderResults();
      this.status('继续未完成的搜索与复核…'); this.worker.postMessage({ type: 'continue', requestId: this.generation });
    });
    listen(this.q('edit'), 'click', () => { this.q('settings').open = true; this.q('settings').scrollIntoView({ block: 'start' }); this.q('settings').querySelector('[data-stage-source][aria-pressed=true]').focus({preventScroll:true}); });
    listen(this.q('method-open'), 'click', () => {
      this.q('method-intro').textContent = this.missionType === 2 ? '逐段比较 LUCK 名次，兼顾整场均分与抢下第一带来的分差。'
        : this.missionType === 1 ? '各段按最高 COMBO 比名次。断连会清零当前计数，已达到的最高值保留。会尝试换队长、换卡和重配留影，最终按完整复算的候选推荐。'
        : '看整场得分，也看 JUST 带来的名次奖励。';
      this.q('method-comparison').textContent = this.missionType === 2
        ? '每档对局都包含抢段对手。按实际名次结算我方得分，独占第一时再比较原领先对手从第一降到第二少拿的奖励。并列第一时对手奖励不变。综合推荐尽量缩小三档对局中相对最佳队伍的最大分差损失。抢段推荐按三档等权的场均第一段数选择，含并列。可加入自配队对照。自动交叉复核，停止后可续接。'
        : this.missionType === 1 ? '用全卡库满养成的计数队作固定对手。每次按段内最高 COMBO、区间分、PERFECT 数依次排名，并列同名次。把三段奖励加上音符分，按曲池加权均分推荐。对手沿用相同操作条件，技能顺序分别打乱。'
        : '比较不同对手计数下，换成另一支候选最多能多拿多少分。优先推荐这个差距更小的队伍。';
      this.q('method-range').textContent = this.missionType === 2
        ? '两端分别是三段末位、三段第一的平均分，单局可以超出。展开「单局分数波动」，选择歌曲和三段名次后可按需计算平均分、P10–P90 与样本极值；它们使用当前养成和参考发挥，包含 LUCK 抽选与普通技能顺序的波动，样本最高不代表理论上限。'
        : this.missionType === 1 ? '参考对局显示对阵计数队的整场均分。逐曲数据列出各段的峰值与本次完整候选最高值的差距。可切换对手试算或固定名次查看其他情景。'
        : '左端是三段末位，右端是三段第一，使用所选卡库养成和参考发挥。多首歌默认同等重要；可在高级设置调整各曲影响。';
      if(this.trialMode||this.countMode){
        this.q('method-intro').textContent=this.trialMode
          ? '个人激奏分按音符分加三段名次奖励估算。合做要求同一局同时满足分数和单段计数。'
          : '每局取三段中的最高计数，多段过线只计一次。';
        this.q('method-comparison').textContent='先计算各曲达标样本占比，再按曲目权重汇总。只比较当前候选，样本占比不能预测实战成功率。';
      }
      this.q('method-dialog').showModal();
    });
    listen(this.q('method-close'), 'click', () => this.q('method-dialog').close());
    const limitsDialog = this.q('limits-dialog'), limitFields = [...limitsDialog.querySelectorAll('select')];
    let savedLimits;
    listen(this.q('limits-open'), 'click', () => {
      savedLimits = limitFields.map(field => field.value);
      this.q('limits-error').textContent = ''; limitsDialog.showModal();
    });
    listen(this.q('limits-close'), 'click', () => limitsDialog.close());
    listen(limitsDialog, 'close', () => {
      if (savedLimits) limitFields.forEach((field, i) => { field.value = savedLimits[i]; });
      this.updateSetupSummary();
    });
    listen(this.q('limits-reset'), 'click', () => {
      limitFields.forEach(field => { field.value = field.name.endsWith('-min') ? '0' : '5'; });
      this.q('limits-error').textContent = '';
    });
    listen(this.q('limits-apply'), 'click', () => {
      try {
        this.skillPreferences(); savedLimits = null; limitsDialog.close(); this.invalidate();
      } catch (error) { this.q('limits-error').textContent = error.message; }
    });
    listen(this.q('custom-weights'), 'change', () => {
      if (!this.q('custom-weights').checked) this.songs.forEach(song => { song.weight = 1; });
      this.renderSongs(); this.updateSetupSummary();
    });
    this.songPicker = createArenaSongPicker({ charts: this.data.charts, onChange: songs => {
      this.songs = songs;
      this.invalidate(); this.renderSongs();
    } });
    this.append(this.songPicker.element);
    for (const [selector,type] of [['[data-arena-stage]','goal'],['.arena-pool-controls','song'],['[data-arena-team]','team']]) {
      const title = this.querySelector(selector+' h2');
      title.replaceWith(heading(type,title.textContent));
    }
    this.stageOptions = setupQuickOptions(this.querySelector('.arena-controls'));
    const perfFields = this.querySelector('.arena-performance-fields');
    if (perfFields) enhanceNumericInputs(perfFields);
    this.stageMode = 'schedule'; this.stageReady = false; this.q('run').disabled = true;
    const params = new URLSearchParams(location.search);
    this.targets={};
    enhanceNumericInputs(this.q('threshold'));
    for (const mode of ['count', 'trial']) {
      listen(this.q(mode+'-mode'), 'change', event => {
        this.setStageTarget(event.target.checked ? mode : 'competition');
        if (this.countMode) this.q('target').focus();
      });
    }
    listen(this.q('target'),'input',()=>{
      this.targets[this.missionType]=this.q('target').value;
      this.refreshTrialTarget?.();
      if(this.report)this.renderResults();
    });
    this.stageSeason = params.get('season'); this.stagePeriod = params.get('regulation') ?? '';
    if (params.has('band')) this.q('form').elements.bandId.value = params.get('band');
    listen(this.q('form').elements.bandId, 'change', () => {
      const fields=this.q('form').elements;
      if(this.trialTeam&&String(this.trialTeam.band)!==fields.bandId.value){
        if(fields.comparisonTeam.value==='trial')fields.lockFormation.checked=false;
        this.trialTeam=null;
        this.refreshComparisonTeams();
      }
      this.q('settings').open=true; this.stageTouched = true; this.stagePeriod = ''; this.syncStage(); });
    listen(this.q('period'), 'click', () => { this.renderPeriods(); this.q('period-dialog').showModal(); this.q('period-list').querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'center' }); });
    listen(this.q('period-close'), 'click', () => this.q('period-dialog').close());
    listen(this.q('period-current'), 'click', () => this.selectPeriod(''));
    for (const button of this.querySelectorAll('[data-stage-source]')) listen(button, 'click', () => {
      this.stageTouched = true; this.stageMode = button.dataset.stageSource; this.invalidate(); this.syncStage();
    });
    this.entryId=teamEntryId();
    this.entryParams=params;
    const restored=!params.has('trialTask') && this.restoreStageSetup(params);
    this.loadStage(params.has('band')||Boolean(restored)).then(()=>{if(this.isConnected)bindStageTrials(this,params);});
    listen(document, 'visibilitychange', () => { if (!document.hidden) this.syncStage(); });
    listen(window,'pageshow',event=>{if(event.persisted)this.syncStage();});
    this.stageTimer = setInterval(() => { if (!document.hidden) this.syncStage(); }, 60000);
    listen(this.q('song-empty'), 'click', ()=>this.querySelector('[data-add-song]').click());
    listen(this.querySelector('[data-add-song]'), 'click', () => {
      this.songPicker.open(this.stageTracks, this.songs, this.q('form').elements.bandId.selectedOptions[0].text);
    });
    for (const button of this.q('levels').children) listen(button, 'click', () => {
      for (const song of this.songs) song.difficulty = button.dataset.level;
      this.invalidate(); this.renderSongs();
    });
    listen(this.q('all-songs'), 'click', () => {
      this.songs = addArenaSongs(this.songs, this.stageTracks, this.data.charts, 'hard');
      this.invalidate('已加入当前乐队全部可计算歌曲；新增歌曲使用 HARD，无 HARD 时使用最高可用难度。'); this.renderSongs();
    });
    listen(this.q('form').elements.cardScope, 'change', () => this.refreshProfile());
    const refresh = () => { this.invalidate('养成已更新。'); this.refreshProfile(); this.refreshTrialTarget?.(); };
    listen(window, 'personal-growth:changed', refresh);
    listen(window, 'storage', event => { if (event.key === this.store.key) refresh(); });
    listen(window, 'team-workspace:changed', () => this.refreshComparisonTeams());
    listen(window, 'storage', event => { if (event.key === this.teams.key) this.refreshComparisonTeams(); });
    this.refreshComparisonTeams();
    if (restored) {
      this.q('form').elements.comparisonTeam.value=restored.comparisonTeam??'';
      this.stageOptions.sync();
      if (restored.countMode) this.setStageTarget('count');
      this.syncStage();
    }
    this.refreshProfile();
    this.updateSetupSummary();
  }
  disconnectedCallback() { this.generation++; this.resultCache = null; this.distribution?.destroy(); this.replayView?.destroy(); this.worker?.terminate(); this.resumeWorker?.terminate(); this.loading?.abort(); this.events?.abort(); this.stageOptions?.destroy(); this.songPicker?.element.remove(); this.songOptions?.destroy(); clearInterval(this.stageTimer); destroySkillPopover(this); }
  get missionType() {
    if (this.report?.candidates.length) return this.report.candidates[0].songs[0].samples[0].sections[0].missionType;
    if (this.stageMode === 'manual') return Number(this.q('form').elements.missionType.value);
    const fixed = this.resolvedStage?.stage.missions.find(Boolean);
    if (fixed || !this.songs.length) return fixed;
    return this.rules.tables.LiveMusic.find(m => `music-${m._id}` === this.songs[0].trackId)?._gekisouMission1;
  }
  saveStageSetup(params) {
    const linked=this.entryParams;
    const task=linked.get('trialTask');
    if(task){
      if(!this.trialGoals)return false;
      params.trialTask=task;
      params.trialEvent=linked.get('trialEvent');
      params.trialRank=this.trialGoals.score?.rank;
    }
    const values={};
    for(const field of this.q('form').elements) {
      if(field.name)values[field.name]=field.type==='checkbox'?field.checked:field.value;
    }
    const key=this.teams.key+(task?':stage:trial':':stage');
    const entry={
      entryId:this.entryId,release:this.rules.sourceReleaseId,values,songs:this.songs,source:this.stageMode,
      targets:this.targets,countMode:this.countMode,trialMode:this.trialMode,trialTeam:this.trialTeam,
      task,eventId:params.trialEvent,rank:params.trialRank,regulation:this.resolvedStage?.stage.regulationId
    };
    sessionStorage.setItem(key,JSON.stringify(entry));
    return true;
  }
  restoreStageSetup(params) {
    const task=params.get('trialTask');
    const key=this.teams.key+(task?':stage:trial':':stage');
    let entry;
    try {entry=JSON.parse(sessionStorage.getItem(key));} catch {return;}
    if(params.get('restoreStage')!=='1'&&entry?.entryId!==this.entryId)return;
    if (!entry || entry.release!==this.rules.sourceReleaseId || entry.values.bandId!==this.q('form').elements.bandId.value) return;
    if(task){
      if(entry.task!==task||entry.eventId!==params.get('trialEvent')||entry.regulation!==this.resolvedStage.stage.regulationId)return;
      this.trialTeam=entry.trialTeam;
      this.refreshComparisonTeams();
    }
    for(const field of this.q('form').elements) {
      if(!field.name||!Object.hasOwn(entry.values,field.name))continue;
      if(field.type==='checkbox')field.checked=entry.values[field.name];
      else field.value=entry.values[field.name];
    }
    this.songs=entry.songs;
    this.stageMode=entry.source;
    this.targets=entry.targets;
    return {comparisonTeam:entry.values.comparisonTeam,countMode:entry.countMode,trialMode:entry.trialMode,rank:entry.rank};
  }
  stageRequest() {
    return { ...currentServerContext(), sourceReleaseId: this.rules.sourceReleaseId,
      bandId: this.q('form').elements.bandId.value, seasonId: this.stageSeason, regulationId: this.stagePeriod };
  }
  async loadStage(explicitBand) {
    try {
      this.stageData = await (this.data.stageData ?? artifact('projection/arena.json', { optional: true }));
      if (!this.isConnected) return;
      if (!explicitBand && !this.stageTouched && this.stageData) {
        const just = this.data.bands.find(band => {
          try { return resolveArenaStage(this.stageData, { ...this.stageRequest(), bandId: band.id }).stage.missions.every(m => m === 3); } catch { return false; }
        });
        if (just) this.q('form').elements.bandId.value = String(just.id);
      }
    } catch (error) { this.stageLoadError = error.message; }
    if (this.isConnected) this.syncStage();
  }
  syncStage() {
    const manual = this.stageMode === 'manual';
    this.q('manual').hidden = !manual; this.q('schedule').hidden = manual;
    for (const button of this.querySelectorAll('[data-stage-source]')) button.setAttribute('aria-pressed', String(button.dataset.stageSource === this.stageMode));
    const previous = this.resolvedStage?.stage.regulationId;
    this.resolvedStage = null; this.stageReady = manual;
    if (!manual) {
      const summary = this.q('stage-summary'); summary.replaceChildren();
      try {
        if (this.stageLoadError) throw Error(this.stageLoadError);
        const resolved = resolveArenaStage(this.stageData, this.stageRequest()); this.resolvedStage = resolved;
        const { stage, season, status } = resolved;
        const fixed = stage.missions.filter(Boolean);
        this.stageReady = !fixed.length || ([1, 2, 3].includes(fixed[0]) && fixed.every(m => m === fixed[0]));
        this.q('period-label').textContent = `${this.stagePeriod ? '所选场次' : '当前舞台'} · ${arenaStageTime(stage.validFrom, this.stageData.timeZone)}`;
        const attribute = this.data.attributes.find(a => Number(a.code) === stage.musicType)?.name ?? (stage.musicType === 0 ? '原曲属性' : 'ALL');
        const heading = el('div', '', 'arena-stage-identity'), state = el('span', status === 'current' ? '进行中' : status === 'upcoming' ? '预告试配' : '历史试配', 'arena-stage-state'); state.dataset.state = status;
        heading.append(el('span', season.name), state);
        const conditions = el('div', '', 'arena-stage-conditions'), attributeNode = el('div', '', 'arena-stage-attribute');
        const icon = this.data.filterVisualOptions.attribute.find(a => Number(a.value) === stage.musicType)?.icon;
        if (icon) { const image = el('img'); image.src = icon; image.alt = ''; attributeNode.append(image); }
        else attributeNode.append(el('span', stage.musicType === 99 ? 'ALL' : '♪', 'arena-attribute-symbol'));
        const caption = el('div'); caption.append(el('small', '舞台属性'), el('strong', attribute)); attributeNode.append(caption);
        const missions = el('ol', '', 'arena-stage-missions');
        stage.missions.forEach((m, i) => { const step = el('li'); step.dataset.mission = m; step.append(el('small', `第 ${i + 1} 段`), el('strong', arenaMissionNames[m] ?? '原曲')); missions.append(step); });
        conditions.append(attributeNode, missions);
        const validity = el('p', '', 'arena-stage-validity'); validity.append(el('span', `${arenaStageTime(stage.validFrom, this.stageData.timeZone)} — ${arenaStageTime(stage.validUntil, this.stageData.timeZone)}`), el('small', this.stageData.timeZone === 'Asia/Tokyo' ? 'UTC+9' : this.stageData.timeZone));
        summary.append(heading, conditions, validity);
        if (!this.stageReady) summary.append(el('p', '请选择三段相同的 COMBO、JUST 或 LUCK 场次。', 'arena-stage-note'));
      } catch (error) { summary.append(el('p', error.message)); }
    }
    if (previous && previous !== this.resolvedStage?.stage.regulationId) this.invalidate('舞台条件已更新，请重新推荐。');
    this.q('run').disabled = !this.stageReady || Boolean(this.worker || this.loading);
    this.stageOptions?.sync();
    const option = this.q('form').elements.bandId.selectedOptions[0];
    this.q('band-name').textContent = option.text;
    const cover = this.q('cover');
    cover.hidden = !option.dataset.cover;
    if (!cover.hidden && cover.getAttribute('src') !== option.dataset.cover) cover.src = option.dataset.cover;
    this.stageTracks = arenaStageTracks(this.data.tracks, this.data.charts, this.q('form').elements.bandId.value);
    const allowed = new Set(this.stageTracks.map(track => track.id)), removed = this.songs.filter(song => !allowed.has(song.trackId));
    if (removed.length) {
      this.songs = this.songs.filter(song => allowed.has(song.trackId));
      this.invalidate(`已移除其他乐队的 ${removed.length} 首歌，请为当前舞台选歌。`);
    }
    this.q('song-scope').textContent = `乐队曲池 · ${this.stageTracks.length} 首`;
    if (this.songBand!==option.value) {
      const jackets=this.q('song-empty').querySelector('.tc-jackets');
      jackets.replaceChildren(...this.stageTracks.filter(t=>t.jacketUrl).slice(0,3).map(t=>{
        const image=el('img');image.alt='';image.src=t.jacketUrl;return image;
      }));
    }
    if (this.songBand !== this.q('form').elements.bandId.value || removed.length) this.renderSongs();
    this.songBand = this.q('form').elements.bandId.value;
    this.updateSetupSummary();
  }
  selectPeriod(id) {
    this.stageTouched = true; this.stagePeriod = id;
    this.q('period-dialog').close(); this.invalidate(); this.syncStage();
  }
  renderPeriods() {
    const now = Date.now(), zone = this.stageData?.timeZone;
    this.q('period-zone').textContent = zone === 'Asia/Tokyo' ? 'UTC+9' : zone ?? '';
    this.q('period-list').replaceChildren(...(this.resolvedStage?.periods ?? []).map(period => {
      const button = el('button', '', 'arena-period-option'); button.type = 'button';
      const current = Date.parse(period.validFrom) <= now && now < Date.parse(period.validUntil);
      const state = current ? '进行中' : Date.parse(period.validFrom) > now ? '预告' : '历史';
      const date = el('span', '', 'arena-period-date');
      date.append(el('strong', arenaStageTime(period.validFrom, zone)), el('small', state));
      const attribute = this.data.attributes.find(a => Number(a.code) === period.attribute)?.name ?? '原曲';
      const attributeNode = el('span', '', 'arena-period-attribute');
      const icon = this.data.filterVisualOptions.attribute.find(a => Number(a.value) === period.attribute)?.icon;
      if (icon) { const image = el('img'); image.src = icon; image.alt = ''; attributeNode.append(image); }
      attributeNode.append(el('span', attribute));
      const missions = el('span', '', 'arena-period-missions');
      period.missions.forEach(m => { const badge = el('span', arenaMissionNames[m] ?? '原曲', 'arena-mission-badge'); badge.dataset.mission = m; missions.append(badge); });
      button.append(date, attributeNode, missions, el('span', '✓', 'arena-period-check'));
      button.setAttribute('aria-pressed', String(period.id === this.resolvedStage.stage.regulationId));
      button.setAttribute('aria-label', `${arenaStageTime(period.validFrom, zone)} ${state} ${attribute} ${period.missions.map(m => arenaMissionNames[m] ?? '原曲').join(' / ')}`);
      button.dataset.state = current ? 'current' : '';
      button.addEventListener('click', () => this.selectPeriod(period.id)); return button;
    }));
  }
  renderConditionSummary(segments) {
    const summary = this.q('condition-summary');
    if (!summary) return;
    summary.replaceChildren(...segments.filter(Boolean).map(({ icon, text }) => {
      const seg = el('span', '', 'arena-sum-seg');
      if (icon) {
        const img = el('img'); img.src = icon; img.alt = ''; img.loading = 'lazy';
        seg.append(img);
      }
      seg.append(document.createTextNode(text));
      return seg;
    }));
  }
  setStageTarget(mode) {
    this.countMode = this.q('count-mode').checked = mode === 'count';
    this.trialMode = this.q('trial-mode').checked = mode === 'trial';
    this.q('goal-hint').hidden = this.countMode || this.trialMode;
    this.q('threshold').hidden = this.q('target-note').hidden = this.q('target').disabled = !this.countMode;
    this.updateSetupSummary();
    if (this.report) this.renderResults();
  }
  updateSetupSummary() {
    const form = this.q('form').elements;
    this.q('misses').hidden = form.missPercent.disabled = this.missionType !== 1;
    const misses = !form.missPercent.disabled && Number(form.missPercent.value);
    this.q('target-label').textContent=(arenaMissionNames[this.missionType] ?? '单段计数')+' ≥';
    this.q('target').value=this.targets?.[this.missionType]??'';
    this.refreshTrialTarget?.();
    const fixed = form.lockFormation.checked;
    if(form.comparisonTeam.options.length)form.comparisonTeam.options[0].textContent=fixed?'选择已保存队伍':'不加入对照';
    if(this.countMode && !this.worker)this.q('run').title='用舞台候选的模拟样本比较单段目标';
    else this.q('run').removeAttribute('title');
    this.q('skills').hidden = fixed || this.missionType !== 3;
    this.q('comparison').hidden = !fixed && this.missionType !== 2;
    this.q('comparison-label').textContent = fixed ? '固定队伍' : '自配队对照（可选）';
    this.q('run').textContent = fixed ? '评估队伍' : '推荐队伍';
    if (!this.report && !this.worker && !this.loading) {
      const bandOpt = form.bandId.selectedOptions[0];
      const bandIcon = bandOpt?.dataset.icon || this.data.filterVisualOptions?.band?.find(b => String(b.value) === String(form.bandId.value))?.icon;
      const stageCode = this.stageMode === 'manual' ? form.musicType.value : this.resolvedStage?.stage.musicType;
      const attrVisual = stageCode !== '' && stageCode != null ? this.data.filterVisualOptions?.attribute?.find(a => Number(a.value) === Number(stageCode)) : null;
      const attrName = stageCode === '' || stageCode == null ? '未选属性' : Number(stageCode) === 0 ? '原曲属性' : (this.data.attributes.find(a => Number(a.code) === Number(stageCode))?.name ?? 'ALL');
      const missionLabel = this.missionType ? arenaMissionNames[this.missionType]+' ×3' : '随歌曲';
      this.renderConditionSummary([
        { icon: bandIcon, text: bandOpt?.text ?? '参赛乐队' },
        { icon: attrVisual?.icon, text: `${attrName} · ${missionLabel}` },
        { text: `${form.cardScope.value === 'reference' ? '全卡库满养成' : '我的养成'} · ${form.participantCount.value} 人` },
        { text: `${this.songs.length} 首歌 · ±${form.timingSpreadMs.value || '—'}ms` },
      ]);
    }
    this.q('performance-summary').textContent = `${misses ? `漏击 ${misses}%` : '稳定 FC'} · ±${form.timingSpreadMs.value || '—'}ms${form.samples.value === '1' ? '' : ` · ${form.samples.value}组`}`;
    this.q('dock-summary').textContent = `${form.bandId.selectedOptions[0]?.text ?? '选择乐队'} · ${this.songs.length ? `${this.songs.length} 首歌` : '未选歌曲'} · ${form.participantCount.value} 人`;
    this.q('pool-hint').textContent = `已选 ${this.songs.length} 首 · ${form.customWeights.checked ? '自定义重要程度' : '同等重要'} · 人数只影响名次奖励`;
    const weightSummary = this.q('weight-summary');
    if (weightSummary) weightSummary.textContent = form.customWeights.checked ? '自定义重要程度' : '同等重要';
    if (!this.q('limits-dialog').open) {
      const limits = [...this.q('limits-dialog').querySelectorAll('select')].filter(field => Number(field.value) !== (field.name.endsWith('-min') ? 0 : 5)).length;
      this.q('preference').textContent = [form.skillPreference.value === 'none' ? '' : form.skillPreference.selectedOptions[0].text, limits ? '限制 '+limits+' 项' : ''].filter(Boolean).join(' · ') || '技能偏好与数量';
      this.q('limits-open').textContent = `数量限制 · ${limits ? `已设 ${limits} 项` : '未设置'}`;
    }
    this.querySelector('[data-add-song]').disabled = !this.stageTracks?.length;
    this.q('all-songs').disabled = !this.stageTracks?.length;
    for (const button of this.q('levels').children) button.setAttribute('aria-pressed',String(this.songs.every(song=>song.difficulty===button.dataset.level)));
    this.q('song-empty').hidden = this.songs.length > 0;
    this.q('song-empty').disabled = !this.stageTracks?.length;
  }
  q(name) { return this.querySelector(`[data-arena-${name}]`); }
  status(text, error = false) { const node = this.q('status'); node.textContent = text; node.toggleAttribute('data-error', error); }
  refreshComparisonTeams() {
    const select = this.q('form').elements.comparisonTeam, selected = select.value;
    const previous = this.comparisonTeams?.find(team => team.id === selected);
    try {
      this.comparisonTeams = currentServerContext().serverId ? this.teams.read().teams : [];
      this.q('comparison-note').textContent = '选用「卡库与队伍」中保存的编成，保留配对与队长，按当前卡库养成、账号和舞台条件重算；对照队也会参与推荐与换卡探索。';
    } catch (error) {
      this.comparisonTeams = [];
      this.q('comparison-note').textContent = `无法读取保存队伍：${error.message}`;
    }
    if(this.trialTeam)this.comparisonTeams.unshift(this.trialTeam);
    select.replaceChildren(new Option('不加入对照', ''), ...this.comparisonTeams.map(team => new Option(team.name, team.id)));
    const current = this.comparisonTeams.find(team => team.id === selected);
    select.value = current?.id ?? '';
    if (previous && JSON.stringify(previous.draft.slots) !== JSON.stringify(current?.draft.slots)) this.invalidate('自配队已更新，请重新推荐。');
  }
  refreshProfile() {
    const reference = this.q('form').elements.cardScope.value === 'reference';
    this.profileError = null;
    this.q('card-scope-note').textContent = reference
      ? '全卡库按满等级、满突破／觉醒、满技能计算；账号加成沿用个人设置，未导入时使用基础值。'
      : '按个人卡库的实际养成计算。';
    try {
      this.profile = reference && !currentServerContext().serverId ? null : this.store.read();
      this.querySelector('[data-profile-status]').textContent = reference ? `全卡库 · 满养成 · ${this.profile ? '个人账号加成' : '基础账号加成'}` : this.profile
        ? `${this.profile.inventory.memberCardIds.length} 成员 / ${this.profile.inventory.supportCardIds.length} 留影`
        : '请从「卡库与队伍」导入养成';
    } catch (error) { this.profile = null; this.profileError = error.message; this.querySelector('[data-profile-status]').textContent = error.message; }
  }
  finish({ retain = false } = {}) {
    if (retain) { this.resumeWorker?.terminate(); this.resumeWorker = this.worker; } else this.worker?.terminate();
    this.worker = null; this.loading = null; this.luckRunning = false; this.stopRequested = false;
    this.q('run').disabled = !this.stageReady; this.q('cancel').hidden = true; this.q('cancel').disabled = false; this.q('progress').hidden = true;
  }
  invalidate(message = '') {
    this.distribution?.destroy(); this.distribution = null; this.distributionInput = null;
    this.distributionCache = new Map(); this.distributionState = { songIndex: 0, ranks: [1, 1, 1], open: false };
    this.replayView?.destroy(); this.replayView = null; this.replayInput = null;
    this.replayCache = new Map(); this.replayState = { songIndex: 0, ranks: [1, 1, 1], sampleIndex: 0 };
    this.generation++; this.loading?.abort(); this.finish(); this.resumeWorker?.terminate(); this.resumeWorker = null; this.report = null;
    this.q('continue').hidden = true;
    this.q('save-slot').replaceChildren();
    this.q('results').replaceChildren(); this.previewChanged = null; this.bestScore = null; this.preview = null; this.selectedCandidateId = null; this.resultTab = 0; this.status(message);
    this.updateSetupSummary();
  }
  fillDifficulties(select, trackId, selected = 'hard') {
    const charts = this.data.charts.filter(c => c.trackId === trackId && c.analysisDataUrl);
    select.replaceChildren(...['easy', 'normal', 'hard', 'expert'].flatMap(difficulty => {
      const chart = charts.find(c => c.difficulty === difficulty); if (!chart) return [];
      const option = el('option', `${difficulty.toUpperCase()} ${chart.displayLevel}`); option.value = difficulty; return [option];
    }));
    if (charts.some(c => c.difficulty === selected)) select.value = selected;
  }
  renderSongs() {
    this.songOptions?.destroy();
    const customWeights = this.q('custom-weights').checked;
    this.querySelector('.arena-pool-controls').toggleAttribute('data-custom-weights', customWeights);
    this.querySelector('[data-song-list]').replaceChildren(...this.songs.map((song, index) => {
      const row = el('li'), weight = el('input'), remove = el('button', '', 'ui-icon-btn arena-song-remove'), difficulty = el('select');
      const controls = el('div', '', 'arena-song-options'), difficultyLabel = el('div', '', 'arena-song-difficulties'), weightLabel = el('label', '重要程度');
      weightLabel.className = 'arena-song-weight';
      this.fillDifficulties(difficulty, song.trackId, song.difficulty);
      difficulty.setAttribute('aria-label', `${song.title} 统一难度`);
      difficulty.addEventListener('input', () => { song.difficulty = difficulty.value; });
      weight.type = 'number'; weight.min = '0.01'; weight.max = '10000'; weight.step = 'any'; weight.value = song.weight;
      weight.disabled = !customWeights;
      weight.setAttribute('aria-label', `${song.title} 重要程度`);
      weight.addEventListener('input', () => { song.weight = Number(weight.value); });
      remove.type = 'button'; remove.setAttribute('aria-label', `移除 ${song.title}`); remove.title = '移除';
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.7'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('aria-hidden', 'true');
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', 'M4.5 4.5l7 7M11.5 4.5l-7 7'); svg.append(p); remove.append(svg);
      remove.addEventListener('click', () => { this.songs.splice(index, 1); this.invalidate(); this.renderSongs(); });
      difficultyLabel.append(difficulty); weightLabel.append(weight);
      controls.append(difficultyLabel, weightLabel);
      const track = this.data.tracks.find(track => track.id === song.trackId), jacket = el('img');
      if (track.jacketUrl) jacket.src = track.jacketUrl; jacket.alt = ''; jacket.loading = 'lazy';
      const copy = el('div', '', 'arena-song-copy'); copy.append(el('strong', song.title), controls);
      row.append(jacket, copy, remove); return row;
    }));
    this.q('levels').hidden = this.songs.length < 2;
    const list = this.q('list');
    list.hidden = !this.songs.length;
    this.q('selected').textContent = '已选 '+this.songs.length+' 首';
    this.q('jackets').replaceChildren(...[...list.querySelectorAll('li > img[src]')].slice(0,3).map(img=>img.cloneNode()));
    if (customWeights || this.songs.length === 1) list.open = true;
    else if (this.songPicker.element.open) list.open = false;
    for (const button of this.q('levels').children) {
      button.disabled = this.songs.some(song=>!this.data.charts.some(chart=>chart.trackId===song.trackId && chart.analysisDataUrl && chart.difficulty===button.dataset.level));
    }
    this.songOptions = setupQuickOptions(this.querySelector('[data-song-list]'));
    for (const button of this.querySelectorAll('.arena-song-difficulties button')) {
      const short = { easy: 'EZ', normal: 'NM', hard: 'HD', expert: 'EX' }[button.dataset.difficulty];
      button.querySelector('span').textContent = button.textContent.replace(/EASY|NORMAL|HARD|EXPERT/, short);
    }
  }
  skillPreferences() {
    if (this.missionType !== 3) return normalizeArenaSkillPreferences();
    const form = new FormData(this.q('form'));
    return normalizeArenaSkillPreferences({ preference: form.get('skillPreference'), limits:
      Object.fromEntries(['member', 'support'].map(kind => [kind, Object.fromEntries(Object.keys(arenaSkillRoles)
        .map(role => [role, Object.fromEntries(['min', 'max'].map(bound => [bound, Number(form.get(`skill-${kind}-${role}-${bound}`))]))]))])) });
  }
  renderLoadingState(phaseText = '正在准备配队计算…', detail = '') {
    const root = this.q('results');
    const stage = el('section', '', 'arena-loading-stage ui-sheet');
    stage.setAttribute('role', 'status');
    stage.setAttribute('aria-live', 'polite');
    stage.setAttribute('aria-busy', 'true');
    const head = el('div', '', 'arena-loading-head');
    const wave = el('span', '', 'arena-loading-wave');
    wave.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 4; i++) wave.append(el('i'));
    const copy = el('div', '', 'arena-loading-copy');
    const title = el('strong', phaseText, 'arena-loading-title');
    const sub = el('small', detail || '结果就绪后将自动展示，保留底部进度条实时反馈。', 'arena-loading-detail');
    copy.append(title, sub);
    head.append(wave, copy);
    const skeleton = el('div', '', 'arena-loading-skeleton');
    skeleton.setAttribute('aria-hidden', 'true');
    const rail = el('div', '', 'arena-skeleton-rail');
    for (let i = 0; i < 2; i++) {
      const card = el('div', '', 'arena-skeleton-card');
      card.append(el('span', '', 'arena-skel-line arena-skel-line--sm'), el('span', '', 'arena-skel-strip'), el('span', '', 'arena-skel-line arena-skel-line--md'));
      rail.append(card);
    }
    const main = el('div', '', 'arena-skeleton-main');
    main.append(el('span', '', 'arena-skel-line arena-skel-line--lg'), el('span', '', 'arena-skel-line arena-skel-line--md'));
    const grid = el('div', '', 'arena-skeleton-grid');
    for (let i = 0; i < 5; i++) grid.append(el('span', '', 'arena-skel-slot'));
    main.append(grid);
    skeleton.append(rail, main);
    stage.append(head, skeleton);
    root.replaceChildren(stage);
  }
  updateLoadingState(phaseText, detail = '') {
    const stage = this.q('results')?.querySelector('.arena-loading-stage');
    if (!stage) return;
    const title = stage.querySelector('.arena-loading-title');
    const sub = stage.querySelector('.arena-loading-detail');
    if (title && phaseText) title.textContent = phaseText;
    if (sub && detail) sub.textContent = detail;
  }
  async run() {
    if(this.countMode&&(!this.q('target').value||!this.q('target').checkValidity())){
      this.status('请输入正整数单段目标。',true);this.q('target').focus();return;
    }
    this.invalidate(); const requestId = this.generation, started = performance.now();
    try {
      this.refreshProfile();
      if (this.profileError) throw Error(this.profileError);
      const form = new FormData(this.q('form'));
      const cardScope = form.get('cardScope');
      if (cardScope === 'owned' && !this.profile) throw Error('请从「卡库与队伍」导入养成，或选择全卡库参考。');
      if (!this.songs.length) throw Error('请选歌，或全选当前乐队。');
      const fixedTeam=form.has('lockFormation');
      const skillPreferences = fixedTeam ? undefined : this.skillPreferences();
      let stage;
      if (this.stageMode === 'schedule') {
        const resolved = resolveArenaStage(this.stageData, this.stageRequest());
        if (resolved.stage.regulationId !== this.resolvedStage?.stage.regulationId) { this.syncStage(); throw Error('舞台条件已更新，请确认后重新推荐'); }
        stage = { ...resolved.stage, participantCount: Number(form.get('participantCount')) };
      } else {
        if (form.get('musicType') === '') throw Error('请选择舞台属性');
        stage = { bandId: Number(form.get('bandId')), musicType: Number(form.get('musicType')), missions: Array(3).fill(Number(form.get('missionType'))), participantCount: Number(form.get('participantCount')) };
      }
      const performanceScenario = { profile: 'steady', timingSpreadMs: Number(form.get('timingSpreadMs')), missRate: Number(form.get('missPercent')) / 100, samples: Number(form.get('samples')), seed: 20261105 };
      const profile = structuredClone(this.profile), songs = structuredClone(this.songs);
      const music = this.rules.tables.LiveMusic.find(m => `music-${m._id}` === songs[0].trackId);
      this.luckRunning = stage.missions.every((m, i) => (m || music?.[`_gekisouMission${i + 1}`]) === 2);
      const comparisonTeam = fixedTeam || this.luckRunning ? this.comparisonTeams.find(team => team.id === form.get('comparisonTeam')) ?? null : null;
      if (fixedTeam && !comparisonTeam) throw Error('请选择已保存队伍，保留原配对和队长。');
      this.q('cancel').textContent = this.luckRunning ? '停止' : '取消';
      this.q('run').disabled = true; this.q('cancel').hidden = false; this.loading = new AbortController();
      this.q('settings').open = false;
      this.status('读取完整谱面…');
      this.renderLoadingState('正在读取完整谱面…', `共 ${songs.length} 首歌曲 · 准备开始 ${arenaMissionNames[this.missionType]} 配队计算`);
      const charts = songs.map(song => this.data.charts.find(c => c.trackId === song.trackId && c.difficulty === song.difficulty));
      const loader = createBoundedChartLoader({ candidates: charts, signal: this.loading.signal, concurrency: 4, lookahead: 3 });
      try {
        for (const [index, song] of songs.entries()) {
          const chart = await loader.loadChart(charts[index]);
          // The URL comes from this page's pinned content catalog. Older chart
          // documents omit the release field; bind them at this loading boundary.
          song.chart = { ...chart, sourceReleaseId: chart.sourceReleaseId ?? this.rules.sourceReleaseId };
        }
      } finally { await loader.close(); }
      if (requestId !== this.generation) return;
      this.replayInput = { rules: this.rules, stage, songs, performanceScenario };
      if (this.luckRunning) this.distributionInput = { rules: this.rules, stage, songs, performanceScenario };
      const payload = { rules: this.rules, profile, stage, songs, performanceScenario, cardScope, skillPreferences, comparisonTeam, fixedTeam };
      const request = this.resultCache(payload);
      this.q('progress').hidden = false;
      this.status('正在生成候选队伍…');
      this.updateLoadingState('正在生成候选队伍…', '按当前舞台与养成条件筛选候选编成');
      const receive = ({ data }) => {
        if (data.requestId !== this.generation) return;
        if (data.type === 'progress') {
          const p = data.progress; this.q('progress').value = p.completed / p.total;
          if (this.stopRequested) return;
          const phases = { 'combo-reference': '评估满养成计数对手', 'combo-screen': `第 ${p.round} 轮初筛换卡与队长方案`, 'combo-combine': `第 ${p.round} 轮初筛多卡组合`,
            'combo-refine': `第 ${p.round} 轮复算入围队伍`,
            'just-refine': `第 ${p.round} 轮比较 JUST 换卡与配对`,
            'luck-reference-generate': '生成完整参考对手', 'luck-reference': '回放参考对手', 'luck-reference-validate': '复核参考对手', 'luck-screen': 'LUCK 初筛', 'luck-expand': '探索新的配队组合', 'luck-neighbours': '比较替换方案', 'luck-refine': '复算前列队伍', 'luck-validate': '独立抽样复核' };
          const progressText = p.phase === 'generate' ? `生成候选 ${p.completed} / ${p.total} · 已保留 ${p.candidates} 队`
            : `${phases[p.phase] ?? '比较队伍'} ${p.completed} / ${p.total}${p.candidates ? ` · ${p.round ? '本批' : '已比较'} ${p.candidates} 队` : ''}${p.pending ? ` · 待探索 ${p.pending} 队` : ''}`;
          this.status(progressText);
          if (!this.report?.candidates?.length) {
            this.updateLoadingState(p.phase === 'generate' ? '正在生成候选队伍…' : `${phases[p.phase] ?? '正在比较候选队伍'}…`, progressText);
          }
        } else if (data.type === 'result' || data.type === 'snapshot') {
          if (stage.source === 'schedule' && !this.stagePeriod) {
            try {
              if (resolveArenaStage(this.stageData, this.stageRequest()).stage.regulationId !== stage.regulationId) throw Error('舞台条件已更新');
            } catch { this.invalidate('舞台条件已更新，请重新推荐。'); this.syncStage(); return; }
          }
          if (data.type === 'result') this.finish({ retain: Boolean(data.result.search?.canContinue) });
          this.report = data.type === 'snapshot' || request.cached ? data.result : request.complete(data.result);
          if (this.report.candidates.length) { this.renderResults(); this.q('settings').open = false; }
          if (data.type === 'result') {
            this.q('continue').hidden = !this.resumeWorker;
            this.q('results').scrollIntoView({ block: 'start' });
            const seconds = (request.cached ? performance.now() - started : data.result.search?.elapsedMs ?? performance.now() - started) / 1000;
            const completion = data.result.fixedTeam?'固定队伍评估完成':{ stable: '已完成 · 多批抽样推荐一致', close: '已完成 · 前列方案接近', unresolved: '已完成 · 抽样尚无法分清前列方案' }[data.result.search?.completion?.status];
            this.status(`${request.cached ? '已复用相同设置的结果 · ' : ''}${data.result.search?.stopped ? '已停止 · ' : completion ? `${completion} · ` : ''}${data.result.evaluated ?? data.result.candidates.length} 队 · ${seconds.toFixed(1)} 秒${this.resumeWorker ? ' · 可继续计算' : ''}`);
          }
        } else { this.finish(); this.report = null; this.q('results').replaceChildren(); this.status(data.error, true); }
      };
      const sourceLabel = this.stageMode === 'manual' ? '手动试配' : this.resolvedStage.status === 'current' ? '当前舞台' : this.resolvedStage.status === 'past' ? '历史试配' : '预告试配';
      const bandOpt = this.q('form').elements.bandId.selectedOptions[0];
      const bandIcon = bandOpt?.dataset.icon || this.data.filterVisualOptions?.band?.find(b => String(b.value) === String(stage.bandId))?.icon;
      const attrVisual = this.data.filterVisualOptions?.attribute?.find(a => Number(a.value) === Number(stage.musicType));
      this.renderConditionSummary([
        { icon: bandIcon, text: bandOpt.text },
        { icon: attrVisual?.icon, text: `${sourceLabel} · ${this.data.attributes.find(a => Number(a.code) === stage.musicType)?.name ?? '原曲'} · ${arenaMissionNames[this.missionType]+' ×3'}` },
        { text: `${cardScope === 'reference' ? '全卡库满养成' : '我的养成'} · ${stage.participantCount} 人` },
        { text: `${songs.length} 首歌` },
      ]);
      if (request.cached) {
        receive({ data: { type: 'result', requestId, result: request.cached } });
        return;
      }
      this.worker = new Worker(new URL('./arena-team-worker.mjs', import.meta.url), { type: 'module' });
      this.worker.onmessage = receive;
      this.worker.onerror = event => { if (requestId === this.generation) { this.finish(); this.status(event.message || '计算未完成，请重新尝试。', true); } };
      this.worker.postMessage({ requestId, workers: calculationParallelism(), compactResult: true, payload });
    } catch (error) { if (requestId === this.generation) { this.loading?.abort(); this.finish(); this.status(error.message, true); } }
  }
  skillBadges(skill) {
    const badges = el('div', '', 'arena-skill-badges');
    const mission = el('span', arenaMissionNames[skill.mission], 'arena-mission-badge'); mission.dataset.mission = skill.mission;
    badges.append(mission);
    for (const type of skill.types) { const badge = el('span', type, 'arena-effect-badge'); badge.dataset.effect = type; badges.append(badge); }
    badges.append(el('small', `Lv.${skill.level}`));
    return badges;
  }
  lineup(candidate, skills) {
    const lineup = el('div', '', 'arena-lineup');
    lineup.setAttribute('aria-label', '五组配对，上方成员，下方留影');
    for (const [index, slot] of candidate.draft.slots.entries()) {
      const pair = el('section', '', 'arena-pair'); pair.toggleAttribute('data-leader', index === 2);
      pair.setAttribute('aria-label', `配对 ${index + 1}${index === 2 ? ' · 队长' : ''}`);
      const position = el('span', index === 2 ? '★ 队长' : `配对 ${index + 1}`, 'arena-pair-position');
      position.setAttribute('aria-hidden', 'true'); pair.append(position);
      for (const kind of ['member', 'support']) {
        const id = slot[`${kind}CardId`], card = this.cards.get(id), growth = candidate.draft.modifiers.growth[id];
        const root = el('article', '', 'arena-card'); root.dataset.kind = kind;
        root.setAttribute('aria-label', `${kind === 'member' ? '成员' : '留影'} · ${card.displayName}`);
        const view = createTeamCardView(card, { growth, kind, data: this.data, corners: true, source: this.report.cardScope === 'reference' ? 'reference' : 'actual' });
        if (kind === 'support') {
          view.querySelector('[data-field=rank] img')?.replaceWith(el('span', '突', 'tw-card-stat-label'));
        }
        view.querySelector('.tw-card-relation')?.remove();
        const memberName = card.displayName.split('｜')[0];
        view.querySelector('.tw-card-source').textContent = memberName;
        const stats = [...view.querySelectorAll('.tw-card-meta > span, .tw-card-stat')].map(stat => stat.title);
        const source = this.report.cardScope === 'reference' ? '参考养成' : '当前养成';
        const peek = skillPeek(this, card, {
          growth, leader: index === 2, mode: 'gekisou', growthNote: [source, ...stats].join(' · ')
        });
        peek.textContent = '';
        peek.setAttribute('aria-label', `查看 ${card.displayName} 的养成与技能原文`);
        view.removeAttribute('title');
        view.querySelector('.tw-card-art').append(peek);
        root.append(view);
        if (kind==='member') root.append(el('small',memberName,'tc-member-name'));
        const rows = skills.byCard.get(id);
        for (const skill of rows) {
          const detail = el('div', '', 'arena-card-skill'); detail.toggleAttribute('data-inactive', !skill.active);
          detail.append(this.skillBadges(skill), el('p', skill.active ? skill.compactSummary : '本局不触发')); root.append(detail);
        }
        if (!rows.length) root.append(el('p', '无激奏技能', 'arena-hint'));
        pair.append(root);
      }
      lineup.append(pair);
    }
    return lineup;
  }
  teamSkills(skills) {
    const root = el('details', '', 'tc-stage-skills');
    root.open = true;
    const inactive = [...skills.byCard.values()].flat().filter(s => !s.active);
    const summary = el('summary', '技能与触发条件');
    summary.append(el('span', inactive.length ? `${inactive.length} 项本局不触发` : '按当前配对'));
    root.append(summary);
    const groups = el('div', '', 'arena-skill-groups');
    for (const group of skills.groups) {
      const section = el('section', '', 'arena-skill-group'); section.dataset.effect = group.role;
      const heading = el('h4'); heading.append(el('span', `${arenaMissionNames[group.mission]} · ${group.role}`), el('small', `${group.sources.length} 张`)); section.append(heading);
      const list = el('ul');
      for (const entry of group.entries) {
        const item = el('li'), sources = el('span', '', 'arena-skill-sources');
        for (const id of entry.sources) {
          const card = this.cards.get(id), thumb = el('img');
          thumb.src = card.imageUrl;
          thumb.alt = thumb.title = card.displayName;
          sources.append(thumb);
        }
        item.append(sources, el('span', entry.text));
        list.append(item);
      }
      section.append(list); groups.append(section);
    }
    root.append(groups);
    if (!skills.groups.length) root.append(el('p', '当前配对无可触发的激奏技能', 'arena-hint'));
    return root;
  }
  songResults(candidate) {
    const detail = el('section', '', 'arena-song-results');
    const mission = arenaMissionNames[this.missionType], key = arenaMissionFields[this.missionType];
    const combo = this.report.comboReference;
    const counts = candidate.songs.map(song => [0, 1, 2].map(j =>
      song.contest ? song.contest.sections[j].peak : mean(song.samples, sample => sample.sections[j][key])));
    const scale = Math.max(1, ...counts.flat());
    const heading = el('header');
    heading.append(el('h3', mission + (combo ? ' · 各段峰值' : ' · 各段均值')), el('span', `${counts.length} 首`));
    detail.append(heading);
    candidate.songs.forEach((song, i) => {
      const info = this.report.songs[i], track = this.data.tracks.find(item => item.id === info.trackId);
      const row = el('article'), identity = el('header'), title = el('div');
      if (track?.jacketUrl) {
        const jacket = el('img'); jacket.src = track.jacketUrl; jacket.alt = ''; jacket.loading = 'lazy';
        identity.append(jacket);
      }
      const difficulty = el('small', info.difficulty.toUpperCase());
      difficulty.dataset.difficulty = info.difficulty;
      title.append(el('strong', info.title), difficulty);
      identity.append(title);
      const power = el('div', '', 'arena-song-power');
      power.append(el('span', '综合力 ' + number(song.power)));
      if (combo) power.append(el('strong', '参考均分 ' + number(song.contest.score)));
      row.append(identity, power);
      counts[i].forEach((value, j) => {
        const segment = el('div', '', 'arena-song-segment');
        const bar = el('span', '', 'arena-song-bar');
        bar.style.setProperty('--fill', value / scale * 100 + '%');
        segment.append(el('span', `第 ${j + 1} 段`), el('strong', number(value)), bar);
        if (combo) {
          const gap = this.report.fixedTeam ? '' : ` · 差 ${number(info.comboPeaks[j] - value)}`;
          segment.append(el('small', `对手 ${number(info.opponentPeaks[j])}${gap}`));
        }
        row.append(segment);
      });
      detail.append(row);
    });
    detail.append(el('p', combo
      ? `各段显示本队和参考对手的最高 COMBO。${this.report.fixedTeam ? '' : '差值为本次完整候选最高值减去本队峰值。'}参考均分按每次实际名次结算。`
      : '歌曲按设定的重要程度汇总，计数显示各次操作均值。', 'arena-hint'));
    return detail;
  }
  resultCard(candidate, title, primary = false) {
    const root = el('section', '', 'arena-result'), header = el('header', '', 'arena-result-header'); root.toggleAttribute('data-primary', primary);
    const heading = el('div', '', 'arena-result-heading'), songs = this.report.songs;
    heading.append(el('h2', title), el('small', `${this.report.cardScope === 'reference' ? '全卡库 · 满养成参考' : '个人实际养成'} · ${songs.length === 1 ? `${songs[0].title} · ${songs[0].difficulty.toUpperCase()}` : `${songs.length} 首曲池`}`)); header.append(heading);
    const save = el('button', '保存队伍'); save.type = 'button';save.className='ui-btn-primary';
    save.addEventListener('click', () => {
      try {
        this.teams.read();
        const draft = structuredClone(candidate.draft), ids = new Set(draft.slots.flatMap(s => [s.memberCardId, s.supportCardId]));
        draft.modifiers.growth = Object.fromEntries(Object.entries(draft.modifiers.growth).filter(([id]) => ids.has(id)));
        this.teams.saveTeam({ name: `${arenaMissionNames[this.missionType]} · ${title}`, draft }); save.textContent = '已保存'; save.disabled = true;
      } catch (error) { this.status(error.message, true); }
    });
    this.q('save-slot').replaceChildren(save);
    root.append(header);
    const preview = this.rankPreview(candidate, primary ? this.bestScore : this.report.candidates[0], primary);
    root.append(preview.root);
    const chart = el('div','','tc-song-recap');
    const jacket = el('img');jacket.alt='';
    const label = el('strong');
    const syncChart = () => {
      const song = songs[this.preview.songIndex];
      const selected = this.data.tracks.find(item=>item.id===song.trackId);
      jacket.hidden = !selected?.jacketUrl;
      if (!jacket.hidden) jacket.src=selected.jacketUrl;
      label.textContent = song.title+' · '+song.difficulty.toUpperCase();
    };
    chart.append(jacket,label);
    syncChart();
    preview.controls.addEventListener('change',syncChart);
    preview.root.append(chart);
    if (this.missionType === 2) {
      this.distribution = createArenaLuckDistribution({ input: this.distributionInput, candidate,
        state: this.distributionState, cache: this.distributionCache, available: !this.worker });
      preview.detail.append(this.distribution.element);
    }
    const skills = buildArenaTeamSkills(this.rules, candidate.draft, this.cards, candidate.songs[0].samples[0].sections.map(s => s.missionType));
    const detail = this.songResults(candidate);
    const insights = el('section', '', 'arena-insights'), tabs = el('div', '', 'arena-insight-tabs');
    tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', '队伍详情');
    this.replayView = createArenaTeamReplay({
      input: this.replayInput,
      candidate,
      cards: this.cards,
      data: this.data,
      preview: this.preview,
      comboRooms: this.report.comboReference?.rooms,
      state: this.replayState ?? (this.replayState = { songIndex: this.preview?.songIndex ?? 0, ranks: [1, 1, 1], sampleIndex: 0 }),
      cache: this.replayCache ?? (this.replayCache = new Map()),
      available: !this.worker,
    });
    const analysis=el('section','','arena-analysis');
    analysis.append(preview.detail, this.replayView.element);
    const lineup=this.lineup(candidate,skills);
    const expand=el('button','展开养成与配对','ui-btn-ghost tc-expand');
    expand.type='button';expand.setAttribute('aria-expanded','false');
    expand.addEventListener('click',()=>{
      const open=lineup.toggleAttribute('data-expanded');
      expand.setAttribute('aria-expanded',String(open));
      expand.textContent=open?'收起详情':'展开养成与配对';
      if (!open) lineup.scrollIntoView({ block: 'nearest' });
    });
    lineup.append(expand);
    const skillFold = this.teamSkills(skills);
    if(this.report.songs.length===1)analysis.prepend(detail);
    const panels = this.report.songs.length===1?[lineup,analysis]:[lineup,detail,analysis], buttons = [];
    const select = index => {
      closeSkillPopover(this);
      this.resultTab = index;
      skillFold.hidden = index !== 0;
      root.toggleAttribute('data-overview',index===0);
      panels.forEach((panel, i) => { panel.hidden = i !== index; buttons[i].setAttribute('aria-selected', String(i === index)); buttons[i].tabIndex = i === index ? 0 : -1; });
      if (panels[index]===analysis) this.replayView?.activate();
    };
    const labels=[this.report.fixedTeam?'固定队伍':this.countMode||this.trialMode?'目标队伍':'推荐方案',...(panels.length===3?['逐曲结果']:[]),'详细分析'];
    labels.forEach((label, index) => {
      const tab = el('button', label); tab.type = 'button'; tab.setAttribute('role', 'tab');
      tab.id = `arena-insight-tab-${index}`; tab.setAttribute('aria-controls', `arena-insight-panel-${index}`);
      const panel = panels[index]; panel.id = `arena-insight-panel-${index}`; panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', tab.id); panel.tabIndex = 0;
      tab.addEventListener('click', () => select(index));
      tab.addEventListener('keydown', event => {
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? panels.length - 1 : event.key === 'ArrowRight' ? (index + 1) % panels.length : event.key === 'ArrowLeft' ? (index + panels.length - 1) % panels.length : null;
        if (next === null) return; event.preventDefault(); select(next); buttons[next].focus();
      });
      buttons.push(tab); tabs.append(tab);
    });
    const toolbar = el('div', '', 'arena-result-toolbar'); toolbar.append(tabs);
    root.prepend(toolbar);
    insights.append(preview.controls, preview.editor, ...panels, skillFold);
    select(this.resultTab); root.append(insights); return root;
  }
  renderResults() {
    const report = this.report, root = this.q('results'), main = report.candidates[0]; root.replaceChildren();
    this.q('save-slot').replaceChildren();
    this.bestScore = [...report.candidates].sort((a, b) => b.sameRankScore - a.sameRankScore)[0];
    this.preview ??= { mode: report.comboReference ? 'combo' : 'unknown', songIndex: 0, opponents: new Map() };
    this.resultTab ??= 0;
    const content = el('div'); let selected = report.candidates.find(c => c.id === this.selectedCandidateId) ?? main;
    const picker = this.countMode||this.trialMode||report.fixedTeam ? null : createArenaCandidatePicker({ report, cards: this.cards, onSelect: candidate => { this.selectedCandidateId = candidate.id; render(candidate); } });
    this.previewChanged = valid => picker?.update(selected.id, this.preview, valid);
    const render = candidate => {
      closeSkillPopover(this);
      this.distribution?.destroy();
      this.replayView?.destroy();
      selected = candidate;
      const preferred = candidate.id === report.preferredCandidateId;
      const title = report.fixedTeam ? '固定队伍 · '+candidate.name : this.trialMode ? '试炼目标 · '+candidate.name : this.countMode ? '单段目标 · '+candidate.name : candidate.id === main.id ? `综合推荐${preferred ? ' · 同时符合偏好' : ''}` : candidate.id === report.comparisonTeam?.id ? `自配队对照 · ${report.comparisonTeam.name}` : preferred ? `${arenaSkillRoles[report.skillPreferences.preference]}偏好方案` : candidate.id === this.bestScore.id ? '同名次高分队' : `方案 ${report.candidates.indexOf(candidate) + 1} · ${candidate.name}`;
      content.replaceChildren(this.resultCard(candidate, title, candidate.id === main.id));
    };
    const layout = el('div', '', 'arena-results-layout');
    if(report.fixedTeam||this.countMode||this.trialMode)layout.classList.add('tc-stage-single');
    else layout.append(picker.element);
    layout.append(content);
    if(this.countMode||this.trialMode){
      const score=this.trialMode?this.trialGoals.score:null;
      if(score){
        this.replayState.ranks=Array(3).fill(score.rank);
        this.replayState.scenarioSource='ranks';
        this.distributionState.ranks=Array(3).fill(score.rank);
      }
      const target=this.trialMode?this.trialGoals.section?.target:this.q('target').valueAsNumber;
      if(this.countMode&&(!Number.isSafeInteger(target)||target<1)){
        root.append(el('p','请输入正整数目标，查看已有样本的单段表现。','arena-hint'));
        return;
      }
      const ranked=report.candidates.map(candidate=>({candidate,...singleSectionResults(candidate,report.songs,this.missionType,target,score)}))
        .sort((a,b)=>b.ratio-a.ratio||b.scoreMean-a.scoreMean);
      const box=el('section','','tc-target-report ui-sheet');
      const select=el('select','','ui-select');
      select.setAttribute('aria-label','按达标样本占比查看队伍');
      const percent=value=>(value*100).toFixed(1)+'%';
      for(const [i,row] of ranked.entries()){
        const detail=score?'均分 '+number(row.scoreMean):row.candidate.name;
        select.add(new Option(`#${i+1} · ${percent(row.ratio)} · ${detail}`,String(i)));
      }
      const list=el('div','','tc-stage-target-rows');
      const rate=el('strong','','arena-target-rate');
      const paint=row=>{
        rate.textContent='达标样本 '+percent(row.ratio);
        list.replaceChildren();
        for(const song of row.rows){
          const entry=el('p');
          entry.append(el('strong',song.title+' · '+song.difficulty.toUpperCase()),
            el('span',`${song.met} / ${song.count} 次达标${target?" · 最佳段均值 "+number(song.bestMean):""}`));
          if(score)entry.append(el('span','个人均分 '+number(song.scoreMean)));
          const meter = el('progress');
          meter.value = song.ratio;
          meter.setAttribute('aria-label', song.title+' 达标样本占比');
          entry.append(meter, el('b', percent(song.ratio)));
          list.append(entry);
        }
      };
      select.addEventListener('change',()=>{
        const row=ranked[Number(select.value)];
        paint(row);render(row.candidate);
      });
      const goals=[];
      if(score)goals.push('个人激奏分 ≥ '+number(score.target)+'（各段第 '+score.rank+' 名估算）');
      if(target)goals.push('任一段 '+arenaMissionNames[this.missionType]+' ≥ '+target);
      box.append(el('h2',goals.join(' ＋ ')),rate,select,
        el('p',`${score&&target?"同局达标 · ":""}按曲目权重汇总 · ${ranked.length} 支队伍${this.worker||report.search?.stopped?' · 比较未完成':''}`,'arena-hint'),list);
      if (report.songs.length>1) {
        const breakdown=el('details'); breakdown.append(el('summary','各曲达标样本 · '+report.songs.length+' 首'),list);box.append(breakdown);
      }
      root.append(box,layout);paint(ranked[0]);render(ranked[0].candidate);
      return;
    }
    const summaryBanner = el('section', '', 'arena-report-summary ui-sheet');
    summaryBanner.setAttribute('aria-label', '推荐结论摘要');
    const summaryMain = el('div', '', 'arena-report-main');
    const summaryLead = el('div', '', 'arena-report-lead');
    const leadBadges = el('div', '', 'arena-report-badges');
    leadBadges.append(el('span', report.fixedTeam ? '固定评估' : '推荐首选', 'ui-tag ui-tag--accent'));
    const luck = this.missionType === 2;
    let reasonText = luck
      ? '综合比较我方均分和抢下第一时领先对手少拿的奖励。'
      : '未知对手计数下选错队的最大损失最小，兼顾三段任务计数与整场得分。';
    const detailNotes = [];
    const chips = [];
    if (report.sampling) {
      const validationBadge = report.validation.cross
        ? { stable: ['复核一致', 'ui-tag--success'], close: ['前列接近', 'ui-tag--warning'], unresolved: ['复核待分清', 'ui-tag--warning'] }[report.validation.cross.status]
        : { pending: ['复核进行中', 'ui-tag--secondary'], agrees: ['复核一致', 'ui-tag--success'], changed: ['备选有变化', 'ui-tag--warning'] }[report.validation.status];
      if (validationBadge) leadBadges.append(el('span', validationBadge[0], `ui-tag ${validationBadge[1]}`));
      const validation = report.validation.cross
        ? { stable: '交叉复核首选一致', close: '交叉复核中前列方案接近', unresolved: '交叉复核仍有分歧' }[report.validation.cross.status]
        : { pending: '独立复核尚未完成', agrees: '前列候选独立复核首选一致', changed: '前列候选独立复核首选不同，可比较备选' }[report.validation.status];
      chips.push(`已比较 ${report.evaluated} 队`, `展示 ${report.candidates.length} 支方案`, `抽样 ${report.sampling.min}–${report.sampling.max} 次`, validation);
      if (report.pendingCandidates) chips.push(`${report.pendingCandidates} 队待完成`);
      detailNotes.push(`已比较 ${report.evaluated} 队 · 展示 ${report.candidates.length} 支前列及高分方案 · 每队每曲 ${report.sampling.min}–${report.sampling.max} 次抽样 · ${validation}${report.pendingCandidates ? ` · ${report.pendingCandidates} 队尚未完成比较` : ''}。`);
      if (report.validation.cross) {
        const cross = report.validation.cross;
        detailNotes.push(`交叉复核：更换我方抽样${cross.candidateStatus === 'agrees' ? '结论一致' : '仍有分歧'} · 更换对手抽样${cross.opponentStatus === 'agrees' ? '结论一致' : '仍有分歧'} · 每支参考对手每曲两批各 ${report.referenceOpponents.samplesPerBank.join(' / ')} 次抽样。`);
      }
      if (report.comparisonTeam) {
        const compText = `自配队「${report.comparisonTeam.name}」${report.comparisonTeam.status === 'omitted' ? '含暂未支持的技能，未参与比较' : report.comparisonTeam.status === 'evaluated' ? '已按当前条件参与比较' : '等待完成比较'}。`;
        chips.push(`自配队：${report.comparisonTeam.status === 'evaluated' ? '已参与' : report.comparisonTeam.status === 'omitted' ? '未参与' : '等待中'}`);
        detailNotes.push(compText);
      }
    } else {
      chips.push(`已比较 ${report.evaluated ?? report.candidates.length} 队`, `展示 ${report.candidates.length} 支候选`, `${report.songs.length} 首评估曲`);
    }
    if (report.comboReference) {
      reasonText = '对阵满养成计数队，按音符分加三段名次奖励的曲池均分推荐。';
      detailNotes.push(`参考对手为全卡库满养成计数队，共 ${report.stage.participantCount - 1} 位。队长和配对跨曲固定，沿用相同账号加成与操作样本，各自打乱技能顺序。参考对局不预测实际匹配结果。`);
    }
    if (report.refinement) {
      const { rounds, screened, rescored, combined, reconsidered } = report.refinement;
      detailNotes.push(`围绕推荐队调整队长、成员和留影，共 ${rounds} 轮。用 10 种技能顺序初筛 ${screened} 队（含 ${combined} 支多卡组合），${rescored} 队进入完整复算，其中 ${reconsidered} 队从初筛落选方案中补入。最终只比较跑完 120 种顺序的队伍，未穷举全部组合。`);
    }
    if (report.search?.completion) {
      const { status, tolerance } = report.search.completion;
      reasonText = status === 'close' ? `多批抽样中前列方案的推荐损失差距均在 ${number(tolerance)} 分内，可按养成或喜好选择。`
        : status === 'unresolved' ? '已完成候选探索并达到抽样上限，多批抽样仍未分清前列方案；请结合备选比较。'
        : '已完成本次候选探索，多批抽样推荐一致。';
      detailNotes.push(`${reasonText} 完成范围为本次候选及已展开的替换方案，不代表全组合最优。`);
    }
    if (report.excludedSkills?.length) {
      chips.push('部分技能暂不支持');
      detailNotes.push('配队已跳过暂不支持的技能。仅队长技能受限的成员仍可担任队员。');
    }
    if (report.omitted.length) {
      chips.push(`排除 ${report.omitted.length} 队`);
      detailNotes.push(`${report.omitted.length} 队含暂未支持的技能，未参与比较。`);
    }
    if (report.fixedTeam) {
      reasonText='每首歌沿用同一组配对和队长，按本次舞台条件评估。';
      leadBadges.replaceChildren(el('span','固定评估','ui-tag ui-tag--accent'));
      chips.splice(0,chips.length,`${report.songs.length} 首歌曲`,report.sampling?`每曲抽样 ${report.sampling.min}–${report.sampling.max} 次`:'120 种技能顺序');
      if (!report.comboReference) detailNotes.length=0;
    }
    summaryLead.append(leadBadges, el('strong', report.fixedTeam ? main.name : `综合推荐 · ${main.name}`, 'arena-report-team'), el('p', reasonText, 'arena-report-reason'));
    const summaryKpis = el('dl', '', 'arena-report-kpis');
    const scoreKpi = el('div');
    if (report.comboReference) scoreKpi.append(el('dt', '参考对局均分'), el('dd', `${(main.comboScore / 10000).toFixed(1)} 万`));
    else if (main.referenceScenarios) scoreKpi.append(el('dt', '三档参考均分'), el('dd', `${(main.referenceMeanScore / 10000).toFixed(1)} 万`));
    else scoreKpi.append(el('dt', luck ? '末位–第一均分' : '整场得分范围'), el('dd', `${(main.sameRankScore / 10000).toFixed(1)}–${(main.firstRankScore / 10000).toFixed(1)} 万`));
    const lossKpi = el('div');
    if (report.comboReference) lossKpi.append(el('dt', '段落奖励均分'), el('dd', `${((main.comboScore - main.noteScore) / 10000).toFixed(1)} 万`));
    else lossKpi.append(el('dt', main.referenceScenarios ? '最大分差损失' : '选错队最大损失'), el('dd', `${(main.worstLoss / 10000).toFixed(1)} 万`));
    summaryKpis.append(scoreKpi);
    if (!report.fixedTeam) summaryKpis.append(lossKpi);
    summaryMain.append(summaryLead, summaryKpis);
    summaryBanner.append(summaryMain);
    if (chips.length || detailNotes.length) {
      const metaRow = el('div', '', 'arena-report-meta');
      const chipWrap = el('div', '', 'arena-report-chips');
      for (const text of chips) chipWrap.append(el('span', text, 'arena-report-chip'));
      metaRow.append(chipWrap);
      if (detailNotes.length) {
        const more = el('details', '', 'arena-report-details');
        more.append(el('summary', '计算与复核详情'));
        for (const note of detailNotes) more.append(el('p', note, 'arena-hint'));
        metaRow.append(more);
      }
      summaryBanner.append(metaRow);
    }
    if (!report.fixedTeam) root.append(summaryBanner);
    root.append(layout); render(selected);
    if (report.fixedTeam) content.querySelector('.arena-analysis').append(summaryBanner);
  }
  rankPreview(candidate, comparison, primary) {
    const root = el('section', '', 'arena-rank-preview'), controls = el('div', '', 'arena-rank-controls');
    controls.append(el('span', '计分情景'));
    const modes = el('div', '', 'arena-segments'); modes.setAttribute('role', 'group'); modes.setAttribute('aria-label', '名次情景');
    const state = this.preview, count = this.report.stage.participantCount, luck = this.missionType === 2;
    const mission = arenaMissionNames[this.missionType], key = arenaMissionFields[this.missionType];
    const metrics = el('dl', '', 'arena-metrics'), scoreRow = el('div'), scoreLabel = el('dt'), scoreValue = el('dd');
    scoreRow.append(scoreLabel, scoreValue);
    const lossInline = el('div', '', 'arena-metric-loss');
    if (this.report.comboReference) lossInline.append(el('dt', '参考对局距首选'), el('dd', `${(candidate.worstLoss / 10000).toFixed(1)} 万`));
    else lossInline.append(el('dt', candidate.referenceScenarios ? '最大分差损失' : '选错队最大损失'), el('dd', `${(candidate.worstLoss / 10000).toFixed(1)} 万`));
    lossInline.title = this.report.comboReference ? '与参考对局最高均分的差距。' : candidate.referenceScenarios ? '三档参考对局中，我方均分加上领先对手少拿的奖励，与各档最佳方案相比最多落后多少。' : '对手未知时，本次候选之间的最大得分损失估计。';
    metrics.append(scoreRow);
    if(!this.report.fixedTeam)metrics.append(lossInline);
    const ranks = el('div', '', 'arena-ranks'), delta = el('p', '', 'arena-score-difference');
    const detail = el('section', '', 'arena-score-details');
    detail.append(delta);
    const editor = el('details', '', 'arena-opponent-editor'), inputs = el('div', '', 'arena-opponents');
    editor.append(el('summary', '调整对手计数'), el('p', '初始计数取两队之间；同计数按我方胜出。', 'arena-hint'), inputs);
    const update = () => {
      const manual = state.mode === 'opponents', unknown = state.mode === 'unknown', index = state.songIndex;
      for (const button of modes.children) button.setAttribute('aria-pressed', String(button.dataset.mode === state.mode));
      editor.hidden = !manual;
      const opponents = state.opponents.get(index), values = { rank: manual ? undefined : state.mode === 'first' ? 1 : count, opponents };
      if (manual && opponents.flat().some(o => !Number.isSafeInteger(o[key]) || o[key] < 0 || o[key] > 0x7fffffff)) {
        scoreValue.textContent = '—'; ranks.replaceChildren(); delta.textContent = '对手计数应为非负整数。'; this.previewChanged(false); return;
      }
      const contest = state.mode === 'combo';
      const current = contest ? candidate.songs[index].contest : arenaSongPreview(candidate.songs[index], values);
      const other = contest ? comparison.songs[index].contest : arenaSongPreview(comparison.songs[index], values);
      const score = arenaCandidateScore(candidate, state);
      const otherScore = arenaCandidateScore(comparison, state);
      scoreLabel.textContent = contest ? '参考对局均分' : luck ? unknown ? '三段末位／第一均分' : manual ? '本曲对手试算平均分' : `三段${state.mode === 'first' ? '第一' : '末位'}平均分`
        : unknown ? `${this.report.songs.length > 1 ? '曲池加权' : '整场'}得分范围` : manual ? '本曲试算分' : this.report.songs.length > 1 ? '曲池参考分' : '参考整场分';
      scoreValue.textContent = unknown ? `${(candidate.sameRankScore / 10000).toFixed(1)}–${(candidate.firstRankScore / 10000).toFixed(1)}` : (score / 10000).toFixed(1);
      scoreValue.append(el('span', '万')); scoreValue.dataset.range = String(unknown);
      scoreValue.title = unknown ? `三段末位 ${number(candidate.sameRankScore)} → 三段第一 ${number(candidate.firstRankScore)}` : number(score);
      ranks.replaceChildren();
      const rankText = s => s.minRank === s.maxRank ? `第 ${s.minRank} 名` : `第 ${s.minRank}–${s.maxRank} 名`;
      for (const [j, section] of current.sections.entries()) {
        const tile = el('div', '', 'arena-rank'); tile.dataset.first = String(!unknown && section.maxRank === 1);
        tile.dataset.varied = String(section.minRank !== section.maxRank);
        tile.setAttribute('aria-label', `第 ${j + 1} 段 ${mission}：${number(section[key])} ${luck ? '平均点数' : '计数'}${unknown ? '' : `，${rankText(section)}`}`);
        tile.append(el('span', `${j + 1} 段`), el('strong', unknown ? number(section[key]) : rankText(section)), el('small', unknown ? `${mission}${luck ? ' 平均点数' : ''}` : `${number(section[key])} ${luck ? '平均点数' : '计数'}`));
        if (contest) tile.append(el('small', `第一 ${(section.firsts * 100 / candidate.songs[index].samples.length).toFixed(1)}%`));
        if (luck) tile.append(el('small', `P10–P90：${number(section.p10)}–${number(section.p90)}`));
        if (manual && candidate.id !== comparison.id) tile.append(el('small', `对照 ${rankText(other.sections[j])}`, 'arena-other-rank'));
        ranks.append(tile);
      }
      const name = primary ? '同名次高分队' : '推荐队伍';
      delta.textContent = contest ? `本曲参考均分 ${number(current.score)}，三段按峰值 COMBO、区间分和 PERFECT 数依次排名。第一占比含并列。` : unknown ? luck ? '两端为三段末位／第一的平均分，单局可以超出。单曲分数波动可在「单局分数波动」中查看；段落点数 P10–P90 为抽样分位区间。' : '得分范围对应三段末位至三段第一；推荐顺序同时考虑计数带来的名次收益。' : candidate.id === comparison.id ? '这支队伍同时拥有最高同名次得分。'
        : `比${name}${score >= otherScore ? '多' : '少'} ${(Math.abs(score - otherScore) / 10000).toFixed(1)} 万分`;
      delta.dataset.ahead = String(!unknown && score >= otherScore);
      this.previewChanged(true);
    };
    const defaultMode = this.report.comboReference ? ['combo', '参考对局'] : ['unknown', '对手未知'];
    for (const [mode, label] of [defaultMode, ['opponents', '对手试算'], ['first', '均第 1 名'], ['same', `均第 ${count} 名`]]) {
      const button = el('button', label); button.type = 'button'; button.dataset.mode = mode;
      button.addEventListener('click', () => { state.mode = mode; if (mode === 'opponents') editor.open = true; update(); }); modes.append(button);
    }
    controls.append(modes);
    const resetInputs = () => {
      const index = state.songIndex; inputs.replaceChildren();
      if (!state.opponents.has(index)) state.opponents.set(index, [0, 1, 2].map(j => {
        const midpoint = Math.round((mean(this.report.candidates[0].songs[index].samples, s => s.sections[j][key]) + mean(this.bestScore.songs[index].samples, s => s.sections[j][key])) / 2);
        return Array.from({ length: count - 1 }, (_, n) => ({ [key]: Math.max(0, midpoint + n), noteScore: 0, perfectCount: 0 }));
      }));
      for (let j = 0; j < 3; j++) {
        const field = el('fieldset'); field.append(el('legend', `第 ${j + 1} 段 ${mission}`));
        state.opponents.get(index)[j].forEach((opponent, n) => {
          const row = el('label', `对手 ${n + 1}`), input = el('input'); input.type = 'number'; input.min = '0'; input.step = '1'; input.value = opponent[key];
          input.setAttribute('aria-label', `第 ${j + 1} 段对手 ${n + 1} ${mission} ${luck ? '点数' : '计数'}`);
          input.addEventListener('input', () => { opponent[key] = Number(input.value); update(); }); row.append(input); field.append(row);
        });
        inputs.append(field);
      }
      update();
    };
    if (this.report.songs.length > 1) {
      const select = el('select'); select.setAttribute('aria-label', '查看谱面计数');
      this.report.songs.forEach((song, i) => { const option = el('option', `${song.title} · ${song.difficulty.toUpperCase()}`); option.value = i; select.append(option); });
      select.value = state.songIndex;
      select.addEventListener('change', () => { state.songIndex = Number(select.value); resetInputs(); }); controls.append(select);
    }
    root.append(metrics, ranks);
    if (candidate.referenceScenarios) {
      const reference = el('div', '', 'arena-reference-comparison'), table = el('table');
      table.append(el('caption', '参考对局 · 曲池加权平均'));
      const head = el('tr'); for (const label of ['对手技能', '我方均分', '比对照', '对手少得', '三段第一率']) head.append(el('th', label));
      const thead = el('thead'); thead.append(head); table.append(thead);
      const body = el('tbody');
      candidate.referenceScenarios.forEach((scenario, i) => {
        const row = el('tr'), delta = scenario.score - comparison.referenceScenarios[i].score;
        row.append(el('th', scenario.label), el('td', `${(scenario.score / 10000).toFixed(1)} 万`),
          el('td', `${delta >= 0 ? '+' : '−'}${(Math.abs(delta) / 10000).toFixed(1)} 万`),
          el('td', `${(scenario.deniedBonus / 10000).toFixed(1)} 万`));
        const rates = el('div', '', 'arena-first-rates');
        rates.append(el('span', '三段第一率'));
        for (const [index, rate] of scenario.firstRates.entries()) {
          const segment = el('div');
          const meter = el('progress');
          meter.value = rate;
          meter.setAttribute('aria-label', `第 ${index + 1} 段第一率`);
          segment.append(meter, el('span', `${(rate * 100).toFixed(0)}%`));
          rates.append(segment);
        }
        row.insertCell().append(rates);
        body.append(row);
      });
      table.append(body);
      const explanation = el('details', '', 'arena-hint');
      explanation.append(el('summary', `对照为${primary ? '同名次高分队' : '综合推荐'} · 第一率与分差说明`),
        el('p', `“比对照”只看我方均分。推荐还计入每段独占第一时，原领先对手少得的奖励。并列第一也计入第一率，对手奖励不变。每档 ${this.report.stage.participantCount - 1} 支参考队，成员技能 Lv.1/3/5、留影 Rank 1/3/5，其余成员满养成，留影为对应等级上限。第一率仅供逐段参考。`));
      reference.append(table, explanation);
      detail.append(reference);
    }
    editor.open = state.mode === 'opponents'; resetInputs(); return { root, controls, editor, detail };
  }
}
if (!customElements.get('arena-team-workbench')) customElements.define('arena-team-workbench', ArenaTeamWorkbench);
