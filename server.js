/* 恐怖走廊 · 局域网主机（第二步：抢鬼 + 换位 + 最少两个真人）
   启动：node server.js
   自己开：http://localhost:8080/?mp=1&name=你的名字
   朋友开：http://<本机局域网IP>:8080/?mp=1&name=他的名字

   角色规则
   - 5 个位置：0 号是鬼，1~4 号是人类
   - 进房自动分配：第一个进的是鬼，其余是人类
   - 点「空位」= 直接搬过去（抢鬼）
   - 点「有人占着的位置」= 发交换申请，对方同意才换
   - 最少 2 个真人（1 鬼 + 1 人类）才能开局，绝不补 AI
*/
const http = require('http');
const fs   = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = 8080;
const ROOT = __dirname;
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8',
               '.css':'text/css; charset=utf-8', '.png':'image/png', '.jpg':'image/jpeg',
               '.jpeg':'image/jpeg', '.mp3':'audio/mpeg', '.wav':'audio/wav', '.json':'application/json' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/debug') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      players: [...players.values()].map(x => ({ id:x.id, name:x.name, slot:x.slot, rs:x.ws.readyState, x:+x.x.toFixed(1), z:+x.z.toFixed(1) })),
      posSent: global.__posSent||0, posLast: global.__posLast||0
    }));
  }
  if (p === '/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify([...players.values()].map(x => ({
      id: x.id, name: x.name, slot: x.slot, x: +x.x.toFixed(1), z: +x.z.toFixed(1)
    }))));
  }
  if (p === '/') p = '/index.editor.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('no'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(buf);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });
let nextId = 1;
const cidToId = new Map();      // 同一个浏览器(标签页)刷新后沿用同一个 id，避免映射错位
const players = new Map();          // id -> {id,name,slot,x,z,yaw,ready,ws}
const world = { door:{}, cab:{}, item:{}, hurt:{} };   // 门/柜/道具的状态（主机权威）
let pending = null;
let roomStarted = false;   // 房主已点开始，等待全员就绪                 // {fromId,toId} 一次只允许一个交换申请
let collected = [];            // 已收集的钥匙颜色（唯一色，只增不减，死亡不掉）
let doorUnlocked = false;      // 是否已集齐 3 色 → 安全门解锁
const escapedSet = new Set();  // 本局成功撤离的人（人退出也不丢，鬼胜负靠它）

// 快照广播：每 100ms 把所有人的位置发给所有人（点对点转发偶尔会漏，这个稳）
setInterval(() => {
  if (!players.size) return;
  const ps = [...players.values()].map(p => [p.id, +(+p.x).toFixed(2), +(+p.z).toFixed(2), +(+p.yaw).toFixed(2), p.slot]);
  broadcast({ t: 'snap', ps: ps });
}, 100);

const SLOTS = 5;                    // 0=鬼，1..4=人类
const RESCUE_RANGE = 2.0;           // 救人距离上限（米）
const RESCUE_DURATION = 6.0;        // 长按秒数
const RESCUE_TICK = 0.1;            // 服务端每 0.1 秒推进一次

// 服务端唯一负责救援进度：客户端只发"开始/松开"，不自己算
setInterval(() => {
  for (const p of players.values()) {
    if (p.rescuing == null) continue;
    const t = players.get(p.rescuing);
    let stop = false;
    if (!t || t.hurt !== 2 || t.dead) stop = true;
    else if (p.dead || (p.hurt != null && p.hurt >= 2)) stop = true;
    else {
      const dd = Math.hypot((p.x||0)-(t.x||0), (p.z||0)-(t.z||0));
      if (dd > RESCUE_RANGE) stop = true;          // 走远立即断
    }
    if (stop) {
      broadcast({ t:'rescue', phase:'stop', rescuer:p.id, target:p.rescuing });
      p.rescuing = null; p.rescueProgress = 0;
      continue;
    }
    p.rescueProgress = (p.rescueProgress || 0) + RESCUE_TICK;
    if (p.rescueProgress >= RESCUE_DURATION - 1e-6) {   // 浮点 0.1*60 会差一点，留 1e-6 容差
      t.hurt = 1; t.revived = true; t.dead = false;   // 救起 = 断臂（一条命）
      world.hurt[t.id] = 1;
      broadcast({ t:'rescue', phase:'done', rescuer:p.id, target:t.id, duration:RESCUE_DURATION });
      broadcast({ t:'world', kind:'hurt', idx:t.id, val:1 });
      p.rescuing = null; p.rescueProgress = 0;
    } else {
      broadcast({ t:'rescue', phase:'progress', rescuer:p.id, target:p.rescuing, progress:p.rescueProgress, duration:RESCUE_DURATION });
    }
  }
}, Math.round(RESCUE_TICK * 1000));
const roleOf = (slot) => (slot === 0 ? 'ghost' : 'human');

