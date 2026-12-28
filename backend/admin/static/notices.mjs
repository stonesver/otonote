import {installNoticeControls, noticePlacement, noticeTimestamp as timestamp, noticeDatetime as datetime} from './notice-controls.mjs';

const empty = {kind:'info',region:'all',title:'',body:'',titleEn:'',bodyEn:'',href:'',startsAt:null,endsAt:null};
const editions = {all:'全部区服',global:'国际服',jp:'日服'};
const kinds = {info:'普通提示',maintenance:'维护',incident:'故障'};
const labels = {draft:'草稿',scheduled:'待生效',active:'展示中',ended:'已结束'};
const clock = seconds => datetime(seconds).replace('T',' ');
const changed = row => row?.published && row.revision !== row.published.revision;
const isTime = name => name==='startsAt'||name==='endsAt';
const make = (tag,text,cls='') => {
  const node=document.createElement(tag);
  node.textContent=text; node.className=cls;
  return node;
};

export function noticeState({published}, now=Date.now()/1000) {
  if (!published) return 'draft';
  if (published.endsAt!=null && published.endsAt<=now) return 'ended';
  return published.startsAt>now?'scheduled':'active';
}

export function matchNotice(row,filter,query,now) {
  if (filter!=='all' && noticeState(row,now)!==filter && !(filter==='draft'&&changed(row))) return false;
  const text=[row.title,row.body,row.titleEn,row.bodyEn,editions[row.region],kinds[row.kind]].join(' ').toLowerCase();
  return text.includes(query.trim().toLowerCase());
}

function schedule(row) {
  const start=row.startsAt==null?'立即生效':clock(row.startsAt)+' 生效';
  return start+' · '+(row.endsAt==null?'不自动结束':clock(row.endsAt)+' 结束')+'（北京时间）';
}

export function confirmNotice(action,row,dirty) {
  if (action==='publish') {
    let warning=row.published?'\n发布会替换当前公开版本。':'';
    if (noticeState(row)==='active' && row.startsAt>Date.now()/1000)
      warning='\n当前公开版会立即撤下，新版到生效时间才展示。';
    return ['确认发布公告','「'+row.title+'」\n'+noticePlacement(row)+'\n'+schedule(row)+warning,'确认发布'];
  }
  const loss=dirty?'\n未保存的修改将丢失。':'';
  if (action==='withdraw') return [
    '撤回公开版本', '将撤回公开版 v'+row.published.revision+'，保留草稿 v'+row.revision+'「'+row.title+'」。'+loss, '确认撤回'
  ];
  return ['删除草稿','「'+row.title+'」\n删除后无法恢复。'+loss,'确认删除'];
}

