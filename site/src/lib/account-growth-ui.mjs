import {keepLocalTrialByDefault,retainTrialRecords} from './trial-progress.mjs';
import {accountServer,accountCapabilitiesUrl} from './account-servers.mjs';
import {currentServerContext} from './game-servers.mjs';
import {growthModifiersForDraft} from './account-growth-import.mjs';
import {maintenanceNotice} from './game-service-status.mjs';

const messages={credentials_rejected:'官方服务提示账号或密码校验未通过。',account_not_found:'官方服务提示账号不存在。',
  verification_required:'需要额外验证，当前工具已停止。',rate_limited:'请求过于频繁，请稍后再试。'};
export function setupAccountGrowthImport(workbench,{getInventory,replaceInventory}) {
  const root=workbench.querySelector('[data-account-growth]');if(!root)return;
  const q=s=>root.querySelector(s),status=q('[data-growth-status]'),fields=q('[data-growth-login-fields]');
  const loginForm=q('[data-growth-login]'),retryBtn=q('[data-growth-retry]');
  const context=currentServerContext();
  const store=workbench.personalGrowthStore;
  let nonce=null,busy=false,preview=null,previewCheckpoint=null,undo=null,maintenance=false;
  function applyStatus(observation) {
    if(!fields)return;
    maintenance=observation?.status==='maintenance';
    fields.disabled=busy||!nonce||maintenance;
    const svc=q('[data-growth-service-status]');if(svc)svc.textContent=maintenance ? maintenanceNotice(observation)
      : '本站登录入口已连接；官方服务是否可用以实际读取结果为准。';
    if(retryBtn)retryBtn.hidden=!maintenance;
  }
  if(globalThis.window?.addEventListener) {
    const events=new AbortController();
    window.addEventListener('game-service-status-change',event=>{
      if(nonce)applyStatus(event.detail.servers[context.serverId]);
    },{signal:events.signal});
    globalThis.document?.addEventListener('ournotes:shell-dispose',()=>events.abort(),{once:true,signal:events.signal});
    window.addEventListener('pagehide',event=>{if(!event.persisted)events.abort();},{signal:events.signal});
  }
  function changed(){if(typeof workbench.commit==='function')workbench.commit();else workbench.refreshInput?.();workbench.dispatchEvent(new CustomEvent('personal-growth-changed'));}
  function clear(){preview=null;q('[data-growth-preview]').hidden=true;q('[data-growth-actions]').hidden=!undo;q('[data-growth-apply]').disabled=true;q('[data-growth-download]').disabled=true;}
  function prepare(snapshot){
    clear();preview=store.fromImport(snapshot);
    const local=store.read(),keep=keepLocalTrialByDefault(preview,local);
    if(keep)preview=retainTrialRecords(preview,local);
    previewCheckpoint=store.checkpoint();
    const {inventory,account}=preview,node=q('[data-growth-preview]');node.replaceChildren();node.hidden=false;
    const summary=document.createElement('p');summary.textContent=`成员卡 ${inventory.memberCardIds.length} 张 · 留影 ${inventory.supportCardIds.length} 张 · 乐器 ${account.bandItemTotals&&Object.keys(account.bandItemTotals).length ? `${Object.keys(account.bandItemTotals).length} 个乐队` : account.bandItems ? `${Object.keys(account.bandItems).length} 件` : '未记录'} · 角色评级 ${account.characterRanks ? `${Object.keys(account.characterRanks).length} 名` : '未记录'} · TGW ${account.tgwCardRank ?? '未记录'}`;
    const note=document.createElement('p');note.textContent='确认后替换当前区服的养成档案，各工具共用此档案。请核对内容；本次导入可撤销。';if(keep)note.textContent+=' 未读取到试炼记录，将保留本地试炼进度。';
    node.append(summary,note);
    q('[data-growth-actions]').hidden=false;q('[data-growth-apply]').disabled=false;q('[data-growth-download]').disabled=false;status.textContent='读取完成，请预览后保存。';
  }
  workbench.addEventListener('personal-growth-preview',event=>{if(busy){status.textContent='正在读取养成，请完成后再导入。';root.open=true;return;}try{prepare(event.detail);root.open=true;root.scrollIntoView({block:'start'});}catch(error){status.textContent=`未导入：${error.message}`;}});
  async function checkService() {
   if(!fields||!retryBtn)return;
   retryBtn.hidden=true;nonce=null;fields.disabled=true;
   if(!accountServer(context.serverId)) {
    fields.disabled=true;
    q('[data-growth-service-status]').textContent='请先选择账号所属的港澳台、EN 或韩服。';
   } else await fetch(accountCapabilitiesUrl(context.serverId),{cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(10000)})
    .then(async r=>{if(!r.ok)throw Error();const result=await r.json();if(result.enabled!==true||typeof result.nonce!=='string'||(result.serverId&&result.serverId!==context.serverId))throw Error();
      nonce=result.nonce;applyStatus(result.gameStatus);})
    .catch(()=>{q('[data-growth-service-status]').textContent='暂时无法连接登录服务，可重新检查或导入 JSON。';retryBtn.hidden=false;});
  }
  if(loginForm&&fields){
    retryBtn?.addEventListener('click',()=>{if(!busy){q('[data-growth-service-status]').textContent='正在检查网页登录服务…';checkService();}});
    checkService();
    loginForm.addEventListener('submit',async event=>{
      event.preventDefault();if(busy||!nonce||maintenance)return;busy=true;clear();fields.disabled=true;q('[data-growth-file]').disabled=true;
      let body=JSON.stringify({serverId:context.serverId,account:q('[data-growth-account]').value,password:q('[data-growth-password]').value});
      q('[data-growth-password]').value='';status.textContent='正在登录并读取养成，请稍候。不会自动重试。';
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),150000);
      try {
        const request=fetch('/api/growth-export/read/',{method:'POST',credentials:'same-origin',cache:'no-store',
          headers:{'Content-Type':'application/json','X-Growth-Nonce':nonce},body,signal:controller.signal});body='';
        const response=await request;
        if(response.status===403){
          nonce=null;retryBtn.hidden=false;
          q('[data-growth-service-status]').textContent='登录连接需要重新检查。';
          throw new Error('本次登录请求未通过安全校验。请点“重新检查登录服务”，重新输入密码后再试；仍失败请刷新页面。');
        }
        if(Number(response.headers.get('content-length'))>2_000_000)throw new Error('返回文件过大，未导入。');
        const text=await response.text();if(text.length>2_000_000)throw new Error('返回文件过大，未导入。');
        let result;try{result=JSON.parse(text);}catch{throw new Error('服务暂不可用，请稍后再试。');}
        if(result.error==='game_maintenance'){
          applyStatus(result.gameStatus??{status:'maintenance'});
          throw new Error(maintenanceNotice(result.gameStatus??{status:'maintenance'}));
        }
        if(result.error==='game_client_update_required')throw new Error('游戏要求新的客户端版本，本次读取已停止；请稍后手动重新查询。');
        if(!response.ok){const code=typeof result.error==='string'&&/^sdk_service_-?\d+$/.test(result.error)?`（${result.error}）`:'';
          throw new Error(messages[result.reason]??(response.status===429?'服务繁忙，请稍后再试。':`读取未完成，请稍后再试。${code}`));}
        prepare(result.snapshot);
      }catch(error){status.textContent=error.name==='AbortError'?'读取超时，未修改卡库。':error.message;}
      finally{body='';clearTimeout(timer);busy=false;fields.disabled=!nonce||maintenance;q('[data-growth-file]').disabled=false;}
    });
  }
  q('[data-growth-file]')?.addEventListener('change',async event=>{
    if(busy)return;clear();busy=true;if(fields)fields.disabled=true;q('[data-growth-file]').disabled=true;
    try{const file=event.target.files[0];if(!file)return;if(file.size>2_000_000)throw new Error('文件超过 2 MB。');prepare(JSON.parse(await file.text()));}
    catch(error){status.textContent=`未导入：${error.message}`;}
    finally{event.target.value='';busy=false;if(fields)fields.disabled=!nonce||maintenance;q('[data-growth-file]').disabled=false;}
  });
  q('[data-growth-apply]').addEventListener('click',()=>{
    if(!preview||busy)return;
    try {
      if(store.checkpoint()!==previewCheckpoint)throw Error('预览后资料已变化，请重新读取后保存。');
      const previous={checkpoint:previewCheckpoint,inventory:structuredClone(getInventory()),modifiers:structuredClone(workbench.draft.modifiers)};
      const saved=store.save(preview);
      replaceInventory(saved.inventory,'已保存个人养成。',{persist:false,remember:false});
      const {bandItems,bandItemTotals,characterRanks,tgwCardRank,...remaining}=workbench.draft.modifiers;
      workbench.draft.modifiers=growthModifiersForDraft({modifiers:{...saved.account,growth:saved.inventory.growth}},{...workbench.draft,modifiers:remaining});
      undo={...previous,after:store.checkpoint()};changed();q('[data-growth-undo]').disabled=false;
      q('[data-growth-apply]').disabled=true;status.textContent='已保存到当前区服的个人养成，各工具可直接使用。';
    }catch(error){status.textContent=`保存失败：${error.message}。请下载备份后重试。`;}
  });
  q('[data-growth-undo]').addEventListener('click',()=>{
    if(!undo||busy)return;
    try {
      if(store.checkpoint()!==undo.after)throw Error('保存后资料已变化，无法撤销覆盖新记录。');
      store.restore(undo.checkpoint);replaceInventory(undo.inventory,'已撤销养成导入。',{persist:false,remember:false});workbench.draft.modifiers=undo.modifiers;undo=null;
      changed();q('[data-growth-undo]').disabled=true;q('[data-growth-apply]').disabled=!preview;status.textContent='已恢复导入前的卡库及账号加成。';
    }catch(error){status.textContent=`恢复失败：${error.message}`;}
  });
  q('[data-growth-download]').addEventListener('click',()=>{
    if(!preview)return;const url=URL.createObjectURL(new Blob([JSON.stringify(preview,null,2)],{type:'application/json'}));
    const a=document.createElement('a');a.href=url;a.download='otonote-personal-growth.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  });
}
