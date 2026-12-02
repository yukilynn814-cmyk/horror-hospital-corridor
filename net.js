/* 局域网客户端：连主机、发自己的位置、收别人的位置、抢位/换位
   用法：<script src="net.js"></script>
   游戏里调用 Net.tick(player) 每帧一次即可
   大厅里调用 Net.pick(slot) 抢位、Net.answerSwap(true/false) 回应申请 */
(function(){
  const Net = {
    ws: null, id: 0, role: null, slot: -1, players: [], connected: false,
    canStart: false, pending: null, sysText: '',
    _lastSend: 0, _remotes: new Map(),

    connect(name){
      // 之前这里只判断 this.ws 是否存在：socket 关了以后仍然存在，于是永远不再重连
      if(this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
      this.ws = null;
      const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
      const url = proto + location.host + '/ws';
      let ws;
      try { ws = new WebSocket(url); } catch(e){ console.warn('联机不可用', e); return; }
      this.ws = ws;
      ws.onopen = () => {
        this.connected = true;
        let cid = '';
        try{
          cid = sessionStorage.getItem('mp_cid') || '';
          if(!cid){ cid = 'c' + Math.random().toString(36).slice(2,10); sessionStorage.setItem('mp_cid', cid); }
        }catch(e){ cid = 'c' + Math.random().toString(36).slice(2,10); }
        this.cid = cid;
        if(this._readyWanted){ try{ ws.send(JSON.stringify({ t:'mpReady' })); this._readyWanted = false; }catch(e){} }
        const _q = new URLSearchParams(location.search);
        const want = _q.get('role') || _q.get('want') || '';
        let nm = name || '';
        try{
          if(!nm) nm = sessionStorage.getItem('mp_name') || '';
          if(!nm) nm = '玩家' + Math.floor(Math.random()*90+10);
          sessionStorage.setItem('mp_name', nm);
        }catch(e){ nm = nm || '玩家'; }
        ws.send(JSON.stringify({ t:'join', name: nm, cid: cid, want: want }));
        window.dispatchEvent(new CustomEvent('net:open'));
        if(this._hb) clearInterval(this._hb);
        this._hb = setInterval(() => {
          try{ if(this.connected && this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ t:'ping' })); }catch(e){}
        }, 3000);
      };
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch(e){ return; }
        if(m.t === 'welcome'){ this.id = m.id; this.role = m.role; this.slot = m.slot; }
        else if(m.t === 'room'){
          this.players = m.players; this.pending = m.pending; this.canStart = !!m.canStart;
          if(m.world) this.world = m.world;
          try{ this._syncAvatars(); }catch(e){}          // 房间一变就同步替身（进游戏前也能建好）
          const me = m.players.find(p => p.id === this.id);
          if(me){ this.slot = me.slot; this.role = me.role; }
          window.dispatchEvent(new CustomEvent('net:room',{detail:m}));
        }
        else if(m.t === 'snap'){
          this._snapN = (this._snapN||0)+1;
          const seen = new Set();
          for(const row of (m.ps||[])){
            const pid = row[0], x = row[1], z = row[2], yaw = row[3], slot = row[4];
            seen.add(pid);
            // 关键：把最新坐标写回 players，雷达/其它 UI 读的就是这一份
            let pp = this.players.find(v => v.id === pid);
            if(!pp){ pp = { id: pid, name: '玩家' + pid, slot: slot, role: slot === 0 ? 'ghost' : 'human', x, z, yaw }; this.players.push(pp); }
            pp.x = x; pp.z = z; pp.yaw = yaw;
            if(pid === this.id) continue;
            const r = this._remotes.get(pid);
            if(r){ r.tx = x; r.tz = z; r.tyaw = yaw; }
          }
          this.players = this.players.filter(v => seen.has(v.id) || v.id === this.id);
          this._syncAvatars();
        }
        else if(m.t === 'pos'){ this._msgPos = (this._msgPos||0)+1; this._onPos(m); }
        else if(m.t === 'world'){
          this.world = this.world || {door:{}, cab:{}, item:{}};
          if(this.world[m.kind]) this.world[m.kind][m.idx] = m.val;
          window.dispatchEvent(new CustomEvent('net:world',{detail:m}));
        }
        else if(m.t === 'hit'){ window.dispatchEvent(new CustomEvent('net:hit',{detail:m})); }
        else if(m.t === 'rescue'){ window.dispatchEvent(new CustomEvent('net:rescue',{detail:m})); }
        else if(m.t === 'keyState'){ window.dispatchEvent(new CustomEvent('net:keyState',{detail:m})); }
        else if(m.t === 'keyDenied'){ window.dispatchEvent(new CustomEvent('net:keyDenied',{detail:m})); }
        else if(m.t === 'doorUnlocked'){ window.dispatchEvent(new CustomEvent('net:doorUnlocked',{detail:m})); }
        else if(m.t === 'playerEscaped'){ window.dispatchEvent(new CustomEvent('net:playerEscaped',{detail:m})); }
        else if(m.t === 'settle'){ window.dispatchEvent(new CustomEvent('net:settle',{detail:m})); }
        else if(m.t === 'startPlay'){ window.dispatchEvent(new CustomEvent('net:startPlay')); }
        else if(m.t === 'over'){ window.dispatchEvent(new CustomEvent('net:over',{detail:m})); }
        else if(m.t === 'start'){ window.dispatchEvent(new CustomEvent('net:start',{detail:m})); }
        else if(m.t === 'swapReq'){ window.dispatchEvent(new CustomEvent('net:swapReq',{detail:m})); }
        else if(m.t === 'sys'){
          this.sysText = m.text;
          window.dispatchEvent(new CustomEvent('net:sys',{detail:m}));
        }
        else if(m.t === 'full'){ window.dispatchEvent(new CustomEvent('net:full')); }
      };
      ws.onclose = () => { this.connected = false; this.ws = null; window.dispatchEvent(new CustomEvent('net:close')); };
      ws.onerror = () => {};
    },

    // —— 大厅操作 ——
    pick(slot){
      if(!this.connected) return;
      this.ws.send(JSON.stringify({ t:'pick', slot:+slot }));
    },
    answerSwap(accept){
      if(!this.connected) return;
      this.ws.send(JSON.stringify({ t:'swapAns', accept: !!accept }));
    },
    cancelSwap(){
      if(!this.connected) return;
      this.ws.send(JSON.stringify({ t:'cancelSwap' }));
    },
    shutdown(){
      try{ if(this._hb) clearInterval(this._hb); }catch(e){}
      try{ if(this.ws) this.ws.close(); }catch(e){}
      this.ws = null; this.connected = false;
      try{
        for(const [id, r] of Array.from(this._remotes)){
          if(window.__disposeSubtree) window.__disposeSubtree(r.obj);
          this._remotes.delete(id);
        }
      }catch(e){}
      this.players = []; this.pending = null; this.id = 0; this.role = null; this.slot = -1;
    },
    readyPlay(){
      this._readyWanted = true;          // 没连上就等连上再发，避免死等
      if(!this.connected) return;
      try{ this.ws.send(JSON.stringify({ t:'mpReady' })); this._readyWanted = false; }catch(e){}
    },
    holdStart(target){
      if(!this.connected) return;
      try{ this.ws.send(JSON.stringify({ t:'holdStart', target:+target })); }catch(e){}
    },
    holdStop(){
      if(!this.connected) return;
      try{ this.ws.send(JSON.stringify({ t:'holdStop' })); }catch(e){}
    },
    attackHit(toId){
      if(!this.connected || !toId) return;
      try{ this.ws.send(JSON.stringify({ t:'hit', to:+toId })); }catch(e){}
    },
    world(kind, idx, val){
      if(!this.connected) return;
      try{ this.ws.send(JSON.stringify({ t:'world', kind:kind, idx:+idx, val:val })); }catch(e){}
    },
    leave(){
      if(!this.connected) return;
      try{ this.ws.send(JSON.stringify({ t:'leave' })); }catch(e){}
    },
    escapeWin(){
      if(!this.connected) return;
      try{ this.ws.send(JSON.stringify({ t:'escape' })); }catch(e){}
    },
    pickKey(color){
      if(!this.connected) return;
      try{ this.ws.send(JSON.stringify({ t:'pickKey', color:String(color) })); }catch(e){}
    },
    escaped(){
      if(!this.connected) return;
      try{ this.ws.send(JSON.stringify({ t:'escaped' })); }catch(e){}
    },
    startGame(){
      if(!this.connected) return;
      this.ws.send(JSON.stringify({ t:'start' }));
    },

    sendPos(x, z, yaw){
      if(!this.connected) return;
      const now = performance.now();
      if(now - this._lastSend < 66) return;     // 15 次/秒
      this._lastSend = now;
      this.ws.send(JSON.stringify({ t:'pos', x:+x.toFixed(2), z:+z.toFixed(2), yaw:+yaw.toFixed(2) }));
    },

    _onPos(m){
      this._posN = (this._posN||0) + 1;
      this._lastPosId = m.id;
      this._posIds = this._posIds || {};
      this._posIds[m.id] = (this._posIds[m.id]||0) + 1;
      let r = this._remotes.get(m.id);
      if(!r) return;
      r.tx = m.x; r.tz = m.z; r.tyaw = m.yaw;
    },

    attach(scene, THREE){
      this._scene = scene; this._THREE = THREE;
    },
    _syncAvatars(){
      if(!this._scene || !this._THREE) return;
      const alive = new Set();
      for(const p of this.players){
        if(p.id === this.id) continue;
        alive.add(p.id);
        let r = this._remotes.get(p.id);
        if(!r){
          // 复用单人模式已验证的模型：
          //   鬼 → 直接克隆单人那个"高大拿刀的鬼"（含 1.22 倍体型和大刀）
          //   人 → makePerson 同款人类模型
          let g = null, r_person = null;
          try{
            if(p.role === 'ghost' && typeof ghost !== 'undefined' && ghost){
              g = ghost.clone(true);
              g.visible = true;                 // 克隆会继承 visible=false（本地玩鬼时鬼模型是隐藏的）
              g.traverse(function(o){ o.visible = true; });
            } else if(typeof makePerson === 'function'){
              const mp = makePerson({ cloth: 0x39434f });
              if(mp && mp.root){ g = mp.root; r_person = mp; }
            }
          }catch(e){}
          if(!g){
            g = new this._THREE.Group();
            const body = new this._THREE.Mesh(new this._THREE.BoxGeometry(0.52, 1.05, 0.30),
              new this._THREE.MeshStandardMaterial({ color: 0x8fb4d8, roughness: .85 }));
            body.position.y = 1.05; g.add(body);
          }
          this._scene.add(g);
          r = { obj:g, person:r_person, tx:p.x||0, tz:p.z||0, tyaw:0, x:p.x||0, z:p.z||0 };
          this._remotes.set(p.id, r);
        }
        // 走/爬动画：按"待追上的距离"估算速度（纯表现，不影响同步数据）
        const gapX = r.tx - r.x, gapZ = r.tz - r.z;
        const speed = Math.hypot(gapX, gapZ) * 2.2;
        r.x += gapX * 0.25;
        r.z += gapZ * 0.25;
        r.obj.position.set(r.x, (r.hurtLevel || 0) >= 2 ? 0.22 : 0, r.z);   // 倒地时高度要压下去
        // 收到的就是对方模型真实朝向（模型约定），直接用
        const want = r.tyaw || 0;
        r.obj.rotation.y += ((want - r.obj.rotation.y + Math.PI*3) % (Math.PI*2) - Math.PI) * 0.2;
        if(r.person && r.person.update){
          const downed = (r.hurtLevel || 0) >= 2;
          if(speed < 0.05){ r.walkPhase = 0; }
          r.walkPhase = (r.walkPhase || 0) + Math.min(speed, 4) * (downed ? 0.12 : 0.22);
          r.person.update(r.walkPhase, downed ? Math.min(speed, 1.6) : Math.min(speed, 4), !downed && speed > 3.4);
        }else if(speed > 0.05){
          // 鬼的远程模型是静态 Group：移动时给个轻微起伏当"走"
          r.walkPhase = (r.walkPhase || 0) + speed * 0.15;
          r.obj.position.y += Math.abs(Math.sin(r.walkPhase)) * Math.min(0.06, speed * 0.012);
        }
      }
      for(const [id,r] of this._remotes){
        if(!alive.has(id)){
          try{
            if(window.__disposeSubtree) window.__disposeSubtree(r.obj);
            else {
              this._scene.remove(r.obj);
              r.obj.traverse(function(o){
                if(o.geometry && o.geometry.dispose) o.geometry.dispose();
                if(o.material){
                  const ms = Array.isArray(o.material) ? o.material : [o.material];
                  for(const m of ms){ for(const k in m){ const v = m[k]; if(v && v.isTexture && v.dispose) v.dispose(); } if(m.dispose) m.dispose(); }
                }
              });
            }
          }catch(e){}
          this._remotes.delete(id);
        }
      }
    },

    tick(player){
      if(!this.connected) return;
      // 玩鬼的时候，自己操作的是 GV（鬼视角相机），要发鬼的位置，否则别人看到你站在 0,0
      let px = player.x, pz = player.z, pyaw = player.yaw;
      try{ if(window.GV && GV.on){ px = GV.x; pz = GV.z; } }catch(e){}
      // yaw 用"模型约定"（正面 +Z），远程端直接套用，不再自己加偏移
      try{ if(typeof window.__modelYaw === 'function') pyaw = window.__modelYaw(); }catch(e){}
      this.sendPos(px, pz, pyaw);
      this._syncAvatars();
    }
  };
  window.Net = Net;
})();
