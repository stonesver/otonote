import {teamSection, teamHref} from './team-center-navigation.mjs';
import {scopedStorageKey} from './game-servers.mjs';
import {serializeTeamDraftSearch} from './team-draft.mjs';

const destinations = {event:'event',free:'auto',stage:'stage'};
const freeScreens = ['auto','single','batch'];

class TeamCenterNav extends HTMLElement {
  connectedCallback() {
    this.screen=this.dataset.screen;
    const params=new URLSearchParams(location.search);
    this.section=teamSection(this.screen,params);
    this.mode=params.get('scoreMode')==='gekisou'?'gekisou':'ordinary';
    this.key=scopedStorageKey('team-center');
    this.events=new AbortController();
    const {signal}=this.events;
    for (const link of this.querySelectorAll('[data-section]')) {
      const section=link.dataset.section;
      if (this.section===section) {
        link.setAttribute('aria-current','page');
        if (this.screen==='batch' && section==='event') {
          link.href=this.href('event');
        } else link.removeAttribute('href');
      } else {
        const last=this.read(section);
        const screen=section==='free' && freeScreens.includes(last?.screen)?last.screen:destinations[section];
        link.href=this.href(screen,last?.mode,last?.compare);
      }
    }
    if (this.section==='free') {
      this.querySelector('[data-free-nav]').hidden=false;
      for (const link of this.querySelectorAll('[data-performance]')) {
        const mode=link.dataset.performance;
        if (mode===this.mode) {
          link.setAttribute('aria-current','page');
          link.removeAttribute('href');
        } else {
          link.href=this.href(this.screen,mode,params.get('compare')==='1');
        }
      }
      for (const link of this.closest('.content-shell').querySelectorAll('[data-method]')) {
        const method=link.dataset.method;
        const screen=method==='compare'?'auto':method;
        link.href=this.href(screen,this.mode,method==='compare');
        if (screen==='single' && ['single','batch'].includes(this.screen)) link.removeAttribute('href');
        if (this.screen==='auto' && screen==='auto') {
          link.addEventListener('click',event=>{
            const action=method==='compare'?'saved':'automatic';
            const button=document.querySelector(`[data-team-task="${action}"]`);
            if (!button) return;
            event.preventDefault();
            button.click();
            const url=new URL(location.href);
            if (method==='compare') url.searchParams.set('compare','1');
            else {url.searchParams.delete('compare');url.searchParams.delete('coverage');}
            for (const modeLink of this.querySelectorAll('[data-performance][href]')) {
              modeLink.href=this.href('auto',modeLink.dataset.performance,method==='compare');
            }
            history.replaceState(history.state,'',url);
            this.activate(method);
          },{signal});
        }
      }
      this.activate(this.screen==='auto' && params.get('compare')==='1'?'compare':this.screen);
    }
    document.addEventListener('click',event=>{
      if (event.target.closest('a[href]')) this.remember();
    },{signal,capture:true});
  }
  disconnectedCallback() {this.events?.abort();}
  activate(method) {
    for (const link of this.closest('.content-shell').querySelectorAll('[data-method]')) {
      if (link.dataset.method===(method==='batch'?'single':method)) link.setAttribute('aria-current','page');
      else link.removeAttribute('aria-current');
    }
  }
  read(key) {
    try {return JSON.parse(sessionStorage.getItem(this.key+key));}
    catch {return null;}
  }
  href(screen,mode='ordinary',compare=false) {
    const saved=this.read(screen+':'+mode);
    const params={...saved?.params};
    if (mode==='gekisou') params.scoreMode=mode;
    if (compare) params.compare='1';
    const url=new URL(teamHref(screen,{params}),location.href);
    if (saved?.team) url.hash=new URLSearchParams({'team-draft':saved.team}).toString();
    return url.pathname+url.search+url.hash;
  }
  remember() {
    const screen=this.screen, mode=this.mode, params={};
    if (screen==='batch' && this.section==='event') return;
    const host=document.querySelector('team-draft-workbench,scoring-research-workbench,team-center,event-efficiency-tool');
    if (screen==='event' && host?.draft) {
      params.eventId=host.q('event').value;
      params.eventMode=host.q('mode').value;
      params.eventTask=host.hasAttribute('data-trial-active')?'trial':host.dataset.task;
      if(host.q('yield-songs').value==='selected' && host.q('pool').value==='selected') params.fromChart='1';
      params.boost=host.q('boost').value;
      params.cost=host.q('cost').value;
    }
    if (screen==='stage') {
      const form=document.querySelector('.arena-studio form');
      if (form?.elements.bandId) params.band=form.elements.bandId.value;
      const arena=document.querySelector('arena-team-workbench');
      try {
        if(arena?.saveStageSetup){arena.saveStageSetup();params.restoreStage='1';}
      } catch { /* keep public stage identifiers when session storage is disabled */ }
      params.season=arena?.stageSeason;
      params.regulation=arena?.stagePeriod || null;
    }
    if (screen==='batch' && host?.draft) {
      params.eventMode=host.mode;
      if (host.mode==='challenge') params.eventId=host.q('event').value;
      params.apBasis=host.basis;
      if (host.scenario) params.gekisouScenario=JSON.stringify(host.scenario);
    }
    if (screen==='auto') {
      params.songTask=host?.querySelector('[data-playlist-task] select')?.value;
      if(params.songTask!=='single')params.poolDifficulty=host?.querySelector('[data-shortlist-difficulty] select')?.value;
      if (host?.querySelector('[data-planning-kind]')?.value==='selected') params.formation='selected';
    }
    try {
      const team=host?.draft?serializeTeamDraftSearch(host.draft):null;
      sessionStorage.setItem(this.key+screen+':'+mode,JSON.stringify({params,team}));
      sessionStorage.setItem(this.key+this.section,JSON.stringify({screen,mode,compare:this.closest('.content-shell').querySelector('[data-method="compare"]')?.hasAttribute('aria-current')}));
    } catch { /* navigation also works with browser storage disabled */ }
  }
}

if (!customElements.get('team-center-nav')) customElements.define('team-center-nav',TeamCenterNav);
