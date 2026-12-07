// 柜台本地 HTTP API（node:http，零依赖）。
// 所有写操作走 HandoverService；业务阻断返回 409 + 结构化 blockers，参数错误 400。

import http from 'node:http';
import { DomainError } from './domain.mjs';

const CONSOLE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>共享维修间 · 本地交接台</title>
<style>
:root{--bg:#f4f6f8;--card:#fff;--ink:#1f2933;--muted:#64748b;--line:#dde3ea;--ok:#15803d;--warn:#b45309;--bad:#b91c1c;--brand:#0f5e63}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--ink)}
header{background:var(--brand);color:#fff;padding:12px 20px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header h1{font-size:17px;margin:0;font-weight:600}header .dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#7dd3fc;margin-right:6px}
main{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:14px;padding:16px;max-width:1280px;margin:auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;box-shadow:0 1px 2px rgba(15,23,42,.04)}
.card h2{font-size:14px;margin:0 0 10px;color:var(--brand);border-bottom:1px solid var(--line);padding-bottom:6px}
label{display:block;font-size:12px;color:var(--muted);margin:6px 0 2px}
input,select{width:100%;padding:7px 9px;border:1px solid var(--line);border-radius:6px;font-size:13px}
button{margin-top:10px;padding:7px 14px;border:0;border-radius:6px;background:var(--brand);color:#fff;cursor:pointer;font-size:13px}
button.sec{background:#475569}button.ghost{background:#e2e8f0;color:var(--ink)}
button:hover{filter:brightness(1.08)}
pre{background:#0f172a;color:#d7e3f4;padding:10px;border-radius:8px;max-height:260px;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-all}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
.row{display:flex;gap:8px}.row>*{flex:1}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;margin:1px}
.b-ok{background:#dcfce7;color:var(--ok)}.b-warn{background:#fef3c7;color:var(--warn)}.b-bad{background:#fee2e2;color:var(--bad)}.b-mut{background:#e2e8f0;color:var(--muted)}
table{width:100%;border-collapse:collapse;font-size:12px}td,th{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left}
</style></head><body>
<header><h1>🛠 共享维修间 · 电子纸工具柜本地交接台</h1>
<span><span class="dot" id="devDot"></span><span id="devStatus">设备连接中…</span></span>
<span>中心：<b id="centerStatus">-</b></span><span id="clock"></span></header>
<main>
<section class="card"><h2>① 新件现场寄存（新件号）</h2>
<label>件号 assetId</label><input id="inAsset" value="new-L">
<label>尺寸</label><select id="inSize"><option value="tool">普通</option><option value="long" selected>长件（仅长格 n1/n2）</option></select>
<label>重量 kg（可选）</label><input id="inWeight" type="number" step="0.01" value="12.4">
<label>回执号（可选，默认 loan-件号）</label><input id="inReceipt" placeholder="loan-new-L">
<button onclick="act('intake')">登记寄存</button>
<button class="ghost" onclick="loadPlan()">查看分配方案</button>
<pre id="out-intake">尚未操作</pre></section>

<section class="card"><h2>② 格位分配 / 换格</h2>
<label>回执 receiptId</label><input id="trReceipt" value="old-A">
<label>源格（留空取当前指示）</label><input id="trFrom" value="n1">
<label>目标格</label><input id="trTo" value="e1">
<label>终端身份 terminal</label><input id="trTerminal" value="left">
<button onclick="act('transfer')">发起换格（下发目标屏+通知终端）</button>
<div class="row"><button class="sec" onclick="act('confirmMove')">登记终端 move-received</button>
<button class="sec" onclick="act('unlock')">开该格锁</button></div>
<pre id="out-transfer">尚未操作</pre></section>

<section class="card"><h2>③ 临时纸质屏（冷天遮旧屏）</h2>
<label>遮盖屏</label><select id="cvScreen"><option value="old7">old7（老整页）</option><option value="new8">new8（新分区）</option></select>
<label>纸屏编号</label><input id="cvNumber" type="number" value="1">
<label>有效起 / 止（逻辑时钟）</label><div class="row"><input id="cvFrom" type="number" value="16"><input id="cvUntil" type="number" value="42"></div>
<button onclick="act('cover')">放置纸质临时屏</button>
<label>纸屏为哪笔领用出指示（surface=paper）</label>
<div class="row"><input id="ppReceipt" value="loan-new-L"><input id="ppBay" value="n1"></div>
<button class="sec" onclick="act('paperDirect')">用纸屏下发明确指示（待光学核验）</button>
<pre id="out-cover">尚未操作</pre></section>

<section class="card"><h2>④ 领取（三要素同交易校验）</h2>
<label>回执</label><input id="pkReceipt" value="loan-new-L">
<label>终端 / 操作员</label><input id="pkTerminal" value="right-shift">
<button onclick="act('intent')">建立领取意图并评估闸门</button>
<button onclick="act('complete')">凭新鲜证据完成领取</button>
<button class="ghost" onclick="queryHistory()">回看该回执历史</button>
<pre id="out-pickup">尚未操作</pre></section>

<section class="card"><h2>⑤ 中心链路与对账（晚班离线）</h2>
<div class="row"><button onclick="center(true)">中心恢复/在线</button><button class="sec" onclick="center(false)">模拟中心不可达</button></div>
<button onclick="act('reconcile')">对照显示字/取走记录/有效格位对账</button>
<button class="ghost" onclick="act('sync')">推送本地台账到中心</button>
<pre id="out-center">尚未操作</pre></section>

<section class="card" style="grid-column:1/-1"><h2>现场状态（自动刷新）</h2>
<div id="tables"></div><pre id="out-state">加载中…</pre></section>
</main>
<script>
const $=id=>document.getElementById(id);
async function api(path,body){const r=await fetch(path,{method:body?'POST':'GET',headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});const text=await r.text();let j;try{j=JSON.parse(text)}catch{j=text}if(!r.ok){throw Object.assign(new Error('HTTP '+r.status),{data:j})}return j}
function show(id,v){$(id).textContent=typeof v==='string'?v:JSON.stringify(v,null,2)}
async function act(kind){try{
 if(kind==='intake'){const b={assetId:$('inAsset').value,size:$('inSize').value,weight:Number($('inWeight').value)||null};if($('inReceipt').value)b.receiptId=$('inReceipt').value;show('out-intake',await api('/api/intake',b));}
 if(kind==='plan'){show('out-intake',await api('/api/plan?assetId='+encodeURIComponent($('inAsset').value)));}
 if(kind==='transfer'){show('out-transfer',await api('/api/transfers',{receiptId:$('trReceipt').value,fromBay:$('trFrom').value||null,toBay:$('trTo').value,terminal:$('trTerminal').value}));}
 if(kind==='confirmMove'){show('out-transfer',await api('/api/transfers/confirm',{receiptId:$('trReceipt').value,terminal:$('trTerminal').value,bay:$('trTo').value}));}
 if(kind==='unlock'){show('out-transfer',await api('/api/bays/'+encodeURIComponent($('trFrom').value||$('trTo').value)+'/unlock',{receiptId:$('trReceipt').value,terminal:$('trTerminal').value}));}
 if(kind==='cover'){show('out-cover',await api('/api/covers',{screenId:$('cvScreen').value,paperNumber:Number($('cvNumber').value),from:Number($('cvFrom').value),until:Number($('cvUntil').value)}));}
 if(kind==='paperDirect'){const st=await api('/api/state');const cover=[...st.covers].reverse().find(c=>c.screenId==='old7'&&!c.removedAt);show('out-cover',await api('/api/directions',{receiptId:$('ppReceipt').value,bayId:$('ppBay').value,surface:'paper',coverId:cover?.id}));}
 if(kind==='intent'){show('out-pickup',await api('/api/pickups/intent',{receiptId:$('pkReceipt').value,terminal:$('pkTerminal').value||null}));}
 if(kind==='complete'){show('out-pickup',await api('/api/pickups/complete',{receiptId:$('pkReceipt').value,waitMs:4000}));}
 if(kind==='reconcile'){show('out-center',await api('/api/reconcile',{}));}
 if(kind==='sync'){show('out-center',await api('/api/sync',{}));}
}catch(e){const box=e.data?.error?e.data.error:String(e);const id=kind==='intake'||kind==='plan'?'out-intake':kind==='transfer'||kind==='confirmMove'||kind==='unlock'?'out-transfer':kind==='cover'||kind==='paperDirect'?'out-cover':kind==='intent'||kind==='complete'?'out-pickup':'out-center';$(id).innerHTML='<span class="bad">'+(box.code?box.code+': ':'')+(box.message||e.message)+'</span>';const bl=box.details?.blockers||box.blockers;if(bl)$(id).textContent+='\\n'+JSON.stringify(bl,null,2);}}
async function queryHistory(){show('out-pickup',await api('/api/pickups/'+encodeURIComponent($('pkReceipt').value)));}
async function center(on){show('out-center',await api('/api/center/status',{online:on}));}
async function refresh(){try{const s=await api('/api/state');show('out-state',s);$('clock').textContent='逻辑时钟 t='+s.clock;
 const dev=await api('/api/devices');const rows=Object.values(dev);$('devStatus').textContent=rows.map(d=>d.id+':'+(d.online?'在线':'离线')+'/boot'+d.boot).join('  ');$('devDot').style.background=rows.every(d=>d.online)?'#86efac':'#fca5a5';
 $('centerStatus').textContent=s.centerOnline?'可达':'不可达（本地晚班模式）';$('centerStatus').className=s.centerOnline?'ok':'warn';
 let h='<table><tr><th>格口</th><th>区域/屏</th><th>长格</th><th>最新托盘</th><th>门</th></tr>';
 for(const b of s.bays){h+='<tr><td><b>'+b.id+'</b></td><td>'+b.area+' / '+b.screenId+'</td><td>'+(b.long?'是':'')+'</td><td>'+(b.physical?b.physical.tags.join(',')+' @'+b.physical.at+' ('+b.physical.weight+'kg)':'-')+'</td><td>'+(b.door?((b.door.unlatched?'开':'关')+' @'+b.door.at+(b.door.bootConsistent?' ✓代次一致':' ⚠锁代次不符')):'-')+'</td></tr>';}
 h+='</table><h2 style="margin:10px 0 4px">有效授权</h2><table><tr><th>回执</th><th>件</th><th>位置槽</th><th>状态</th><th>光学</th></tr>';
 for(const a of s.authorizations){h+='<tr><td>'+a.receiptId+'</td><td>'+a.assetId+'</td><td>'+a.slot+'</td><td><span class="badge b-'+(a.state==='active'||a.state==='directing'?'ok':a.state==='released'?'warn':'mut')+'">'+a.state+'</span></td><td>'+(a.opticalConfirmed?'是':'否')+'</td></tr>';}
 h+='</table>';$('tables').innerHTML=h;
}catch(e){$('devStatus').textContent='API 不可用';} }
setInterval(refresh,1000);refresh();
</script></body></html>`;

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function readBody(req) {
  return await new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; if (data.length > 1_000_000) reject(new Error('请求体过大')); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (err) { reject(new DomainError('BAD_JSON', '请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

export function createApiServer(service, { port = 0, host = '127.0.0.1', controller = null } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;
    try {
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(CONSOLE_HTML);
      }
      if (req.method === 'GET' && path === '/api/health') {
        return sendJson(res, 200, { ok: true, clock: service.engine.clock, uptime: process.uptime() });
      }
      if (req.method === 'GET' && path === '/api/state') return sendJson(res, 200, service.state());
      if (req.method === 'GET' && path === '/api/devices') return sendJson(res, 200, service.devices());

      if (req.method === 'GET' && path === '/api/plan') {
        return sendJson(res, 200, service.planAllocation({ assetId: url.searchParams.get('assetId'), size: url.searchParams.get('size') ?? undefined }));
      }

      if (req.method === 'GET' && path.startsWith('/api/pickups/')) {
        const receiptId = decodeURIComponent(path.slice('/api/pickups/'.length));
        return sendJson(res, 200, service.pickupHistory(receiptId));
      }
      if (req.method === 'GET' && path.startsWith('/api/screens/') && path.endsWith('/history')) {
        const screenId = decodeURIComponent(path.slice('/api/screens/'.length, -'/history'.length));
        return sendJson(res, 200, service.screenHistory(screenId));
      }
      if (req.method === 'GET' && path === '/api/observations') {
        const kind = url.searchParams.get('kind');
        const obs = service.engine.observations.filter((o) => !kind || o.kind === kind).slice(-200);
        return sendJson(res, 200, { observations: obs });
      }
      if (req.method === 'GET' && path === '/api/center/state') {
        return sendJson(res, 200, { centerOnline: service.engine.centerOnline, pendingOutbox: service.engine.outbox.length, centerRecords: service.center.records.length });
      }
      if (req.method === 'GET' && path === '/api/bench/requests') {
        if (!controller) return sendJson(res, 404, { error: { code: 'NO_CONTROLLER', message: '当前服务未连接台架控制端' } });
        return sendJson(res, 200, await controller.requests());
      }

      // ---- 写操作 ----
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};

      if (req.method === 'POST' && path === '/api/intake') return sendJson(res, 201, await service.registerIntake(body));
      if (req.method === 'POST' && path === '/api/allocate') return sendJson(res, 201, service.allocate(body));
      if (req.method === 'POST' && path === '/api/groups/plan') return sendJson(res, 200, service.planGroup(body));
      if (req.method === 'POST' && path === '/api/directions') return sendJson(res, 201, await service.direct(body));
      if (req.method === 'POST' && path === '/api/covers') return sendJson(res, 201, service.placeCover(body));
      if (req.method === 'POST' && path === '/api/transfers') return sendJson(res, 201, await service.requestTransfer(body));
      if (req.method === 'POST' && path === '/api/transfers/confirm') return sendJson(res, 201, service.confirmMoveReceived(body));
      if (req.method === 'POST' && path === '/api/pickups/intent') return sendJson(res, 201, service.startPickup(body));
      if (req.method === 'POST' && path === '/api/pickups/complete') return sendJson(res, 200, await service.completePickup(body));
      if (req.method === 'POST' && path === '/api/pickups/execute') {
        const result = await service.executePickup(body);
        return sendJson(res, 200, result);
      }
      if (req.method === 'POST' && path === '/api/center/status') return sendJson(res, 200, service.setCenterOnline(body.online !== false));
      if (req.method === 'POST' && path === '/api/sync') return sendJson(res, 200, service.flushOutbox());
      if (req.method === 'POST' && path === '/api/reconcile') return sendJson(res, 200, service.reconcile(body.center ?? null));

      const unlockMatch = path.match(/^\/api\/bays\/([^/]+)\/(unlock|lock)$/);
      if (req.method === 'POST' && unlockMatch) {
        const bayId = decodeURIComponent(unlockMatch[1]);
        const result = unlockMatch[2] === 'unlock' ? await service.unlockBay({ ...body, bayId }) : await service.lockBay({ ...body, bayId });
        return sendJson(res, 201, result);
      }

      if (req.method === 'POST' && path === '/api/bench/control' && controller) {
        const reply = await controller.call(body);
        return sendJson(res, 200, reply);
      }

      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `无此路由 ${req.method} ${path}` } });
    } catch (err) {
      if (err instanceof DomainError) {
        const status = ['BAD_REQUEST', 'BAD_JSON', 'UNKNOWN_BAY', 'UNKNOWN_ASSET', 'UNKNOWN_RECEIPT', 'UNKNOWN_SCREEN', 'UNKNOWN_COVER', 'NO_TRANSFER', 'NO_PICKUP_SESSION', 'ASSET_EXISTS', 'SAME_BAY', 'SPLIT_NOT_SUPPORTED', 'COVER_NOT_ALLOWED', 'COVER_ALREADY_PLACED'].includes(err.code) ? 400 : 409;
        return sendJson(res, status, { error: { code: err.code, message: err.message, details: err.details } });
      }
      return sendJson(res, 500, { error: { code: 'INTERNAL', message: err.message } });
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        host,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}
