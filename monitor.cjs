'use strict';
// Public read-only account observer. Only public /info requests and a read subscription.
const crypto=require('node:crypto'),H=3600000,D=24*H
const {env}=process
const check=x=>{if(!x)throw Error('invalid')}
function num(x){check((typeof x==='number'||(typeof x==='string'&&x.trim()))&&Number.isFinite(+x));return +x}
async function request(url,options={}){
 const r=await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(18000)})
 check(r.ok);return r.json()
}
const post=(url,data)=>request(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)})
const info=data=>post('https://api.hyperliquid.xyz/info',data)
function markets(user){
 return new Promise((resolve,reject)=>{
 const ws=new WebSocket('wss://api.hyperliquid.xyz/ws')
 const timer=setTimeout(()=>{reject(Error());ws.close()},15000)
 ws.onerror=()=>reject(Error())
 ws.onopen=()=>ws.send(JSON.stringify({method:'subscribe',subscription:{type:'allDexsClearinghouseState',user}}))
 ws.onmessage=e=>{try{
 const {channel,data}=JSON.parse(e.data)
 if(channel!=='allDexsClearinghouseState')return
 check(data.user.toLowerCase()===user)
 const a=data.clearinghouseStates
 check(a.some(([k])=>k==='')&&a.length>1)
 resolve(a.some(([k,s])=>k!==''&&(s.assetPositions.length||num(s.crossMaintenanceMarginUsed)||num(s.marginSummary.totalMarginUsed))))
 }catch{reject(Error())}finally{if(e.data.includes('"clearinghouseStates"')){clearTimeout(timer);ws.close()}}}
 })
}
async function observe(cfg,state,now){
 const user=cfg.user;check(/^0x[a-f0-9]{40}$/.test(user))
 const ask=type=>info({type,user})
 const [mode,other,spot,orders,perp,changes]=await Promise.all([ask('userAbstraction'),markets(user),ask('spotClearinghouseState'),ask('frontendOpenOrders'),ask('clearinghouseState'),info({type:'userNonFundingLedgerUpdates',user,startTime:state.since||cfg.since})])
 check(mode==='unifiedAccount'&&Array.isArray(changes)&&Array.isArray(orders)&&Array.isArray(perp.assetPositions))
 check(Math.abs(num(perp.time)-Date.now())<90000)
 const usdc=spot.balances.find(r=>r.token===0&&r.coin==='USDC')
 const balance=num(usdc.total),hold=num(usdc.hold),avail=num(new Map(spot.tokenToAvailableAfterMaintenance).get(0))
 const mm=num(perp.crossMaintenanceMarginUsed),init=num(perp.crossMarginSummary.totalMarginUsed)
 check(mm>=0&&hold>=0&&init>=0)
 let gross=0,flags=[]
 const warn=(v,t)=>{if(v)flags.push(t)}
 warn(other,'다른 선물 시장 노출');warn(orders.length,'미체결 주문');warn(balance<=0,'잔고 부족')
 warn(changes.length,'입출금 등 원장 변동 · 손익 기준 확인')
 warn(Math.abs(balance-avail-mm)>Math.max(.02,balance*.001)||hold>init+.01,'담보 불일치')
 for(const {position:p} of perp.assetPositions){
  const q=num(p.szi),value=Math.abs(num(p.positionValue));check(q&&value)
  gross+=value;warn(!['BTC','ETH'].includes(p.coin)||p.leverage.type!=='cross','별도 포지션 확인')
  warn(p.liquidationPx==null||Math.sign(q)*(1-num(p.liquidationPx)*Math.abs(q)/value)<=.2,'청산가 근접 또는 미확인')
 }
 warn(Math.abs(gross-num(perp.crossMarginSummary.totalNtlPos))>Math.max(1,.001*gross)||(gross>0&&mm<=0),'노출 확인 필요')
 const day=Math.floor(now/D)
 if(state.day!==day){state.day=day;state.open=balance}
 state.high=Math.max(state.high??cfg.high,balance)
 warn(balance<=state.open*.97,'일중 3% 하락');warn(balance<=state.high*.90,'고점 대비 10% 하락')
 warn(gross>balance*2,'노출 2배 초과');warn(mm>=balance*.25||Math.max(hold,init)>=balance*.50,'증거금 사용 주의')
 warn(balance-.20*gross-1.2*mm<=0,'20% 가격충격 위험')
 return {balance,gross,flags:[...new Set(flags)],count:perp.assetPositions.length,orders:orders.length}
}
async function dataset(c,a,b){
 const raw=await info({type:'candleSnapshot',req:{coin:c,interval:'4h',startTime:a-52*D,endTime:b-1}})
 const p=new Map(),f=new Map()
 for(const x of raw){check(x.s===c);if(x.t+4*H<=b)p.set(x.t,['o','h','l','c'].map(k=>num(x[k])))}
 for(let t=a-50*D;t<b;t+=4*H)check(p.has(t))
 for(let t=a;t<b;t+=480*H){
  const rows=await info({type:'fundingHistory',coin:c,startTime:t,endTime:Math.min(b,t+480*H)-1})
  for(const r of rows)f.set(Math.floor(r.time/H)*H,num(r.fundingRate))
 }
 for(let t=a;t<b;t+=H)check(f.has(t))
 return {p,f}
}
const strategies=['V','AJ','AN','AO']
function replay({a,seed,fee,thresholds,band,volCap,trigger,fast},b,data,L,model='V'){
 check(strategies.includes(model)&&[2,3].includes(L))
 const tracks=[{},{}]
 let stamp=a,margin=null,worstDay=0,dayHigh=seed,dayDD=0
 const id=model+'×'+L
 let eq=seed,high=seed,dd=0,peak=seed,net=seed,mid=seed,trend=false,factor=1,alarm=false
 const q=[0,0],leg=[[0,0,0],[0,0,0]],curve=new Map([[a,seed]])
 const close=(i,t)=>data[i].p.get(t-4*H)[3]
 const rate=(i,t)=>data[i].f.get(t)*close(i,Math.floor(t/(4*H))*4*H)
 const move=(i,size,px,t)=>{
  const delta=Math.abs(size-q[i])*px
  if(delta<1e-9||(delta<10&&size!==0))return
  const st=tracks[i]
  if(size&&q[i]*size<=0)Object.assign(st,{entry:px,born:t,extreme:px,armed:false,tier:.5})
  else if(Math.abs(size)>Math.abs(q[i]))st.entry=(st.entry*Math.abs(q[i])+Math.abs(size-q[i])*px)/Math.abs(size)
  eq-=fee*delta;q[i]=size
 }
 for(let t=a;t<b;t+=4*H){
  const bars=data.map(x=>x.p.get(t)),mm=[.0125,.02]
  for(let i=0;i<2;i++)eq+=q[i]*(bars[i][0]-close(i,t)-rate(i,t))
  if(eq<=q.reduce((s,x,i)=>s+Math.abs(x)*bars[i][0]*mm[i],0)){alarm=true;break}
  const u=t-4*H
  if(model==='AN')for(let i=0;i<2;i++){
   const st=tracks[i],sign=Math.sign(q[i])
   if(!sign||u<=st.born)continue
   const mark=close(i,u)
   st.extreme=sign>0?Math.max(st.extreme,mark):Math.min(st.extreme,mark)
   if(sign*(mark/st.entry-1)>=.05)st.armed=true
   if(st.armed&&sign*(mark/st.extreme-1)<=-.03){
    st[sign]=t+D;move(i,0,bars[i][0],t)
   }
  }
  const d=t-8*H
  if(d>=a+D&&d%D===0){
   const series=data.map((_,i)=>Array.from({length:50},(_,k)=>close(i,d-k*D)))
   const btc=series[0],r=btc[0]/btc[30]-1,x=btc[0]/(btc.reduce((s,y)=>s+y,0)/50)
   const bias=r< -trigger?-1:Number(r>0&&btc[0]/btc[10]-1>fast)
   if(x>1+band)trend=true
   if(x<1-band)trend=false
   factor=Math.min(factor,mid>=seed*thresholds[1]?.25:mid>=seed*thresholds[0]?.5:1)
   const dist=btc.slice(0,20).reduce((sum,x,j)=>sum+Math.abs(x-btc[j+1]),0)
   const er=dist?Math.abs(btc[0]-btc[20])/dist:0
   const maxSize=eq*L/2,unit=maxSize/3
   let weight=1
   for(let i=0;i<2;i++){
    const prices=series[i],px=bars[i][0],scale=i?1e4:1e5
    const logs=prices.slice(0,30).map((v,j)=>Math.log(v/prices[j+1]))
    const avg=logs.reduce((a,v)=>a+v,0)/30
    const vol=Math.sqrt(logs.reduce((s,v)=>s+(v-avg)**2,0)/29*365.25)
    if(model==='AN'&&i===0)weight=vol<=.4?1:vol<=.6?2/3:1/3
    const sides=[bias,prices[0]/prices[30]-1< -trigger?-1:Number(trend),bias]
    for(let j=0;j<3;j++)if(leg[i][j]*sides[j]<=0)leg[i][j]=sides[j]*unit*(j===2?Math.min(1,volCap/Math.max(1e-10,vol)):1)/px
    let total=leg[i].reduce((s,v)=>s+v,0)*factor*weight
    const st=tracks[i],sign=Math.sign(total)
    if(t<(st[sign]||0))total=0
    if(total&&(model==='AJ'||model==='AN'||(model==='AO'&&er<.35))){
     const held=q[i]*total>0
     const gain=held?sign*(prices[0]/st.entry-1):0
     if(held)st.tier=Math.max(st.tier,gain>=.06?1:gain>=.03?.75:.5)
     total*=held?st.tier:.5
     if(held&&Math.abs(total)>Math.abs(q[i])){
      if(gain<=0||sign*(px/st.entry-1)<=0)total=q[i]
      else total=sign*Math.min(Math.abs(total),Math.max(Math.abs(q[i]),maxSize/px))
     }else if(!held)total=sign*Math.min(Math.abs(total),maxSize/px)
    }
    move(i,Math.sign(total)*Math.floor(Math.abs(total)*scale+1e-10)/scale,px,t)
   }
  }
  let stress=eq,notional=0,maint=0,den=0
  for(let i=0;i<2;i++){
   const [o,h,l,c]=bars[i],bad=q[i]>0?l:h
   let f=0;for(let k=1;k<4;k++)f+=rate(i,t+k*H)
   stress+=q[i]*(bad-o)-Math.max(0,q[i]*f)-Math.abs(q[i])*bad*mm[i]
   maint+=Math.abs(q[i])*c*mm[i]
   den+=(Math.abs(q[i])-q[i]*mm[i])*c
   eq+=q[i]*(c-o-f);notional+=Math.abs(q[i])*c
  }
  margin=den?(eq-maint)/den:null
  stamp=t+4*H
  if(stress<=0||eq<=maint){alarm=true;break}
  net=eq-fee*notional;high=Math.max(high,eq);dd=Math.min(dd,eq/high-1);peak=Math.max(peak,net)
  if((t+4*H)%D===0){mid=eq;curve.set(t+4*H,net);dayHigh=Math.max(dayHigh,net);dayDD=Math.min(dayDD,net/dayHigh-1);worstDay=Math.min(worstDay,net/curve.get(t+4*H-D)-1)}
 }
 if(alarm)return {id,alarm:true,stamp}
 check(Number.isFinite(net)&&net>0)
 const base=curve.get(Math.floor((b-1)/D)*D)??seed
 return {id,net,ret:net/seed-1,daily:net/base-1,dd,dayDD,worstDay,margin,give:peak>seed?1-Math.max(net-seed,0)/(peak-seed):null,factor,alarm}
}
const branch='monitor-state-v1'
function pack(key,obj){
 const iv=crypto.randomBytes(12),aes=crypto.createCipheriv('aes-256-gcm',key,iv)
 const body=Buffer.from(JSON.stringify(obj));check(body.length<8192)
 const box=Buffer.alloc(8192,32);body.copy(box)
 return Buffer.concat([iv,aes.update(box),aes.final(),aes.getAuthTag()]).toString('base64')
}
function unpack(key,str){
 const b=Buffer.from(str,'base64'),aes=crypto.createDecipheriv('aes-256-gcm',key,b.subarray(0,12))
 aes.setAuthTag(b.subarray(-16))
 return JSON.parse(Buffer.concat([aes.update(b.subarray(12,-16)),aes.final()]).toString())
}
const pct=n=>(100*num(n)).toFixed(2)+'%'
const money=x=>num(x).toFixed(2)
function dateParts(t){
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Etc/GMT+7',day:'2-digit',month:'2-digit',year:'numeric',hourCycle:'h23',hour:'2-digit'}).formatToParts(new Date(t))
 const o=Object.fromEntries(parts.map(x=>[x.type,x.value]))
 return {date:o.year+'-'+o.month+'-'+o.day,hour:+o.hour}
}
function due(now){const d=dateParts(now);return d.hour>=18?d.date:dateParts(now-(d.hour+2)*H).date}
async function notify(text){
 const res=await post('https://api.telegram.org/bot'+env.BOT+'/sendMessage',{chat_id:env.CHAT,text,protect_content:true})
 check(res.ok&&res.result.message_id)
}
function format(r){
 if(!r)return '실계좌 조회 실패'
 return '통합 USDC '+money(r.balance)+' · 포지션 '+r.count+' · 기본 시장 미체결 '+r.orders+'\n명목 노출 '+money(r.gross)+' USDC'
}
function group(cfg,end,data){
 const values=strategies.flatMap(m=>[2,3].map(l=>replay(cfg,end,data,l,m)))
 check(values.length===8&&values.every(v=>v.alarm||[v.net,v.ret,v.daily,v.dd,v.dayDD,v.worstDay,v.margin??0,v.give??0].every(Number.isFinite)))
 return {version:2,end,values}
}
function performance(p,cfg){
 if(!p)return '모의자료 미완성 · 순위 보류'
 const d=new Date(p.end).toISOString().slice(0,10)
 const rows=p.values.filter(v=>!v.alarm).sort((a,b)=>b.ret-a.ret||b.daily-a.daily||a.id.localeCompare(b.id))
 const lines=['모의 8계좌 · 각 '+cfg.seed+' USDC','기준 '+d+' 00 UTC'+(p.end===cfg.end?' · 180일 종료':'')]
 if(p.end===cfg.a)lines.push('시작 전 · 전 계좌 공동 1위')
 lines.push('누적 순위 | 일간 | 평가액 USDC')
 let prev='',rank=0
 for(const [i,v] of rows.entries()){
  const score=pct(v.ret)
  if(prev!==score)rank=i+1
  prev=score
  const risk=v.margin==null?'무포지션':(v.margin<=.2?'⚠️ ':'')+(v.margin>=1?'100% 이상':pct(v.margin))
  lines.push(rank+'위 '+v.id+'  '+score+' | '+pct(v.daily)+' | '+money(v.net),
   '최대낙폭 '+pct(v.dayDD)+' · 최악일 '+pct(v.worstDay),
   '이익반납 '+(v.give==null?'—':pct(v.give))+' · 청산여유 '+risk)
 }
 for(const v of p.values)if(v.alarm)lines.push('🚨 '+v.id+' 증거금 경보 · 순위 제외, 평가 중단 '+new Date(v.stamp).toISOString().slice(0,13)+' UTC')
 lines.push('청산여유는 동시 역방향 충격 추정치 · 작을수록 위험','일말 낙폭 기준 · 최고이익이 없으면 반납률 —')
 return lines.join('\n')
}
async function control(packet){
 const link=JSON.parse(env.OBSERVER_LINK)
 check(link.site==='observer-52a721229cfd83')
 const body=pack(Buffer.from(link.key,'hex'),{...packet,time:Date.now()})
 const r=await fetch('https://observer-52a721229cfd83.netlify.app/.netlify/functions/control',{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(12000)})
 check(r.ok)
 const data=await r.json()
 check(typeof data.ok==='boolean')
 return data.ok
}
async function run(){
 const cfg=JSON.parse(env.SETTINGS),key=Buffer.from(cfg.key,'hex')
 const api='https://api.github.com/repos/'+env.GITHUB_REPOSITORY+'/contents/monitor-state.bin'
 const headers={Authorization:'Bearer '+env.GH_TOKEN,'Content-Type':'application/json'}
 const file=await request(api+'?ref='+branch,{headers})
 const state=unpack(key,file.content),now=Date.now(),test=env.MODE==='verify'
 const prev=JSON.stringify(state)
 if(env.MODE==='enroll'){
  check(state.verified)
  const link=JSON.parse(env.OBSERVER_LINK)
  check(link.site==='observer-52a721229cfd83')
  const {user,high,since,a,end,seed,thresholds,volCap,band,trigger,fast,fee}=cfg
  const settings={bot:env.BOT,chat:env.CHAT,config:{user,high,since,a,end,seed,thresholds,volCap,band,trigger,fast,fee},initial:{verified:true,day:state.day,open:state.open,high:state.high,report:state.report,since:state.since,flags:state.flags,warned:state.warned}}
  check(settings.bot&&settings.chat)

  check(await control({op:'setup',data:settings}))
  return
 }
 let r,flags=[]
 try{r=await observe(cfg,state,now);flags.push(...r.flags)}catch{flags.push('실계좌 공개 조회 실패 · 상태 미확인')}
 if(env.MODE==='test_report'){
  check(r&&state.verified)
  if(state.test20261214){console.log('One-time report already reserved');return}
  const end=Math.min(cfg.end,Math.max(cfg.a,Math.floor((now-120000)/(4*H))*4*H))
  const data=end>cfg.a?await Promise.all(['BTC','ETH'].map(c=>dataset(c,cfg.a,end))):[]
  const p=group(cfg,end,data)
  const msg=['🧪 테스트 · 8계좌 비교 보고서',format(r),performance(p,cfg),flags.join(' / ')||'실계좌 점검 항목 경고 없음','읽기 전용 · 실제 주문 없음 · 정기 보고 별도'].join('\n')
  check(msg.length<3800)
  state.test20261214=now
  await request(api,{method:'PUT',headers,body:JSON.stringify({branch,sha:file.sha,message:'Reserve one-time delivery check',content:pack(key,state)})})
  await notify(msg)
  console.log('Telegram accepted one test report with eight accounts')
  return
 }
 if(env.MODE==='probe'){check(r);console.log('Public state probe passed');return}
 if(env.MODE==='validate'){
  check(r&&state.verified)
  const finish=Math.floor(now/D)*D
  const sample={...cfg,a:finish-60*D,end:finish}
  const data=await Promise.all(['BTC','ETH'].map(c=>dataset(c,sample.a,finish)))
  const report=group(sample,finish,data)
  check(report.values.length===8&&performance(report,sample).length<3500)
  check(unpack(key,pack(key,{...state,paper:report,closed:report})).paper.values.length===8)
  console.log('Eight simulated accounts checked; observer OK; notification skipped')
  return
 }
 if(test){
  check(r)
  console.log('Read-only probe passed')
  if(!state.verified){
   state.verified=true
   state.report=due(now)
   await notify('✅ Hyperliquid 읽기 전용 연결 확인\n'+format(r)+'\nV·AJ·AN·AO 각 2배·3배 모의거래 · 매일 밴쿠버 18시 전후\n위험 발생 시 별도 경고 · 실제 주문 없음')
  }
 }else{
  if(!state.verified)return
  const day=due(now)
  const clamp=x=>Math.max(cfg.a,Math.min(cfg.end,x))
  const end=clamp(Math.floor((now-120000)/(4*H))*4*H)
  const target=clamp(Date.parse(day+'T00:00:00Z')+D)
  const fresh=(p,t)=>p?.version===2&&p.end===t&&p.values?.length===8
  if(!fresh(state.paper,end)||(state.report!==day&&!fresh(state.closed,target))){
   try{
    const data=end>cfg.a?await Promise.all(['BTC','ETH'].map(c=>dataset(c,cfg.a,end))):[]
    const current=group(cfg,end,data)
    if(state.report!==day&&!fresh(state.closed,target)&&target<=end)
     state.closed=target===end?current:group(cfg,target,data)
    state.paper=current
    console.log('Eight paper accounts updated')
   }catch{flags.push('모의자료 갱신 실패')}
  }
  const p=fresh(state.closed,target)?state.closed:null
  if(fresh(state.paper,end))for(const v of state.paper.values){
   if(v.alarm)flags.push(v.id+' 모의 증거금 위험')
   else{
    if(v.dd<=-.10)flags.push(v.id+' 모의 최대낙폭 10% 도달')
    if(v.margin!=null&&v.margin<=.20)flags.push(v.id+' 모의 청산여유 20% 이하')
   }
  }
  const signature=[...new Set(flags)].sort().join(' / ')
  const sendDaily=state.report!==day && (p||now>=target+2*H)
  const alert=signature&&(signature!==state.flags||now-state.warned>=6*H)
  if(sendDaily||alert){
   const lines=[sendDaily?'📊 '+day+' 밴쿠버 일일 보고':'⚠️ Hyperliquid 위험 경고',format(r)]
   if(sendDaily)lines.push(performance(p,cfg))
   lines.push(signature||'점검 항목 경고 없음','읽기 전용 · 자동 주문 없음')
   const id=sendDaily?'daily-'+day:'alert-'+crypto.createHash('sha256').update(signature).digest('hex').slice(0,24)+'-'+Math.floor(now/(6*H))
   const claimed=await control({op:'claim',id}).catch(()=>null)
   if(claimed!==false){
    try{await notify(lines.join('\n'))}catch(e){if(claimed)await control({op:'release',id}).catch(()=>{});throw e}
   }
   if(signature)state.warned=now
   if(sendDaily)state.report=day
  }
  if(r&&r.flags.some(x=>x.startsWith('입출금')))state.since=now
  state.flags=signature
 }
 if(JSON.stringify(state)!==prev){
  await request(api,{method:'PUT',headers,body:JSON.stringify({branch,sha:file.sha,message:'Update encrypted monitor checkpoint',content:pack(key,state)})})
 }
 if(!r)throw Error()
 console.log('Monitor completed')
}
module.exports={replay,observe,pack,unpack,due,run,group,performance}
if(require.main===module)run().catch(()=>{console.error('Monitor failed safely');process.exitCode=1})
