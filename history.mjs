export function historyParams(a){
  if(a.message_seq!==undefined)throw Error('SnowLuma 翻页使用消息 ID，不能使用消息序号 message_seq。请刷新工具列表，传入上一页返回的 next_message_id 至 message_id；读取最新页时省略这两个参数。');
  const p={[a.target_type==='group'?'group_id':'user_id']:a.target_id,count:a.count};
  if(a.message_id!==undefined){const n=Number(a.message_id);if(!Number.isInteger(n)||n < -2147483648||n>2147483647)throw Error('SnowLuma message_id 必须是返回过的有符号 32 位消息 ID。');p.message_id=n;}
  return p;
}
export function historyResult(data,a,compact){
  if(!Array.isArray(data?.messages))throw Error('历史接口返回格式异常，缺少 messages 数组。');
  const messages=data.messages.map(compact);
  return {messages,next_message_id:messages.length?String(messages[0].message_id):null,pagination_hint:'下一页使用最旧消息的 message_id；接口可能包含锚点消息，按 message_id 去重。',...(messages.length?{}:{status:'empty_or_unavailable',history_complete:false,hint:a.target_type==='group'?'SnowLuma 没有返回可用的群历史锚点。可等群里有新消息后重新读最新页。':'SnowLuma 返回空历史，不能据此确认该会话从未有过消息。'})};
}

const staleMs=10*60_000;
const newerPageSize=60;
const timestamp=m=>Number(m?.time)*1000;
function validId(id){
  return /^-?\d+$/.test(String(id))&&Number(id)!==0&&Number(id)>=-2147483648&&Number(id)<=2147483647;
}

// SnowLuma anchors "latest" to the last observed group sequence, even after a long outage.
// No polling. Reserve one bounded forward lookup per group per minute, including failures.
export function createHistoryReader(api,{now=Date.now}={}){
  const probes=new Map();
  return async function readHistory(a,compact,{signal,latestEvent}={}){
    const params=historyParams(a);
    const group=a.target_type==='group';
    const action=group?'get_group_msg_history':'get_friend_msg_history';
    const fetchPage=async (args,abort)=>{
      const data=await api(action,args,{signal:abort});
      if(!Array.isArray(data?.messages))throw Error('历史接口缺少 messages 数组。');
      if(group&&data.messages.some(m=>String(m.group_id)!==a.target_id||m.message_type==='private'))
        throw Error('历史消息所属群无法核实。');
      return data.messages;
    };
    let rows=await fetchPage(params,signal);
    if(!group||params.message_id!==undefined)return historyResult({messages:rows},a,compact);

    const start=now();
    const live=latestEvent?.event_type==='message'&&String(latestEvent.group_id)===a.target_id&&validId(latestEvent.message_id)?latestEvent:null;
    const last=rows.at(-1);
    const age=timestamp(last);
    const prior=probes.get(a.target_id);
    const saved=prior?.expires>start?prior.anchor:null;
    const newer=m=>m&&Number.isFinite(timestamp(m))&&(!Number.isFinite(age)||timestamp(m)>age);
    const resume=saved&&(newer(saved)||(age===timestamp(saved)&&String(last.message_id)===saved.base));
    const jump=newer(live)&&(!resume||timestamp(live)>=timestamp(saved))?live:resume?saved:null;
    const behind=Boolean(jump);
    const stale=Boolean(behind||!Number.isFinite(age)||start-age>=staleMs);
    const info={stale_detected:stale,threshold_ms:staleMs,forward_pages:0,added:0,reason:'recent'};
    if(stale){
      const until=prior?.until||0;
      if(!behind&&!validId(last?.message_id))info.reason='missing_anchor';
      else if(start<until){
        info.reason='cooldown';
        info.retry_after_ms=until-start;
      }else{
        for(const [key,value] of probes)if(value.expires<=start)probes.delete(key);
        const probe={until:start+60_000,expires:start+60_000};
        probes.set(a.target_id,probe);
        const budget=AbortSignal.timeout(10_000);
        const abort=signal?AbortSignal.any([signal,budget]):budget;
        try{
          if(behind){
            // A newer validated event can jump a large gap. Never concatenate disjoint pages.
            const page=await fetchPage({...params,message_id:Number(jump.message_id)},abort);
            if(page.some(m=>String(m.message_id)===String(jump.message_id)&&timestamp(m)===timestamp(jump))&&timestamp(page.at(-1))>=timestamp(jump)){
              rows=page;
              if(jump===live)info.reason='live_anchor';
              else info.resumed=true;
            }
          }
          if(info.reason!=='live_anchor'){
            info.reason='missing_anchor';
            const seen=new Set(rows.map(m=>String(m.message_id)));
            for(let i=0;i<2;i++){
              const anchor=rows.at(-1);
              if(!validId(anchor?.message_id))break;
              info.forward_pages++;
              const page=await fetchPage({...params,count:newerPageSize,message_id:Number(anchor.message_id),reverse_order:false},abort);
              const at=page.findIndex(m=>String(m.message_id)===String(anchor.message_id));
              if(at<0){info.reason='anchor_not_returned';break;}
              const added=info.added;
              for(const m of page.slice(at+1)){
                const id=String(m.message_id);
                if(seen.has(id))continue;
                if(!validId(m.message_id)||!Number.isFinite(timestamp(m))||timestamp(m)<timestamp(rows.at(-1)))throw Error('invalid_history_order');
                rows.push(m);
                seen.add(id);
                info.added++;
              }
              if(info.added===added){info.reason='no_progress';break;}
              if(page.length<newerPageSize){info.reason='short_page';break;}
              info.reason='page_limit';
            }
          }
        }catch(e){
          signal?.throwIfAborted();
          info.reason=budget.aborted?'timeout':'refresh_failed';
        }
        // Retain only a verified position, never a second copy of the conversation.
        const tip=rows.at(-1);
        if((info.added||info.resumed||info.reason==='live_anchor')&&validId(tip?.message_id)&&Number.isFinite(timestamp(tip))){
          probe.anchor={message_id:tip.message_id,time:tip.time,base:String(last?.message_id)};
          probe.expires=start+30*60_000;
        }
      }
    }
    signal?.throwIfAborted();
    const newest=timestamp(rows.at(-1));
    info.latest_time=Number.isFinite(newest)?newest/1000:null;
    info.possibly_stale=!Number.isFinite(newest)||now()-newest>=staleMs||Boolean(live&&timestamp(live)>newest)||Boolean(jump&&timestamp(jump)>newest)||
      ['page_limit','refresh_failed','anchor_not_returned','timeout','cooldown','missing_anchor'].includes(info.reason);
    const result=historyResult({messages:rows.slice(-a.count)},a,compact);
    if(info.possibly_stale){
      result.history_complete=false;
      result.hint='仅代表目前可读到的记录，无法确认已追到群内最新消息。可能是群里安静或同步有缺口。等新群消息出现或稍后省略 message_id 再查，勿循环重试。';
    }
    return {...result,freshness:info};
  };
}
