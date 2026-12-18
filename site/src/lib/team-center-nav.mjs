import {installSiteSelects} from './site-select.mjs';
import {readTeamNavigation, teamReturnHash, teamSection, teamHref} from './team-center-navigation.mjs';
import {scopedStorageKey} from './game-servers.mjs';
import {serializeTeamDraftSearch} from './team-draft.mjs';
import {teamPage,showTeamPage,warmTeamTabs} from './team-center-pages.mjs';

const destinations = {event:'event',free:'auto',stage:'stage'};
const freeScreens = ['auto','single','batch'];

const modified = event => event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button!==0;

class TeamCenterNav extends HTMLElement {
  connectedCallback() {
    this.screen=this.dataset.screen;
    const params=new URLSearchParams(location.search);
    this.section=teamSection(this.screen,params);
    this.mode=this.section==='free'&&params.get('scoreMode')==='gekisou'?'gekisou':'ordinary';
    this.key=scopedStorageKey('team-center');
    this.events=new AbortController();
    const {signal}=this.events;
    this.shell=this.closest('.content-shell');
    const main=this.closest('main');
    installSiteSelects(main,{signal});
    // A secondary tab can be activated far below the settings it changes.
    main.addEventListener('click',event=>{
      if (modified(event) || !event.target.closest('[data-performance], .tc-play-header > .tc-modes > button')) return;
      const banner=main.querySelector('.tc-play-banner,.tc-banner');
      if (banner && banner.getBoundingClientRect().bottom < this.querySelector('.tc-primary-nav').getBoundingClientRect().bottom) {
        window.scrollTo({top:0,behavior:'instant'});
      }
    },{signal});
    this.updateSections();
    if (globalThis[Symbol.for('ournotes.team-page.v1')]) {
      this.path=location.pathname;
      warmTeamTabs(this,signal);
      for (const link of this.querySelectorAll('[data-section]')) {
        link.dataset.astroPrefetch='false';
        link.addEventListener('click',event=>{
          if (modified(event) || event.defaultPrevented) return;
          if (!link.href) { this.clearPending(); return; }
          event.preventDefault();
          if (this.pending && link.hasAttribute('aria-current')) { this.clearPending(); return; }
          this.navigate(new URL(link.href),true,link);
        },{signal});
      }
      window.addEventListener('popstate',()=>{
        this.clearPending();
        if (location.pathname!==this.path) {
          const link=[...this.querySelectorAll('[data-section]')].find(item=>item.pathname===location.pathname);
          this.navigate(new URL(location.href),false,link);
        }
      },{signal});
    }
    window.addEventListener('pageshow',event=>{
      if(!event.persisted)return;
      this.updateSections();
      if(this.section==='free')this.updateLinks(new URLSearchParams(location.search).get('compare')==='1');
    },{signal});
    if (this.section==='free') {
      this.querySelector('[data-free-nav]').hidden=false;
      this.updateLinks(params.get('compare')==='1');
      if (this.screen==='batch') window.addEventListener('popstate',()=>{
        if (this.path && this.path!==location.pathname) return;
        const mode=new URLSearchParams(location.search).get('scoreMode')==='gekisou'?'gekisou':'ordinary';
        if (mode===this.mode) return;
        this.mode=mode;
        this.updateLinks(false);
        this.shell.querySelector('team-center').switchPerformance(mode);
      },{signal});
      for (const link of this.querySelectorAll('[data-performance]')) {
        link.addEventListener('click',event=>{
          if (!link.hasAttribute('href') || modified(event)) return;
          const field=this.shell.querySelector('[data-pairing-mode],[data-scoring-mode]');
          const batch=this.shell.querySelector('team-center');
          if (!field && !batch?.switchPerformance) return;
          event.preventDefault();
          this.mode=link.dataset.performance;
          const url=new URL(location.href);
          if (this.mode==='gekisou') {
            url.searchParams.set('scoreMode',this.mode);
            if (url.searchParams.get('apBasis')==='ap_timing') url.searchParams.delete('apBasis');
            if (this.scenario) url.searchParams.set('gekisouScenario',this.scenario);
          } else {
            this.scenario=url.searchParams.get('gekisouScenario');
            url.searchParams.delete('scoreMode');
            url.searchParams.delete('gekisouScenario');
            if (url.searchParams.get('songTask')==='shortlist') url.searchParams.delete('songTask');
          }
          history.replaceState(history.state,'',url);
          this.updateLinks(url.searchParams.get('compare')==='1');
          if (field) {
            field.value=this.mode;
            field.dispatchEvent(new Event('change',{bubbles:true}));
          } else batch.switchPerformance(this.mode);
        },{signal});
      }
      for (const link of this.shell.querySelectorAll('[data-method]')) {
        const method=link.dataset.method;
        const screen=method==='compare'?'auto':method;
        if (this.screen==='auto' && screen==='auto') {
          link.dataset.astroPrefetch='false';
          link.addEventListener('click',event=>{
            const action=method==='compare'?'saved':'automatic';
            const button=document.querySelector(`[data-team-task="${action}"]`);
            if (!button || modified(event)) return;
            event.preventDefault();
            button.click();
            const url=new URL(location.href);
            if (method==='compare') url.searchParams.set('compare','1');
            else {url.searchParams.delete('compare');url.searchParams.delete('coverage');}
            this.updateLinks(method==='compare');
            history.replaceState(history.state,'',url);
            this.activate(method);
          },{signal});
        }
      }
      this.activate(this.screen==='auto' && params.get('compare')==='1'?'compare':this.screen);
    }
    window.addEventListener('pagehide',()=>{this.clearPending();this.remember();},{signal});
  }
  clearPending() {
    this.pending=null;
    this.querySelector('[data-section][aria-busy]')?.removeAttribute('aria-busy');
    this.querySelector('.tc-switch-status').textContent='';
  }
  async navigate(url,push,link) {
    if (push && this.pending?.href===url.href) return;
    this.clearPending();
    this.pending=url;
    const status=this.querySelector('.tc-switch-status');
    const en=document.documentElement.lang.startsWith('en');
    link?.setAttribute('aria-busy','true');
    status.textContent=(en?'Loading ':'正在加载')+(link?.textContent.trim()??'')+'…';
    try {
      const page=await teamPage(url);
      if (!this.isConnected || this.pending!==url) return;
      this.remember(push);
      if (push) history.pushState(null,'',url);
      showTeamPage(page);
    } catch (error) {
      if (!this.isConnected || this.pending!==url) return;
      this.clearPending();
      console.error(error);
      if (!push) {location.reload();return;}
      status.textContent=en?'Could not load. Select the tab to retry.':'加载失败，请再次点击标签重试。';
    }
  }
  updateSections() {
    for (const link of this.querySelectorAll('[data-section]')) {
      const section=link.dataset.section;
      if (this.section===section) {
        link.setAttribute('aria-current','page');
        if (this.screen==='batch' && section==='event') {
          link.href=this.href('event');
        } else link.removeAttribute('href');
      } else {
        const last=readTeamNavigation(section);
        const screen=section==='free' && freeScreens.includes(last?.screen)?last.screen:destinations[section];
        link.href=this.href(screen,last?.mode,last?.compare);
      }
    }
  }
  disconnectedCallback() {this.events?.abort();this.clearPending();}
  updateLinks(compare) {
    for (const link of this.querySelectorAll('[data-performance]')) {
      link.dataset.astroPrefetch='false';
      const mode=link.dataset.performance;
      if (mode===this.mode) {
        link.setAttribute('aria-current','page');
        link.removeAttribute('href');
      } else {
        link.removeAttribute('aria-current');
        link.href=this.href(this.screen,mode,compare);
      }
    }
    for (const link of this.shell.querySelectorAll('[data-method]')) {
      const method=link.dataset.method;
      if (method==='single' && this.screen!=='auto') link.removeAttribute('href');
      else link.href=this.href(method==='compare'?'auto':method,this.mode,method==='compare');
    }
    const coverage=this.shell.querySelector('a.tc-coverage');
    if (coverage) {
      const url=new URL(this.href('auto',this.mode,true),location.href);
      url.searchParams.set('coverage','1');
      coverage.href=url.href;
    }
  }
  activate(method) {
    for (const link of this.shell.querySelectorAll('[data-method]')) {
      if (link.dataset.method===(method==='batch'?'single':method)) link.setAttribute('aria-current','page');
      else link.removeAttribute('aria-current');
    }
  }
  href(screen,mode='ordinary',compare=false) {
    const saved=readTeamNavigation(screen+':'+mode);
    const params={...saved?.params};
    if (mode==='gekisou') params.scoreMode=mode;
    if (compare) params.compare='1';
    const url=new URL(teamHref(screen,{params}),location.href);
    url.hash=teamReturnHash(saved);
    return url.pathname+url.search+url.hash;
  }
  remember(updateHistory=false) {
    const screen=this.screen, mode=this.mode, params={};
    let eventSelection;
    if (screen==='batch' && this.section==='event') return;
    const host=document.querySelector('team-draft-workbench,scoring-research-workbench,team-center,event-efficiency-tool');
    let draft=host?.draft;
    if (screen==='event' && host?.eventSelection) {
      eventSelection=host.eventSelection();
      params.eventId=eventSelection.eventId;
      params.eventTask=eventSelection.task;
      const chart=eventSelection.tasks[params.eventTask==='trial'?'team':params.eventTask];
      params.eventMode=chart.mode;
      draft={...draft,...chart};
      params.boost=host.q('boost').value;
      params.cost=host.q('cost').value;
    }
    if (screen==='stage') {
      const form=document.querySelector('.arena-studio form');
      if (form?.elements.bandId) params.band=form.elements.bandId.value;
      const arena=document.querySelector('arena-team-workbench');
      try {
        if(arena?.saveStageSetup(params))params.restoreStage='1';
      } catch { /* keep public stage identifiers when session storage is disabled */ }
      params.season=arena?.stageSeason;
      params.regulation=arena?.stagePeriod || null;
    }
    if (screen==='batch' && host?.draft) {
      params.eventMode=host.mode;
      if (host.mode==='challenge') params.eventId=host.q('event').value;
      params.apBasis=host.basis;
      if (host.params.get('onlyChart')==='1') params.onlyChart='1';
      else {
        const filters=host.filters();
        params.apDifficulties=filters.difficulty.join(',');
        params.apLevel=filters.maxLevel;
      }
    }
    if (mode==='gekisou' && host?.draft) {
      try {params.gekisouScenario=JSON.stringify(host.scenario);}
      catch { /* An unfinished opponent entry must not prevent departure. */ }
    }
    if (screen==='auto') {
      params.objective=host?.querySelector('[data-pairing-objective]')?.value;
      params.songTask=host?.querySelector('[data-playlist-task] select')?.value;
      if(params.songTask!=='single')params.poolDifficulty=host?.querySelector('[data-shortlist-difficulty] select')?.value;
      if (host?.querySelector('[data-planning-kind]')?.value==='selected') params.formation='selected';
    }
    try {
      const team=draft?serializeTeamDraftSearch(draft):null;
      sessionStorage.setItem(this.key+screen+':'+mode,JSON.stringify({params,team,eventSelection}));
      const compare=this.shell.querySelector('[data-method="compare"]')?.hasAttribute('aria-current');
      sessionStorage.setItem(this.key+this.section,JSON.stringify({screen,mode,compare}));
      if (updateHistory) {
        // Freeze this entry before pushState, even if a later visit changes the same tab.
        history.replaceState({...history.state,eventSelection},'',this.href(screen,mode,compare));
      }
    } catch { /* navigation also works with browser storage disabled */ }
  }
}

if (!customElements.get('team-center-nav')) customElements.define('team-center-nav',TeamCenterNav);
