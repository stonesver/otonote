import {createWorkbenchTeamView} from './workbench-team-view.mjs';
import {skillActivation} from './skill-activation-view.mjs';

export function createResultTeamRoster(tool,draft,{className,stats,actions}) {
 const section=document.createElement('section');section.className=`result-team ${className}`;
 const headerBar=document.createElement('div');headerBar.className='result-team-header';
 if(stats)headerBar.append(stats);
 const roster=createWorkbenchTeamView(tool,draft,{cardDetails:true,growthNoteTarget:headerBar});
 if(actions)headerBar.append(actions);
 const toggle=document.createElement('button');toggle.className='result-team-layout-toggle';
 toggle.type='button';toggle.setAttribute('aria-pressed','false');
 const en=tool.data.locale==='en';
 const icon=(paths)=>{
  if(typeof document.createElementNS!=='function')return null;
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 20 20');svg.setAttribute('width','14');svg.setAttribute('height','14');
  svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','1.8');
  svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');
  for(const d of paths){const p=document.createElementNS('http://www.w3.org/2000/svg','path');p.setAttribute('d',d);svg.append(p);}
  return svg;
 };
 const setToggleIcon=(list)=>{
  const svg=icon(list?['M3 4h5v5H3z','M12 4h5v5h-5z','M3 11h5v5H3z','M12 11h5v5h-5z']:['M7 5h10','M7 10h10','M7 15h10','M3 5h.01','M3 10h.01','M3 15h.01']);
  if(svg)toggle.replaceChildren(svg);else toggle.textContent=list?'5列':'列表';
  toggle.title=list?(en?'Show five columns':'切回 5 列编队'):(en?'Show list details':'切换列表详情');
  toggle.setAttribute('aria-label',toggle.title);
 };
 setToggleIcon(false);
 toggle.addEventListener('click',()=>{
  const list=section.dataset.mobileLayout!=='list';
  section.dataset.mobileLayout=list?'list':'grid';
  toggle.setAttribute('aria-pressed',String(list));
  setToggleIcon(list);
 });
 headerBar.append(toggle);
 section.append(headerBar);
 for(const relation of roster.querySelectorAll('.tw-card-relation'))relation.title=relation.textContent;
 section.append(roster);
 return section;
}

/** One complete roster; skill replay remains an on-demand dialog. */
export function createRecommendationTeamView(tool,draft,activation={}) {
  const power=activation.summary?.power;
  let stats;
  if(power!=null){
    stats=document.createElement('span');stats.className='result-team-power';
    const value=document.createElement('strong');value.textContent=Math.round(power).toLocaleString();
    stats.textContent=tool.data.locale==='en'?'Power':'综合力';stats.append(value);
  }
  const root=createResultTeamRoster(tool,draft,{className:'recommendation-team',stats});
  root.append(skillActivation(tool,draft,activation));
  return root;
}