export function noticeManager({api,status,siteId}) {
  const $=id=>document.getElementById('notice-'+id);
  const form=$('form'),list=$('list'),preview=$('preview'),workspace=$('workspace'),message=$('editor-status');
  const controls=installNoticeControls(form);
  const input=name=>form.elements.namedItem(name);
  const values=()=>({...Object.fromEntries(Object.keys(empty).map(name=>[name,isTime(name)?timestamp(input(name).value):input(name).value])),paths:controls.getPaths()});
  let site='',rows=[],selected=null,identity='',canWrite=false,busy=false,dirty=false,serial=0;
  let filter='all',lang='zh',baseline='';
  const discard=()=>!dirty||window.confirm('当前公告有未保存的修改，放弃这些修改？');
  const current=()=>rows.find(row=>row.id===identity);
  function buttons(){
    const locked=!canWrite||busy;
    for(const node of form.querySelectorAll('input,select,textarea'))node.disabled=locked;
    controls.setDisabled(locked);
    $('new').hidden=$('actions').hidden=$('proof-jump').hidden=!canWrite;
    $('fields').hidden=!canWrite&&!dirty;
    $('new').disabled=busy||rows.length>=32;
    $('new').title=rows.length>=32?'公告已达上限，请先删除不再需要的草稿。':'';
    $('save').disabled=locked||!dirty;
    $('publish').disabled=locked||!selected||dirty||selected.revision===selected.published?.revision;
    $('save').classList.toggle('primary',dirty);
    $('publish').classList.toggle('primary',!$('publish').disabled);
    $('publish').textContent=changed(selected)?'发布更新':selected?.startsAt>Date.now()/1000?'定时发布':'发布';
    $('withdraw').hidden=!selected?.published;
    $('withdraw').disabled=locked;
    $('delete').hidden=!selected||!!selected.published;
    $('delete').disabled=locked;
    $('revert').hidden=$('resume').hidden=!dirty;
    $('revert').disabled=$('back').disabled=busy;
    for(const button of list.querySelectorAll('button'))button.disabled=busy;
  }
  function proof(){
    const row=values(),en=lang==='en';
    const heading=make('div','','notice-preview-heading');
    heading.append(make('span',kinds[row.kind]),make('strong',(en&&row.titleEn)||row.title||'公告标题'));
    preview.replaceChildren(heading,make('p',(en&&row.bodyEn)||row.body||'正文预览'));
    preview.dataset.kind=row.kind;
    if(en&&(!row.titleEn||!row.bodyEn))preview.append(make('small','未填写的英文内容将显示中文。'));
    for(const b of $('language').children)b.setAttribute('aria-pressed',String(b.dataset.lang===lang));
    $('proof-label').textContent=dirty||!selected?.published||changed(selected)?'草稿预览':'已发布内容';
    $('title-count').textContent=row.title.length+' / 120';
    $('body-count').textContent=row.body.length+' / 2000';
    form.querySelector('[data-notice-placement]').textContent=noticePlacement(row);
    $('window').textContent=schedule(row);
  }
  function describe(){
    $('heading').textContent=!selected?'新建公告':canWrite?'编辑公告':'公告详情';
    const state=selected?noticeState(selected):'draft';
    $('state').dataset.state=state;
    $('state').textContent=labels[state]+(changed(selected)?' · 有未发布修改':'');
    message.textContent=dirty?'尚未保存，保存草稿后即可发布。':!selected?'先保存草稿，再确认发布。':
      '草稿 v'+selected.revision+(selected.published?' · 公开版 v'+selected.published.revision:' · 尚未发布');
    if(changed(selected))message.textContent+=' · 公开版时间为'+schedule(selected.published);
  }
  function edit(row) {
    selected=row;identity=row?.id??crypto.randomUUID().replaceAll('-','');dirty=false;
    form.hidden=!selected&&!canWrite;
    const value=row??empty;
    for(const name of Object.keys(empty))input(name).value=isTime(name)?datetime(value[name]):value[name];
    controls.setPaths(row?.paths??[row?.path??'/']);
    controls.sync();
    baseline=JSON.stringify(values());
    $('english').open=false;lang='zh';
    describe();buttons();proof();
    for(const b of list.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.id===identity));
  }
  function enter(){
    workspace.dataset.detail='true';
    requestAnimationFrame(()=>{
      if(!form.hidden) {
        (selected?$('heading'):input('title')).focus({preventScroll:true});
        if(form.getBoundingClientRect().top<0)form.scrollIntoView({block:'start'});
      }
    });
  }
  function select(row){
    if(busy)return;
    if(row?.id!==identity){
      if(!discard())return;
      edit(row);
    }
    enter();
  }
  function render(){
    const found=rows.filter(row=>matchNotice(row,filter,$('search').value));
    $('count').textContent=found.length===rows.length?rows.length:found.length+' / '+rows.length;
    for(const button of $('filters').children)button.setAttribute('aria-pressed',String(button.dataset.filter===filter));
    list.replaceChildren(...found.map(row=>{
      const button=make('button','','notice-list-item');
      button.type='button';button.dataset.id=row.id;button.disabled=busy;
      button.setAttribute('aria-pressed',String(row.id===identity));
      const state=noticeState(row);
      const line=make('span','','notice-bar');
      const label=make('span',labels[state],'notice-list-state');
      label.dataset.state=state;
      const stamp=state==='scheduled'?row.published.startsAt:state==='ended'?row.published.endsAt:row.updatedAt;
      line.append(label,make('small',stamp?clock(stamp).slice(5):''));
      button.append(line,make('strong',row.title),make('small',[editions[row.region],kinds[row.kind],changed(row)?'有未发布修改':''].filter(Boolean).join(' · ')));
      button.addEventListener('click',()=>select(row));
      return button;
    }));
    if(!found.length)list.append(make('p',rows.length?'没有匹配的公告，请调整筛选条件。':'还没有公告。','caption'));
  }
  function resetFilter(){
    filter='all';$('search').value='';
  }
  function showOnServer(target,result){
    target.replaceChildren(...result.notices.map(row=>{
      const item=make('article','','notice-management-row'),content=make('div','');
      const scopes=row.paths??[row.path];
      content.append(make('strong',row.title),make('small',[labels[noticeState(row)],editions[row.region],scopes.includes('/')?'全站':scopes.join('、'),changed(row)?'有未发布修改':''].filter(Boolean).join(' · ')));
      const button=make('button',result.canWrite?'编辑':'查看');button.type='button';
      button.addEventListener('click',()=>{
        if(busy||!discard())return;
        site=siteId();canWrite=false;rows=[];list.replaceChildren();resetFilter();
        edit(row);location.hash='notices';enter();
      });
      item.append(content,button);
      return item;
    }));
    if(!result.notices.length)target.append(make('p','还没有公告。'));
  }
  async function load(){
    if(busy)return;
    const target=siteId(),attempt=++serial;
    if(target!==site){
      site=target;canWrite=false;rows=[];resetFilter();edit(null);
      workspace.dataset.detail='false';list.textContent='正在读取公告…';
    }
    try{
      const result=await api('/api/notices/'+encodeURIComponent(target));
      if(attempt!==serial||target!==siteId())return;
      canWrite=result.canWrite;rows=result.notices;
      if(!dirty)edit(current()??rows[0]??null);
      else {
        buttons();
        if(current()?.revision!==selected?.revision)message.textContent='草稿版本已变化，当前输入已保留。可复制内容后放弃修改，查看最新版本。';
      }
      render();
      status(canWrite?'保存草稿后确认发布，时间均为北京时间。':'只读模式 · 可查看公告内容和展示设置');
    }catch(error){
      if(attempt!==serial||target!==siteId())return;
      canWrite=false;list.textContent='公告暂时不可用，请刷新重试。';buttons();status(error.message,true);
    }
  }
  async function change(action){
    if(busy||!canWrite||site!==siteId()||$(action).disabled)return;
    const target=site,payload={action,id:identity,expectedRevision:action==='withdraw'?selected.published.revision:selected?.revision??0};
    if(action==='save'){
      if(!form.reportValidity())return;
      payload.notice=values();
      if(payload.notice.endsAt!==null&&payload.notice.startsAt!==null&&payload.notice.endsAt<=payload.notice.startsAt){message.textContent='结束时间必须晚于生效时间。';return;}
    }else{
      if(action==='publish'&&selected.endsAt!=null&&selected.endsAt<=Date.now()/1000){
        message.textContent='公告的结束时间已过，请先调整时间并保存草稿。';return;
      }
      const dialog=$('confirm'),[title,copy,label]=confirmNotice(action,selected,dirty);
      $('confirm-title').textContent=title;$('confirm-copy').textContent=copy;$('apply').textContent=label;
      dialog.returnValue='cancel';dialog.showModal();
      await new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}));
      if(dialog.returnValue!=='apply'||identity!==payload.id||target!==siteId())return;
    }
    ++serial;busy=true;buttons();
    try{
      const result=await api('/api/notices/'+encodeURIComponent(target),{method:'POST',headers:{'Content-Type':'application/json','X-OurNotes-Request':'1'},body:JSON.stringify(payload)});
      if(target!==siteId())return;
      rows=result.notices;
      if(action==='delete'){workspace.dataset.detail='false';edit(rows[0]??null);}
      else edit(current());
      if(selected&&!matchNotice(selected,filter,$('search').value))resetFilter();
      render();
      const outcome={save:'草稿已保存，网站上的公告未改变。',publish:'已发布，网站会在下次检查时按设定时间展示。',withdraw:'已撤回，草稿已保留。',delete:'未发布草稿已删除。'}[action];
      if(action!=='delete')message.textContent=outcome;
      status(outcome);
    }catch(error){
      message.textContent=error.message+' 请先刷新列表核对，当前编辑内容仍然保留。';
      status('公告操作未确认',true);
    }finally{busy=false;buttons();}
  }
  form.addEventListener('input',()=>{
    dirty=JSON.stringify(values())!==baseline;
    describe();buttons();proof();
  });
  form.addEventListener('submit',event=>{event.preventDefault();void change('save');});
  for(const action of ['publish','withdraw','delete'])$(action).addEventListener('click',()=>void change(action));
  for(const button of $('filters').children)button.addEventListener('click',()=>{filter=button.dataset.filter;render();});
  for(const button of $('language').children)button.addEventListener('click',()=>{lang=button.dataset.lang;proof();});
  $('search').addEventListener('input',render);
  $('new').addEventListener('click',()=>select(null));
  $('proof-jump').addEventListener('click',()=>{
    $('proof-label').focus({preventScroll:true});
    $('proof-label').scrollIntoView({block:'start'});
  });
  $('resume').addEventListener('click',enter);
  $('revert').addEventListener('click',()=>{if(discard())edit(current()??null);});
  $('back').addEventListener('click',()=>{
    workspace.dataset.detail='false';
    (list.querySelector('[aria-pressed="true"]')??$('search')).focus();
  });
  document.getElementById('site').addEventListener('change',event=>{
    if((busy||!discard())&&site){event.target.value=site;event.stopImmediatePropagation();}
  },true);
  window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});
  return {load,showOnServer};
}
