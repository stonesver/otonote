import {readGekisouControls,writeGekisouControls} from './gekisou-opponent-inputs.mjs';
import {readScoringScenarioSearch} from './scoring-rules/scenario-search.mjs';
import {openCoverage} from './team-settings.mjs';
import {readToolJson} from '../runtime/tool-startup.mjs';
import {setupTaskWorkbench} from './task-workbench.mjs';
import {createPersonalGrowthStore,applyPersonalGrowth} from './personal-growth-store.mjs';
import {toolTeamLabel,registerToolTeamContext, notifyToolTeamChanged} from './shared-team-context.mjs';
import {destroySkillPopover} from './calculator-card-ui.mjs';
import {setupCalculatorSongPicker} from './calculator-song-picker.mjs';
import {setupTeamTaskControls} from './team-task-controls.mjs';
import {setupQuickOptions} from './tool-quick-options.mjs';

  import { setupProductionPower } from "./production-power-ui.mjs";
  import {
    createTeamDraft,
    parseTeamDraftSearch,
    serializeTeamDraftSearch
  } from "./team-draft.mjs";

  class TeamDraftWorkbench extends HTMLElement {
    get scenario() {
      const {confirmationDelayFrames,...scenario}=readGekisouControls(this);
      return scenario;
    }

    connectedCallback() {
      const dataNode = this.querySelector("[data-team-draft-data]");
      if (!(dataNode instanceof HTMLScriptElement)) return;
      this.data = readToolJson(dataNode);
      this.labels = this.data.labels;
      this.memberById = new Map(this.data.memberCards.map((card) => [card.id, card]));
      this.supportById = new Map(this.data.supportCards.map((card) => [card.id, card]));
      this.known = {
        memberCardIds: new Set(this.memberById.keys()),
        supportCardIds: new Set(this.supportById.keys()),
        musicTrackIds: new Set(this.data.tracks.map((track) => track.id))
      };
      if (this.data.vipRanks?.length) {
        this.known.tgwCardRanks = new Set(this.data.vipRanks.map((entry) => entry.rank));
      }
      const parsed = parseTeamDraftSearch(window.location.search, this.known, window.location.hash);
      this.draft = parsed.draft;
      const params=new URLSearchParams(location.search);
      if(params.get('scoreMode')==='gekisou') {
        this.querySelector('[data-pairing-mode]').value='gekisou';
        if(params.has('gekisouScenario')) {
          try {writeGekisouControls(this,readScoringScenarioSearch(location.search).scenario);}
          catch(error){this.profileError=error.message;}
        }
      }
      try{applyPersonalGrowth(this.draft,createPersonalGrowthStore({rules:this.data.formalRules,vipRanks:this.data.vipRanks}).read());}catch(error){this.profileError=error.message;}
      this.parseIssues = parsed.issues.filter((issue) => issue.code === "invalid_modifiers");
      this.productionPower = setupProductionPower(this);

      const objective=this.querySelector('[data-pairing-objective]');
      if([...objective.options].some(option=>option.value===params.get('objective'))) objective.value=params.get('objective');
      this.bindEvents();
      this.songPicker=setupCalculatorSongPicker(this,{getSelection:()=>this.draft,onSelect:selection=>{Object.assign(this.draft,selection);this.commit();}});
      this.taskControls=setupTeamTaskControls(this);
      this.quickOptions=setupQuickOptions(this);
      this.render();
      this.teamWorkspaceCleanup = registerToolTeamContext(this, {
        data:this.data, rules:this.data.formalRules, label:toolTeamLabel('deck',this.data.locale),
        getDraft:()=>this.draft, getRestrictions:()=>({}),
        invalidate:()=>this.productionPower?.changed(),
        applyDraft:draft=>{this.draft=createTeamDraft(draft);this.planningScenarios?.restore(this.draft.modifiers);this.commit();},
        onInventoryChange:()=>this.planningScenarios?.refreshInventory()
      });
      setupTaskWorkbench(this,'team');
      if(params.get('formation')==='selected') {
        const source=this.querySelector('[data-planning-kind]');
        source.value='selected';
        source.dispatchEvent(new Event('change',{bubbles:true}));
      }
      if(params.get('scoreMode')==='gekisou'){
        this.querySelector('[data-pairing-mode]').dispatchEvent(new Event('change',{bubbles:true}));
      }
      if(params.get('compare')==='1') {
        this.querySelector('[data-team-task="saved"]').click();
        if(params.get('coverage')==='1')openCoverage(this);
      }
    }

    bindEvents() {
      this.querySelector("[data-song-select]")?.addEventListener("change", (event) => {
        this.draft.selectedSongId = event.target.value || null;
        this.commit();
      });
      this.querySelector("[data-difficulty-select]")?.addEventListener("change", (event) => {
        this.draft.selectedDifficulty = event.target.value || null;
        this.commit();
      });
    }

    cardFor(kind, id) {
      if (!id) return null;
      return kind === "member" ? this.memberById.get(id) : this.supportById.get(id);
    }

    renderDraft() {
      const song = this.querySelector("[data-song-select]");
      if (song) song.value = this.draft.selectedSongId || "";
      const difficulty = this.querySelector("[data-difficulty-select]");
      if (difficulty) difficulty.value = this.draft.selectedDifficulty || "";
    }

    commit() {
      this.productionPower?.changed();
      this.draft = createTeamDraft(this.draft);
      const url=new URL(window.location.href);
      const hash=new URLSearchParams(url.hash.slice(1));
      hash.set('team-draft',serializeTeamDraftSearch(this.draft));
      url.hash=hash.toString();
      for(const key of ['members','supports','song','difficulty','tgwRank','modifiers'])url.searchParams.delete(key);
      if(this.querySelector('[data-planning-kind]')?.value!=='selected')url.searchParams.delete('formation');
      window.history.replaceState(window.history.state,'',url);
      this.render();
      notifyToolTeamChanged(this.teamWorkspaceContext);
    }

    render() {
      this.renderDraft();
      this.songPicker?.sync();
      this.taskControls?.refresh();
      this.quickOptions?.sync();
    }

    disconnectedCallback() {
      this.taskWorkbench?.destroy(); this.teamWorkspaceCleanup?.(); destroySkillPopover(this); this.productionPower?.disconnect(); this.taskControls?.disconnect(); this.quickOptions?.destroy(); }
  }

  if (!customElements.get("team-draft-workbench")) {
    customElements.define("team-draft-workbench", TeamDraftWorkbench);
  }
