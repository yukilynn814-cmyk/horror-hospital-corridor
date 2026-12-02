/* 房间大厅 UI：0 号鬼位 + 1~4 人类位
   - 点空位 = 直接搬过去（抢鬼）
   - 点有人 = 发交换申请，对方同意才换
   - 最少 2 个真人（1 鬼 + 1 人类）才能开始，不补 AI
   依赖：net.js（window.Net）
*/
(function(){
  if (location.search.indexOf('mp=1') < 0) return;

  const STYLE = `
  #lobby{position:fixed;inset:0;z-index:9998;display:flex;flex-direction:column;
    background:radial-gradient(1200px 700px at 50% 20%, #101a22 0%, #070a0d 60%, #040506 100%);
    color:#dfe8f2;font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif}
  #lobby.hide{display:none}
  #lobby h1{margin:0;padding:22px 0 6px;text-align:center;font-size:22px;letter-spacing:3px;color:#e8f3ff}
  #lobby .sub{text-align:center;color:#7f8c99;font-size:12px;margin-bottom:10px}
  #lobby .board{flex:1;display:flex;gap:18px;justify-content:center;align-items:flex-start;padding:10px 24px 0}
  #lobby .side{flex:1;max-width:420px;background:#0d141a;border:1px solid #1e2a34;border-radius:12px;padding:12px}
  #lobby .side.ghost{border-color:#5a1f1f;background:#150c0c}
  #lobby .side h2{margin:0 0 10px;font-size:14px;letter-spacing:2px;text-align:center;color:#9fb3c6}
  #lobby .side.ghost h2{color:#e08a8a}
  #lobby .slot{display:flex;align-items:center;gap:8px;height:52px;margin-bottom:8px;cursor:pointer;
    background:#101a22;border:1px solid #22303c;border-radius:9px;padding:0 10px;transition:.15s}
  #lobby .slot:hover{border-color:#3d5b73;background:#16232d}
  #lobby .side.ghost .slot{background:#1a0f0f;border-color:#3a1c1c}
  #lobby .side.ghost .slot:hover{border-color:#7a3030;background:#241111}
  #lobby .slot.mine{border-color:#2f7a56;box-shadow:0 0 0 1px #2f7a56 inset}
  #lobby .slot .dot{width:8px;height:8px;border-radius:50%;background:#2c3a46}
  #lobby .slot.on .dot{background:#54c98a;box-shadow:0 0 8px #54c98a}
  #lobby .slot .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #lobby .slot .rdy{font-size:11px;color:#54c98a;min-width:38px;text-align:right}
  #lobby .slot .me{font-size:10px;color:#7fb2ff;border:1px solid #2c4a6e;border-radius:4px;padding:0 4px}
  #lobby .slot .ask{font-size:10px;color:#ffd48a;border:1px solid #6e5a2c;border-radius:4px;padding:0 4px}
  #lobby .foot{padding:14px 24px 22px;display:flex;justify-content:center;gap:12px;align-items:center}
  #lobby button{background:#1b2a36;color:#cfe3f5;border:1px solid #2c3f4f;border-radius:8px;
    padding:9px 22px;font-size:14px;cursor:pointer}
  #lobby button:hover{background:#243949}
  #lobby button.primary{background:#20503a;border-color:#2f7a56;color:#b9f2d2}
  #lobby button.warn{background:#3a2222;border-color:#6e3333;color:#f0b4b4}
  #lobby button:disabled{opacity:.45;cursor:not-allowed}
  #lobby .hint{color:#6f7d8a;font-size:12px}
  #lobby .askbar{position:absolute;left:50%;top:16px;transform:translateX(-50%);
    background:#2a2110;border:1px solid #6e5a2c;color:#ffd48a;border-radius:10px;
    padding:10px 14px;display:flex;gap:10px;align-items:center;font-size:13px}
  `;
  const st = document.createElement('style'); st.textContent = STYLE; document.head.appendChild(st);

  const el = document.createElement('div');
  el.id = 'lobby'; el.className = 'hide';
  el.innerHTML = `
    <h1>恐 怖 走 廊 · 房 间</h1>
    <div class="sub" id="lbSub">正在连接主机…</div>
    <div class="board">
      <div class="side ghost">
        <h2>鬼</h2>
        <div id="lbGhost"></div>
        <div class="hint" style="margin-top:6px">点位置：空的直接换过去，有人就发交换申请</div>
      </div>
      <div class="side">
        <h2>人类</h2>
        <div id="lbHumans"></div>
        <div class="hint" style="margin-top:6px">最少 2 个真人（1 鬼 + 1 人类）才能开始</div>
      </div>
    </div>
    <div class="foot">
      <span class="hint" id="lbHint"></span>
      <button id="lbStart" class="primary" disabled>开 始 游 戏</button>
      <button id="lbExit">返回主界面</button>
    </div>
  `;
  document.body.appendChild(el);

  const $ = id => document.getElementById(id);
  let nextReq = null;      // 收到的交换申请

  function slotHtml(p, i, mine, asked){
    const cls = 'slot' + (p ? ' on' : '') + (p && p.id === Net.id ? ' mine' : '');
    if(!p) return `<div class="${cls}" data-pick="${i}">
        <span class="dot"></span><span class="nm" style="color:#5c6b78">空位</span>
        <span class="rdy">点我</span></div>`;
    return `<div class="${cls}" data-pick="${i}">
        <span class="dot"></span>
        <span class="nm">${p.name}</span>
        ${p.id === Net.id ? '<span class="me">你</span>' : ''}
        ${asked ? '<span class="ask">申请中</span>' : ''}
        <span class="rdy">${p.ready ? '已准备' : ''}</span>
      </div>`;
  }

  function render(){
    const list = (window.Net && Net.players) || [];
    const bySlot = {};
    for(const p of list) bySlot[p.slot] = p;

    const pend = Net.pending;
    $('lbGhost').innerHTML  = slotHtml(bySlot[0], 0, false, pend && pend.fromId === Net.id && Net.players.find(x=>x.id===pend.toId && x.slot===0));
    let h = '';
    for(let i = 1; i <= 4; i++){
      const asked = pend && pend.fromId === Net.id && list.find(x => x.id === pend.toId && x.slot === i);
      h += slotHtml(bySlot[i], i, false, asked);
    }
    $('lbHumans').innerHTML = h;

    $('lbSub').textContent = Net.connected
      ? `已连上主机 · 房间 ${list.length}/5 人 · 你是 ${Net.role === 'ghost' ? '鬼' : '人类'}`
      : '正在连接主机…';

    const isHost = list.length && list[0].id === Net.id;
    $('lbStart').disabled = !(Net.connected && isHost && Net.canStart);
    $('lbHint').textContent = !Net.canStart
      ? (list.length < 2 ? '至少需要 2 个真人' : '需要 1 个鬼 + 1 个人类')
      : (isHost ? '你是房主，可以开始' : '等房主开始');

    // 收到的交换申请
    const old = document.querySelector('#lobby .askbar');
    if(old) old.remove();
    if(nextReq){
      const bar = document.createElement('div');
      bar.className = 'askbar';
      bar.innerHTML = `<span>${nextReq.fromName} 想和你交换位置</span>
        <button id="lbYes" class="primary">同意</button>
        <button id="lbNo" class="warn">拒绝</button>`;
      el.appendChild(bar);
      $('lbYes').onclick = () => { Net.answerSwap(true);  nextReq = null; bar.remove(); };
      $('lbNo').onclick  = () => { Net.answerSwap(false); nextReq = null; bar.remove(); };
    }
  }

  el.addEventListener('click', (e) => {
    const s = e.target.closest('[data-pick]');
    if(!s) return;
    const i = +s.dataset.pick;
    if(i === Net.slot) return;
    Net.pick(i);
  });

  $('lbStart').onclick = () => { if(window.Net) Net.startGame(); };
  $('lbExit').onclick = () => {
    try{ if(window.Net && Net.ws) Net.ws.close(); }catch(e){}
    location.href = location.pathname;                 // 去掉 ?mp=1，回单机菜单
  };
  // 大厅里按 Esc 也回主界面
  window.addEventListener('keydown', function(e){
    if(e.code === 'Escape' && !el.classList.contains('hide')){
      e.preventDefault(); e.stopPropagation();
      try{ if(window.Net && Net.ws) Net.ws.close(); }catch(err){}
      location.href = location.pathname;
    }
  }, true);

  // 从主菜单「多人模式 → 选阵营」过来时带的意图：自动抢对应位置
  const want = new URLSearchParams(location.search).get('want');
  let wantDone = false;
  function applyWant(){
    if(wantDone || !want || !window.Net || !Net.connected) return;
    const list = Net.players || [];
    if(!list.length) return;
    wantDone = true;
    if(want === 'ghost' && Net.slot !== 0) Net.pick(0);
    else if(want === 'human' && Net.slot === 0){
      const used = new Set(list.map(p => p.slot));
      for(let i = 1; i <= 4; i++) if(!used.has(i)){ Net.pick(i); break; }
    }
  }
  window.addEventListener('net:room', function(){ render(); applyWant(); });
  window.addEventListener('net:open', () => { render(); });
  window.addEventListener('net:swapReq', (e) => { nextReq = e.detail; render(); });
  window.addEventListener('net:sys', () => render());
  window.addEventListener('net:full', () => { $('lbSub').textContent = '房间满了（最多 5 人）'; });

  // 主机开局：记录本局地图和我的角色，刷新页面带着参数重新进
  window.addEventListener('net:start', (e) => {
    const d = e.detail || {};
    const me = (d.players || []).find(p => p.id === Net.id);
    const seed = (d.seed | 0);
    try{
      sessionStorage.setItem('mp_map', String(seed));
      sessionStorage.setItem('mp_role', me ? me.role : 'human');
      sessionStorage.setItem('mp_slot', String(me ? me.slot : 1));
      sessionStorage.setItem('mp_keyCount', String(d.keyCount || 1));
      sessionStorage.setItem('mp_keySeed', String(d.keySeed || 0));
      try{ sessionStorage.setItem('mp_keys', JSON.stringify(d.keys || [])); }catch(e){}
    }catch(err){}
    el.classList.add('hide');
    try{ sessionStorage.setItem('mp_joining', '1'); }catch(e){}
    location.href = location.pathname + '?mp=1&map=' + seed + '&role=' + encodeURIComponent(me ? me.role : 'human');
  });

  // 大厅自己负责连接：以前只有进游戏时才连，所以大厅永远停在"正在连接主机…"
  try{
    if(window.Net && !Net.connected){
      const nm = new URLSearchParams(location.search).get('name') || '';
      Net.connect(decodeURIComponent(nm));
    }
  }catch(e){}
  window.dispatchEvent(new Event('lobby:ready'));
  setTimeout(() => { el.classList.remove('hide'); render(); }, 60);
})();