function freeSlot() {
  const used = new Set([...players.values()].map(p => p.slot));
  for (let i = 0; i < SLOTS; i++) if (!used.has(i)) return i;
  return -1;
}
function fixHumanWanted() {
  const list = [...players.values()];
  if (list.length < 1) return false;
  const g = list.find(p => p.slot === 0);
  if (!g || g.want !== 'human') return false;
  const used = new Set(list.map(p => p.slot));
  for (let i = 1; i < SLOTS; i++) {
    if (!used.has(i)) { g.slot = i; return true; }
  }
  return false;
}
function ensureGhost() {
  try { fixHumanWanted(); } catch (e) {}
  const list = [...players.values()];
  if (list.length < 2) return false;          // 一个人时不定鬼位，等他当面摆/等人进来
  if (list.some(p => p.slot === 0)) return false;
  const cand = list.filter(p => p.want !== 'human');
  const first = (cand.length ? cand : list).sort((a, b) => a.id - b.id)[0];
  first.slot = 0;
  return true;
}
// 个人胜负独立：A 撤离 A 赢；B 没撤（死或活）B 输。鬼只有"全部杀光"才赢，有人撤离就输。
function checkSettlement(){
  const humans = [...players.values()].filter(p => p.slot > 0);
  if (!humans.length) return;
  const resolved = humans.every(p => p.dead || p.escaped);
  if (!resolved) return;                        // 还有人活着且没撤离 → 继续
  const ghostWin = escapedSet.size === 0;       // 无人生还（没人撤离过）→ 鬼胜
  roomStarted = false;
  broadcast({ t:'settle', ghostWin,
    results: humans.map(p => ({ id:p.id, name:p.name, dead:!!p.dead, escaped:!!p.escaped })) });
}
function roomState() {
  try { if (ensureGhost()) broadcast && broadcast(roomState); } catch (e) {}
  const list = [...players.values()];
  return { t: 'room', world, max: SLOTS,
    players: list.map(p => ({ id: p.id, name: p.name, slot: p.slot, role: roleOf(p.slot),
                              x: p.x, z: p.z, yaw: p.yaw, ready: !!p.ready })),
    pending: pending ? { fromId: pending.fromId, toId: pending.toId } : null,
    canStart: list.length >= 2 && list.some(p => p.slot === 0) && list.some(p => p.slot > 0) };
}
function broadcast(msg, exceptId) {
  try{ ensureGhost(); }catch(e){}
  if (msg && msg.t === 'pos') { global.__posSent = (global.__posSent||0)+1; global.__posLast = msg.id; }
  const s = JSON.stringify(msg);
  for (const p of players.values()) {
    if (exceptId && p.id === exceptId) continue;
    if (p.ws.readyState === 1) p.ws.send(s);
  }
}
function to(id, msg) {
  const p = players.get(id);
  if (p && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg));
}

// 12 秒没有任何消息 = 死连接/关掉的页面，直接移除，避免幽灵玩家抢占鬼位
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of players) {
    if (now - (p.lastSeen || 0) > 12000) {
      console.log(`[x] #${id} 超时移除`);
      try { p.ws.terminate(); } catch (e) {}
      players.delete(id);
      if (pending && (pending.fromId === id || pending.toId === id)) pending = null;
      broadcast(roomState());
    }
  }
}, 3000);

