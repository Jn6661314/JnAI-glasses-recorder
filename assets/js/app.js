/* ============ JnAI · 应用主逻辑 ============ */
const app = document.getElementById('app');
let state = {
  page:'onboard', onboardIdx:0, tab:'home',
  device:{ name:'YJ012', connected:false, address:'', type:'glasses' },
  notes:[], noteQuery:'', playNoteTs:null, noteTextExpanded:false, playDuration:0, pendingSeekMs:null, suppressUiUntil:0, pausedTs:null, speakerNames:['S01','S02','S03','S04'], speakerSens:'标准', recording:false, recStart:0, recTimer:null, playingTs:null, promptText:'',
  langFrom:'zh', langTo:'en',   // 本地引擎识别中文→译英文，开箱可用
  f2fRole:'我', f2fHistory:[],  // 发言人角色 + 持久化翻译历史
  allSrc:'', liveSegments:[], currentSeg:null, lastSpeaker:-1,
  travelMeters:0, lastAnnouncedKm:0, nextAnnounceM:0, reviewPoints:null, announced:{}, summaryTarget:null, summaryText:'',
  noteLiveSrc:'', noteSegments:[], noteCurrentSeg:null, noteLastSpeaker:-1,
};

const IMG = 'images/';
// 原包图标均为纯白色（深色背景用），这里统一使用染色后的深色版
function icon(n){ return IMG+'icons_dark/'+n+'.png'; }
function esc(s){ return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
// 修复部分 WebView 对 JSBridge 中文返回值做 \\uXXXX 转义的问题
function unesc(s){ return String(s==null?'':s).replace(/\\u([0-9a-fA-F]{4})/g,(_,h)=>String.fromCharCode(parseInt(h,16))); }
/** ASR 中文不加标点，这里按语气词/连接词补简单标点，避免整段连在一起 */
function normalizeAsrText(s){
  if(RECSET && RECSET.autoPunct===false) return String(s==null?'':s).trim();
  let t=String(s==null?'':s).replace(/\s+/g,' ').trim();
  t=t.replace(/([a-z0-9])([A-Z])/g,'$1 $2');
  t=t.replace(/([,.;:!?])([A-Za-z])/g,'$1 $2');
  t=t.replace(/([\u4e00-\u9fa5])([A-Za-z0-9])/g,'$1 $2');
  t=t.replace(/([A-Za-z0-9])([\u4e00-\u9fa5])/g,'$1 $2');
  return t.replace(/\s{2,}/g,' ');
}
function punctuate(s){
  if(RECSET && RECSET.autoPunct===false) return String(s==null?'':s).trim();
  let t=normalizeAsrText(s);
  if(!t || /[。！？!?]$/.test(t)) return t;
  const cues=['但是','不过','然后','所以','因为','就是说','另外','同时','接着','最后','其实','而且','因此','如果','虽然','第一','第二','第三','你知道'];
  cues.forEach(c=>{ t=t.split(c).join('，'+c); });
  t=t.replace(/([吗呢吧呀])(?=[\u4e00-\u9fa5])/g,'$1？');
  t=t.replace(/，{2,}/g,'，').replace(/？，/g,'？');
  if(t.length>22 && !/[，。！？；]$/.test(t)){
    let cut=t.lastIndexOf('，',22); if(cut<8) cut=22;
    t=t.slice(0,cut)+'，'+t.slice(cut);
  }
  t=t.replace(/[，,]+$/,'。');
  if(!/[。！？!?]$/.test(t)) t+='。';
  return t;
}

function nav(page, opts){
  state.page = page;
  if(opts && opts.tab) state.tab = opts.tab;
  render();
  const el = document.querySelector('.page:not(.hidden)');
  if(el) el.scrollTop = 0;
}

function toast(msg){
  let t = document.getElementById('toast');
  if(!t){ t=document.createElement('div'); t.id='toast'; t.className='toast'; document.body.appendChild(t); }
  t.textContent = msg; t.classList.add('show');
  clearTimeout(t._t); t._t=setTimeout(()=>t.classList.remove('show'),1800);
}

/** 非阻塞顶部通知条：不拦截操作，点击“查看”进入消息中心 */
function aiNotifyBar(msg){
  let n=document.getElementById('ai-notify-bar');
  if(n) n.remove();
  n=document.createElement('div'); n.id='ai-notify-bar'; n.className='ai-notify-bar';
  n.innerHTML='<span>'+esc(msg)+'</span><button onclick="closeAiNotifyBar();showMsgCenter()">查看</button><button onclick="closeAiNotifyBar()">×</button>';
  document.body.appendChild(n);
  clearTimeout(aiNotifyBar._t);
  aiNotifyBar._t=setTimeout(closeAiNotifyBar,8000);
}
function closeAiNotifyBar(){
  const n=document.getElementById('ai-notify-bar'); if(n) n.remove();
}

// 这些 Java 方法无参数，调用时不能传参（否则 WebView 抛异常返回 null）
const NO_ARG = ['startBtScan','stopBtScan','getBtDevices','getNotes','getTracks','asrStatus','initAsr','recognizeTest','stopRecordTranslate','stopRecord','startRecord','startLiveAsr','stopLiveAsr','getTranslations','getTransLines','clearTranslations','diarizeStatus','diarizeLastRecording','diarizeLastRecordingAsync','resetDiarizer','stopPlayback','playbackStatus','playbackPosition','playbackDuration','getLivePoints','getLastTrackPoints','startIntercom','stopIntercom','intercomStatus','initLlm','llmStatus','retryLlm','llmLogs','refreshLocation','currentLocation','openLocationSettings','stopRecordFast','startLiveAsrChunk','stopLiveAsrChunk','noteDebug','recDiag','switchToMediaRecorder','startTracking','stopTracking','aiQueueStatus','restoreAiQueue','btConnStatus','micStatus','getAiCache','recStatus','resumePlayback','pausePlayback','stopMicMonitor','appExit','getCloudConfig','clearAll','listRecordings','testStorage','cloudStreamStatus','cloudSttHealth','startMicMonitor'];
/**
 * 调用原生方法：支持任意参数，最后一个函数参数当作回调。
 * 数字/布尔保持原类型（int 参数才能正确接收），其余转字符串。
 */
function call(name){
  const args=Array.prototype.slice.call(arguments,1);
  let cb=null;
  if(args.length && typeof args[args.length-1]==='function') cb=args.pop();
  const norm=args.map(a=> (typeof a==='number'||typeof a==='boolean') ? a : (a==null?'':String(a)));
  if(window.Native && typeof Native[name]==='function'){
    try{
      let r;
      if(NO_ARG.indexOf(name)>=0) r=Native[name]();
      else if(!norm.length) r=Native[name]('');
      else r=Native[name].apply(Native, norm);
      if(typeof r==='string') r = unesc(r);
      if(cb) cb(r);
      return r;
    }catch(e){ console.error('native '+name, e); if(cb) cb(null); return null; }
  }
  if(cb) cb(null);
  return null;
}
function applyAiToNote(ts){
  const t=String(state.summaryText||'').trim();
  if(!t){ toast('当前没有可填入的内容'); return; }
  const ok=applyTextToNote(ts,t);
  toast(ok?'已填入全文':'填入失败：手记写入异常');
}
/** 写回正文并强制刷新界面（列表 + 播放页全文 + toast 提示） */
function applyTextToNote(ts, text){
  let wr='';
  try{ wr=writeNoteText(String(ts), String(text)); }catch(e){ wr='error:'+e; }
  const ok=String(wr||'').indexOf('error')!==0;
  const n=findNote(ts); if(n && ok) n.text=String(text);
  loadNotes();
  if(state.page==='noteplay' || state.page==='notes') render();
  if(state.page==='noteplay'){
    const nn=findNote(ts), box=document.getElementById('np-text');
    if(box && nn) box.innerHTML=transcriptHtml(nn.text||'', Number(nn.dur)||0);
  }
  return ok;
}
function writeNoteText(ts, text, cb){
  try{
    const r=window.Native.setNoteText(String(ts), String(text));
    if(cb) cb(r);
    return r;
  }catch(e){ if(cb) cb('error:'+e); return 'error:'+e; }
}

/* ---------- 权限：按功能申请，回调后自动重试原操作 ---------- */
let pendingPerm = null;
function withPerm(action, fn){
  if(call('hasPerm',action)==='1'){ fn(true); return; }
  pendingPerm = {action:action, fn:fn};
  call('requestPerms',action);
  toast('正在申请所需权限…');
  setTimeout(()=>{
    if(pendingPerm && pendingPerm.action===action){ pendingPerm=null; toast('权限申请未响应，请查看系统弹窗'); }
  }, 20000);
}
function onPermsResult(action, ok){
  const p=pendingPerm;
  if(!p || p.action!==action) return;
  pendingPerm=null;
  if(ok==='1') p.fn(true);
  else { toast('权限未授予，无法使用该功能'); p.fn(false); }
}

function syncDeviceStatus(){
  const raw=call('getPref','device')||'';
  let name=state.device.name||'YJ012', addr=state.device.address||'';
  try{
    if(raw.trim().charAt(0)==='{'){
      const o=JSON.parse(raw);
      name=o.name||o.deviceName||name; addr=o.address||o.addr||addr;
    }else{
      const p=raw.split('|');
      if(p[0]) name=p[0].replace(/^"|"$/g,'');
      if(p[1]) addr=p[1].replace(/^"|"$/g,'').trim();
    }
  }catch(e){}
  state.device.name=name || 'YJ012';
  state.device.address=addr;
  state.device.connected=(call('btConnStatus','')==='1');
}
function refreshConnUI(){
  updateAiBgFab();
  const before=state.device.connected;
  syncDeviceStatus();
  if(before!==state.device.connected){
    const el=document.getElementById('home-conn');
    if(el) el.innerHTML='<span class="dot"></span>'+(state.device.connected?'已连接':'未连接');
    if(state.page==='home'||state.page==='me'||state.page==='device') render();
  }
}

/* ---------- 品牌条 ---------- */
function brandbar(){
  return `<div class="brandbar">
    <img class="logo" src="${IMG}brand/wordmark_small.png" alt="JnAI智能眼镜">
    <span class="divider"></span>
    <span class="fiya"><b>◤</b>Glasses</span>
    <span class="spacer"></span>
    <button class="icon-btn" onclick="showMsgCenter()"><img src="${icon('xiaoxi')}"></button>
    <button class="pill-btn" onclick="nav('service')"><img src="${icon('kefu')}">客服</button>
  </div>`;
}

/* ---------- 引导页 ---------- */
/* ---------- 引导页数据 ---------- */
const ONBOARD=[
  {img:IMG+'onboard/capture.webp', tag:'第一视角记录', title:'戴上看世界', desc:'轻按镜腿即可开始拍摄与录音，双手保持自由。', kicker:'免手持 · 第一视角'},
  {img:IMG+'onboard/meeting_notes.webp', tag:'会议手记', title:'边说边记，全程本地', desc:'录音时实时转写、自动区分发言人，识别在本机完成，不需要联网。', kicker:'本地转写 · 不上传'},
  {img:IMG+'onboard/face_translation.webp', tag:'面对面翻译', title:'开口就能听懂', desc:'面对面交流时自动识别双方语言并即时翻译。', kicker:'双向翻译 · 自动识别语种'},
  {img:IMG+'onboard/remote_translation.webp', tag:'远程翻译', title:'跨国通话不卡壳', desc:'把手机里的语音实时翻译成字幕，会议通话都能用。', kicker:'实时字幕 · 低延迟'},
  {img:IMG+'onboard/intercom.webp', tag:'对讲', title:'两台眼镜就是对讲机', desc:'近距离直接对讲，不用拿手机。', kicker:'免提对讲 · 即时连通'},
  {img:IMG+'onboard/cycling.webp', tag:'运动出行', title:'骑行也能听导航', desc:'路线提示直接进耳朵，眼睛留在路上。', kicker:'语音导航 · 解放双眼', map:true},
  {img:IMG+'onboard/analysis.webp', tag:'智能整理', title:'录完就能用', desc:'本地摘要、待办提取、标题生成，需要更强效果时再选择联网。', kicker:'本地优先 · 联网可选'}
];
function pageOnboard(){
  const d = ONBOARD[state.onboardIdx];
  const route = d.map ? `<div class="onb-map">
      <div class="route"><svg viewBox="0 0 92 78" fill="none">
        <path d="M14 68 L14 42 L40 42 L40 22 L70 22" stroke="#E8603A" stroke-width="8" stroke-linejoin="round" stroke-linecap="round"/>
        <path d="M14 68 L14 42 L40 42 L40 22 L70 22" stroke="#fff" stroke-width="2" stroke-dasharray="3 3" opacity=".85"/>
        <circle cx="14" cy="70" r="5" fill="#fff"/><circle cx="14" cy="70" r="2.6" fill="#E8603A"/>
        <path d="M66 14 L78 22 L66 30 Z" fill="#fff"/><circle cx="70" cy="22" r="2.4" fill="#E8603A"/>
      </svg></div>
      <div class="nav-info"><div class="turn">↱ <span>前方 200 米右转</span></div>
      <div class="voice"><span class="bars"><i style="height:6px"></i><i style="height:12px"></i><i style="height:8px"></i><i style="height:14px"></i><i style="height:5px"></i><i style="height:10px"></i></span>语音导航</div></div>
    </div>` : '';
  return `<section class="page onb" id="p-onb">
    <div class="onb-hero">
      <img src="${d.img}" alt="">
      <div class="shade"></div>
      <div class="brand"><div class="word">JnAI</div><div class="tag">${d.tag}</div></div>
      ${route}
    </div>
    <div class="onb-info">
      <span class="idx">${String(state.onboardIdx+1).padStart(2,'0')} / 07</span>
      <h1>${d.title}</h1>
      <p>${d.desc}</p>
      <div class="kicker">${d.kicker}</div>
      <div class="dots">${ONBOARD.map((_,i)=>`<i class="${i===state.onboardIdx?'on':''}"></i>`).join('')}</div>
      <button class="btn-primary" onclick="onbNext()">${state.onboardIdx===6?'开始体验':'下一个玩法 &nbsp;→'}</button>
    </div>
  </section>`;
}
function onbNext(){
  if(state.onboardIdx < ONBOARD.length-1){ state.onboardIdx++; render(); }
  else { call('savePref','onboard_done'); nav('collage'); }
}

/* ---------- 功能拼贴页 ---------- */
function pageCollage(){
  return `<section class="page collage" id="p-collage">
    ${brandbar()}
    <p class="preline">月光会不会记得今夜</p>
    <div class="grid">${TILES.map(t=>`<div class="tile ${t.cls}"><img src="${t.img}"><div class="cap">${t.cap.replace('\n','<br>')}</div></div>`).join('')}</div>
    <div class="end"><div class="dash"></div><h1>精彩已就绪</h1><p>让每一次出发，都多一种可能。</p>
      <button class="btn-primary" onclick="collageDone()">开始体验</button></div>
  </section>`;
}
function collageDone(){
  call('savePref','entered');
  if(!state.device.connected) nav('connect'); else nav('home');
}

/* ---------- 连接设备页 ---------- */
function pageConnect(){
  return `<section class="page connect" id="p-connect">
    <div class="help"><button onclick="toast('打开设备并靠近手机，开启蓝牙后可查找附近设备。')">?</button></div>
    <h1>连接设备</h1>
    <p class="lead">打开设备并靠近手机。可查找附近设备，或通过系统蓝牙设置完成连接。</p>
    <p class="only">仅显示当前支持的设备</p>
    <div class="devices" id="dev-discovery"><img src="${IMG}onboard/bluetooth_device_discovery.png"></div>
    <div id="dev-list" style="display:none;padding:4px 0 12px"></div>
    <div class="foot">
      <button class="btn-primary" id="scan-btn" onclick="doScan()">查找附近设备</button>
      <button class="link-btn" onclick="checkConn()">检查连接</button>
    </div>
  </section>`;
}
let scanTimer=null;
function doScan(){
  withPerm('scan',(ok)=>{ if(ok) doScanReal(); });
}
function doScanReal(){
  const r = call('startBtScan','');
  if(r==='unsupported'){ toast('此设备不支持蓝牙'); return; }
  if(r==='no-permission'){ toast('请先授予蓝牙与定位权限'); return; }
  toast('正在查找附近的设备…');
  document.getElementById('dev-discovery').style.display='none';
  document.getElementById('dev-list').style.display='block';
  const btn=document.getElementById('scan-btn'); if(btn){btn.textContent='正在扫描…';btn.disabled=true;}
  state.scanDone=false;
  renderDevList();
  clearInterval(scanTimer);
  scanTimer=setInterval(renderDevList, 1000);
  setTimeout(()=>{
    clearInterval(scanTimer);
    state.scanDone=true;
    call('stopBtScan','');
    const b=document.getElementById('scan-btn'); if(b){b.textContent='重新扫描';b.disabled=false;}
    renderDevList();
  }, 12000);
}
function rawCall(name){
  try{ let r=window.Native?Native[name]():null; return typeof r==='string'?unesc(r):r; }
  catch(e){ return null; }
}
function renderDevList(){
  const box=document.getElementById('dev-list'); if(!box) return;
  const raw=rawCall('getBtDevices');
  let list=[]; try{list=JSON.parse(raw||'[]');}catch(e){ box.innerHTML='<div class="dev-empty">解析设备列表失败: '+esc(String(e))+'</div>'; return; }
  // 只显示目标设备 YJ012，过滤掉周围其它蓝牙设备
  list=list.filter(d=>String(d[0]||'').toUpperCase().indexOf('YJ012')>=0);
  if(!list.length && state.device.address)
    list=[[state.device.name||'YJ012','bonded',state.device.address]];
  state.btCount=list.length;
  if(list.length===0){ box.innerHTML=`<div class="dev-empty" id="dev-empty">${state.scanDone?'未发现 YJ012，请打开眼镜并靠近手机后重试':'正在搜索 YJ012…'}</div>`; return; }
  box.innerHTML=list.map(d=>{
    const name=esc(d[0]||'未知设备'), st=d[1]||'', addr=d[2]||'';
    const badge=st.indexOf('bonded')>=0?'<span class="dev-badge">已配对</span>':
                st.indexOf('ble')>=0?'<span class="dev-badge ble">低功耗</span>':'';
    return `<div class="dev-row" onclick="connectDev('${addr}','${name.replace(/'/g,"\\'")}')">
      <div class="dev-ic"><img src="${icon('lianjie')}"></div>
      <div class="dev-txt"><h4>${name} ${badge}</h4><p>${addr}</p></div><span class="arrow">›</span></div>`;
  }).join('');
}
function connectDev(addr,name){
  clearInterval(scanTimer); call('stopBtScan','');
  const r=call('connectBt',addr);
  if(r && r.indexOf('error')===0){ toast('连接失败：'+r); return; }
  state.device.name=name||'YJ012';
  state.device.address=addr||'';
  call('saveDevice',JSON.stringify(state.device));
  syncDeviceStatus();
  toast(state.device.connected?'已连接：'+state.device.name:'已发起配对，请在系统弹窗中确认');
  setTimeout(()=>nav('home'),700);
}
function checkConn(){
  syncDeviceStatus();
  if(state.device.connected){ toast('已连接：'+state.device.name); setTimeout(()=>nav('home'),500); }
  else toast('YJ012 尚未连接，请先查找附近设备');
}

/* ---------- 主页 ---------- */
function pageHome(){
  syncDeviceStatus();
  const dev = state.device;
  loadNotes();
  const latest = state.notes[0];
  return `<section class="page home" id="p-home">
    ${brandbar()}
    <div class="body">
      <div class="card device-card">
        <p class="label">我的设备</p>
        <p class="name">${esc(dev.name)}</p>
        <div class="status" id="home-conn"><span class="dot"></span>${dev.connected?'已连接':'未连接'}</div>
        <img class="shot" src="${IMG}device/glasses.png" alt="">
        <button class="btn-primary" onclick="nav('device')">管理设备</button>
      </div>

      <p class="section-title" style="margin-top:24px">请选择录音用途</p>
      <div class="seg"><button class="on" onclick="seg(this,0)">学习与灵感</button><button onclick="seg(this,1)">商务手记</button></div>

      ${SCENES.slice(0,3).map(s=>sceneCard(s)).join('')}

      <div class="card mine-card">
        <div class="hd"><h3><img src="${icon('wendang')}">我的手记</h3><a href="#" onclick="nav('notes');return false">查看全部 ›</a></div>
        ${latest ? `<div class="row" onclick="nav('notes')"><div><div class="t">${esc(latest.title)}</div><div class="s">最近手记 · ${esc(latest.time)} &nbsp; ◷ ${fmtDur(latest.dur)}</div></div><span class="arrow">›</span></div>` : `<div class="row"><div><div class="t" style="color:var(--muted)">暂无手记</div><div class="s">点击「手记」开始录音</div></div><span class="arrow">›</span></div>`}
      </div>

      <div style="height:14px"></div>
      ${listCard('images/icons_dark/qixing.png','出行记录','规划路线，记录每次出发','map')}
      ${listCard(icon('zudui'),'实时对讲','与朋友或队友随时沟通','intercom')}
      ${listCard(icon('F2F'),'面对面翻译','帮助身边的人跨语言交流','f2f')}
    </div>
    ${tabbar()}
  </section>`;
}
function seg(btn,i){
  btn.parentNode.querySelectorAll('button').forEach(b=>b.classList.remove('on'));
  btn.classList.add('on');
}
function startScene(title){
  state.scene=title;
  nav('notes',{tab:'notes'});
  toast('已选择「'+title+'」，点击麦克风开始录音');
}
function sceneCard(s){
  return `<div class="scene-card" onclick="startScene('${s.title}')">
    <img class="bg" src="${s.img}"><div class="ov"></div>
    <div class="si"><img src="${s.icon}"></div><h3>${s.title}</h3><p>${s.desc}</p>
  </div>`;
}
function listCard(ic,title,sub,page){
  return `<div class="list-card" onclick="nav('${page}')"><div class="ic"><img src="${ic}"></div><div class="txt"><h3>${title}</h3><p>${sub}</p></div><span class="arrow">›</span></div>`;
}
function tabbar(){
  const t = state.tab;
  return `<nav class="tabbar">
    <button class="${t==='home'?'on':''}" onclick="nav('home',{tab:'home'})"><img src="${icon('shouye')}">首页</button>
    <button class="${t==='notes'?'on':''}" onclick="nav('notes',{tab:'notes'})"><img src="${icon('luyin')}">手记</button>
    <button class="${t==='me'?'on':''}" onclick="nav('me',{tab:'me'})"><img src="${icon('wode')}">我的</button>
  </nav>`;
}

/* ---------- 二级页：面对面翻译（实时 + 历史 + 角色 + 时间戳） ---------- */
function loadF2FHistory(){
  const raw = rawCall('getTransLines') || '';
  state.f2fHistory = raw.split('\n').filter(l=>l.trim()).map(l=>{
    const p=l.split('|',4);
    return { ts:Number(p[0]||0), role:p[1]||'我', src:p[2]||'', dst:p[3]||'' };
  }).reverse(); // 最新在前
}
function fmtClock(ts){
  const d=new Date(ts);
  return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0')+':'+String(d.getSeconds()).padStart(2,'0');
}
function pageF2F(){
  loadF2FHistory();
  return `<section class="page f2f" id="p-f2f">
    <div class="subhead"><button class="back" onclick="f2fLeave();nav('home')"><img src="${icon('fanhui')}"></button><h1>面对面翻译</h1><button class="act" onclick="swapLang()">⇄ 交换</button></div>
    <div class="subbody">
      <div class="langbar"><span id="lang-from">${state.langFrom==='en'?'英语':'中文'}</span><span class="sw" onclick="swapLang()">⇄</span><span id="lang-to">${state.langTo==='zh'?'中文':'英语'}</span></div>

      <div class="rolebar">
        <span style="font-size:13px;color:var(--muted)">发言人</span>
        <button class="${state.f2fRole==='我'?'on':''}" onclick="setF2FRole('我')">我</button>
        <button class="${state.f2fRole==='对方'?'on':''}" onclick="setF2FRole('对方')">对方</button>
        <button class="${state.f2fRole===speakerName(2)?'on':''}" onclick="setF2FRole(speakerName(2))">${esc(speakerName(2))}</button>
        <button class="${state.f2fRole===speakerName(3)?'on':''}" onclick="setF2FRole(speakerName(3))">${esc(speakerName(3))}</button>
      </div>

      <div class="panel">
        <div class="who"><span>识别原文</span><span id="f2f-src-label">${state.langFrom==='en'?'English':'中文'}</span></div>
        <div class="big" id="f2f-src" style="min-height:52px;font-size:21px">点击下方麦克风开始说话</div>
      </div>

      <button class="mic-talk" id="talk-btn" onclick="f2fTalk()">
        <img src="${icon('luyin')}"><span id="talk-label">点击开始实时翻译</span>
      </button>

      <div class="panel" style="margin-top:14px">
        <div class="who"><span>译文</span><span id="f2f-dst-label">${state.langTo==='zh'?'中文':'English'}</span></div>
        <div class="big" id="f2f-result" style="min-height:52px;font-size:21px">—</div>
      </div>
      <div class="speak"><button onclick="f2fSpeakResult()"><img src="${icon('laba')}"> 朗读译文</button><button class="primary" onclick="f2fCopy()"><img src="${icon('fuzhi')}"> 复制译文</button></div>

      <div class="hist-head"><span>翻译记录 · ${state.f2fHistory.length} 条</span>
        <span style="display:flex;gap:10px"><button onclick="autoRole()">自动识别发言人</button><button onclick="speakerEditSheet()">发言人名称</button><button onclick="clearF2FHistory()">清空</button></span></div>
      <div id="f2f-history">
        ${state.f2fHistory.length===0 ? '<div class="hist-empty">暂无记录，开始翻译后自动保存</div>' :
          state.f2fHistory.map((h,i)=>`<div class="hist-item">
            <div class="hist-meta"><span class="hist-role ${h.role==='我'?'me':'other'}">${esc(h.role)}</span><span class="hist-time">${fmtClock(h.ts)}</span></div>
            <div class="hist-src">${esc(h.src)}</div>
            <div class="hist-dst">${esc(h.dst)}</div>
          </div>`).join('')}
      </div>

      <details style="margin-top:18px">
        <summary style="color:var(--muted);font-size:13px;cursor:pointer">也可以手动输入文字翻译</summary>
        <textarea id="f2f-input" class="f2f-input" style="margin-top:10px;border:1px solid var(--line);border-radius:10px;padding:10px" placeholder="输入要翻译的内容…"></textarea>
        <button class="btn-primary" style="margin-top:8px" onclick="doTranslate()">翻译文字</button>
      </details>
      <p class="tip">说话时边识别边翻译，结束后自动存入记录<br>记录含发言人角色与时间戳，重开应用不丢失</p>
    </div>
  </section>`;
}
/** 对最近一次录音做说话人分离，自动判断角色（S01→我，S02→对方） */
let autoRoleTimer=null;
function autoRole(){
  if(state.diarizing){ toast('正在分析中，请稍候'); return; }
  state.diarizing=true;
  toast('正在分析发言人…');
  clearTimeout(autoRoleTimer);
  autoRoleTimer=setTimeout(()=>{
    if(!state.diarizing) return;
    state.diarizing=false;
    toast('分析超时，请保持手动选择角色');
  },15000);
  call('diarizeLastRecordingAsync','');
}
function onDiarizeResult(raw){
  clearTimeout(autoRoleTimer); state.diarizing=false;
  let segs=[]; try{segs=JSON.parse(raw||'[]');}catch(e){}
  if(!segs.length){
    toast('未检测到录音或未识别到多人，请保持手动选择角色');
    return;
  }
  const dur={};
  segs.forEach(s=>{ const sp=s[2]; dur[sp]=(dur[sp]||0)+(s[1]-s[0]); });
  const sorted=Object.keys(dur).sort((a,b)=>dur[b]-dur[a]);
  const mainSp=sorted[0];
  const mainIdx=Number(mainSp)||0;
  state.f2fRole = mainIdx===0 ? '我' : mainIdx===1 ? '对方' : speakerName(mainIdx);
  document.querySelectorAll('.rolebar button').forEach(b=>b.classList.toggle('on', b.textContent===state.f2fRole));
  toast('检测到 '+sorted.length+' 位发言人，主导角色已设为「'+state.f2fRole+'」');
}
function setF2FRole(role){
  state.f2fRole=role;
  document.querySelectorAll('.rolebar button').forEach(b=>b.classList.toggle('on', b.textContent===role));
  toast('发言人切换为「'+role+'」');
}
function clearF2FHistory(){
  call('clearTranslations','','');
  state.f2fHistory=[];
  const box=document.getElementById('f2f-history');
  if(box) box.innerHTML='<div class="hist-empty">暂无记录，开始翻译后自动保存</div>';
  const h=document.querySelector('.hist-head span'); if(h) h.textContent='翻译记录 · 0 条';
  toast('记录已清空');
}
function f2fLeave(){ if(state.f2fRecording){ state.f2fRecording=false; call('stopLiveAsr',''); call('stopRecordTranslate',''); } }
let f2fTalkTimer=null;
/** 增量合并：新识别是整段重识别，只在变长时追加，避免历史文字消失 */
function collapseRepeatPhrases(s){
  s=String(s||'');
  for(let n=8;n>=1;n--){
    try{ s=s.replace(new RegExp('(.{'+n+'})\\1{2,}','g'),'$1'); }catch(e){}
  }
  return s.replace(/(.)\1{5,}/g,'$1');
}
function appendAsrChunk(prev, next){
  let a=collapseRepeatPhrases(prev), b=normalizeAsrText(collapseRepeatPhrases(next));
  if(!b) return a;
  if(!a) return b;
  // 分块边界视为一次停顿：上一段没有标点且够长时补逗号
  if(a.length>=12 && !/[，。！？；,.;!?]$/.test(a)) a+='，';
  if(b.length>=6 && a.indexOf(b)>=0) return a;
  const max=Math.min(a.length,b.length);
  for(let k=max;k>=6;k--){
    if(a.slice(-k)===b.slice(0,k)) return collapseRepeatPhrases(a+b.slice(k));
  }
  return collapseRepeatPhrases(a+b);
}
function mergeAsr(oldText, newText){
  const a=collapseRepeatPhrases(oldText||''), b=collapseRepeatPhrases(newText||'');
  if(!b) return a;
  if(!a) return b;
  if(b.indexOf(a)===0) return b;        // 新文本以旧的开头 → 完整替换（更长）
  if(a.indexOf(b)===0) return a;        // 新文本变短 → 保留旧的（防止消失）
  return b;                              // 识别纠错 → 用新的
}
function f2fTalk(){
  if(state.f2fRecording){ f2fTalkStop(); return; }
  withPerm('f2f',(ok)=>{ if(ok) f2fTalkReal(); });
}
function f2fTalkReal(){
  micWarnIfNeeded();
  state.f2fRecording=true;
  state.liveSrc=''; state.liveTranslated=''; state.lastAsrTick='';
  state.allSrc=''; state.liveSegments=[]; state.currentSeg=null; state.lastSpeaker=-1;
  const btn=document.getElementById('talk-btn'), lab=document.getElementById('talk-label');
  if(lab) lab.textContent='正在聆听 · 边说边翻译，点击结束';
  if(btn) btn.classList.add('recording');
  const src=document.getElementById('f2f-src'), res=document.getElementById('f2f-result');
  if(src) src.textContent='正在聆听…';
  if(res) res.textContent='—';
  call('startRecord','');
  setTimeout(()=>{ if(state.f2fRecording) call('startLiveAsr',''); }, 800);
  let s=0; clearInterval(f2fTalkTimer);
  f2fTalkTimer=setInterval(()=>{ s++; if(lab) lab.textContent='实时翻译中 '+s+' 秒…点击结束'; },1000);
  setTimeout(()=>{ if(state.f2fRecording) f2fTalkStop(); }, 60000);
}
function smartPunct(t){
  t=String(t||'');
  return /[\u4e00-\u9fa5]/.test(t) ? punctuate(t) : t;
}
/** 原生每 2 秒回调一次：整段识别文本 + 说话人编号（0=>S01,1=>S02） */
function onLiveAsr(text, tick, speaker){
  if(!state.f2fRecording) return;
  state.liveSrc = mergeAsr(state.liveSrc, normalizeAsrText(text));
  const src=document.getElementById('f2f-src');
  if(src) src.textContent = smartPunct(state.liveSrc);
  // 不再每次都翻译整段：只更新分段，翻译由 updateLiveStream 节流处理
  updateLiveStream(speaker);
}
/** 按说话人切分实时转写流；每段独立翻译并滚动呈现 */
function translateSegment(seg, force){
  if(!seg || !state.f2fRecording) return;
  const text=seg.text.trim();
  if(text.length<4) return;
  const now=Date.now();
  if(!force && now-(seg.lastTranslateAt||0)<5000) return;  // 5 秒节流，避免每次都打网络
  if(seg.dst && seg.translatedText===text) return;          // 文本没变不重复翻译
  seg.lastTranslateAt=now; seg.translatedText=text;
  const target=seg;
  call('translate',text,(dst)=>{
    if(!state.f2fRecording) return;
    target.dst=dst||target.dst||'';
    state.liveTranslated=target.dst;
    const res=document.getElementById('f2f-result');
    if(res) res.textContent=smartPunct(target.dst)||'翻译中…';
    renderLiveStream();
  });
}
function updateLiveStream(speaker){
  const sp = (typeof speaker==='number' && speaker>=0) ? speaker
             : (state.lastSpeaker>=0 ? state.lastSpeaker : 0);
  if(!state.currentSeg || state.currentSeg.speaker!==sp){
    // 说话人切换：上一段立即补一次翻译后封存
    if(state.currentSeg && state.currentSeg.text.trim()){
      translateSegment(state.currentSeg, true);
      state.liveSegments.push(state.currentSeg);
    }
    state.currentSeg={ speaker:sp, base:state.liveSrc, text:'', dst:'', ts:Date.now(), lastTranslateAt:0 };
    state.lastSpeaker=sp;
  }
  const seg=state.currentSeg;
  if(state.liveSrc.length > seg.base.length){
    seg.text += state.liveSrc.slice(seg.base.length);
    seg.base = state.liveSrc;
    translateSegment(seg, false);
  }
  renderLiveStream();
}
function renderLiveStream(){
  const box=document.getElementById('f2f-history'); if(!box) return;
  const segs=state.liveSegments.concat(state.currentSeg?[state.currentSeg]:[]);
  if(!segs.length){ box.innerHTML='<div class="hist-empty">正在聆听…实时转写流将在此滚动显示</div>'; return; }
  box.innerHTML=segs.map(s=>`<div class="hist-item live">
    <div class="hist-meta"><span class="hist-role ${s.speaker===0?'me':'other'}" style="cursor:pointer" onclick="renameSpeaker(${s.speaker})" title="点击重命名">${esc(speakerName(s.speaker))}</span><span class="hist-time">${fmtClock(s.ts)} · 实时</span></div>
    <div class="hist-src">${esc(smartPunct(s.text))}</div><div class="hist-dst">${esc(smartPunct(s.dst||'翻译中…'))}</div></div>`).join('');
  box.scrollTop=box.scrollHeight;
}
/** 结束录音时把实时流按发言人分段持久化 */
function flushLiveSegments(finalSrc){
  if(state.currentSeg){
    if(state.currentSeg.text.trim()) state.liveSegments.push(state.currentSeg);
    state.currentSeg=null;
  }
  if(!state.liveSegments.length && finalSrc){
    state.liveSegments.push({speaker:state.lastSpeaker>=0?state.lastSpeaker:0, text:smartPunct(finalSrc), dst:smartPunct(state.liveTranslated||''), ts:Date.now()});
  }
  return state.liveSegments.slice();
}
function f2fTalkStop(){
  if(!state.f2fRecording) return;
  state.f2fRecording=false; clearInterval(f2fTalkTimer);
  call('stopLiveAsr','');
  const lab=document.getElementById('talk-label'), btn=document.getElementById('talk-btn');
  if(lab) lab.textContent='正在生成最终译文…';
  if(btn) btn.classList.remove('recording');
  call('stopRecordTranslate','',(src)=>{
    const rawFinal = (src && src.indexOf('（')!==0) ? mergeAsr(state.liveSrc, src) : state.liveSrc;
    const finalSrc = smartPunct(rawFinal);
    const s=document.getElementById('f2f-src'); if(s) s.textContent=finalSrc||'（未识别到语音）';
    if(!finalSrc){
      const res=document.getElementById('f2f-result'); if(res) res.textContent='—';
      if(lab) lab.textContent='点击开始实时翻译';
      toast('未识别到语音，请重试'); return;
    }
    call('translate',finalSrc,(dst)=>{
      const res=document.getElementById('f2f-result');
      if(res) res.textContent=dst||'翻译失败';
      if(lab) lab.textContent='点击开始实时翻译';
      const segs=flushLiveSegments(finalSrc);
      const finish=()=>{
        loadF2FHistory();
        renderF2FHistory();
        speak(dst, state.langTo==='zh'?'zh-CN':'en-US');
        toast('已保存 '+segs.length+' 段对话（含发言人标记）');
      };
      // 记录必须与界面上显示的原文/译文一致：
      // 单段直接保存整段最终原文+最终译文；多段则逐段重新翻译后再配对保存，
      // 避免把实时逐段译文（质量差、且只是半句）写进记录。
      if(segs.length<=1){
        const seg=segs[0]||{speaker:state.lastSpeaker>=0?state.lastSpeaker:0};
        const role=segs.length?speakerName(seg.speaker):(state.f2fRole||speakerName(0));
        call('saveTrans', role+'|'+finalSrc+'|'+smartPunct(dst||''), finish);
        return;
      }
      let i=0;
      const saveNext=()=>{
        if(i<segs.length){
          const seg=segs[i++];
          const role=speakerName(seg.speaker);
          const srcText=smartPunct(seg.text);
          call('translate', srcText, (segDst)=>{
            call('saveTrans', role+'|'+srcText+'|'+smartPunct(segDst||''), saveNext);
          });
          return;
        }
        finish();
      };
      saveNext();
    });
  });
}
function renderF2FHistory(){
  const box=document.getElementById('f2f-history');
  if(box){
    box.innerHTML = state.f2fHistory.length===0 ? '<div class="hist-empty">暂无记录，开始翻译后自动保存</div>' :
      state.f2fHistory.map(h=>{
        const r=h.role==='S01'?speakerName(0):h.role==='S02'?speakerName(1):h.role==='S03'?speakerName(2):h.role==='S04'?speakerName(3):h.role;
        return `<div class="hist-item"><div class="hist-meta"><span class="hist-role ${h.role==='我'||h.role==='S01'?'me':'other'}">${esc(r)}</span><span class="hist-time">${fmtClock(h.ts)}</span></div><div class="hist-src">${esc(h.src)}</div><div class="hist-dst">${esc(h.dst)}</div></div>`;
      }).join('');
  }
  const hh=document.querySelector('.hist-head span');
  if(hh) hh.textContent='翻译记录 · '+state.f2fHistory.length+' 条';
}
function f2fCopy(){
  const res=document.getElementById('f2f-result');
  const t=res&&res.textContent!=='—'?res.textContent:'';
  if(t) { call('copyText',t); toast('译文已复制'); } else toast('暂无译文');
}
function swapLang(){
  const f=state.langFrom; state.langFrom=state.langTo; state.langTo=f;
  const a=document.getElementById('lang-from'), b=document.getElementById('lang-to');
  if(a)a.textContent=state.langFrom==='en'?'英语':'中文';
  if(b)b.textContent=state.langTo==='zh'?'中文':'英语';
  const sl=document.getElementById('f2f-src-label'), dl=document.getElementById('f2f-dst-label');
  if(sl)sl.textContent=state.langFrom==='en'?'English':'中文';
  if(dl)dl.textContent=state.langTo==='zh'?'中文':'English';
}
function doTranslate(){
  const input=document.getElementById('f2f-input');
  const text=input?input.value.trim():'';
  if(!text){ toast('请先输入要翻译的内容'); return; }
  const res=document.getElementById('f2f-result');
  if(res)res.textContent='翻译中…';
  setTimeout(()=>{
    const r=call('translate',text);
    if(res)res.textContent=r||'翻译失败';
    call('saveTrans', state.f2fRole+'|'+text+'|'+r, ()=>{ loadF2FHistory(); render(); });
  },50);
}
function f2fSpeakInput(){
  const input=document.getElementById('f2f-input');
  if(input&&input.value.trim()) speak(input.value.trim(),state.langFrom==='en'?'en-US':'zh-CN');
  else toast('请先输入内容');
}
function f2fSpeakResult(){
  const res=document.getElementById('f2f-result');
  const t=res&&res.textContent!=='—'?res.textContent:'';
  if(t) speak(t,state.langTo==='zh'?'zh-CN':'en-US'); else toast('请先翻译');
}
function speak(text,lang){ call('speak',text+'|'+lang); }

/* ---------- 手记实时转写流（含发言人） ---------- */
function updateNoteLiveStream(text, speaker){
  const sp=(typeof speaker==='number'&&speaker>=0)?speaker:(state.noteLastSpeaker>=0?state.noteLastSpeaker:0);
  state.noteLiveSrc=mergeAsr(state.noteLiveSrc,text);
  if(!state.noteCurrentSeg || state.noteCurrentSeg.speaker!==sp){
    if(state.noteCurrentSeg && state.noteCurrentSeg.text.trim()) state.noteSegments.push(state.noteCurrentSeg);
    state.noteCurrentSeg={speaker:sp, base:state.noteLiveSrc, text:'', ts:Date.now()};
    state.noteLastSpeaker=sp;
  }
  const seg=state.noteCurrentSeg;
  if(state.noteLiveSrc.length>seg.base.length){
    seg.text+=state.noteLiveSrc.slice(seg.base.length);
    seg.base=state.noteLiveSrc;
  }
  renderNoteLive();
}
/** 手记增量识别回调：只追加新文字，不再整段重识别 */
function onLiveAsrChunk(text, speaker){
  if(!state.recording || state.f2fRecording || !text) return;
  const sp=(typeof speaker==='number'&&speaker>=0)?speaker:(state.noteLastSpeaker>=0?state.noteLastSpeaker:0);
  if(!state.noteCurrentSeg || state.noteCurrentSeg.speaker!==sp){
    if(state.noteCurrentSeg && state.noteCurrentSeg.text.trim()) state.noteSegments.push(state.noteCurrentSeg);
    state.noteCurrentSeg={speaker:sp, text:'', ts:Date.now()};
    state.noteLastSpeaker=sp;
  }
  state.noteCurrentSeg.text = appendAsrChunk(state.noteCurrentSeg.text, text);
  renderNoteLive();
}
function renderNoteLive(){
  const box=document.getElementById('note-live'); if(!box) return;
  const segs=state.noteSegments.concat(state.noteCurrentSeg?[state.noteCurrentSeg]:[]);
  if(!segs.length){ box.innerHTML='<div class="note-live-empty">正在聆听，实时转写将显示在这里…</div>'; box.scrollTop=box.scrollHeight; return; }
  box.innerHTML='<div class="note-live-head">实时转写 · 发言人</div>'+segs.map(s=>`<div class="note-live-seg">
    <span class="hist-role ${s.speaker===0?'me':'other'}" style="cursor:pointer" onclick="renameSpeaker(${s.speaker})" title="点击重命名">${esc(speakerName(s.speaker))}</span><span class="note-live-txt">${esc(punctuate(s.text))}</span></div>`).join('');
  box.scrollTop=box.scrollHeight;
}
function noteLiveText(){
  const segs=state.noteSegments.concat(state.noteCurrentSeg?[state.noteCurrentSeg]:[]);
  return segs.filter(s=>s.text.trim()).map(s=>'['+speakerName(s.speaker)+'] '+punctuate(collapseRepeatPhrases(s.text))).join(' / ');
}
function loadSpeakerNames(){
  state.speakerSens=call('getPref','speaker_sens')||'标准';
  try{
    const a=JSON.parse(call('getPref','speaker_names')||'[]');
    if(Array.isArray(a)&&a.length>=2){
      state.speakerNames=[0,1,2,3].map(i=>String(a[i]||('S0'+(i+1))).slice(0,12));
    }
  }catch(e){}
}
function speakerName(i){ return state.speakerNames[i] || ('S0'+(i+1)); }
function saveSpeakerNames(){ call('setPref','speaker_names='+JSON.stringify(state.speakerNames)); }
function renameSpeaker(i){
  showSheet('重命名发言人', `<p style="font-size:12px;color:var(--muted);margin:0 0 10px">给 ${esc(speakerName(i))} 设置一个自定义名字</p>
    <input class="set-input" id="sp-name" maxlength="12" value="${esc(speakerName(i))}">
    <button class="btn-primary" style="margin-top:10px" onclick="applySpeakerName(${i})">保存</button>`);
}
function applySpeakerName(i){
  const el=document.getElementById('sp-name');
  const v=String((el&&el.value)||'').trim().slice(0,12);
  if(!v){ toast('请输入名字'); return; }
  state.speakerNames[i]=v; saveSpeakerNames(); closeSheet();
  if(state.page==='notes'||state.page==='f2f') render();
  toast('发言人已重命名为 '+v);
}
function cycleSpeakerSens(){
  const vals=['低','标准','高'];
  state.speakerSens=vals[(vals.indexOf(state.speakerSens)+1)%vals.length];
  call('setPref','speaker_sens='+state.speakerSens);
  call('resetDiarizer','');
  speakerEditSheet(); toast('发言人区分灵敏度：'+state.speakerSens+'（下次录音生效）');
}
function toggleVoiceAutoInSettings(){
  voiceAuto=!voiceAuto;
  call('setPref','voice_auto='+(voiceAuto?'on':'off'));
  recSetSheet();
}
function toggleVoiceAuto(){
  voiceAuto=!voiceAuto;
  call('setPref','voice_auto='+(voiceAuto?'on':'off'));
  speakerEditSheet(); toast('长期音色自动识别已'+(voiceAuto?'开启':'关闭'));
}
function enrollVoiceUi(i){
  showSheet('录入音色 · '+speakerName(i), `<p style="font-size:12px;color:var(--muted);line-height:1.7">先用「${esc(speakerName(i))}」单独说 5–10 秒并保存为一条 WAV 手记，再用最近录音录入音色。录入后会长期保存在本机，后续自动匹配姓名。</p>
    <button class="btn-primary" style="margin-top:10px" onclick="enrollVoice(${i})">用最近录音录入</button>
    <button class="btn-ghost" style="margin-top:8px" onclick="clearVoice(${i})">清除已存音色</button>`);
}
function enrollVoice(i){
  call('enrollVoiceprint',String(i),(r)=>{
    toast(r&&String(r).indexOf('ok:')===0?'音色已保存，后续会自动识别':'录入失败：'+String(r||'未知错误').replace(/^error:/,'').slice(0,80));
    closeSheet();
  });
}
function clearVoice(i){
  call('clearVoiceprint',String(i),(r)=>{ toast(r&&String(r).indexOf('ok:')===0?'已清除该音色':'清除失败：'+r); closeSheet(); });
}
function speakerEditSheet(ts){
  showSheet('编辑发言人', `<p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0 0 10px">最多支持 4 位发言人，名称与音色会长期保存在本机。</p>
    <div class="opt" onclick="cycleSpeakerSens()"><img src="${icon('luyin')}"><span>区分灵敏度<small style="display:block;color:var(--muted);font-size:11px;margin-top:4px">当前 ${esc(state.speakerSens)} · 高=更容易分成不同人</small></span><span class="set-val">切换 ›</span></div>
    <div class="opt" onclick="toggleVoiceAuto()"><img src="${icon('luyin')}"><span>长期音色自动识别<small style="display:block;color:var(--muted);font-size:11px;margin-top:4px">${voiceAuto?'已开启 · 匹配到音色会自动用对应姓名':'已关闭'}</small></span><span class="set-val">切换 ›</span></div>
    ${[0,1,2,3].map(i=>`<div class="opt" onclick="renameSpeaker(${i})"><img src="${icon('luyin')}"><span>修改 ${esc(speakerName(i))}</span></div><div class="opt" onclick="enrollVoiceUi(${i})"><img src="${icon('luyin')}"><span>录入 / 清除 ${esc(speakerName(i))} 音色</span><span class="set-val">设置 ›</span></div>`).join('')}`);
}
/** 标题前端兜底表：即使原生写回失败，本进程内列表/播放页也立刻显示新标题 */
const titleOverride={};
/** 把标题写回指定手记：偏好按手记 ID 存，避免串到别的手记 */
function applyTitleToNote(ts, title){
  const t=String(title||'').replace(/^```|```$/g,'').replace(/["“”]/g,'').replace(/[\r\n]/g,' ').trim().slice(0,20);
  if(!t) return false;
  // 1) 偏好按手记单独保存（getNotes 会用它覆盖标题，重启后仍然生效）
  try{ window.Native.setPref('auto_title_'+ts+'='+t); }
  catch(e){ call('setPref','auto_title_'+ts+'='+t); }
  // 2) 同时改 notes.json 里的标题本身
  let ok=false;
  try{ ok=String(window.Native.renameNote(String(ts), t)||'').indexOf('error')!==0; }
  catch(e){ ok=false; }
  // 3) 先让前端立即生效，再回读原生结果
  titleOverride[String(ts)]=t;
  applyTitleToState(ts,t);
  loadNotes();
  const fresh=findNote(ts);
  const applied=!!fresh && String(fresh.title)===t;
  refreshTitleUi(ts,t);
  return ok||applied;
}
/** 标题变化后立刻刷新列表、播放页与首页最近手记 */
function refreshTitleUi(ts, title){
  if(state.page==='noteplay' && String(state.playNoteTs)===String(ts)){ render(); return; }
  if(['notes','home'].indexOf(state.page)>=0) render();
  else if(state.page==='noteplay'){ const h=document.getElementById('np-title'); if(h) h.textContent=title; }
}
function recoverAutoTitles(){
  loadNotes();
  let changed=false;
  state.notes.forEach(n=>{
    const t=String(call('getPref','auto_title_'+n.ts)||'').trim();
    if(!t) return;
    if(String(n.title)===t) return;
    titleOverride[String(n.ts)]=t;
    try{ window.Native.renameNote(String(n.ts), t); }catch(e){}
    changed=true;
  });
  if(changed){ loadNotes(); if(['notes','home','noteplay'].indexOf(state.page)>=0) render(); }
}
function applyTitleToState(ts, title){
  state.notes.forEach(n=>{ if(String(n.ts)===String(ts)) n.title=title; });
}
function autoTitleAfterRecord(ts, text){
  if(RECSET && RECSET.autoTitle===false) return;
  // 已有该手记的标题缓存：直接复用，不再发起一次联网任务
  const hit=aiCacheFindAny('title',ts);
  if(hit && hit.value){ applyTitleToNote(ts,hit.value); return; }
  const sys='你是标题助手。只根据录音转写生成一个不超过12字的简体中文标题，不要引号、不要解释。';
  callPollinations(sys, String(text||'').slice(0,4000), (res)=>{
    if(!res) return;
    if(applyTitleToNote(ts, res)) toast('已自动命名：'+String(res).replace(/["“”]/g,'').trim().slice(0,20));
  }, '自动标题', undefined, ts);
}

/* ---------- 二级页：手记/录音 ---------- */
function loadNotes(){
  const raw = rawCall('getNotes');
  try{ state.notes = JSON.parse(raw||'[]').map(n=>{
      const key=String(n.ts);
      const t=titleOverride[key];
      return {
        title: t || n.title, ts:n.ts, dur:n.dur, text:n.text, path:n.path||'',
        time:fmtTime(n.ts)
      };
    }); }catch(e){ state.notes=[]; }
}
function fmtTime(ts){
  const d=new Date(ts);
  return `${d.getMonth()+1}月${d.getDate()}日 ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
}
function noteSearchSheet(){
  showSheet('搜索手记', `<p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0 0 12px">可搜索标题、转写正文、发言人标记（S01/S02）或时间</p>
    <input class="set-input" id="note-q" placeholder="输入关键词" value="${esc(state.noteQuery||'')}">
    <button class="btn-primary" style="margin-top:10px" onclick="applyNoteSearch()">搜索</button>
    <button class="btn-ghost" style="margin-top:8px" onclick="clearNoteSearch()">清除筛选</button>`);
}
function applyNoteSearch(){
  state.noteQuery=(document.getElementById('note-q')||{}).value||'';
  closeSheet(); render();
}
function clearNoteSearch(){ state.noteQuery=''; closeSheet(); render(); }
function openNotePlayer(ts){
  state.playNoteTs=ts; state.noteTextExpanded=false;
  closeSheet(); nav('noteplay');
}
function backFromNotePlay(){
  closeSheet();
  state.playNoteTs=null;
  loadNotes();
  nav('notes',{tab:'notes'});
}
function toggleNoteTextExpand(){
  state.noteTextExpanded=!state.noteTextExpanded;
  const b=document.getElementById('np-text'), btn=document.getElementById('np-expand');
  if(b) b.style.maxHeight=state.noteTextExpanded?'none':'160px';
  if(btn) btn.textContent=state.noteTextExpanded?'收起全文':'展开全文';
}
function pageNotePlay(){
  const n=findNote(state.playNoteTs);
  if(!n) return `<section class="page"><div class="subhead"><button class="back" onclick="backFromNotePlay()"><img src="${icon('fanhui')}"></button><h1>手记不存在</h1></div><div class="subbody"><div class="card">该手记已被删除</div></div></section>`;
  const vals=loadWaveform(n);
  state.playWave=vals;
  const full=String(n.text||'（无转写内容）');
  return `<section class="page" id="p-noteplay">
    <div class="subhead"><button class="back" onclick="backFromNotePlay()"><img src="${icon('fanhui')}"></button><h1 id="np-title" style="font-size:19px;max-width:70%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(n.title)}</h1></div>
    <div class="subbody">
      <div class="card">
        <p style="font-size:12px;color:var(--muted);margin:0 0 12px">${esc(n.time)} · ${fmtDur(n.dur)}</p>
        <div class="wave-box" id="wave-box">${waveBars(vals,0)}</div>
        <input type="range" class="play-seek" id="play-seek" min="0" max="1000" value="0" onchange="seekPlaybackUi(this.value)">
        <div class="play-times"><span id="play-cur">00:00</span><span id="play-total">${esc(fmtDur(Math.max(Number(n.dur)||0,state.playDuration||0)))}</span></div>
        <button class="btn-primary" style="margin-top:12px" onclick="togglePlayback(${n.ts})">播放 / 暂停</button>
        <button class="btn-ghost" style="margin-top:8px" onclick="exportNoteAudio('${esc(n.path||'')}')">导出录音文件</button>
      </div>
      <div class="card" style="margin-top:12px">
        <h3 style="margin:0 0 10px;font-size:15px">转写全文</h3>
        <div id="np-text" class="summary-text" style="max-height:160px;overflow:auto">${transcriptHtml(full,Number(n.dur)||0)}</div>
        <button class="btn-ghost" id="np-expand" style="margin-top:8px" onclick="toggleNoteTextExpand()">展开全文</button>
      </div>
      <div class="note-acts" style="margin-top:12px">
        <button onclick="llmSummary(${n.ts})">◈ 智能工具箱</button>
        <button onclick="speakerEditSheet(${n.ts})">发言人</button>
        <button onclick="retranscribeLocalUi(${n.ts})">本地重转文字</button>
        <button onclick="cloudTranscribeUi(${n.ts},false)">云端识别</button>
        <button onclick="cloudTranscribeUi(${n.ts},true)">云端精修</button>
        <button class="note-del" onclick="delNote('${n.ts}')">删除</button>
      </div>
    </div>
  </section>`;
}
function pageNotes(){
  loadNotes();
  const q=String(state.noteQuery||'').trim().toLowerCase();
  const notes=q ? state.notes.filter(n=>String((n.title||'')+' '+(n.text||'')+' '+(n.time||'')).toLowerCase().indexOf(q)>=0) : state.notes;
  return `<section class="page rec" id="p-notes">
    <div class="subhead"><h1 style="font-size:24px">手记</h1><button class="act" onclick="showRecDiag()" title="录音诊断">⚙</button><button class="act" onclick="noteSearchSheet()" title="搜索手记">⌕</button></div>
    <div class="subbody">
      ${q?`<div class="card" style="padding:10px 12px;font-size:12px;color:var(--muted);display:flex;align-items:center;gap:8px">搜索「${esc(state.noteQuery)}」· ${notes.length} 条结果<button style="margin-left:auto;border:0;background:none;color:#2B7DE9;font-size:12px" onclick="clearNoteSearch()">清除</button></div>`:''}
      <div class="big-mic ${state.recording?'recording':''}" onclick="toggleRec()"><img src="${icon('luyin')}"></div>
      <div class="rec-wave" id="rec-wave">${Array(32).join('<i></i>')}<i></i></div>
      <div class="timer" id="rectimer">00:00</div>
      <div class="hint" id="rechint">点击麦克风开始录音</div>
      <button class="btn-ghost" style="margin-top:8px" onclick="micSheet()">收音设备：${esc(micLabel(micChoice))}</button>
      <button class="btn-ghost" style="margin-top:8px" onclick="toggleCloudStream()">云端实时识别：${cloudStreamEnabled()?'已开启（更准，需联网）':'关闭（省流量）'}</button>
      <div class="note-live" id="note-live">${state.recording?'正在聆听，本地实时转写将显示在这里…':'本地实时转写 · 无需联网 · 录音时显示文字与发言人'}</div>
      <div class="cloud-live" id="cloud-live-text" style="display:${cloudStreamEnabled()?'block':'none'}"></div>
      ${notes.length===0 ? `<div class="card" style="text-align:center;padding:30px 20px;color:var(--muted);font-size:14px">${q?'没有匹配的手记':'还没有手记<br>录一段试试吧'}</div>` : notes.map(n=>`<div class="note-item">
        <div class="t note-open" onclick="openNotePlayer(${n.ts})">${esc(n.title)}</div>
        <div class="m note-open" onclick="openNotePlayer(${n.ts})">${esc(n.time)} · ${fmtDur(n.dur)}</div>
        <div class="body note-open" onclick="openNotePlayer(${n.ts})">${esc(String(n.text||'（无转写内容）').slice(0,90))}${String(n.text||'').length>90?'… 点击查看全文':''}</div>
        <div class="note-acts">
          <button onclick="genPrompt(${n.ts})">✦ 生成提示词</button>
          <button onclick="llmSummary(${n.ts})">◈ 智能工具箱</button>
          <button onclick="speakerEditSheet(${n.ts})">发言人</button>
          <button onclick="retranscribeLocalUi(${n.ts})">本地重转文字</button>
        <button onclick="cloudTranscribeUi(${n.ts},false)">云端识别</button>
          <button onclick="cloudTranscribeUi(${n.ts},true)">云端精修</button>
          <button class="note-del" onclick="delNote('${n.ts}')">删除</button>
        </div></div>`).join('')}
    </div>
    ${tabbar()}
  </section>`;
}
function findNote(ts){ return state.notes.find(n=>String(n.ts)===String(ts)); }
function delNote(ts){
  const n=findNote(ts);
  const name=esc(String((n&&n.title)||'该手记').slice(0,20));
  showSheet('删除手记',
    `<p style="font-size:13px;line-height:1.8;margin:0 0 4px">确定删除「${name}」吗？</p>
     <p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0">录音文件、转写全文和该手记的 AI 缓存都会被一并删除，且无法恢复。</p>
     <button class="btn-primary" style="margin-top:14px;background:#d64545" onclick="delNoteConfirm('${ts}')">确认删除</button>
     <button class="btn-ghost" style="margin-top:8px" onclick="closeSheet()">取消</button>`);
}
/** 取消某个手记关联的所有进行中/排队中的 AI 任务（删手记时调用） */
function cancelTasksForNote(ts){
  const key=String(ts);
  Object.keys(jsTasks).forEach(id=>{
    const t=jsTasks[id]||{};
    const meta=aiPendingMeta[id]||{};
    const k=String(t.key||meta.key||'');
    const belongs = String(meta.noteTs||'')===key
      || id===('cloud'+key) || id===('local'+key)
      || k.indexOf('cloudstt|'+key)===0 || k.indexOf('local|'+key)===0;
    if(!belongs) return;
    // 通知原生取消队列任务（运行中也能通过 aiCanceled 拦截）
    call('deleteAiTask', String(id));
    delete jsTasks[id]; delete aiCallbacks[id];
    if(k) delete aiPending[k];
    delete aiPendingKeyById[id]; delete aiLabelById[id]; delete aiPendingMeta[id];
  });
  delete cloudTaskIds[key];
  saveAiPendingMeta();
  updateAiBgFab();
}
function delNoteConfirm(ts){
  // 先取消该手记正在排队/运行的 AI 任务，避免手记删了任务还在后台跑并写回
  cancelTasksForNote(ts);
  call('deleteNote',String(ts),(left)=>{
    purgeNoteAiCache(ts);
    if(String(state.playNoteTs)===String(ts)) state.playNoteTs=null;
    loadNotes();
    closeSheet();
    if(state.page==='noteplay') nav('notes',{tab:'notes'}); else render();
    toast('已删除手记'+(left!==null?'，剩余 '+left+' 条':''));
  });
}
function fakeWave(text){
  const s=String(text||'x'), out=[];
  for(let i=0;i<72;i++) out.push((0.18+((s.charCodeAt(i%s.length)||65)%70)/100).toFixed(3));
  return out;
}
function loadWaveform(n){
  let vals=[];
  try{ vals=JSON.parse(call('getStoredWaveform',String(n.ts))||'[]'); }catch(e){}
  if(!vals.length) try{ vals=JSON.parse(call('getWaveform',n.path||'',72)||'[]'); }catch(e){}
  if(!vals.length) vals=fakeWave(n.text||n.title);
  return vals;
}
function applySpeakerNames(t){
  return String(t||'').replace(/\[S0(\d)\]/g,(m,d)=>'['+speakerName(Number(d)-1)+']');
}
function waveBars(vals,progress){
  return vals.map((v,i)=>`<i style="height:${Math.round(Number(v)*52+4)}px;background:${i/vals.length<=progress?'#2B7DE9':'#C9C6C0'}"></i>`).join('');
}
function playbackSheet(ts){
  const n=findNote(ts); if(!n || !n.path) return;
  const vals=loadWaveform(n);
  state.playWave=vals;
  showSheet('播放原音', `<div class="wave-box" id="wave-box">${waveBars(vals,0)}</div>
    <input type="range" class="play-seek" id="play-seek" min="0" max="1000" value="0" onchange="seekPlaybackUi(this.value)">
    <div class="play-times"><span id="play-cur">00:00</span><span id="play-total">${esc(fmtDur(Math.max(Number(n.dur)||0,state.playDuration||0)))}</span></div>
    <button class="btn-primary" style="margin-top:10px" onclick="togglePlayback(${ts})">播放 / 暂停</button>
    <button class="btn-ghost" style="margin-top:8px" onclick="exportNoteAudio('${esc(n.path)}')">导出录音文件</button>`);
  playNote(ts);
}
function playNote(ts){
  const n=findNote(ts);
  if(!n || !n.path){
    showSheet('原音诊断', '<div class="summary-text" style="font-size:11px;max-height:420px">'+esc(call('noteDebug','')||'(无信息)')+'</div>');
    return;
  }
  if(document.getElementById('play-seek') && state.page!=='noteplay'){ playbackSheet(ts); return; }
  const status=call('playbackStatus','');
  if(status==='paused' && String(state.pausedTs)===String(ts)){
    call('resumePlayback',''); state.pausedTs=null; state.playingTs=ts; startPlayTimer(); toast('继续播放'); return;
  }
  state.pausedTs=null; state.playingTs=ts;
  try{ window.Native.playRecordingAsync(n.path); }catch(e){ toast('播放启动失败：'+e); }
}
function onPlayReady(res){
  if(!res || String(res).indexOf('error')===0){
    toast('播放失败：'+String(res||'未知错误').replace(/^error:/,'').slice(0,80));
    state.playingTs=null; state.pendingSeekMs=null; return;
  }
  state.pausedTs=null;
  const m=String(res).match(/(\d+)$/);
  if(m) state.playDuration=Number(m[1]);
  const te=document.getElementById('play-total'); if(te && state.playDuration) te.textContent=fmtDur(state.playDuration);
  startPlayTimer();
  if(state.pendingSeekMs!==null) applySeek(state.pendingSeekMs);
}
function togglePlayback(ts){
  if(String(state.playingTs)===String(ts)){
    call('pausePlayback',''); state.pausedTs=ts; state.playingTs=null; stopPlayTimer(); toast('已暂停，再点继续播放'); return;
  }
  if(String(state.pausedTs)===String(ts)){
    call('resumePlayback',''); state.pausedTs=null; state.playingTs=ts; startPlayTimer(); toast('继续播放'); return;
  }
  state.pausedTs=null; playNote(ts);
}
function startPlayTimer(){ stopPlayTimer(); state.waveIdx=-1; state.playTimer=setInterval(updatePlaybackUi,500); }
function stopPlayTimer(){ if(state.playTimer){ clearInterval(state.playTimer); state.playTimer=null; } }
function updatePlaybackUi(){
  if(Date.now()<state.suppressUiUntil) return;
  const pos=Number(call('playbackPosition',''))||0, dur=Number(call('playbackDuration',''))||0;
  const seek=document.getElementById('play-seek'), cur=document.getElementById('play-cur');
  if(cur) cur.textContent=fmtDur(pos);
  const totalEl=document.getElementById('play-total');
  if(totalEl && dur>0) totalEl.textContent=fmtDur(dur);
  if(seek && dur>0) seek.value=Math.round(pos/dur*1000);
  const box=document.getElementById('wave-box');
  if(box && dur>0){
    const idx=Math.floor(pos/dur*box.children.length);
    if(idx!==state.waveIdx){
      state.waveIdx=idx;
      for(let i=0;i<box.children.length;i++) box.children[i].style.background=i<=idx?'#2B7DE9':'#C9C6C0';
    }
  }
  if(call('playbackStatus','')!=='playing'){ stopPlayTimer(); state.playingTs=null; }
}
function applySeek(ms){
  state.suppressUiUntil=Date.now()+3000;
  state.pendingSeekMs=ms;
  try{ window.Native.seekPlaybackAsync(ms); }
  catch(e){ toast('跳转失败：'+e); state.suppressUiUntil=0; state.pendingSeekMs=null; }
}
function onSeekDone(pos){
  state.suppressUiUntil=0;
  if(Number(pos)<0){
    const ms=state.pendingSeekMs;
    state.pendingSeekMs=null;
    if(ms!==null) playNote(state.playNoteTs||state.playingTs);
    return;
  }
  state.pendingSeekMs=null;
  const seek=document.getElementById('play-seek'), cur=document.getElementById('play-cur');
  const dur=state.playDuration||Number(call('playbackDuration',''))||0;
  if(cur) cur.textContent=fmtDur(pos);
  if(seek && dur>0) seek.value=Math.round(Number(pos)/dur*1000);
  updatePlaybackUi();
}
function seekPlaybackUi(v){
  const dur=Number(call('playbackDuration',''))||state.playDuration||0; if(!dur) return;
  const ms=Math.round(Number(v)/1000*dur);
  state.pendingSeekMs=ms;
  if(call('playbackStatus','')==='playing') applySeek(ms);
  else playNote(state.playNoteTs||state.playingTs);
}
function noteTextChunks(text){
  const s=String(text||'');
  const out=[]; let cur='';
  for(let i=0;i<s.length;i++){
    cur+=s[i];
    if(/[。！？!?；;]/.test(s[i]) || cur.length>=60){ out.push(cur); cur=''; }
  }
  if(cur) out.push(cur);
  return out;
}
/**
 * 转写全文渲染：识别 [S01]/[S02] 发言人标记，渲染成角色徽标并分段。
 * 说话人名称跟随用户自定义（speakerName），点击正文仍可跳转到对应时间。
 */
function transcriptHtml(text, durMs){
  const s=String(text||'');
  if(!s.trim()) return esc('（无转写内容）');
  const total=s.length||1;
  const mk=(chunk, base)=>`<span class="ts-chunk" onclick="seekTextChunk(${base+chunk.length},${total},${durMs})" title="约 ${esc(fmtDur(Math.round(durMs*(base+chunk.length)/total)))}">${esc(chunk)}</span>`;

  // 按 [Sxx] 标记切段：保留标记本身的位置用于时间估算
  const re=/\[S(\d{2})\]\s*/g;
  const parts=[]; let last=0, m;
  while((m=re.exec(s))!==null){
    if(m.index>last) parts.push({sp:-1, text:s.slice(last,m.index), off:last});
    parts.push({sp:parseInt(m[1],10)-1, text:'', off:m.index});
    last=m.index+m[0].length;
  }
  if(last<s.length) parts.push({sp:-1, text:s.slice(last), off:last});
  const hasSpeaker=parts.some(p=>p.sp>=0);
  if(!hasSpeaker){
    // 无标记时维持原有按句分段
    const sents=noteSentences(s);
    if(!sents.length) return noteTextChunks(s).map(c=>mk(c,0)).join('');
    const paras=[]; let cur='', off=0;
    sents.forEach((x,i)=>{
      cur+=x;
      if((i+1)%3===0 || /[！？!?]/.test(x)){ paras.push({text:cur,off:off}); off+=cur.length; cur=''; }
    });
    if(cur) paras.push({text:cur,off:off});
    return paras.map(p=>`<p class="ts-para">${noteTextChunks(p.text).map(c=>mk(c,p.off)).join('')}</p>`).join('');
  }
  // 合并：每个标记开启新段，标记之后的文字归入该段
  const segs=[]; let curSeg=null;
  parts.forEach(p=>{
    if(p.sp>=0){
      if(curSeg) segs.push(curSeg);
      curSeg={sp:p.sp, text:'', off:p.off+4};
    }else if(!curSeg){
      curSeg={sp:0, text:'', off:p.off};
    }
    if(curSeg) curSeg.text+=p.text;
  });
  if(curSeg) segs.push(curSeg);
  return segs.filter(x=>x.text.trim()).map(x=>{
    const name=esc(speakerName(x.sp));
    const cls=x.sp===0?'me':'other';
    const chunks=noteTextChunks(x.text.trim());
    return `<p class="ts-para ts-speaker"><span class="hist-role ${cls}">${name}</span><span class="ts-body">${chunks.map(c=>mk(c,x.off)).join('')}</span></p>`;
  }).join('');
}
function seekTextChunk(i, total, durMs){
  const ms=Math.round(Number(durMs)*i/Math.max(1,Number(total)));
  state.pendingSeekMs=ms;
  toast('跳转到约 '+fmtDur(ms));
  if(call('playbackStatus','')==='playing') applySeek(ms);
  else playNote(state.playNoteTs||state.playingTs);
}
function exportNoteAudio(path){
  call('exportNoteAudio',path,(r)=>toast(r&&String(r).indexOf('ok:')===0?'已导出到下载目录':'导出失败：'+(r||'未知错误')));
}
function showRecDiag(){
  showSheet('录音诊断', `<div class="summary-text" style="font-size:11px;max-height:420px">${esc(call('recDiag','')||'(无信息)')}</div>
    <button class="btn-primary" style="margin-top:10px" onclick="copyRecDiag()">复制诊断</button>
    <p style="font-size:11px;color:var(--muted);line-height:1.6">把这里的内容发我，可定位保存/播放失败原因。</p>`);
}
function copyRecDiag(){
  call('copyText',(call('recDiag')||'')+'\n--- notes ---\n'+(call('noteDebug')||'')); toast('诊断已复制');
}
function onPlayEnd(){ state.playingTs=null; stopPlayTimer(); if(document.getElementById('play-seek')) updatePlaybackUi(); }
function genPrompt(ts){
  const n=findNote(ts); if(!n) return;
  state.promptText = '你是一位资深信息设计师，请把下面这段录音转写整理成一份美观、可直接打开的单页 HTML 总结网页。\n\n'
    + '硬性要求：\n'
    + '1. 只输出完整的 HTML 文档（含 <style> 内联 CSS），不要 Markdown 代码块，不要任何解释文字。\n'
    + '2. 设计风格：现代、克制、卡片式布局，柔和背景与强调色，留白充足；适配手机屏幕，正文字号不小于 14px。\n'
    + '3. 页面结构：① 标题 ② 一句话摘要 ③ 3-6 条关键要点 ④ 待办/行动项（无则写「暂无」）⑤ 值得保留的原话摘录 ⑥ 页脚标注录音时间与时长。\n'
    + '4. 内容纪律：只使用转写中出现的信息，不要编造事实、人名或数据；不确定处写「待确认」。\n'
    + '5. 语言：简体中文。\n\n'
    + '录音信息：' + n.time + '，时长 ' + fmtDur(n.dur) + '\n'
    + '转写内容：\n' + (n.text||'（无转写内容）') + '\n';
  showSheet('提示词已生成',
    '<textarea class="set-input" id="prompt-preview" style="width:100%;height:220px;font-size:12px" readonly>'
    + esc(state.promptText) + '</textarea>'
    + '<button class="btn-primary" style="margin-top:10px" onclick="copyPrompt()">复制提示词</button>'
    + '<p style="font-size:12px;color:var(--muted);line-height:1.6">粘贴到任意 AI 对话即可生成总结网页；本应用不会上传录音内容。</p>');
}
function copyPrompt(){
  if(!state.promptText) return;
  call('copyText',state.promptText);
  toast('提示词已复制到剪贴板'); closeSheet();
}
let aiSeq=0; const aiCallbacks={};
const aiPending={};            // dedupeKey -> true
const aiPendingKeyById={};     // requestId -> dedupeKey
const aiLabelById={};          // requestId -> label
let aiPendingMeta={}; try{ aiPendingMeta=JSON.parse(call('getPref','ai_pending_meta')||'{}')||{}; }catch(e){ aiPendingMeta={}; }
function saveAiPendingMeta(){ call('setPref','ai_pending_meta='+JSON.stringify(aiPendingMeta)); }
let aiDone=[];
try{
  aiDone=JSON.parse(call('getPref','ai_done')||'[]')||[];
  if(aiDone.length>3){ aiDone.length=3; call('setPref','ai_done='+JSON.stringify(aiDone)); }
}catch(e){ aiDone=[]; }
function pushAiDone(label, ok, text){
  aiDone.unshift({label:label||'AI 生成', ok:!!ok, ts:Date.now(), text:String(text||'').slice(0,300)});
  if(aiDone.length>3) aiDone.length=3;
  call('setPref','ai_done='+JSON.stringify(aiDone));
}
/** 在线 AI 结果本地缓存：按 手记内容+功能 区分，内容变化自动失效 */
let aiCache={}; try{ aiCache=JSON.parse(call('getPref','ai_cache')||'{}')||{}; }catch(e){ aiCache={}; }
function aiHash(s){
  const str=String(s||''); let h=5381;
  for(let i=0;i<str.length;i++) h=((h<<5)+h+str.charCodeAt(i))|0;
  return String(h>>>0);
}
const jsTasks={};   // id -> {label,key,pct,stage,kind}
function jsPendingCount(){ return Object.keys(jsTasks).length; }
function registerJsAiTask(id, label, key, kind){
  const lbl=label||'AI 生成', k=key||('js|'+id);
  jsTasks[id]={label:lbl, key:k, pct:0, stage:'排队中', kind:kind||'js'};
  aiCallbacks[id]=aiCallbacks[id]||(()=>{});
  aiPending[k]=true; aiPendingKeyById[id]=k; aiLabelById[id]=lbl;
  aiPendingMeta[id]={key:k,label:lbl};
  saveAiPendingMeta(); updateAiBgFab();
}
function setJsTaskProgress(id, pct, stage){
  const t=jsTasks[id]; if(!t) return;
  t.pct=Math.max(0,Math.min(100,Math.round(Number(pct)||0)));
  if(stage) t.stage=String(stage);
  const bar=document.getElementById('lt-bar'), pnum=document.getElementById('lt-pct'), st=document.getElementById('lt-stage');
  if(bar) bar.style.width=t.pct+'%';
  if(pnum) pnum.textContent=t.pct+'%';
  if(st) st.textContent=t.stage;
  const live=document.getElementById('mc-live'); if(live) live.innerHTML=taskListHtml();
  updateAiBgFab();
}
function finishJsAiTask(id, label, ok, text){
  const t=jsTasks[id]||{};
  delete jsTasks[id]; delete aiCallbacks[id];
  const pkey=aiPendingKeyById[id]||t.key; if(pkey) delete aiPending[pkey];
  delete aiPendingKeyById[id]; delete aiLabelById[id]; delete aiPendingMeta[id];
  saveAiPendingMeta(); clearAiResultPref(id); updateAiBgFab();
  const lbl=label||t.label||'AI 生成';
  pushAiDone(lbl, ok, String(text||'').slice(0,300));
  aiNotifyBar(lbl+(ok?' 已完成，点击查看':' 失败，点击查看'));
}
function taskListHtml(){
  let q={}; try{ q=JSON.parse(call('aiQueueStatus','')||'{}'); }catch(e){}
  const rows=[];
  (q.items||[]).forEach(x=>{
    rows.push(`<div class="list-card"><div class="ic"><img src="${icon('luyin')}"></div><div class="txt"><h3>${esc(x.label||'AI 生成')}</h3><p>${esc(x.status||'排队中')}${x.tries?' · 第 '+(x.tries+1)+' 次':''}</p></div><button class="note-del" onclick="delAiTask('${esc(x.id||'')}')">取消</button></div>`);
  });
  const nativeIds={}; (q.items||[]).forEach(x=>{ if(x&&x.id) nativeIds[String(x.id)]=1; });
  Object.keys(jsTasks).forEach(id=>{
    if(nativeIds[id]) return; // 原生队列已按 id 显示，避免重复
    const t=jsTasks[id]||{};
    rows.push(`<div class="list-card"><div class="ic"><img src="${icon('luyin')}"></div><div class="txt"><h3>${esc(t.label||'AI 生成')}</h3><p>${esc(t.stage||'处理中')} · ${Number(t.pct)||0}%</p><div class="prog"><i style="width:${Number(t.pct)||0}%"></i></div></div></div>`);
  });
  return rows.length?rows.join(''):'<div class="dev-empty">当前没有待生成的任务</div>';
}
function aiQueueInfo(){
  let q={}; try{ q=JSON.parse(call('aiQueueStatus','')||'{}'); }catch(e){}
  q.items=q.items||[];
  const nativeIds={}; q.items.forEach(x=>{ if(x&&x.id) nativeIds[String(x.id)]=1; });
  // native 类型若原生队列已经计数就不再重复；只有队列尚未登记时才补上
  let js=0;
  Object.keys(jsTasks).forEach(id=>{
    const t=jsTasks[id]||{};
    if(t.kind==='native' && (nativeIds[id] || Number(q.pending)>0)) return;
    js++;
  });
  q.jsCount=js;
  q.nativePending=Number(q.pending)||0;
  q.pending=q.nativePending+js;
  return q;
}
function updateAiBgFab(){
  const q=aiQueueInfo();
  const pending=Number(q.pending)||0;
  // 注意：这里绝不能清理 aiCallbacks。刚注册回调时原生队列还没开始跑（running=false、items 为空），
  // 一旦误删，AI 结果回来时找不到回调，界面就不会更新（自动标题不生效、结果不显示）。
  // 回调统一由 onAiResult / finishJsAiTask / 取消操作清理。
  // running 标志在任务完成后可能异步残留，单独用它会导致“后台生成 · 0”一直挂着。
  // 只有确实还有待处理任务（或运行中且队列里还有条目）时才显示。
  const show=pending>0 || (!!q.running && (q.items||[]).length>0);
  let b=document.getElementById('ai-bg-fab');
  if(show && !b){
    b=document.createElement('button'); b.id='ai-bg-fab'; b.className='ai-bg-fab';
    let moved=false;
    b.onclick=()=>{ if(moved){ moved=false; return; } aiBackground(); };
    let pos=null; try{ pos=JSON.parse(call('getPref','ai_fab_pos')||'null'); }catch(e){}
    if(pos && typeof pos.x==='number' && typeof pos.y==='number'){
      b.style.left=Math.max(4,Math.min(window.innerWidth-140,pos.x))+'px';
      b.style.top=Math.max(4,Math.min(window.innerHeight-52,pos.y))+'px';
      b.style.right='auto'; b.style.bottom='auto';
    }
    let dragging=false, sx=0, sy=0, ox=0, oy=0;
    const point=e=>e.touches&&e.touches[0]?e.touches[0]:e;
    const start=e=>{
      const qq=point(e); dragging=true; moved=false; sx=qq.clientX; sy=qq.clientY;
      const r=b.getBoundingClientRect(); ox=r.left; oy=r.top;
      if(e.pointerId!==undefined && b.setPointerCapture) try{ b.setPointerCapture(e.pointerId); }catch(_){}
    };
    const move=e=>{
      if(!dragging) return;
      const qq=point(e), dx=qq.clientX-sx, dy=qq.clientY-sy;
      if(Math.abs(dx)+Math.abs(dy)>4) moved=true;
      const r=b.getBoundingClientRect();
      const x=Math.max(4,Math.min(window.innerWidth-r.width-4,ox+dx));
      const y=Math.max(4,Math.min(window.innerHeight-r.height-4,oy+dy));
      b.style.left=x+'px'; b.style.top=y+'px'; b.style.right='auto'; b.style.bottom='auto';
      if(e.cancelable) e.preventDefault();
    };
    const end=()=>{
      if(!dragging) return; dragging=false;
      if(moved){ const r=b.getBoundingClientRect(); call('setPref','ai_fab_pos='+JSON.stringify({x:r.left,y:r.top})); }
    };
    b.addEventListener('mousedown',start); document.addEventListener('mousemove',move); document.addEventListener('mouseup',end);
    b.addEventListener('touchstart',start,{passive:false}); b.addEventListener('touchmove',move,{passive:false}); b.addEventListener('touchend',end);
    document.body.appendChild(b);
  }
  if(show && b){
    const ids=Object.keys(jsTasks);
    if(ids.length){
      const t=jsTasks[ids[0]];
      b.textContent=(t.label||'处理中')+' '+t.pct+'%'+(pending>1?' · '+pending:'');
    }else b.textContent='后台生成 · '+pending;
  }
  if(!show && b) b.remove();
}
/** 全局唯一的后台按钮：关闭所有弹层，任务继续在后台推进 */
function aiBackground(){
  const sheets=document.querySelectorAll('.sheet-mask');
  if(sheets.length){
    sheets.forEach(x=>x.remove());
    toast('已转入后台，继续处理中，完成后会提示');
  } else showMsgCenter();
}
function refreshMsgCenter(){ closeSheet(); showMsgCenter(); }
function delAiTask(id){
  const key=String(id||'');
  // 先清本地任务表：原生返回什么都要让界面立刻不再显示该任务
  const t=jsTasks[key]||{};
  delete jsTasks[key]; delete aiCallbacks[key]; delete aiPendingMeta[key];
  if(t.key) delete aiPending[t.key];
  saveAiPendingMeta(); updateAiBgFab();
  call('deleteAiTask',key,(r)=>{
    toast('任务已删除');
    closeSheet(); showMsgCenter();
  });
}
function delAiDone(i){
  aiDone.splice(Number(i),1);
  call('setPref','ai_done='+JSON.stringify(aiDone));
  closeSheet(); showMsgCenter(); toast('已删除该完成记录');
}
function showMsgCenter(){
  const q=aiQueueInfo();
  const body=`<p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0 0 12px">${q.running?'正在处理队列':'队列空闲'} · 接口 CD ${q.wait||0} 秒 · ${q.pending||0} 个任务进行中 · 已缓存 ${Object.keys(aiCache).length} 条结果</p>`
    + '<div id="mc-live">'+taskListHtml()+'</div>'
    + ((aiDone&&aiDone.length)?'<h4 style="margin:16px 0 8px;font-size:14px">最近完成</h4>'+aiDone.slice(0,3).map((x,i)=>`<div class="list-card"><div class="ic"><img src="${icon('luyin')}"></div><div class="txt"><h3>${esc(x.label||'AI 生成')} · ${x.ok?'成功':'未完成'}</h3><p>${fmtTime(x.ts)} · ${esc(String(x.text||'').slice(0,40))}</p></div><button class="note-del" onclick="delAiDone(${i})">删除</button></div>`).join(''):'')
    + '<button class="btn-primary" style="margin-top:12px" onclick="refreshMsgCenter()">刷新队列</button>';
  showSheet('消息中心 · 生成队列', body);
}
function aiCacheKey(kind, ts, text){ return kind==='summary' ? kind+'|'+ts : kind+'|'+ts+'|'+aiHash(text); }
function aiCacheGet(kind, ts, text){ return aiCache[aiCacheKey(kind,ts,text)]||''; }
/**
 * 找同一手记、同一类任务的任意缓存：即使转写内容后来变了（本地重转/修正），
 * 也直接拿旧结果给用户看，绝不悄悄重新发起任务。
 */
function aiCacheFindAny(kind, ts){
  const pre=kind+'|'+String(ts);
  const keys=Object.keys(aiCache).filter(k=>k===pre||k.slice(0,pre.length+1)===pre+'|');
  if(!keys.length) return null;
  keys.sort();
  return {key:keys[0], value:String(aiCache[keys[0]]||'')};
}
function aiCachePut(kind, ts, text, value){
  aiCache[aiCacheKey(kind,ts,text)]=String(value||'').slice(0,12000);
  const keys=Object.keys(aiCache);
  if(keys.length>60){ keys.slice(0,keys.length-60).forEach(k=>delete aiCache[k]); }
  call('setPref','ai_cache='+JSON.stringify(aiCache));
}
function purgeNoteAiCache(ts){
  const t=String(ts);
  Object.keys(aiCache).forEach(k=>{ if(String(k).split('|')[1]===t) delete aiCache[k]; });
  call('setPref','ai_cache='+JSON.stringify(aiCache));
  if(String(state.summaryTarget)===t){ state.summaryTarget=null; state.summaryText=''; }
}
function aiCachePutRaw(key, value){
  if(!key) return;
  aiCache[key]=String(value||'').slice(0,12000);
  const keys=Object.keys(aiCache);
  if(keys.length>60){ keys.slice(0,keys.length-60).forEach(k=>delete aiCache[k]); }
  call('setPref','ai_cache='+JSON.stringify(aiCache));
}
function clearAiResultPref(id){
  try{
    const arr=JSON.parse(call('getPref','ai_results')||'[]').filter(x=>x&&x.id!==id);
    call('setPref','ai_results='+JSON.stringify(arr));
  }catch(e){ call('setPref','ai_results=[]'); }
}
function callPollinations(system, user, done, label, dedupeKey, noteTs){
  const t=String(user||'').slice(0,12000);
  if(!t){ done(null,'没有可处理的内容'); return; }
  const key=dedupeKey || ((label||'AI 生成')+'|'+aiHash(t));
  if(aiPending[key]){ toast('该任务已在生成队列中，请稍候'); return; }
  const id='ai'+(++aiSeq);
  aiCallbacks[id]=done;
  aiPending[key]=true; aiPendingKeyById[id]=key; aiLabelById[id]=label||'AI 生成';
  aiPendingMeta[id]={key:key,label:label||'AI 生成',noteTs:noteTs!=null?String(noteTs):''}; saveAiPendingMeta();
  // 注册到后台任务列表：悬浮按钮/消息中心才能按名称显示“生成标题”等任务
  jsTasks[id]={label:label||'AI 生成',key:key,pct:0,stage:'排队中',kind:'native'};
  updateAiBgFab();
  call('onlineAiAsync',JSON.stringify({id:id,system:system||'',user:t,label:label||'AI 生成',key:key}));
}
function onAiQueue(id, seconds){
  setJsTaskProgress(id, 0, '接口冷却中，'+seconds+' 秒后自动重试');
  const src=document.getElementById('summary-src');
  if(src && aiCallbacks[id]) src.textContent='接口冷却中（'+seconds+' 秒），已加入后台队列，自动重试…';
}
function onAiResult(id, res){
  const cb=aiCallbacks[id], meta=aiPendingMeta[id]||{};
  if(!cb && !meta.key) return;
  const label=aiLabelById[id]||meta.label||'AI 生成';
  const cleanup=()=>{
    const t=jsTasks[id]||{};
    delete aiCallbacks[id];
    const pkey=aiPendingKeyById[id]; if(pkey) delete aiPending[pkey];
    delete aiPendingKeyById[id]; delete aiLabelById[id];
    delete aiPendingMeta[id]; saveAiPendingMeta(); clearAiResultPref(id);
    if(t.kind==='native'){ delete jsTasks[id]; updateAiBgFab(); }
  };
  if(res && String(res).indexOf('cancel:')===0){
    cleanup(); updateAiBgFab(); pushAiDone(label,false,'已取消');
    aiNotifyBar(label+' 已取消'); return;
  }
  if(jsTasks[id] && jsTasks[id].kind==='native') setJsTaskProgress(id, 100, '完成');
  cleanup(); updateAiBgFab();
  let ok=res && String(res).indexOf('ok:')===0;
  let payload=ok?String(res).slice(3):String(res||'未知错误').replace(/^error:/,'');
  if(ok && (!payload || payload==='null' || !payload.trim())){ ok=false; payload='云端返回空结果'; }
  // 统一缓存：只要在结果回调里成功拿到内容，就按任务 key 落盘。
  // 之前仅在无 cb 时缓存，导致带回调的任务（自动标题、云端精修、问答等）结果没被记住。
  if(ok && meta.key) aiCachePutRaw(meta.key, payload);
  // 同时按「kind|ts|hash」标准格式写一份，保证 aiCacheGet/aiCacheFindAny 能读到
  if(ok && meta.noteTs){
    const lbl=String(meta.label||'');
    let kind='';
    if(lbl.indexOf('摘要')>=0) kind='summary';
    else if(lbl.indexOf('润色')>=0) kind='polish';
    else if(lbl.indexOf('待办')>=0) kind='todo';
    else if(lbl.indexOf('标题')>=0) kind='title';
    else if(lbl.indexOf('纪要')>=0) kind='minutes';
    else if(lbl.indexOf('校正')>=0 || lbl.indexOf('精修')>=0) kind='correct';
    else if(lbl.indexOf('问答')>=0) kind='qa';
    if(kind){
      const n=findNote(meta.noteTs);
      aiCachePut(kind, meta.noteTs, n?(n.text||''):'', payload);
    }
  }
  if(cb){ try{ cb(ok?payload:null, ok?'':payload); } catch(e){ console.error('AI callback',e); } }
  pushAiDone(label,ok,ok?payload.slice(0,300):payload);
  aiNotifyBar(label+(ok?' 已完成，结果已缓存':' 生成失败，已保留本地结果'));
}
function restoreAiCallbacks(){
  Object.keys(aiPendingMeta).forEach(id=>{
    const meta=aiPendingMeta[id]||{};
    aiCallbacks[id]=(res,err)=>{
      if(res && String(res).indexOf('ok:')===0) aiCachePutRaw(meta.key,String(res).slice(3));
    };
    aiPendingKeyById[id]=meta.key; aiLabelById[id]=meta.label||'AI 生成';
    if(meta.key) aiPending[meta.key]=true;
  });
  updateAiBgFab();
}
function restoreAiResults(){
  let arr=[]; try{ arr=JSON.parse(call('getPref','ai_results')||'[]')||[]; }catch(e){}
  arr.forEach(r=>{
    const meta=aiPendingMeta[r.id]||{};
    const label=r.label||meta.label||'AI 生成';
    const ok=String(r.result||'').indexOf('ok:')===0;
    const text=ok?String(r.result).slice(3):'已取消或失败';
    if(ok) aiCachePutRaw(meta.key||r.key,text);
    pushAiDone(label,ok,text.slice(0,300));
    delete aiCallbacks[r.id]; delete aiPendingMeta[r.id];
    delete aiPendingKeyById[r.id]; delete aiLabelById[r.id];
    if(meta.key) delete aiPending[meta.key];
  });
  if(arr.length){ saveAiPendingMeta(); call('setPref','ai_results=[]'); }
}
function onlineSummary(text, done, ts){
  const sys='你是严谨的会议记录整理助手。只使用用户提供的转写内容，不要编造事实。输出简体中文，结构为：一句话摘要、3-6条关键要点、待办事项（没有写「暂无」）。';
  callPollinations(sys, '请把下面的录音转写整理成结构化摘要：\n\n'+text, done, '在线摘要', undefined, ts);
}
function renderFallbackSummary(noteText){
  state.summaryText=ruleSummary(noteText||'');
  const out=document.getElementById('summary-out');
  if(out) out.innerHTML=esc(state.summaryText)
    +'';
}
function llmSummary(ts){
  const n=findNote(ts); if(!n) return;
  state.summaryTarget=ts;
  renderFallbackSummary(n.text||'');
  const local=state.summaryText;
  const cached=aiCacheGet('summary',ts,n.text||'');
  const shown=cached||local;
  if(cached) state.summaryText=cached;
  showSheet('智能工具箱',
    `<p id="summary-src" style="font-size:12px;color:var(--muted);line-height:1.6;margin:0 0 12px">${cached?'在线摘要 · 本地缓存（不会自动重新联网）':'本地摘要（本机生成，未联网）'}</p>
     <div id="summary-out" class="summary-text">${esc(shown)}</div>
     <button class="btn-primary" style="margin-top:10px" onclick="copySummary()">复制摘要</button>
     <button class="btn-ghost" style="margin-top:8px" onclick="${cached?'confirmRegenSummary('+n.ts+')':'onlineSummaryNow('+n.ts+')'}">${cached?'重新生成摘要':'联网生成摘要'}</button>
     <div class="ai-tools" style="margin-top:14px">
       <button onclick="aiTool('polish',${n.ts})">润色原文</button>
       <button onclick="aiTool('todo',${n.ts})">提取待办</button>
       <button onclick="aiTool('title',${n.ts})">生成标题</button>
       <button onclick="aiTool('minutes',${n.ts})">生成纪要</button>
       <button onclick="aiAsk()">AI 问答</button>
     </div>
     <p style="font-size:11px;color:var(--muted);line-height:1.6">录音与转写默认全部在本机完成，不联网；只有你主动点「联网生成摘要」或 AI 工具时，才会把这段文字发送到免费公共 AI 接口。</p>`);
}
function onlineSummaryNow(ts){
  const n=findNote(ts); if(!n) return;
  const src=document.getElementById('summary-src');
  if(src) src.textContent='正在联网生成在线摘要…';
  state.summaryText='';
  // 不强制跳过缓存：已有结果就直接显示，想覆盖需先二次确认
  fetchOnlineFor(ts, ruleSummary(n.text||''), false);
}
function confirmRegenSummary(ts){
  showSheet('重新生成', `<p style="font-size:13px;line-height:1.7">智能工具箱已有缓存结果。确定要重新联网生成吗？</p>
    <button class="btn-primary" style="margin-top:10px" onclick="forceRegenSummary(${ts})">确认重新生成</button>`);
}
function forceRegenSummary(ts){
  const n=findNote(ts); if(!n) return;
  delete aiCache[aiCacheKey('summary',ts,n.text||'')];
  call('setPref','ai_cache='+JSON.stringify(aiCache));
  closeSheet(); fetchOnlineFor(ts,state.summaryText,true);
}
function fetchOnlineFor(ts, localText, force){
  const n=findNote(ts); if(!n) return;
  const src=document.getElementById('summary-src'), box=document.getElementById('summary-out');
  const cached=force?'':aiCacheGet('summary',ts,n.text||'');
  if(cached){
    state.summaryText=cached;
    if(box) box.innerHTML=esc(cached)+'<br><button class="btn-ghost" style="margin-top:8px" onclick="confirmRegenSummary('+ts+')">重新生成</button>';
    if(src) src.textContent='在线摘要 · 本地缓存（可二次确认后重新生成）';
    return;
  }
  onlineSummary(n.text||'',(out,err)=>{
    if(state.summaryTarget!==ts) return;
    if(out){
      state.summaryText=out.replace(/^```|```$/g,'').trim();
      aiCachePut('summary',ts,n.text||'',state.summaryText);
      if(box) box.innerHTML=esc(state.summaryText)+'';
      if(src) src.textContent='在线摘要 · 已缓存，下次打开直接显示';
    }else{
      state.summaryText=localText;
      if(src) src.textContent='在线接口暂不可用（'+(err||'未知错误').slice(0,60)+'），已保留本地摘要';
    }
  });
}
function noteSentences(text){
  return smartPunct(text||'').replace(/\[S0\d\]\s*/g,'').split(/(?<=[。！？!?])/).map(x=>x.trim()).filter(Boolean);
}
function localToolResult(kind, text){
  const raw=smartPunct(text||'').replace(/\[S0\d\]\s*/g,'').trim();
  const ss=noteSentences(text);
  if(!raw) return '（没有可处理的内容）';
  if(kind==='polish'){
    return raw.replace(/[嗯呃]+[，,]?/g,'').replace(/就是说[，,]?/g,'')
      .replace(/\s+/g,' ').replace(/[，,]{2,}/g,'，').trim();
  }
  if(kind==='todo'){
    const todos=ss.filter(s=>/需要|要|应该|计划|下一步|负责|截止|安排|待办|记得|务必|建议|提交|跟进|确认|准备|联系|完成|落实|下周|明天|本周|之后|最后|结论|决定|行动/.test(s));
    return todos.length?todos.map((s,i)=>(i+1)+'. '+s).join('\n'):'暂无';
  }
  if(kind==='title'){
    const first=(ss[0]||raw).replace(/^(因为|所以|但是|其实|就是说)[，,]?/,'');
    return first.replace(/[。！？!?]$/,'').slice(0,18)||'录音记录';
  }
  if(kind==='minutes'){
    const todos=ss.filter(s=>/需要|要|应该|计划|下一步|负责|截止|安排|待办|建议/.test(s));
    return '会议纪要\n主题：'+localToolResult('title',text)+'\n\n讨论要点：\n'
      +ss.slice(0,6).map(s=>'• '+s).join('\n')+'\n\n结论：'+(ss[ss.length-1]||'待确认')
      +'\n\n待办：\n'+(todos.length?todos.map(s=>'• '+s).join('\n'):'• 暂无');
  }
  return raw;
}
function localAskResult(text, q){
  const ss=noteSentences(text); if(!ss.length) return '转写中未提及。';
  const norm=v=>String(v||'').toLowerCase().replace(/[？?，,。！!；;：:\s]/g,'');
  const query=norm(q); if(!query) return '转写中未提及。';
  const grams=[];
  for(let i=0;i<query.length;i++){
    grams.push(query[i]);
    if(i+2<=query.length) grams.push(query.slice(i,i+2));
  }
  const ranked=ss.map(s=>{
    const t=norm(s); let hit=0;
    grams.forEach(g=>{ if(g && t.indexOf(g)>=0) hit += g.length>=2?2:1; });
    const bonus=/为什么|怎么|如何|什么|谁|哪里|多少|是否/.test(query)&&/因为|由于|方法|通过|原因|结果|结论/.test(t)?2:0;
    return {s:s.trim(),v:hit+bonus};
  }).filter(x=>x.v>0).sort((a,b)=>b.v-a.v);
  if(!ranked.length) return '转写中未提及。';
  const seen=new Set(); const top=[];
  for(const x of ranked){ if(seen.has(x.s)) continue; seen.add(x.s); top.push(x.s); if(top.length>=5) break; }
  return '根据转写内容：\n'+top.map(s=>'• '+s).join('\n')+'\n\n（离线匹配结果，联网接口暂不可用）';
}
const AI_TOOL_PROMPTS={
  polish:{label:'润色原文', sys:'你是中文文字编辑。请润色下面的录音转写：补标点、去口语赘词、修正明显错字，保持原意和说话人标记，不编造内容。只输出润色后的文本。'},
  todo:{label:'提取待办', sys:'你是任务整理助手。只从下面的转写中提取明确待办事项，输出简体中文编号列表；没有就写「暂无」。不要编造。'},
  title:{label:'生成标题', sys:'请给下面的录音转写起一个简洁中文标题，不超过 20 个字。只输出标题。'},
  minutes:{label:'生成纪要', sys:'你是会议纪要助手。根据下面转写生成正式会议纪要：会议主题、讨论要点、结论、待办（含负责人/截止时间，未提供写待确认）。只使用原文信息。'},
  correct:{label:'在线校正转写', sys:'你是转写校正助手。下面是一段语音识别转写，请只修正明显错字、断句和标点，保留说话人标记与原意，不要总结、不要扩写。只输出校正后的全文。'}
};
function confirmRegenTool(kind,ts){
  const cfg=AI_TOOL_PROMPTS[kind];
  showSheet('重新生成', `<p style="font-size:13px;line-height:1.7">「${esc(cfg?cfg.label:kind)}」已有缓存结果。确定要重新联网生成吗？原缓存将被覆盖。</p>
    <button class="btn-primary" style="margin-top:10px" onclick="forceRegenTool('${kind}',${ts||state.summaryTarget})">确认重新生成</button>`);
}
function forceRegenTool(kind,ts){
  const n=findNote(ts); if(!n) return;
  delete aiCache[aiCacheKey(kind,ts,n.text||'')];
  call('setPref','ai_cache='+JSON.stringify(aiCache));
  closeSheet(); aiTool(kind,ts,true);
}
function aiTool(kind, ts, force){
  const cfg=AI_TOOL_PROMPTS[kind]; if(!cfg) return;
  const id=ts||state.summaryTarget;
  const n=findNote(id); if(!n) return;
  const out=document.getElementById('summary-out');
  const src=document.getElementById('summary-src');
  const exact=force?'':aiCacheGet(kind,id,n.text||'');
  const any=force?null:aiCacheFindAny(kind,id);
  const cached=exact||(any&&any.value)||'';
  if(cached){
    state.summaryText=cached;
    if(out) out.innerHTML=esc(cached)+'<br><button class="btn-primary" style="margin-top:10px" onclick="copySummary()">复制结果</button><button class="btn-ghost" style="margin-top:8px" onclick="confirmRegenTool(\''+kind+'\','+id+')">重新生成</button>'+(kind==='polish'?'<button class="btn-ghost" style="margin-top:8px" onclick="applyAiToNote('+id+')">填入全文</button>':'');
    if(src) src.textContent=exact?('本地缓存 · '+cfg.label):('本地缓存（转写已更新，旧结果仍可用）· '+cfg.label);
    return;
  }
  if(out) out.textContent='正在联网生成「'+cfg.label+'」…';
  if(src) src.textContent='在线 AI · '+cfg.label;
  callPollinations(cfg.sys, n.text||'', (res,err)=>{
    if(res){
      state.summaryText=res;
      aiCachePut(kind,id,n.text||'',res);
      if(kind==='correct') applyTextToNote(id,res);
      if(kind==='title' && applyTitleToNote(id,res)) toast('标题已更新为「'+String(res).replace(/["“”]/g,'').trim().slice(0,20)+'」');
      if(out) out.innerHTML=esc(res)+'<br><button class="btn-primary" style="margin-top:10px" onclick="copySummary()">复制结果</button><button class="btn-ghost" style="margin-top:8px" onclick="confirmRegenTool(\''+kind+'\','+id+')">重新生成</button>'+(kind==='polish'?'<button class="btn-ghost" style="margin-top:8px" onclick="applyAiToNote('+id+')">填入全文</button>':'');
      if(src) src.textContent='在线 AI · 已缓存';
    }else{
      const nn=findNote(id);
      state.summaryText=localToolResult(kind,nn?nn.text:'');
      if(out) out.innerHTML=esc(state.summaryText)+'<br><button class="btn-primary" style="margin-top:10px" onclick="copySummary()">复制结果</button>'+(kind==='polish'?'<button class="btn-ghost" style="margin-top:8px" onclick="applyAiToNote('+id+')">填入全文</button>':'');
      if(src) src.textContent='本地结果 · 在线接口冷却/暂不可用';
    }
  }, cfg.label);
}
const localTaskId=ts=>'local'+String(ts);
function retranscribeLocalUi(ts){
  const n=findNote(ts); if(!n || !n.path){ toast('没有可重转的原音'); return; }
  const id=localTaskId(ts);
  if(jsTasks[id]){ showLocalProgressSheet(ts); toast('该手记正在本地识别中'); return; }
  registerJsAiTask(id,'本地重转 · '+String(n.title||'').slice(0,10),'local|'+ts,'local');
  showLocalProgressSheet(ts);
  try{ window.Native.retranscribeLocalAsync(String(ts), n.path); }
  catch(e){
    finishJsAiTask(id,'本地重转',false,String(e));
    closeSheet(); toast('本地重转启动失败：'+e);
  }
}
function showLocalProgressSheet(ts){
  const id=localTaskId(ts), t=jsTasks[id]||{pct:0,stage:'准备中',label:'本地重转'};
  showSheet('本地识别中',
    `<div class="card" style="padding:14px 14px 16px">
       <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:8px">
         <span id="lt-title">${esc(t.label||'本地重转')}</span><span id="lt-pct">${Number(t.pct)||0}%</span>
       </div>
       <div class="prog"><i id="lt-bar" style="width:${Number(t.pct)||0}%"></i></div>
       <p id="lt-stage" style="font-size:12px;color:var(--muted);margin:10px 0 0">${esc(t.stage||'处理中')}</p>
     </div>
     <p style="font-size:11px;color:var(--muted);line-height:1.6;margin:10px 0 0">本地识别全程在本机完成，不联网、不上传录音。</p>
     <button class="btn-ghost" style="margin-top:10px" onclick="aiBackground()">转到后台继续</button>`, '转到后台', 'aiBackground()');
}
function onLocalProgress(ts, pct, stage){
  const id=localTaskId(ts);
  if(!jsTasks[id]) return;
  setJsTaskProgress(id, pct, stage);
  // 分段较慢时会自动切换备用分段（仍保留发言人），无需打扰用户
  if(String(stage||'').indexOf('备用')>=0 && !jsTasks[id].warned){
    jsTasks[id].warned=true;
  }
}
function onLocalRetranscribe(ts, r){
  const id=localTaskId(ts), t=jsTasks[id]||{label:'本地重转'};
  const ok=r && String(r).indexOf('ok:')===0;
  const sheetOpen=!!document.getElementById('lt-bar');
  if(!ok){
    const msg=String(r||'未知错误').replace(/^error:/,'').slice(0,120);
    finishJsAiTask(id, t.label||'本地重转', false, msg);
    if(sheetOpen){
      closeSheet();
      showSheet('本地识别未完成',
        `<div class="summary-text" style="font-size:12px">${esc(msg)}</div>
         <p style="font-size:11px;color:var(--muted);line-height:1.6;margin:10px 0 0">可改用「云端识别」，或在录音设置里确认录音为标准 WAV 格式。</p>`);
    }
    toast('本地重转失败：'+msg);
    return;
  }
  // 本地 ASR 原始输出没有标点：对每个 [Sxx] 分段分别补标点后再写回，
  // 保证全文、摘要、搜索拿到的都是有标点的文本。
  const rawText=String(r).slice(3);
  const text=applySpeakerNames(rawText.split(/(\[S0\d\]\s*)/).map(part=>{
    if(/^\[S0\d\]/.test(part)) return part;
    return part.trim()?punctuate(part):part;
  }).join(''));
  setJsTaskProgress(id,100,'写回转写全文');
  if(sheetOpen) closeSheet();
  const written=applyTextToNote(ts,text);
  finishJsAiTask(id, t.label||'本地重转', true, text.slice(0,120));
  toast(written?'本地重转完成，转写全文已更新':'本地重转完成，但写回失败，请重试');
}
const cloudCorrectMode={};
const cloudTaskIds={};
function cloudTranscribeUi(ts, correct){
  const n=findNote(ts); if(!n || !n.path){ toast('没有可识别的原音'); return; }
  const id=String(ts);
  const label=(correct?'云端精修':'云端识别')+' · '+String(n.title||'').slice(0,10);
  cloudCorrectMode[id]=!!correct;
  const taskId='cloud'+id;
  if(jsTasks[taskId]){ toast('该手记已有云端任务进行中'); return; }
  registerJsAiTask(taskId,label,'cloudstt|'+id,'cloud');
  setJsTaskProgress(taskId,15,'上传录音到云端');
  cloudTaskIds[id]=taskId;
  toast(label+' 已加入后台队列');
  try{ window.Native.cloudTranscribeAsync(id,n.path); }
  catch(e){
    finishJsAiTask(taskId,label,false,String(e));
    toast('云端识别启动失败：'+e);
  }
}
function onCloudTranscribe(ts, res, cloudTitle){
  const id=String(ts), taskId=cloudTaskIds[id]||('cloud'+id);
  const t=jsTasks[taskId]||{};
  const label=t.label||(cloudCorrectMode[id]?'云端精修':'云端识别');
  if(!res || String(res).indexOf('ok:')!==0){
    const msg=String(res||'未知错误').replace(/^error:/,'').slice(0,80);
    finishJsAiTask(taskId,label,false,msg);
    toast('云端识别失败：'+msg); return;
  }
  setJsTaskProgress(taskId,85,'写回转写全文');

  // 代理可能在正文后附带 TITLE 后缀，拆出来单独应用为标题
  let rawResult=String(res).slice(3), embeddedTitle='';
  const ti=rawResult.indexOf('\nTITLE:');
  if(ti>=0){ embeddedTitle=rawResult.slice(ti+7).trim(); rawResult=rawResult.slice(0,ti); }
  const text=normalizeAsrText(rawResult);
  if(embeddedTitle && RECSET && RECSET.autoTitle!==false) applyTitleToNote(id, embeddedTitle.slice(0,20));
  const sys=(AI_TOOL_PROMPTS.correct||{}).sys||'请修正转写错字和标点，只输出全文。';
  if(!cloudCorrectMode[id]){
    const written=applyTextToNote(id,text);
    // 云端转写时已一并生成标题：有则返回并应用，不再单独发起一次 AI 请求
    if(cloudTitle && RECSET && RECSET.autoTitle!==false){
      applyTitleToNote(id, String(cloudTitle).replace(/[""'']/g,'').trim().slice(0,20));
    }
    finishJsAiTask(taskId,label,true,text.slice(0,120));
    toast(written?'云端识别完成，正文与标题已更新':'云端识别完成，但写回失败');
    if(RECSET && RECSET.cloudCorrect){
      callPollinations(sys,text,(r)=>{
        const finalText=String(r||text).replace(/^```|```$/g,'').trim();
        const ok2=applyTextToNote(id,finalText);
        toast(ok2?'云端自动精修完成':'云端精修完成，但写回失败');
      },'云端自动精修', undefined, id);
    }
    return;
  }
  callPollinations(sys,text,(r)=>{
    const finalText=String(r||text).replace(/^```|```$/g,'').trim();
    const written=applyTextToNote(id,finalText);
    finishJsAiTask(taskId,label,true,finalText.slice(0,120));
    toast(written?'云端精修完成，正文已更新':'云端精修完成，但写回失败');
  },label);
}
function aiAsk(){
  const n=findNote(state.summaryTarget); if(!n) return;
  showSheet('AI 问答', `<p style="font-size:12px;color:var(--muted)">基于这条手记内容提问（会联网发送到免费 AI 接口）</p>
    <textarea class="set-input" id="ai-q" style="height:90px;font-size:13px" placeholder="例如：这次讨论的主要问题是什么？"></textarea>
    <button class="btn-primary" style="margin-top:10px" onclick="aiAskRun()">提问</button>`);
}
function aiAskRun(){
  const n=findNote(state.summaryTarget); if(!n) return;
  const q=(document.getElementById('ai-q')||{}).value||'';
  if(!q.trim()){ toast('请先输入问题'); return; }
  closeSheet();
  const cacheText=(n.text||'')+'|||'+q;
  const cached=aiCacheGet('qa',state.summaryTarget,cacheText);
  showSheet('AI 问答', '<div id="summary-out" class="summary-text">'+(cached?esc(cached):'正在联网回答…<br><button class="btn-ghost" style="margin-top:8px" onclick="aiBackground()">后台进行</button>')+'</div>');
  if(cached){ state.summaryText=cached; return; }
  const sys='你是问答助手。只根据提供的录音转写回答问题，不要编造。若转写中没有答案，明确说「转写中未提及」。用简体中文。';
  callPollinations(sys, '转写内容：\n'+(n.text||'')+'\n\n问题：'+q, (res,err)=>{
    const out=document.getElementById('summary-out');
    const answer=res || localAskResult(n.text, q);
    state.summaryText=answer;
    if(res) aiCachePut('qa',state.summaryTarget,cacheText,res);
    if(out) out.innerHTML=esc(answer)+'<br><button class="btn-primary" style="margin-top:10px" onclick="copySummary()">复制答案</button>';
  }, 'AI 问答');
}
function retryOnlineSummary(){
  const n=findNote(state.summaryTarget); if(!n) return;
  const src=document.getElementById('summary-src');
  if(src) src.textContent='正在重新联网生成…';
  fetchOnlineFor(state.summaryTarget, state.summaryText, true);
}
function showLlmLogs(){
  const logs=call('llmLogs','')||'(无日志)';
  showSheet('模型加载日志', `<div class="summary-text" style="font-size:11px;max-height:420px">${esc(logs)}</div>
    <button class="btn-primary" style="margin-top:10px" onclick="copyLlmLogs()">复制日志</button>`);
}
function copyLlmLogs(){
  call('copyText',call('llmLogs')||''); toast('日志已复制');
}
function retryLlm(){
  const out=document.getElementById('summary-out');
  if(out) out.textContent='正在重新加载模型，请稍候…';
  call('retryLlm','');
  clearInterval(state.llmTimer);
  state.llmTimer=setInterval(()=>{
    const s=call('llmStatus')||'';
    const el=document.getElementById('llm-state');
    if(el) el.innerHTML='模型状态：'+esc(s);
    if(s==='ready'){ clearInterval(state.llmTimer); state.llmTimer=null; if(out) out.textContent='模型已就绪，点击下方开始总结。'; }
    else if(s.indexOf('error')===0){ clearInterval(state.llmTimer); state.llmTimer=null; const n=findNote(state.summaryTarget); renderFallbackSummary(n?n.text:''); }
  },1500);
}
function ruleSummary(text){
  const clean=smartPunct(text||'').replace(/\[S0\d\]\s*/g,'').trim();
  if(!clean) return '（没有可总结的内容）';
  const sentences=clean.split(/(?<=[。！？!?])/).map(x=>x.trim()).filter(Boolean);
  if(!sentences.length) return '（没有可总结的内容）';
  const score=s=> (s.length>=8?1:0) + (s.length>=20?1:0)
    + (/因为|所以|但是|关键|重要|决定|结论|方案|问题|原因|结果/.test(s)?3:0)
    + (/需要|要|应该|计划|下一步|负责|截止|安排|待办|记得|务必|建议/.test(s)?2:0)
    + (/\d/.test(s)?1:0);
  const top=sentences.map((s,i)=>({s,i,v:score(s)+(i<2?2:0)}))
    .sort((a,b)=>b.v-a.v).slice(0,6).sort((a,b)=>a.i-b.i).map(x=>x.s);
  const todos=sentences.filter(s=>/需要|要|应该|计划|下一步|负责|截止|安排|待办|记得|务必|建议/.test(s)).slice(0,6);
  const one=(top[0]||sentences[0]).replace(/^(因为|所以|但是|其实|就是说)[，,]?/,'').slice(0,80);
  return '一句话摘要：'+one+(one.length>=80?'…':'')+'\n\n'
    +'关键要点：\n'+top.map((x,i)=>'• '+x).join('\n')+'\n\n'
    +'待办事项：\n'+(todos.length?todos.map((x,i)=>'• '+x).join('\n'):'• 暂无');
}
function startSummary(){
  const n=findNote(state.summaryTarget); if(!n) return;
  const s=call('llmStatus')||'';
  const out=document.getElementById('summary-out');
  if(s!=='ready'){
    state.summaryText=ruleSummary(n.text||'');
    if(out) out.innerHTML='<b>本地规则摘要（模型未就绪）</b><br><br>'+esc(state.summaryText)
      +'';
    toast('模型未就绪，已生成本地规则摘要');
    return;
  }
  if(out) out.textContent='正在本地推理，请稍候（约 20-60 秒）…';
  call('summarizeAsync', n.text||'');
}
function onSummary(text){
  state.summaryText=text||'';
  const out=document.getElementById('summary-out');
  if(out) out.innerHTML=esc(state.summaryText)+'<br><button class="btn-primary" style="margin-top:10px" onclick="copySummary()">复制总结</button>';
}
function copySummary(){
  if(!state.summaryText) return;
  call('copyText',state.summaryText); toast('总结已复制'); closeSheet();
}
function toggleRec(){
  if(!state.recording){
    withPerm('record',(ok)=>{ if(ok) startRecReal(); });
  }else{
    state.recording=false; clearInterval(state.recTimer);
    call('stopLiveAsrChunk',''); call('stopLiveAsr',''); cloudStreamStop();
    const hint=document.getElementById('rechint'); if(hint) hint.textContent='正在保存…';
    // 立即保存原音 + 已识别的实时文字，不再等整段转写
    const liveText=noteLiveText();
    call('stopRecordFastWithText',liveText,(r)=>{
      // 文字已随原音一步写入；仅当新接口不可用（旧包）时用回填兜底
      if(liveText && String(r||'').indexOf('Method not found')>=0) call('tagLastNote', liveText);
      state.noteLiveSrc=''; state.noteSegments=[]; state.noteCurrentSeg=null; state.noteLastSpeaker=-1;
      loadNotes();
      if(state.notes[0]) call('storeLastWaveform',String(state.notes[0].ts));
      render();
      // 注意：这里曾引用未定义变量 live，抛 ReferenceError 导致保存成功后仍误弹诊断
      const ok = !!(r && String(r).indexOf('ok:')===0);
      if(ok && state.notes[0]){
        // 自动标题：优先用实时转写；若实时没出字，用录音时长生成兜底文案，保证功能不失效
        const titleText = liveText || ('一段 '+Math.round((Date.now()-state.recStart)/1000)+' 秒的录音，请生成一个简短标题');
        autoTitleAfterRecord(state.notes[0].ts, titleText);
      }
      if(ok) toast('原音与转写已保存');
      else { toast('保存失败：'+(r||'无返回值')); showRecDiag(); }
    });
  }
}
function startRecReal(){
    micWarnIfNeeded();
    state.recording=true; state.recStart=Date.now();
    state.noteLiveSrc=''; state.noteSegments=[]; state.noteCurrentSeg=null; state.noteLastSpeaker=-1;
    state.recLevels=[];
    // 强制同步云端开关给原生：APP 重启后原生 cloudStreamOn 可能未从 prefs 恢复，
    // 导致 WS 连上但原生不推 PCM（蓝框空）。cloudFallbackTried 每次录音重置。
    cloudFallbackTried=false;
    if(cloudStreamEnabled() && cloudBase()){ call('setCloudStream','on'); cloudStreamStart(); }
    else call('setCloudStream','off');
    call('startRecord',''); call('initAsr','');
    document.getElementById('rechint').textContent='正在录音…再次点击结束';
    const box=document.getElementById('note-live');
    const st=call('asrStatus')||'loading';
    if(box) box.innerHTML= st==='ready' ? '正在聆听，实时转写将显示在这里…'
      : (st.indexOf('error')===0 ? '识别引擎：'+esc(st)+'（录音仍会保存）' : '识别引擎加载中，录音不受影响…');
    setTimeout(()=>{ if(state.recording) call('startLiveAsrChunk',''); },800);
    state.recTimer=setInterval(()=>{
      const s=Math.floor((Date.now()-state.recStart)/1000);
      const el=document.getElementById('rectimer'); if(el) el.textContent=String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0');
      if(s===3){
        const st=call('recStatus','')||''; const m=/bytes=(\d+)/.exec(st);
        if(m && Number(m[1])<2000){
          const sw=call('switchToMediaRecorder','');
          if(hint && String(sw).indexOf('ok:')===0) hint.textContent='已切换兼容录音模式…再次点击结束';
        }
      }
      if(s%5===0 && box && !state.noteSegments.length && !state.noteCurrentSeg){
        const st2=call('asrStatus')||'loading';
        if(st2==='ready') box.innerHTML='正在聆听，等待语音输入…';
      }
    },500);
}
function fmtDur(ms){
  const total=Math.max(0,Math.floor((Number(ms)||0)/1000));
  return String(Math.floor(total/60)).padStart(2,'0')+':'+String(total%60).padStart(2,'0');
}

/* ---------- 离线轨迹绘制与出行播报 ---------- */
function fmtDist(m){ return m>=1000 ? (m/1000).toFixed(2)+' 公里' : Math.round(m)+' 米'; }
function distanceBroadcastText(m){
  const d=fmtDist(m);
  if(TRAVEL.freq==='详细') return '当前已行走 '+d+'，保持节奏';
  return '已行走 '+d;
}
function trackLengthM(points){
  let sum=0;
  for(let i=1;i<points.length;i++) sum+=distM(points[i-1][0],points[i-1][1],points[i][0],points[i][1]);
  return sum;
}
function sliceTrackByDistance(points, meters){
  if(!points.length) return [];
  const m=Number(meters)||0;
  if(m<=0) return points;
  let sum=0, start=points.length-1;
  for(let i=points.length-1;i>0;i--){
    sum+=distM(points[i][0],points[i][1],points[i-1][0],points[i-1][1]);
    start=i-1;
    if(sum>=m) break;
  }
  return points.slice(start);
}
function reviewTrack(meters){
  if(tracking){ toast('请先结束当前记录再回顾'); return; }
  let all=[]; try{ all=JSON.parse(rawCall('getLastTrackPoints')||'[]'); }catch(e){}
  if(!all.length){ toast('暂无可回顾的轨迹'); return; }
  const pts=sliceTrackByDistance(all, meters);
  state.reviewPoints=pts;
  updateOnlineMapPoints();
  const actual=trackLengthM(pts);
  const text='已回顾最近 '+fmtDist(actual)+' 轨迹';
  toast(text); speak(text);
}
function clearTrackReview(){
  state.reviewPoints=null; updateOnlineMapPoints(); toast('已恢复完整轨迹');
}
function reviewTrackFromInput(){
  const v=String((document.getElementById('review-m')||{}).value||'').trim();
  const m=v===''?(Number(TRAVEL.reviewM)||0):Math.max(0,Number(v)||0);
  TRAVEL.reviewM=m; saveTravelSet(); closeSheet(); reviewTrack(m);
}
function reviewSheet(){
  showSheet('轨迹回顾', `<p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0 0 12px">输入想回顾的最近行走距离（米）；填 0 表示全部轨迹。回顾结果会在地图上高亮并语音播报。</p>
    <input class="set-input" id="review-m" type="number" min="0" value="${TRAVEL.reviewM||0}" placeholder="例如 1000">
    <button class="btn-primary" style="margin-top:10px" onclick="reviewTrackFromInput()">开始回顾</button>
    <button class="btn-ghost" style="margin-top:8px" onclick="clearTrackReview()">恢复完整轨迹</button>`);
}
function trackSvg(){
  let pts=[];
  try{ pts=JSON.parse(rawCall(tracking?'getLivePoints':'getLastTrackPoints')||'[]'); }catch(e){}
  const grid=`<rect width="320" height="260" fill="#EFEDE8"/>
    <path d="M0 60 H320 M0 130 H320 M0 200 H320 M60 0 V260 M160 0 V260 M260 0 V260" stroke="#DCD8D1" stroke-width="7"/>
    <path d="M0 230 L90 185 L170 205 L250 110 L320 85" stroke="#B9D6F5" stroke-width="14"/>
    <path d="M0 230 L90 185 L170 205 L250 110 L320 85" stroke="#fff" stroke-width="3" stroke-dasharray="6 6"/>`;
  if(pts.length<2){
    let loc=null; try{ loc=JSON.parse(rawCall('currentLocation')||'null'); }catch(e){}
    const marker=loc?`<circle cx="160" cy="140" r="18" fill="#2B7DE9" opacity=".18"/>
      <circle cx="160" cy="140" r="8" fill="#2B7DE9"/>
      <text x="160" y="176" text-anchor="middle" font-size="12" fill="#2B7DE9">当前位置 · ${esc(loc.provider||'定位')}</text>`
      :`<text x="160" y="135" text-anchor="middle" font-size="13" fill="#9A968F">尚无定位，点右下角定位按钮刷新</text>`;
    return `<div class="map-fake"><svg viewBox="0 0 320 260" fill="none">${grid}${marker}</svg></div>`;
  }
  let lo=pts.map(p=>p[1]), la=pts.map(p=>p[0]);
  let minX=Math.min.apply(null,lo), maxX=Math.max.apply(null,lo);
  let minY=Math.min.apply(null,la), maxY=Math.max.apply(null,la);
  if(maxX-minX<1e-5) maxX=minX+0.001;
  if(maxY-minY<1e-5) maxY=minY+0.001;
  const sx=x=>18+(x-minX)/(maxX-minX)*284, sy=y=>242-(y-minY)/(maxY-minY)*224;
  const path=pts.map((p,i)=>(i?'L':'M')+sx(p[1]).toFixed(1)+' '+sy(p[0]).toFixed(1)).join(' ');
  const last=pts[pts.length-1];
  return `<div class="map-fake"><svg viewBox="0 0 320 260" fill="none">${grid}
    <path d="${path}" stroke="#2B7DE9" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${sx(last[1]).toFixed(1)}" cy="${sy(last[0]).toFixed(1)}" r="12" fill="#2B7DE9" opacity=".2"/>
    <circle cx="${sx(last[1]).toFixed(1)}" cy="${sy(last[0]).toFixed(1)}" r="6" fill="#2B7DE9"/></svg></div>`;
}
function distM(lat1,lon1,lat2,lon2){
  const r=6371000, rad=x=>x*Math.PI/180;
  const dLa=rad(lat2-lat1), dLo=rad(lon2-lon1);
  const a=Math.sin(dLa/2)**2+Math.cos(rad(lat1))*Math.cos(rad(lat2))*Math.sin(dLo/2)**2;
  return 2*r*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));
}
// 内置中山常见地标（近似坐标，仅用于离线播报演示）
const BUILTIN_LANDMARKS=[
  // 中山本地
  {name:'孙中山故里旅游区',lat:22.527,lon:113.224},
  {name:'岐江公园',lat:22.516,lon:113.382},
  {name:'紫马岭公园',lat:22.520,lon:113.410},
  {name:'中山詹园',lat:22.441,lon:113.317},
  {name:'五桂山',lat:22.480,lon:113.460},
  // 知名景点/地标（近似坐标，仅用于离线播报提示）
  {name:'天安门广场',lat:39.905,lon:116.397},
  {name:'故宫博物院',lat:39.917,lon:116.397},
  {name:'颐和园',lat:39.999,lon:116.275},
  {name:'杭州西湖',lat:30.243,lon:120.149},
  {name:'上海外滩',lat:31.240,lon:121.491},
  {name:'东方明珠',lat:31.240,lon:121.500},
  {name:'广州塔',lat:23.106,lon:113.324},
  {name:'深圳湾公园',lat:22.487,lon:113.956},
  {name:'世界之窗',lat:22.535,lon:113.980},
  {name:'鼓浪屿',lat:24.447,lon:118.063},
  {name:'秦始皇兵马俑',lat:34.385,lon:109.278},
  {name:'黄山风景区',lat:30.133,lon:118.167},
  {name:'泰山',lat:36.256,lon:117.101},
  {name:'张家界国家森林公园',lat:29.325,lon:110.411},
  {name:'九寨沟风景区',lat:33.254,lon:103.920}
];
function loadLandmarks(){
  try{ const raw=call('getPref','landmarks')||''; const arr=JSON.parse(unesc(raw)); return Array.isArray(arr)?arr:[]; }
  catch(e){ return []; }
}
function onTravelUpdate(meters, lat, lon){
  state.travelMeters=meters;
  const el=document.getElementById('map-distance'); if(el) el.textContent='累计 '+fmtDist(meters);
  const step=Number(TRAVEL.everyM)||500;
  if(!state.nextAnnounceM) state.nextAnnounceM=step;
  if(meters>=state.nextAnnounceM){
    state.lastAnnouncedKm=Math.floor(meters/1000);
    while(state.nextAnnounceM<=meters) state.nextAnnounceM+=step;
    if(TRAVEL.freq!=='简洁') speak(distanceBroadcastText(state.nextAnnounceM-step));
  }
  loadLandmarks().concat(BUILTIN_LANDMARKS).forEach(p=>{
    const d=distM(lat,lon,p.lat,p.lon);
    if(d<=150 && !state.announced[p.name]){ state.announced[p.name]=true; speak('到达 '+p.name); }
    else if(d>400) delete state.announced[p.name];
  });
}
function landmarkSheet(){
  const text=loadLandmarks().map(p=>`${p.name},${p.lat},${p.lon}`).join('\n');
  showSheet('地标播报', `<textarea class="set-input" id="lm-input" style="height:160px;font-size:12px" placeholder="每行：名称,纬度,经度">${esc(text)}</textarea>
    <button class="btn-primary" style="margin-top:10px" onclick="saveLandmarks()">保存地标</button>
    <p style="font-size:12px;color:var(--muted);line-height:1.6">接近地标 150 米内自动播报一次；离开 400 米后可再次播报。内置地标无需填写。</p>`);
}
function saveLandmarks(){
  const raw=(document.getElementById('lm-input')||{}).value||'';
  const list=raw.split('\n').map(l=>l.split(',')).filter(p=>p.length>=3 && p[0].trim())
    .map(p=>({name:p[0].trim(),lat:Number(p[1]),lon:Number(p[2])})).filter(p=>!isNaN(p.lat)&&!isNaN(p.lon));
  call('setPref','landmarks|'+JSON.stringify(list));
  closeSheet(); toast('已保存 '+list.length+' 个地标');
}

/* ---------- 在线地图（高德瓦片 + 浏览器定位兜底） ---------- */
let onlineMap={map:null,marker:null,line:null,watchId:null};
function wgs84ToGcj02(lat,lon){
  function out(cLat,cLon){ return cLon<72.004||cLon>137.8347||cLat<0.8293||cLat>55.8271; }
  if(out(lat,lon)) return [lat,lon];
  const a=6378245.0, ee=0.00669342162296594323;
  let dLat=-100+2*lat+3*lon+0.2*lon*lon+0.1*lat*lon+0.2*Math.sqrt(Math.abs(lat));
  dLat+=(20*Math.sin(6*lat*Math.PI)+20*Math.sin(2*lat*Math.PI))*2/3;
  dLat+=(20*Math.sin(lat*Math.PI)+40*Math.sin(lat/3*Math.PI))*2/3;
  dLat+=(160*Math.sin(lat/12*Math.PI)+320*Math.sin(lat*Math.PI/30))*2/3;
  let dLon=300+lon+2*lat+0.1*lon*lon+0.1*lat*lon+0.1*Math.sqrt(Math.abs(lat));
  dLon+=(20*Math.sin(6*lat*Math.PI)+20*Math.sin(2*lat*Math.PI))*2/3;
  dLon+=(20*Math.sin(lon*Math.PI)+40*Math.sin(lon/3*Math.PI))*2/3;
  dLon+=(150*Math.sin(lon/12*Math.PI)+300*Math.sin(lon/30*Math.PI))*2/3;
  const radLat=lat/180*Math.PI;
  let magic=Math.sin(radLat); magic=1-ee*magic*magic;
  const sqrtMagic=Math.sqrt(magic);
  dLat=(dLat*180)/((a*(1-ee))/(magic*sqrtMagic)*Math.PI);
  dLon=(dLon*180)/(a/sqrtMagic*Math.cos(radLat)*Math.PI);
  return [lat+dLat,lon+dLon];
}
function updateOnlineMapPoints(){
  if(!onlineMap.line) return;
  let pts=[];
  if(!tracking && state.reviewPoints) pts=state.reviewPoints;
  else { try{ pts=JSON.parse(rawCall(tracking?'getLivePoints':'getLastTrackPoints')||'[]'); }catch(e){} }
  const gc=pts.map(p=>wgs84ToGcj02(p[0],p[1]));
  if(onlineMap.engine==='amap' && window.AMap)
    onlineMap.line.setPath(gc.map(p=>new AMap.LatLng(p[0],p[1])));
  else onlineMap.line.setLatLngs(gc);
}
const AMAP_KEY_PLACEHOLDER='Please apply for your own key at 高德开放平台 and replace this placeholder';
function mapEngine(){
  const pref=call('getPref','map_engine')||'auto';
  if(pref==='tiles') return 'tiles';
  const key=call('getPref','amap_key')||'', code=call('getPref','amap_jscode')||'';
  return (pref==='full'||key&&code) ? 'amap':'tiles';
}
function mapEngineLabel(){
  const p=call('getPref','map_engine')||'auto';
  return p==='full'?'完整版':p==='tiles'?'瓦片版':'自动';
}
function cycleMapEngine(){
  const p=call('getPref','map_engine')||'auto';
  const next=p==='auto'?'full':p==='full'?'tiles':'auto';
  call('setPref','map_engine='+next);
  if(next==='full' && !(call('getPref','amap_key')&&call('getPref','amap_jscode'))) amapConfigSheet();
  render();
}
function amapConfigSheet(){
  showSheet('高德地图 Key', `<p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0 0 12px">完整版地图使用高德 JS API 2.0，需要你自己的 Web端(JS API) Key 和安全密钥。不会内置任何可用 Key。</p>
    <input class="set-input" id="amap-key" placeholder="${AMAP_KEY_PLACEHOLDER}" value="${esc(call('getPref','amap_key')||'')}">
    <input class="set-input" id="amap-code" style="margin-top:8px" placeholder="安全密钥 securityJsCode" value="${esc(call('getPref','amap_jscode')||'')}">
    <button class="btn-primary" style="margin-top:10px" onclick="saveAmapConfig()">保存配置</button>
    <button class="btn-ghost" style="margin-top:8px" onclick="clearAmapConfig()">清除配置</button>
    <p style="font-size:11px;color:var(--muted);line-height:1.6">申请入口：高德开放平台控制台 → 应用管理 → 创建应用 → 添加 Key，服务平台选「Web端(JS API)」，获取 Key 与 securityJsCode。</p>`);
}
function saveAmapConfig(){
  const key=String((document.getElementById('amap-key')||{}).value||'').trim();
  const code=String((document.getElementById('amap-code')||{}).value||'').trim();
  if(!key || !code){ toast('请填写 Key 和安全密钥'); return; }
  call('setPref','amap_key='+key); call('setPref','amap_jscode='+code);
  closeSheet(); toast('高德地图配置已保存，正在切换完整版'); render();
}
function clearAmapConfig(){
  call('setPref','amap_key='); call('setPref','amap_jscode=');
  closeSheet(); toast('已清除高德地图配置'); render();
}
function loadAmapSdk(key, code){
  if(window.AMap) return Promise.resolve();
  return new Promise((resolve,reject)=>{
    window._AMapSecurityConfig={securityJsCode:code};
    const s=document.createElement('script');
    s.src='https://webapi.amap.com/maps?v=2.0&key='+encodeURIComponent(key);
    s.onload=()=>resolve(); s.onerror=()=>reject(new Error('高德 JS API 加载失败'));
    document.head.appendChild(s);
  });
}
function initAmapMap(el){
  try{
    if(onlineMap.map){ try{ onlineMap.map.destroy(); }catch(e){} onlineMap.map=null; }
    onlineMap.engine='amap';
    let c=[22.520,113.382];
    try{ const loc=JSON.parse(rawCall('currentLocation')||'null'); if(loc) c=[loc.lat,loc.lon]; }catch(e){}
    const gc=wgs84ToGcj02(c[0],c[1]);
    const map=new AMap.Map(el,{zoom:15,center:new AMap.LatLng(gc[0],gc[1]),viewMode:'2D'});
    onlineMap.line=new AMap.Polyline({path:[],strokeColor:'#2B7DE9',strokeWeight:5,strokeOpacity:.9});
    map.add(onlineMap.line);
    onlineMap.marker=new AMap.Marker({position:new AMap.LatLng(gc[0],gc[1]),title:'当前位置'});
    map.add(onlineMap.marker);
    onlineMap.map=map;
    updateOnlineMapPoints(); startBrowserLoc(); setTimeout(syncOnlineMapLoc,400);
  }catch(e){ showMapFallback('高德完整版地图初始化失败：'+e); }
}
function initLeafletMap(el){
  if(!window.L){ showMapFallback('地图组件未加载，已切换到离线轨迹图'); return; }
  try{
    if(onlineMap.map){ try{ onlineMap.map.remove(); }catch(e){} onlineMap.map=null; }
    onlineMap.engine='tiles';
    let c=[22.520,113.382];
    try{ const loc=JSON.parse(rawCall('currentLocation')||'null'); if(loc) c=[loc.lat,loc.lon]; }catch(e){}
    const gc=wgs84ToGcj02(c[0],c[1]);
    const map=L.map(el,{zoomControl:false,attributionControl:false}).setView(gc,15);
    L.tileLayer('https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
      {subdomains:['1','2','3','4'],minZoom:3,maxZoom:18}).addTo(map);
    onlineMap.line=L.polyline([],{color:'#2B7DE9',weight:5,opacity:.9}).addTo(map);
    onlineMap.marker=L.circleMarker(gc,{radius:9,color:'#fff',weight:3,fillColor:'#2B7DE9',fillOpacity:1}).addTo(map);
    onlineMap.map=map;
    updateOnlineMapPoints(); startBrowserLoc(); setTimeout(syncOnlineMapLoc,400);
  }catch(e){ showMapFallback('在线地图初始化失败：'+e); }
}
function initOnlineMap(){
  const el=document.getElementById('online-map'); if(!el) return;
  if(mapEngine()==='amap'){
    const key=call('getPref','amap_key')||'', code=call('getPref','amap_jscode')||'';
    loadAmapSdk(key,code).then(()=>initAmapMap(el)).catch(e=>{
      toast('完整版地图加载失败，已切换瓦片版'); initLeafletMap(el);
    });
  } else initLeafletMap(el);
}
function showMapFallback(msg){
  const el=document.getElementById('online-map'); if(!el) return;
  el.innerHTML=trackSvg()+'<div style="position:absolute;left:10px;top:10px;z-index:600;background:#fff;padding:6px 10px;border-radius:8px;font-size:11px;color:#888">'+esc(msg)+'</div>';
  const st=document.getElementById('map-loc'); if(st) st.textContent=msg;
}
function startBrowserLoc(){
  if(!navigator.geolocation || onlineMap.watchId!==null) return;
  onlineMap.watchId=navigator.geolocation.watchPosition((pos)=>{
    const lat=pos.coords.latitude, lon=pos.coords.longitude;
    state.browserLoc={lat:lat,lon:lon};
    call('addTrackPoint',lat+','+lon);
    const g=wgs84ToGcj02(lat,lon);
    if(onlineMap.marker){
      if(onlineMap.engine==='amap' && window.AMap){ onlineMap.marker.setPosition(new AMap.LatLng(g[0],g[1])); onlineMap.map.setCenter(new AMap.LatLng(g[0],g[1])); }
      else { onlineMap.marker.setLatLng(g); onlineMap.map.panTo(g); }
    }
    updateOnlineMapPoints();
    const el=document.getElementById('map-loc');
    if(el) el.innerHTML='当前位置：浏览器定位 · 精度 '+Math.round(pos.coords.accuracy||0)+'m';
  },(err)=>{
    const el=document.getElementById('map-loc');
    if(el) el.innerHTML='定位失败（'+err.code+'）：请开启系统定位开关';
  },{enableHighAccuracy:true,maximumAge:3000,timeout:15000});
}
function stopBrowserLoc(){
  if(onlineMap.watchId!==null && navigator.geolocation){
    try{ navigator.geolocation.clearWatch(onlineMap.watchId); }catch(e){}
  }
  onlineMap.watchId=null;
}
function syncOnlineMapLoc(){
  const loc=refreshMapLoc();
  if(loc && onlineMap.marker){
    const g=wgs84ToGcj02(loc.lat,loc.lon);
    if(onlineMap.engine==='amap' && window.AMap){ onlineMap.marker.setPosition(new AMap.LatLng(g[0],g[1])); onlineMap.map.setCenter(new AMap.LatLng(g[0],g[1])); }
    else { onlineMap.marker.setLatLng(g); onlineMap.map.panTo(g); }
  }
  updateOnlineMapPoints();
}
function updateMapCanvas(){ updateOnlineMapPoints(); }
function refreshMapLoc(){
  let loc=null;
  try{ loc=JSON.parse(rawCall('refreshLocation')||'null'); }catch(e){}
  const el=document.getElementById('map-loc');
  if(el) el.innerHTML=loc ? '当前位置：'+esc(loc.provider||'定位')+' · 精度 '+Math.round(loc.accuracy||0)+'m'
    : '尚无定位，请开启系统定位后重试 <button onclick="call(\'openLocationSettings\',\'\',\'\')">开启定位</button>';
  updateMapCanvas();
  return loc;
}

/* ---------- 二级页：地图（参考原版） ---------- */
let tracking=false, trackTimer=null;
function pageMap(){
  const raw=rawCall('getTracks');
  let tracks=[]; try{tracks=JSON.parse(raw||'[]');}catch(e){}
  clearInterval(trackTimer);
  trackTimer=setInterval(()=>{ if(state.page==='map') syncOnlineMapLoc(); },4000);
  return `<section class="page map-page" id="p-map">
    <div class="subhead"><button class="back" onclick="nav('home')"><img src="${icon('fanhui')}"></button><h1>地图</h1></div>
    <div class="map-search" onclick="toast('离线地图：当前版本支持 GPS 轨迹记录与地标播报')"><img src="${icon('dingwei')}" style="width:17px;height:17px"><span>在线地图 · GPS 轨迹</span><span style="margin-left:auto;color:#BBB">›</span></div>
    <div class="map-actions">
      <button onclick="toast('轨迹已保存在本机，可在下方活动记录中查看')"><img src="${icon('luxian')}"><span>GPX 路线</span></button>
      <button onclick="nav('map')"><img src="${icon('yundongguiji')}"><span>活动记录</span></button>
      <button onclick="nav('travelset')"><img src="${icon('shezhi')}"><span>出行设置</span></button>
    </div>
    <div class="map-canvas">
      <div id="online-map" class="online-map"></div>
      <div class="map-badge">在线地图 · 高德瓦片</div>
      <div class="map-loc" id="map-loc">正在获取定位…</div>
      <div class="map-dist" id="map-distance">累计 ${fmtDist(state.travelMeters)}</div>
      <button class="map-float f1" onclick="nav('intercom')"><img src="${icon('erji')}"><span>对讲</span></button>
      <button class="map-float f2" onclick="syncOnlineMapLoc()"><img src="${icon('dingwei')}"></button>
    </div>
    <div class="map-bottom">
      <p>无需路线，记录骑行、跑步或漫步。</p>
      <button class="btn-primary" onclick="toggleTrack()">${tracking?'结束并记录':'◉ 记录活动'}</button>
      <button class="btn-ghost" style="margin-top:8px" onclick="reviewSheet()">轨迹回顾</button>
      ${tracks.length?`<div class="map-tracks">${tracks.map(t=>`<div class="list-card"><div class="ic"><img src="${icon('qixing')}"></div><div class="txt"><h3>${fmtTime(t.ts)}</h3><p>${t.points} 个轨迹点</p></div><button class="note-del" onclick="delTrack(${t.ts})">删除</button></div>`).join('')}</div>`:''}
    </div>
  </section>`;
}
function toggleTrack(){
  if(!tracking){
    withPerm('loc',(ok)=>{ if(ok) startTrackReal(); });
  }else{
    tracking=false;
    // 只调用一次 stopTracking：之前先 stopTrackIfRunning 再 stop 会导致重复保存/误报
    call('stopTracking','',(r)=>{
      toast(r && r.indexOf('saved')===0?'行程已保存（'+r.split(':')[1]+' 个点）':'未记录到位置数据');
      render();
    });
  }
}
function startTrackReal(){
    state.travelMeters=0; state.lastAnnouncedKm=0; state.announced={};
    state.nextAnnounceM=Number(TRAVEL.everyM)||500; state.reviewPoints=null;
    const r=call('startTracking','');
    if(r==='no-permission'){ toast('请先授予定位权限'); return; }
    if(r==='location-off'){ toast('请先开启系统定位服务'); call('openLocationSettings',''); return; }
    if(r && r.indexOf('error')===0){ toast('无法获取定位：'+r); return; }
    tracking=true; render(); toast(r==='started'?'已开始记录轨迹':'定位已启动');
}
function stopTrackIfRunning(){ if(tracking){ tracking=false; call('stopTracking',''); } }
function delTrack(ts){
  call('deleteTrack',String(ts),(r)=>{
    if(r && String(r).indexOf('error')===0){ toast('删除失败：'+r); return; }
    toast('活动记录已删除'); render();
  });
}

/* ---------- 出行设置（参考原版） ---------- */
const TRAVEL = { unit:'公制', volume:100, freq:'标准', autoPause:true, lockSpeak:true, everyM:500, reviewM:1000 };
function loadTravelSet(){
  try{
    const o=JSON.parse(call('getPref','travelset')||'{}');
    if(o && typeof o==='object') Object.keys(TRAVEL).forEach(k=>{ if(o[k]!==undefined) TRAVEL[k]=o[k]; });
  }catch(e){}
}
function saveTravelSet(){ call('setPref','travelset|'+JSON.stringify(TRAVEL)); }
function pageTravelSet(){
  const row=(label,val,onclick)=>`<div class="set-row" onclick="${onclick}"><span>${label}</span><span class="set-val">${val} ›</span></div>`;
  const toggle=(label,key)=>`<div class="set-row"><span>${label}</span><button class="switch ${TRAVEL[key]?'on':''}" onclick="toggleTravel('${key}')"><i></i></button></div>`;
  return `<section class="page" id="p-travelset">
    <div class="subhead"><button class="back" onclick="nav('map')"><img src="${icon('fanhui')}"></button><h1>出行设置</h1></div>
    <div class="subbody">
      <div class="card set-card">
        ${row('单位制',TRAVEL.unit,"cycleTravel('unit',['公制','英制'])")}
        ${row('播报音量',TRAVEL.volume+'%',"cycleTravel('volume',[50,75,100,125])")}
        ${row('地图引擎',mapEngineLabel(),"cycleMapEngine()")}
        ${row('高德地图 Key',(call('getPref','amap_key')?'已配置':'未配置'),"amapConfigSheet()")}
        ${row('播报频率',TRAVEL.freq,"cycleTravel('freq',['简洁','标准','详细'])")}
        ${row('距离播报间隔',TRAVEL.everyM+' 米',"cycleTravel('everyM',[100,200,500,1000,2000])")}
        ${row('轨迹回顾距离',TRAVEL.reviewM?TRAVEL.reviewM+' 米':'全部',"cycleTravel('reviewM',[500,1000,3000,0])")}
        ${row('地标播报点',(loadLandmarks().length+BUILTIN_LANDMARKS.length)+' 个（含内置）',"landmarkSheet()")}
        ${toggle('自动暂停','autoPause')}
        ${toggle('锁屏播报','lockSpeak')}
      </div>
    </div>
  </section>`;
}
function cycleTravel(key,vals){
  const i=vals.indexOf(TRAVEL[key]); TRAVEL[key]=vals[(i+1)%vals.length]; saveTravelSet(); render();
}
function toggleTravel(key){ TRAVEL[key]=!TRAVEL[key]; saveTravelSet(); render(); }

/* ---------- 二级页：实时对讲 ---------- */
let micOn=false;
function pageIntercom(){
  return `<section class="page" id="p-intercom">
    <div class="subhead"><button class="back" onclick="stopMic();nav('home')"><img src="${icon('fanhui')}"></button><h1>实时对讲</h1></div>
    <div class="subbody" style="text-align:center">
      <div class="card" style="padding:36px 20px">
        <div class="mic-ring" id="mic-ring"><img src="${icon('laba')}" style="width:44px;height:44px"></div>
        <h3 style="margin:18px 0 8px;font-size:18px">蓝牙 SCO 实时透传</h3>
        <p style="color:var(--muted);font-size:13px;line-height:1.7;margin:0">说话声音经蓝牙免提通道实时送到眼镜/耳机<br>无需私有协议，配对为蓝牙耳机即可</p>
        <div class="mic-meter"><i id="mic-bar"></i></div>
        <p style="color:var(--muted);font-size:12px;margin:8px 0 0">音量 <span id="mic-val">0</span>%</p>
        <p id="sco-state" style="font-size:12px;color:#2B7DE9;margin:10px 0 0">${micOn?'对讲中 · 等待蓝牙通道连接':'未开启对讲'}</p>
      </div>
      <button class="btn-primary" id="mic-btn" style="margin-top:20px" onclick="toggleMic()">${micOn?'关闭对讲':'开启对讲'}</button>
      <button class="btn-ghost" onclick="micSheet()">选择麦克风</button>
      <p style="color:var(--muted);font-size:11px;line-height:1.7;margin-top:10px">说明：声音采集后即时回放到通话声道；<br>若未连接蓝牙耳机，将从手机听筒回放。</p>
    </div>
  </section>`;
}
function toggleMic(){
  if(micOn){
    call('stopIntercom',''); call('stopMicMonitor',''); micOn=false;
    const st=document.getElementById('sco-state'); if(st) st.textContent='已关闭对讲';
    const b=document.getElementById('mic-bar'); if(b) b.style.width='0%';
  }else{
    withPerm('intercom',(ok)=>{
      if(!ok) return;
      const r=call('startIntercom','');
      if(r==='ok'){ micOn=true; toast('对讲已开启，请说话'); }
      else if(r==='no-permission') toast('需要录音与蓝牙连接权限');
      else toast('对讲启动失败：'+(r||'未知错误'));
    });
  }
  const btn=document.getElementById('mic-btn'); if(btn) btn.textContent=micOn?'关闭对讲':'开启对讲';
}
function onScoState(on){
  const st=document.getElementById('sco-state');
  if(st) st.textContent = micOn ? (on==='1'||on===1?'蓝牙通道已连接 · 对讲中':'蓝牙未就绪 · 当前走手机通话声道') : '未开启对讲';
}
function stopMic(){ if(micOn){ call('stopIntercom',''); call('stopMicMonitor',''); micOn=false; } }
let cloudStreamLocal=null;
function cloudStreamEnabled(){
  if(cloudStreamLocal!==null) return cloudStreamLocal;
  return call('cloudStreamStatus')==='on';
}
function toggleCloudStream(){
  const on=cloudStreamEnabled();
  cloudStreamLocal=!on;               // 本地立即生效，保证能开也能关
  call('setCloudStream', cloudStreamLocal?'on':'off');
  if(!cloudStreamLocal) cloudStreamStop();  // 关闭开关立即断开，避免后台仍推流
  toast(cloudStreamLocal?'已开启云端实时识别（录音时生效）':'已关闭云端实时识别');
  render();
}
/* ---------- 云端流式识别（WebSocket）：边说边出字，云端大模型更准 ---------- */
let cloudWs=null, cloudFinalText='', cloudPartialText='', cloudFallbackTried=false;
/** 从本机配置读取云端代理地址；未配置返回空 */
function cloudBase(){
  try{ const c=JSON.parse(call('getCloudConfig')||'{}'); return String(c.base||'').trim().replace(/\/+$/,''); }catch(e){ return ''; }
}
function cloudCode(){
  try{ const c=JSON.parse(call('getCloudConfig')||'{}'); return String(c.code||'').trim(); }catch(e){ return ''; }
}
function cloudStreamStart(){
  const base=cloudBase();
  if(!base){ toast('请先在「我的 → 云端服务」配置代理地址'); return; }
  try{
    if(cloudWs && cloudWs.readyState===1) return;
    cloudFinalText=''; cloudPartialText='';
    const code=cloudCode(), q=code?('sharecode='+encodeURIComponent(code)+'&'):'';
    cloudWs=new WebSocket(base.replace(/^http/,'ws')+'/api/stream?'+q+'sid='+Date.now());
    cloudWs.binaryType='arraybuffer';
    cloudWs.onopen=()=>{ toast('云端实时识别已连接'); };
    cloudWs.onmessage=(e)=>{
      let m={}; try{ m=JSON.parse(e.data); }catch(_){ return; }
      if(m.type==='ready') return;
      const sp=(typeof m.speaker==='number'&&m.speaker>=0)?m.speaker:0;
      const tag=(typeof m.start_ms==='number')?(' ['+fmtMs(m.start_ms)+']'):'';
      // 蓝框也显示发言人（跟随用户自定义名称），让云端分角色结果一眼可见
      const spTag='['+speakerName(sp)+'] ';
      if(m.type==='partial'){ cloudPartialText=spTag+(m.text||'')+tag; renderCloudLive(); }
      else if(m.type==='final'){
        cloudFinalText+=spTag+(m.text||'')+tag+' '; cloudPartialText=''; renderCloudLive();
        if(m.text && !state.f2fRecording) updateNoteLiveStream(m.text, sp, m.start_ms);
      }
      else if(m.type==='error'){ toast('云端识别：'+(m.message||'错误').slice(0,30)); cloudStreamStop(); }
    };
    cloudWs.onerror=()=>{};
    cloudWs.onclose=()=>{ cloudWs=null; };
  }catch(e){ toast('云端实时识别不可用'); }
}
function fmtMs(ms){ const s=Math.floor((Number(ms)||0)/1000); return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0'); }
function renderCloudLive(){
  const box=document.getElementById('cloud-live-text'); if(!box) return;
  box.textContent = cloudFinalText + cloudPartialText || (state.recording?'云端识别已连接，等待语音…':'');
}
function cloudStreamStop(){
  try{ if(cloudWs) cloudWs.close(); }catch(e){}
  cloudWs=null;
}
/** 原生推来的 PCM16 base64 → WebSocket 二进制帧 */
function onPcmChunk(b64){
  if(!cloudStreamEnabled() || !cloudWs || cloudWs.readyState!==1) return;
  try{
    const bin=atob(b64), len=bin.length, bytes=new Uint8Array(len);
    for(let i=0;i<len;i++) bytes[i]=bin.charCodeAt(i)&0xff;
    cloudWs.send(bytes.buffer);
  }catch(e){}
}

/** 录音实时声波：电平 0-100，来自录音线程的真实 PCM 能量 */
function onRecLevel(v){
  const lv=Math.max(0,Math.min(100,Number(v)||0));
  if(typeof state.recLevels==='undefined') state.recLevels=[];
  state.recLevels.push(lv);
  if(state.recLevels.length>32) state.recLevels.shift();
  const box=document.getElementById('rec-wave'); if(!box) return;
  if(box.children.length!==32) box.innerHTML=Array(32).join('<i></i>')+'<i></i>';
  const nodes=box.children, n=state.recLevels.length;
  for(let i=0;i<32;i++){
    // 最新电平从右侧进入，左侧是历史
    const lv=state.recLevels[Math.max(0, n-32+i)] || 0;
    nodes[i].style.height=(6+Math.round(lv*0.42))+'px';
    nodes[i].style.opacity=String(0.35+lv/160);
  }
}

function setMicLevel(v){
  const bar=document.getElementById('mic-bar'), val=document.getElementById('mic-val'), ring=document.getElementById('mic-ring');
  if(bar) bar.style.width=Math.min(100,v)+'%';
  if(val) val.textContent=v;
  if(ring) ring.style.transform='scale('+(1+v/300)+')';
}

/* ---------- 二级页：我的 ---------- */
/** 云端服务配置：地址与访问码由用户自行填写，源码不含任何私有接口 */
function cloudConfigured(){
  try{ const c=JSON.parse(call('getCloudConfig')||'{}'); return !!(c.base||'').trim(); }catch(e){ return false; }
}
function cloudConfigSheet(){
  let c={base:'',code:''}; try{ c=JSON.parse(call('getCloudConfig')||'{}')||c; }catch(e){}
  showSheet('云端服务（可选）',
    `<p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0 0 10px">可接自己的云端代理（本项目 cloud 仓库）。不填则完全本地运行，所有在线功能回退到公共免费接口。地址与访问码仅保存在本机。</p>
     <input class="set-input" id="cloud-base" placeholder="https://your-proxy.workbuddy.host" value="${esc(c.base||'')}">
     <input class="set-input" id="cloud-code" placeholder="访问码（可选，留空则不校验）" value="${esc(c.code||'')}" style="margin-top:8px">
     <button class="btn-primary" style="margin-top:12px" onclick="cloudConfigSave()">保存</button>
     <button class="btn-ghost" style="margin-top:8px" onclick="cloudConfigClear()">清除配置</button>`);
}
function cloudConfigSave(){
  const base=(document.getElementById('cloud-base')||{}).value||'';
  const code=(document.getElementById('cloud-code')||{}).value||'';
  call('setCloudConfig', base.trim(), code.trim());
  closeSheet(); toast('云端服务已保存'); render();
}
function cloudConfigClear(){
  call('setCloudConfig','',''); closeSheet(); toast('已清除，恢复本地模式'); render();
}
function pageMe(){
  syncDeviceStatus();
  return `<section class="page" id="p-me">
    <div class="me-hero"><div class="ava">J</div><div><div class="n">JnAI智能眼镜 至尊用户</div><div class="d">让每一次出发，都多一种可能</div></div></div>
    <div class="subbody">
      ${listCard(icon('lianjie'),'设备管理','查看设备信息与连接状态','device')}
      <div class="list-card" onclick="recSetSheet()"><div class="ic"><img src="${icon('shezhi')}"></div><div class="txt"><h3>录音设置</h3><p>转写方式与参与者</p></div><span class="arrow">›</span></div>
      <div class="list-card" onclick="cloudConfigSheet()"><div class="ic"><img src="${icon('shezhi')}"></div><div class="txt"><h3>云端服务（可选）</h3><p>${cloudConfigured()?'已配置 · 自部署代理':'未配置 · 纯本地运行'}</p></div><span class="arrow">›</span></div>
      ${listCard(icon('yonghuzhinan'),'使用指南','快速上手与常见问题','guide')}
      ${listCard(icon('kefu'),'联系客服','获取帮助与支持','service')}
      ${listCard(icon('guanyu'),'关于 JnAI智能眼镜','版本 1.0 · 独立实现版','about')}
    </div>
    ${tabbar()}
  </section>`;
}
function pageSimple(kind){
  const map={
    service:{t:'联系客服',b:'客服邮箱：<span style="color:var(--muted)">2732753193@qq.com</span><br><br>如需设备配对、功能使用等帮助，请通过邮件联系我们，或在设备端查看使用指南。'},
    guide:{t:'使用指南',b:'1. 打开眼镜电源，进入配对模式<br>2. 在 APP 首页点击「管理设备」<br>3. 按引导完成蓝牙配对<br>4. 返回首页即可使用手记、翻译等功能'},
    about:{t:'关于 JnAI智能眼镜',b:'JnAI智能眼镜 · 独立实现版 v1.0<br><br>本应用为界面与功能复刻实现，UI 参照原应用设计，功能在本地独立实现。<br><br><b>转写完全本地，无需联网</b><br>· 实时转写：录音时在本机 ASR 引擎识别，逐句上屏<br>· 说话人分离：本机区分最多 4 位发言人，可自定义姓名<br>· 声纹识别：录入一次音色，之后自动匹配到对应姓名<br>· 标点与英文空格：本机按停顿补标点、英文自动分词<br>· 本地重转：用原音在本机重新识别，可实时看到进度<br>· 本地摘要：不联网也能按规则生成摘要与要点<br><br>飞行模式、无网络、弱信号环境下，以上功能照常可用。云端识别与 AI 工具属于可选项，只有主动点击时才会联网。'},
    device:{t:'设备管理',b:'当前设备：'+esc(state.device.name)+'（智能眼镜）<br>连接状态：'+(state.device.connected?'已连接':'未连接')+'<br><br>如需更换设备，请返回首页重新搜索并连接。'},
  };
  const d=map[kind]||{t:'提示',b:'功能建设中'};
  return `<section class="page" id="p-${kind}">
    <div class="subhead"><button class="back" onclick="nav(state.tab==='me'||state.tab==='notes'?'me':'home')"><img src="${icon('fanhui')}"></button><h1>${d.t}</h1></div>
    <div class="subbody"><div class="card" style="font-size:14px;line-height:1.9;color:#555">${d.b}</div>
    </div>
  </section>`;
}

/* ---------- 弹层 ---------- */
function sheet(kind){
  showSheet('设备信息',
    `<div class="opt" onclick="closeSheet();nav('device')"><img src="${icon('lianjie')}">${esc(state.device.name)} · ${state.device.connected?'已连接':'未连接'}</div>
     <div class="opt" onclick="closeSheet();nav('connect')"><img src="${icon('dingwei')}">搜索其他设备</div>`);
}
function closeSheet(){
  const sheets=document.querySelectorAll('.sheet-mask');
  if(!sheets.length) return;
  sheets[sheets.length-1].remove();
  const left=document.querySelectorAll('.sheet-mask');
  if(left.length) left[left.length-1].id='sheetmask';
}

/** 麦克风选择：默认使用 YJ012 眼镜麦克风，设置会持久化并在下次录音生效 */
const MIC_MODES=[
  {k:'glasses', l:'YJ012 眼镜麦克风（推荐）'},
  {k:'auto', l:'自动（优先眼镜麦克风）'},
  {k:'phone', l:'手机麦克风'}
];
let micChoice='glasses';
let voiceAuto=call('getPref','voice_auto')!=='off';
function micLabel(k){ const m=MIC_MODES.find(x=>x.k===k); return m?m.l:'自动'; }
function micSheet(){
  syncDeviceStatus();
  const actualRaw=String(call('micStatus','')||'');
  const actual=actualRaw.split('|')[0];
  const src=actualRaw.split('|')[1]||'';
  const actualTxt=(actual==='glasses'?'当前实际使用：YJ012 眼镜麦克风':
                   actual==='phone-fallback'?'当前实际使用：手机麦克风（眼镜未连接）':'当前实际使用：手机麦克风')
                  + (src&&src!=='idle'?'（音频源：'+esc(src)+'）':'');
  showSheet('选择麦克风',
    `<p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0 0 12px">${actualTxt}<br>设置将在下一次录音时生效。</p>`
    + MIC_MODES.map(o=>`<div class="opt ${micChoice===o.k?'sel':''}" onclick="pickMic('${o.k}')"><img src="${icon('luyin')}"><span>${o.l}<small>${micChoice===o.k?'当前选择':''}</small></span></div>`).join(''));
}
function pickMic(k){
  micChoice=k;
  call('setPref','mic_mode='+k);
  closeSheet(); toast('已选择：'+micLabel(k));
}
function micWarnIfNeeded(){
  syncDeviceStatus();
  if((micChoice==='glasses'||micChoice==='auto') && !state.device.connected)
    toast('YJ012 未连接，本次使用手机麦克风');
}

/** 录音设置弹层（参考原版） */
const RECSET={ autoTrans:false, proper:'', background:'', people:'', lang:'中文', autoPunct:true, autoTitle:true, paragraph:true, cloudCorrect:false, diarize:true };
try{ Object.assign(RECSET,JSON.parse(call('getPref','recset')||'{}')); }catch(e){}
function recSetSheet(){
  const body=`
    <p style="font-size:12px;color:var(--muted);line-height:1.7;margin:0 0 12px">转写方式适用于新建的录音。识别设置在开始或继续录音时生效。</p>
    <div class="card" style="padding:12px;margin:0 0 16px;background:#F4F7FF;border:1px solid #E3ECFF">
      <p style="font-size:12.5px;line-height:1.75;margin:0;color:#334"><b>转写全程本地完成，不需要联网。</b><br>语音识别、说话人分离、声纹匹配、标点整理都在手机本地运行，录音不会上传。只有你主动点「云端识别」「联网生成摘要」或 AI 工具时才会联网。</p>
    </div>
    <h4 style="margin:0 0 10px;font-size:14px">新录音的转写方式</h4>
    <div class="set-row" style="padding:12px 0"><span style="font-size:14px">自动转写<small style="display:block;color:var(--muted);font-size:11px;margin-top:4px">所有新录音只保存原音，可在手记中手动转写</small></span><button class="switch ${RECSET.autoTrans?'on':''}" onclick="toggleRecSet('autoTrans')"><i></i></button></div>
    <h4 style="margin:16px 0 10px;font-size:14px">发言人名称与音色</h4>
    ${[0,1,2,3].map(i=>`<input class="set-input" id="rs-sp${i+1}" maxlength="12" placeholder="发言人 ${i+1}（S0${i+1}）" value="${esc(speakerName(i))}"><div class="set-row" style="padding:6px 0 10px"><span style="font-size:12px;color:var(--muted)">S0${i+1} 音色：${esc(speakerName(i))}</span><button class="btn-ghost" style="padding:5px 10px;font-size:11px" onclick="enrollVoiceUi(${i})">录入 / 清除</button></div>`).join('')}
    <div class="set-row" style="padding:8px 0"><span style="font-size:14px">长期音色自动识别<small style="display:block;color:var(--muted);font-size:11px;margin-top:4px">按录入的音色自动匹配姓名</small></span><button class="switch ${voiceAuto?'on':''}" onclick="toggleVoiceAutoInSettings()"><i></i></button></div>
    <h4 style="margin:16px 0 10px;font-size:14px">转写自动化</h4>
    <div class="set-row" style="padding:8px 0"><span style="font-size:14px">自动加标点与英文空格<small style="display:block;color:var(--muted);font-size:11px;margin-top:4px">按停顿补逗号，英文自动分词</small></span><button class="switch ${RECSET.autoPunct!==false?'on':''}" onclick="toggleRecSet('autoPunct')"><i></i></button></div>
    <div class="set-row" style="padding:8px 0"><span style="font-size:14px">录音后自动标题<small style="display:block;color:var(--muted);font-size:11px;margin-top:4px">生成后自动写回手记标题</small></span><button class="switch ${RECSET.autoTitle!==false?'on':''}" onclick="toggleRecSet('autoTitle')"><i></i></button></div>
    <div class="set-row" style="padding:8px 0"><span style="font-size:14px">转写全文分段显示<small style="display:block;color:var(--muted);font-size:11px;margin-top:4px">按句子自动分段，不再堆成一坨</small></span><button class="switch ${RECSET.paragraph!==false?'on':''}" onclick="toggleRecSet('paragraph')"><i></i></button></div>
    <div class="set-row" style="padding:8px 0"><span style="font-size:14px">云端识别后自动精修<small style="display:block;color:var(--muted);font-size:11px;margin-top:4px">云端识别完成后再联网修正错字</small></span><button class="switch ${RECSET.cloudCorrect?'on':''}" onclick="toggleRecSet('cloudCorrect')"><i></i></button></div>
    <div class="set-row" style="padding:8px 0"><span style="font-size:14px">自动发言人识别<small style="display:block;color:var(--muted);font-size:11px;margin-top:4px">关闭后全部标为 S01，可手动切换</small></span><button class="switch ${RECSET.diarize!==false?'on':''}" onclick="toggleRecSet('diarize')"><i></i></button></div>
    <h4 style="margin:16px 0 10px;font-size:14px">识别更准确</h4>
    <input class="set-input" id="rs-proper" placeholder="专有名词" value="${esc(RECSET.proper)}">
    <input class="set-input" id="rs-bg" placeholder="录音背景" value="${esc(RECSET.background)}">
    <input class="set-input" id="rs-people" placeholder="参与者姓名或角色" value="${esc(RECSET.people)}">
    <div style="font-size:11px;color:var(--muted);text-align:right;margin:6px 0 14px">${RECSET.people.length}/1750</div>
    <button class="btn-primary" onclick="saveRecSet()">保存设置</button>`;
  showSheet('录音设置',body);
}
function toggleRecSet(k){ RECSET[k]=!RECSET[k]; recSetSheet(); }
function saveRecSet(){
  state.speakerNames=[0,1,2,3].map(i=>String((document.getElementById('rs-sp'+(i+1))||{}).value||'').trim().slice(0,12)||('S0'+(i+1)));
  saveSpeakerNames();
  RECSET.proper=(document.getElementById('rs-proper')||{}).value||'';
  RECSET.background=(document.getElementById('rs-bg')||{}).value||'';
  RECSET.people=(document.getElementById('rs-people')||{}).value||'';
  call('setPref','recset|'+JSON.stringify(RECSET));
  call('setPref','diarize_on='+(RECSET.diarize!==false?'on':'off'));
  closeSheet(); toast('录音设置已保存');
}
function showSheet(title, inner, cancelText, cancelAction){
  // 同名弹层原地替换，避免点击设置项时反复堆叠相同面板
  document.querySelectorAll('.sheet-mask').forEach(x=>{ if(x.dataset.sheetTitle===title) x.remove(); });
  const prev=document.getElementById('sheetmask');
  if(prev) prev.removeAttribute('id');
  const m=document.createElement('div'); m.className='sheet-mask'; m.id='sheetmask';
  m.dataset.sheetTitle=title;
  const cancelLabel=cancelText||'取消', cancelAct=cancelAction||'closeSheet()';
  m.innerHTML=`<div class="sheet"><div class="grab"></div><h2>${title}</h2>${inner}<button class="cancel" onclick="${cancelAct}">${cancelLabel}</button></div>`;
  m.onclick=(e)=>{ if(e.target===m) closeSheet(); };
  document.body.appendChild(m);
}

/* ---------- 渲染 ---------- */
function render(){
  let html='';
  switch(state.page){
    case 'onboard': html=pageOnboard(); break;
    case 'collage': html=pageCollage(); break;
    case 'connect': html=pageConnect(); break;
    case 'home': html=pageHome(); break;
    case 'f2f': html=pageF2F(); break;
    case 'notes': html=pageNotes(); break;
    case 'noteplay': html=pageNotePlay(); break;
    case 'map':
      try{ html=pageMap(); }
      catch(e){ html='<section class="page map-page"><div class="subhead"><h1>地图</h1></div><div class="subbody"><div class="card">地图初始化失败：'+esc(String(e))+'</div></div></section>'; }
      break;
    case 'travelset': html=pageTravelSet(); break;
    case 'intercom': html=pageIntercom(); break;
    case 'me': html=pageMe(); break;
    case 'service': case 'guide': case 'about': case 'device': html=pageSimple(state.page); break;
    default: html=pageHome();
  }
  app.innerHTML = html;
  if(state.page==='map') setTimeout(initOnlineMap,0);
  else {
    stopBrowserLoc();
    if(onlineMap.map){
      try{ if(onlineMap.engine==='amap') onlineMap.map.destroy(); else onlineMap.map.remove(); }catch(e){}
      onlineMap.map=null;
    }
  }
}

/* ---------- 返回键 ---------- */
function onBack(){
  const p=state.page;
  if(document.getElementById('sheetmask')){ closeSheet(); return; }
  if(p==='noteplay'){ backFromNotePlay(); return; }
  if(['f2f','notes','noteplay','map','intercom','service','guide','about','device'].includes(p)){
    nav(state.tab==='me'?'me':'home'); return;
  }
  if(p==='collage'){ nav('onboard'); return; }
  if(p==='connect'){ nav('home'); return; }
  if(p==='home'){ call('appExit',''); }
}

/* ---------- 启动 ---------- */
(function init(){
  // 深链：#page=xxx 直达指定页（优先级最高）
  const m = location.hash.match(/page=(\w+)/);
  if(m && ['onboard','collage','connect','home','f2f','notes','noteplay','map','travelset','intercom','me','service','guide','about','device'].includes(m[1])){
    state.page = m[1];
  } else {
    const done = call('getPref','onboard_done');
    const entered = call('getPref','entered');
    if(done==='1' && entered==='1'){ state.page='home'; }
  }
  micChoice=call('getPref','mic_mode')||'glasses';
  loadTravelSet(); loadSpeakerNames();
  restoreAiCallbacks(); restoreAiResults(); call('restoreAiQueue','');
  recoverAutoTitles();
  syncDeviceStatus();
  document.addEventListener('keydown',(e)=>{
    if((e.key==='Escape'||e.key==='Backspace') && state.page==='noteplay' && !/INPUT|TEXTAREA/.test((e.target&&e.target.tagName)||'')){
      e.preventDefault(); backFromNotePlay();
    }
  });
  render();
  setInterval(refreshConnUI,3000);
})();
