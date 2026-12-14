import {trialTasks,trialCharts,mostNotes} from './trial-tasks.mjs';
import {createWorkbenchDialog} from './workbench-dialog.mjs';
import {prepareFormalChart} from './scoring-rules/formal-song-score.mjs';
import {teamHref} from './team-center-navigation.mjs';
import {node} from './playlist-song-view.mjs';
import {fixedTeamDraft} from './fixed-team-score.mjs';

export function openTrialTasks(host){
  const eventId=Number(host.q('event').value);
  const tasks=trialTasks(host.data.rules.tables,eventId);
  let abort;
  const dialog=createWorkbenchDialog(host,'试炼任务',{onClose:()=>{abort?.abort();dialog.dialog.remove();}});
  const body=dialog.body;
  if(!tasks.length){
    body.append(node('p','本版资料未收录该活动的任务条件。仍可使用收益配队与活动曲冲分。'));
    dialog.open();return;
  }
  const controls=node('div',null,'tc-trial');
  const select=(label,items)=>{
    const field=node('select'),wrap=node('label',label);
    for(const [id,text] of items)field.add(new Option(text,String(id)));
    wrap.append(field);controls.append(wrap);return field;
  };
  const group=select('任务类型',[...new Set(tasks.map(t=>t.group))].map(id=>[id,['','演出得分','LIFE','判定','连击与 FC','多人得分','JUST','激奏 COMBO','LUCK'][id]??'其他']));
  const level=select('任务等级',[]);
  const difficulty=select('可打难度',[['all','全部'],...['easy','normal','hard','expert'].map(d=>[d,d.toUpperCase()])]);
  const info=node('p'),summary=node('p'),run=node('button','推荐谱面'),results=node('div',null,'tc-trial-results');
  run.type='button';summary.setAttribute('role','status');
  body.append(controls,info,run,summary,results);
  const task=()=>tasks.find(t=>t.id===Number(level.value));
  const change=()=>{
    abort?.abort();abort=null;results.replaceChildren();
    const t=task();
    const band=host.data.bands?.find(b=>b.masterId===t.band);
    info.textContent=[t.label,t.trialOnly?'仅试炼曲':'',t.difficulty?t.difficulty.toUpperCase()+' 及以上':'',
      t.levelFloor?'Lv.'+t.levelFloor+' 及以上':'',t.band?band?.name??'乐队 '+t.band:'',t.assistOff?'禁用辅助':''].filter(Boolean).join(' · ');
    const count=trialCharts(host.data,t,difficulty.value).length;
    run.disabled=!count;run.textContent='推荐谱面';
    summary.textContent=count?`符合已收录条件的谱面 ${count} 张`:'没有可计算的匹配谱面。';
  };
  const switchGroup=()=>{
    const rows=tasks.filter(t=>t.group===Number(group.value));
    const normal=rows.filter(t=>!t.ex).length;
    level.replaceChildren(...rows.map(t=>new Option(t.ex?'EX '+(t.level-normal):'Lv.'+t.level,String(t.id))));
    change();
  };
  group.onchange=switchGroup;level.onchange=difficulty.onchange=change;
  controls.addEventListener('change',e=>e.stopPropagation());
  run.onclick=async()=>{
    if(abort){abort.abort();abort=null;summary.textContent='已停止选曲。';run.textContent='推荐谱面';return;}
    const t=task(),charts=trialCharts(host.data,t,difficulty.value),matches=[];
    const controller=abort=new AbortController();
    run.textContent='停止';results.replaceChildren();
    let next=0,done=0,failed=0;
    await Promise.all(Array.from({length:4},async()=>{
      while(next<charts.length&&!controller.signal.aborted){
        const row=charts[next++];
        try{
          const response=await fetch(row.analysisDataUrl,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])});
          if(!response.ok)throw Error('谱面不可用');
          const chart=await response.json();
          if(chart.id!==row.id)throw Error('谱面编号不符');
          const timeline=prepareFormalChart(host.data.rules,chart);
          const best=t.section?mostNotes(timeline,row.sections):null;
          if(t.kind!==158||timeline.events.length>=t.target)matches.push({...row,best});
        }catch{failed++;}
        if(controller.signal.aborted)return;
        summary.textContent=`已检查 ${++done} / ${charts.length} 张`;
      }
    }));
    if(controller.signal.aborted)return;
    abort=null;run.textContent='推荐谱面';
    matches.sort((a,b)=>(b.best?.notes??0)-(a.best?.notes??0)||a.level-b.level||a.id.localeCompare(b.id));
    summary.textContent=`${matches.length} 张可选 · ${failed} 张读取失败。`+(t.section?'按同类型单段判定数排序。技能、实际命中和抽选结果会影响计数。':'按谱面等级排序，实际达标还取决于队伍和发挥。');
    let shown=0;
    const more=node('button','查看更多');more.type='button';
    const append=()=>{
      more.remove();
      for(const row of matches.slice(shown,shown+12)){
        const item=node('article',null,'ui-subsheet');
        item.append(node('strong',row.title),node('p',`${row.difficulty.toUpperCase()} · Lv.${row.level}`+(row.best?` · 第 ${row.best.index} 段 ${row.best.notes} 个判定`:'')));
        const draft=fixedTeamDraft(host.draft,row);
        const link=node('a',t.section?'带入激奏演出':'带入单曲估分');
        link.href=teamHref('single',{draft,params:{scoreMode:t.section||t.kind===123?'gekisou':'ordinary'}});
        item.append(link);results.append(item);
      }
      shown+=12;if(shown<matches.length)results.append(more);
    };
    more.onclick=append;append();
  };
  switchGroup();dialog.open();
}