const ALIVE = new Set();
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.__alive === false) { try{ ws.terminate(); }catch(e){} continue; }
    ws.__alive = false;
    try{ ws.ping(); }catch(e){}
  }
}, 5000);
wss.on('connection', (ws) => {
  ws.__alive = true;
  ws.on('pong', () => { ws.__alive = true; });
  const id = nextId++;
  const slot = freeSlot();
  if (slot < 0) { ws.send(JSON.stringify({ t: 'full' })); ws.close(); return; }

  const p = { id, name: '玩家' + id, slot, x: 0, z: 0, yaw: 0, ready: false, ws, lastSeen: Date.now(),
             hurt: 0, dead: false, revived: false, rescuing: null, rescueProgress: 0 };
  players.set(id, p);
  console.log(`[+] #${id} 加入 slot=${slot}(${roleOf(slot)})，当前 ${players.size}/${SLOTS}`);

  ws.send(JSON.stringify({ t: 'welcome', id, slot, role: roleOf(slot), max: SLOTS }));
  broadcast(roomState());

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    p.lastSeen = Date.now();

    if (m.t === 'join') {
      p.name = String(m.name || p.name).slice(0, 12);
      // 同一名字重复进来（刷新页面/重开窗口）→ 踢掉旧连接，不留幽灵玩家
      if (m.cid) {
        p.cid = String(m.cid).slice(0, 24);
        // 同一个 cid 重新进来 → 沿用原来的数字 id（刷新页面不再换号）
        const oldId = cidToId.get(p.cid);
        if (oldId && oldId !== id && players.has(oldId)) {
          const oldP = players.get(oldId);
          try { oldP.ws.terminate(); } catch (e) {}     // 同一个浏览器刷新 → 踢掉旧连接
          players.delete(oldId);
          if (pending && (pending.fromId === oldId || pending.toId === oldId)) pending = null;
        }
        cidToId.set(p.cid, p.id);
      }
      // 重新进房时带上想要的阵营（开局刷新会带 role=ghost/human），按它落座
      if (m.want === 'ghost' || m.want === 'human') p.want = m.want;
      if (p.want === 'ghost' && p.slot !== 0) {
        const holder = [...players.values()].find(o => o.id !== id && o.slot === 0);
        if (!holder) {
          p.slot = 0;                       // 鬼位空着，直接坐
        } else if (holder.want !== 'ghost') {
          holder.slot = p.slot;             // 对方本来不一定要当鬼 → 互换
          p.slot = 0;
        }
      } else if (p.want === 'human' && p.slot === 0) {
        const used = new Set([...players.values()].map(o => o.slot));
        for (let i = 1; i < SLOTS; i++) if (!used.has(i)) { p.slot = i; break; }
      }
      for (const [oid, op] of players) {
        const sameCid = p.cid && op.cid && op.cid === p.cid;
        if (oid !== id && (op.name === p.name || sameCid)) {
          try { op.ws.close(); } catch (e) {}
          players.delete(oid);
        }
      }
      // id 可能刚被改回旧值，把新的 welcome 再发一次，客户端才不会拿着旧编号
      to(p.id, { t: 'welcome', id: p.id, slot: p.slot, role: roleOf(p.slot), max: SLOTS });
      broadcast(roomState());

    } else if (m.t === 'pos') {
      p.x = +m.x || 0; p.z = +m.z || 0; p.yaw = +m.yaw || 0;
      broadcast({ t: 'pos', id, x: p.x, z: p.z, yaw: p.yaw }, id);

    } else if (m.t === 'world') {
      const k = String(m.kind || '');
      if (world[k] && m.idx != null) {
        world[k][+m.idx] = m.val;
        broadcast({ t:'world', kind:k, idx:+m.idx, val:m.val }, id);
        if (k === 'hurt') {
          const hp = players.get(+m.idx);
          if (hp) hp.hurt = +m.val;
          // 救人者被打 → 立刻中断救援
          if (hp && hp.rescuing != null) {
            broadcast({ t:'rescue', phase:'stop', rescuer:hp.id, target:hp.rescuing });
            hp.rescuing = null; hp.rescueProgress = 0;
          }
          // 倒地者被打死 → 取消所有对他的救援
          if (hp && hp.dead) {
            for (const q of players.values()) {
              if (q.rescuing === hp.id) { q.rescuing = null; q.rescueProgress = 0; broadcast({ t:'rescue', phase:'stop', rescuer:q.id, target:hp.id }); }
            }
          }
        }
        // 某个人死亡（受伤等级 3）→ 触发统一结算检查
        if (k === 'hurt' && +m.val >= 3) {
          const deadP = players.get(+m.idx);
          if (deadP) deadP.dead = true;
          checkSettlement();
        }
      }
    } else if (m.t === 'mpReady') {
      p.mpReady = true;
      const list = [...players.values()];
      const allReady = list.length >= 2 && list.every(x => x.mpReady);
      if (roomStarted && allReady) {
        roomStarted = false;
        broadcast({ t: 'startPlay' });
      }
    } else if (m.t === 'holdStart') {
      const tgt = players.get(+m.target);
      if (!tgt || tgt.id === id) return;
      if (p.slot === 0) { to(id, { t:'sys', text:'鬼不能救人' }); return; }
      if (p.dead || (p.hurt != null && p.hurt >= 2)) return;
      if (p.rescuing != null) return;
      if (tgt.hurt !== 2 || tgt.dead) return;                    // 目标必须倒地且没死
      for (const q of players.values()) {
        if (q.id !== id && q.rescuing === tgt.id) { to(id, { t:'sys', text:'已经有人在救了' }); return; }
      }
      const dd = Math.hypot((p.x||0)-(tgt.x||0), (p.z||0)-(tgt.z||0));
      if (dd > RESCUE_RANGE) { to(id, { t:'sys', text:'离得太远，走近一点' }); return; }
      p.rescuing = tgt.id; p.rescueProgress = 0;
      broadcast({ t:'rescue', phase:'start', rescuer:id, target:tgt.id, duration:RESCUE_DURATION });

    } else if (m.t === 'holdStop') {
      if (p.rescuing != null) {
        broadcast({ t:'rescue', phase:'stop', rescuer:id, target:p.rescuing });
        p.rescuing = null; p.rescueProgress = 0;
      }

    } else if (m.t === 'hit') {
      const tgt = players.get(+m.to);
      if (tgt && tgt.id !== id) {
        const dd = Math.hypot((tgt.x||0) - (p.x||0), (tgt.z||0) - (p.z||0));
        if (dd <= 3.0) to(tgt.id, { t:'hit', from:id, fromName:p.name });   // 主机判定：3 米内才算命中
      }
    } else if (m.t === 'pickKey') {
      const c = String(m.color || '');
      const VALID = ['red','yellow','blue','green','purple'];
      if (p.slot === 0 || !VALID.includes(c)) return;              // 鬼不能捡钥匙
      if (collected.includes(c)) { to(id, { t:'keyDenied', color:c }); return; }   // 同一把只能一个人拿
      collected.push(c);
      broadcast({ t:'keyState', color:c, takenBy:id, collected: collected.slice() });
      if (collected.length >= 3 && !doorUnlocked) {
        doorUnlocked = true;
        broadcast({ t:'doorUnlocked', collected: collected.slice() });   // 解锁安全门，不是结算
      }
    } else if (m.t === 'escaped') {
      // 人类走到已解锁的安全门，长按 E 3 秒后上报撤离成功
      if (p.slot === 0 || p.escaped || p.dead) return;
      if (!doorUnlocked) { to(id, { t:'sys', text:'安全门还没解锁' }); return; }
      p.escaped = true; escapedSet.add(id);
      broadcast({ t:'playerEscaped', id });
      checkSettlement();
    } else if (m.t === 'escape') {
      // 人类带钥匙从安全门撤离 → 人类胜利，广播给所有人
      if (p.slot > 0) broadcast({ t: 'over', winner: 'human' });
    } else if (m.t === 'leave') {
      // 鬼退出：这局结束，人类判胜
      if (p.slot === 0) broadcast({ t: 'over', winner: 'human' });
    } else if (m.t === 'ready') {
      p.ready = !!m.ready;
      broadcast(roomState());

    } else if (m.t === 'pick') {
      const target = +m.slot;
      if (!(target >= 0 && target < SLOTS) || target === p.slot) return;
      const occ = [...players.values()].find(q => q.slot === target);
      if (!occ) {
        // 鬼位不能空着：但"明确要当人类"的人不受这条限制
        if (p.slot === 0 && players.size > 1 && p.want !== 'human') {
          to(id, { t: 'sys', text: '鬼位不能空着：请点某个玩家向他发交换申请' });
          return;
        }
        p.slot = target; pending = null;
        broadcast(roomState());
        broadcast({ t: 'sys', text: `${p.name} 换到了 ${target === 0 ? '鬼' : '人类 ' + target} 位` });
      } else {
        if (pending) { to(id, { t: 'sys', text: '已有交换申请在处理中，稍等' }); return; }
        pending = { fromId: id, toId: occ.id };
        to(occ.id, { t: 'swapReq', fromId: id, fromName: p.name, toSlot: target });
        to(id, { t: 'sys', text: `已向 ${occ.name} 申请交换，等他同意` });
        broadcast(roomState());
      }

    } else if (m.t === 'swapAns') {
      if (!pending || pending.toId !== id) return;
      const from = players.get(pending.fromId);
      if (from && m.accept) {
        const s = from.slot; from.slot = p.slot; p.slot = s;
        broadcast({ t: 'sys', text: `${from.name} 和 ${p.name} 交换了位置` });
      } else if (from) {
        to(from.id, { t: 'sys', text: `${p.name} 拒绝了交换` });
      }
      pending = null;
      broadcast(roomState());

    } else if (m.t === 'cancelSwap') {
      if (pending && pending.fromId === id) {
        pending = null; to(id, { t: 'sys', text: '已取消交换申请' }); broadcast(roomState());
      }

    } else if (m.t === 'start') {
      const st = roomState();
      if (!st.canStart) { to(id, { t: 'sys', text: '至少要 2 个真人（1 鬼 + 1 人类）' }); return; }
      const host = [...players.values()].sort((a, b) => a.id - b.id)[0];
      if (host.id !== id) { to(id, { t: 'sys', text: '只有房主能开始' }); return; }
      roomStarted = true;
      // 整局状态清零：门/柜/钥匙/受伤/救援进度 + 每个人的生死
      world.door = {}; world.cab = {}; world.item = {}; world.hurt = {};
      for (const q of players.values()) {
        q.mpReady = false;
        q.hurt = 0; q.dead = false; q.revived = false;
        q.rescuing = null; q.rescueProgress = 0;
      }
      const seed = (Math.random() * 8) | 0;
      // 钥匙：颜色/数量由每张地图原有的「钥匙点」决定，客户端读地图配置；
      // 服务端只负责"哪些颜色被收集 → 集齐 3 色 → 门解锁"
      collected = []; doorUnlocked = false; escapedSet.clear();
      for (const q of players.values()) { q.escaped = false; }
      broadcast({ t: 'start', seed,
        players: [...players.values()].map(q => ({ id: q.id, slot: q.slot, role: roleOf(q.slot), name: q.name })) });
    }
  });

  ws.on('close', () => {
    players.delete(id);
    if (pending && (pending.fromId === id || pending.toId === id)) pending = null;
    try { checkSettlement(); } catch(e) {}
    if (players.size === 0) {
      world.door = {}; world.cab = {}; world.item = {}; world.hurt = {};
      collected = []; doorUnlocked = false; escapedSet.clear();
      roomStarted = false; cidToId.clear(); pending = null;
    }
    if (roomStarted) {
      const list = [...players.values()];
      if (list.length >= 2 && list.every(x => x.mpReady)) { roomStarted = false; broadcast({ t: 'startPlay' }); }
    }
    console.log(`[-] #${id} 离开，当前 ${players.size}/${SLOTS}`);
    broadcast(roomState());
  });
});

server.listen(PORT, () => {
  console.log('房间已开：');
  console.log('  本机：http://localhost:' + PORT + '/?mp=1&name=主机');
  const nets = require('os').networkInterfaces();
  for (const name in nets) for (const n of nets[name]) {
    if (n.family === 'IPv4' && !n.internal) console.log('  朋友：http://' + n.address + ':' + PORT + '/?mp=1&name=朋友');
  }
  console.log('规则：0 号是鬼，1~4 号是人类；点空位=搬过去，点有人=发交换申请，对方同意才换。');
});
