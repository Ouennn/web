const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_MESSAGES = 200;

let messages = [];   // 弹幕列表（仅存内存，重启即清空）
let clients = [];    // 大屏/手机端的 SSE 连接
let lottery = { pool: [], rounds: [] };   // 抽奖：报名池 + 已完成的轮次

// ---------- 工具函数 ----------

function lanIPs() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const iface of nets[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  // 优先选择常见内网网段（192.168 / 10 / 172.16-31）
  ips.sort((a, b) => {
    const rank = ip =>
      /^192\.168\./.test(ip) ? 0 :
      /^10\./.test(ip) ? 1 :
      /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
    return rank(a) - rank(b);
  });
  return ips;
}

function pickLanIP() {
  const ips = lanIPs();
  return ips[0] || '127.0.0.1';
}

const NICK_COLORS = ['#ffd766', '#ff8a8a', '#7fe3ff', '#a8ff9e', '#ff9ef0', '#ffb45e'];

function randomColor() {
  return NICK_COLORS[Math.floor(Math.random() * NICK_COLORS.length)];
}

// 去掉控制字符并 trim
function sanitize(s) {
  return String(s || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Fisher-Yates 洗牌（不修改原数组）
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 已中奖者的 id 集合（同一人不会重复中奖）
function lotteryWonIds() {
  const ids = new Set();
  for (const r of lottery.rounds) for (const w of r.winners) ids.add(w.id);
  return ids;
}

function broadcastLottery() {
  broadcast('lottery', { pool: lottery.pool, rounds: lottery.rounds });
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    try { c.res.write(payload); } catch (e) { /* 连接已断开，忽略 */ }
  }
}

// ---------- 静态文件 ----------

const STATIC_ROUTES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/phone': 'phone.html',
  '/phone.html': 'phone.html',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(res, file) {
  fs.readFile(path.join(PUBLIC_DIR, file), (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 not found');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------- 请求体解析 ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooBig = false;
    req.on('data', c => {
      if (tooBig) return;
      body += c;
      if (body.length > 100000) { tooBig = true; body = ''; }
    });
    req.on('end', () => tooBig ? reject(new Error('too large')) : resolve(body));
    req.on('error', reject);
  });
}

// ---------- 服务器 ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // 大屏/手机端获取服务器信息 + 二维码
  if (pathname === '/api/info') {
    const ip = pickLanIP();
    const phoneUrl = `http://${ip}:${PORT}/phone`;
    const lotteryUrl = `http://${ip}:${PORT}/phone#lottery`;
    const qrOpts = { width: 320, margin: 1, color: { dark: '#1a1a1a', light: '#ffffff' } };
    let qrDataUrl = null, lotteryQrDataUrl = null;
    try { qrDataUrl = await QRCode.toDataURL(phoneUrl, qrOpts); } catch (e) { /* 二维码生成失败时，前端显示文字网址兜底 */ }
    try { lotteryQrDataUrl = await QRCode.toDataURL(lotteryUrl, qrOpts); } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ip, port: Number(PORT), phoneUrl, qrDataUrl, lotteryUrl, lotteryQrDataUrl }));
    return;
  }

  // SSE 实时推送
  if (pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    res.write(`event: init\ndata: ${JSON.stringify({ messages, lottery })}\n\n`);
    clients.push({ res });
    const keepAlive = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 20000);
    req.on('close', () => {
      clearInterval(keepAlive);
      clients = clients.filter(c => c.res !== res);
    });
    return;
  }

  // 获取当前弹幕列表
  if (pathname === '/api/messages' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(messages));
    return;
  }

  // 清屏
  if (pathname === '/api/messages' && req.method === 'DELETE') {
    messages = [];
    broadcast('clear', {});
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 发送弹幕
  if (pathname === '/api/send' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) {
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '内容过长' }));
      return;
    }
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch (e) { parsed = {}; }

    const nick = sanitize(parsed.nick).slice(0, 20);
    const text = sanitize(parsed.text).slice(0, 60);
    if (!text) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '内容不能为空' }));
      return;
    }

    const msg = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      nick: nick || '匿名',
      text,
      color: randomColor(),
      time: Date.now(),
    };
    messages.push(msg);
    if (messages.length > MAX_MESSAGES) messages = messages.slice(-MAX_MESSAGES);
    broadcast('message', msg);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, msg }));
    return;
  }

  // ===== 抽奖 =====

  // 报名抽奖（同一设备重复报名会更新昵称，而非新增）
  if (pathname === '/api/lottery/join' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) {
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '内容过长' }));
      return;
    }
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch (e) { parsed = {}; }

    const nick = sanitize(parsed.nick).slice(0, 20);
    if (!nick) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '请填写名字' }));
      return;
    }
    const id = sanitize(parsed.id).slice(0, 40) || genId();
    const existing = lottery.pool.find(p => p.id === id);
    if (existing) {
      existing.nick = nick;
    } else {
      lottery.pool.push({ id, nick, time: Date.now() });
    }
    broadcastLottery();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, entry: { id, nick } }));
    return;
  }

  // 抽奖（滚动定格动画由大屏端做，这里负责随机抽取 + 记录 + 广播）
  if (pathname === '/api/lottery/draw' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) {
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '内容过长' }));
      return;
    }
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch (e) { parsed = {}; }

    const name = sanitize(parsed.name).slice(0, 20) || '幸运抽奖';
    let count = parseInt(parsed.count, 10);
    if (!Number.isFinite(count)) count = 1;
    count = Math.max(1, Math.min(99, count));

    const won = lotteryWonIds();
    const eligible = lottery.pool.filter(p => !won.has(p.id));
    if (eligible.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '奖池为空，无人可抽' }));
      return;
    }

    const n = Math.min(count, eligible.length);
    const winners = shuffle(eligible).slice(0, n).map(p => ({ id: p.id, nick: p.nick }));
    const round = { id: genId(), name, count: n, winners, time: Date.now() };
    lottery.rounds.push(round);
    broadcastLottery();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, round, note: n < count ? `奖池剩余人数不足，已抽出全部 ${n} 人` : null }));
    return;
  }

  // 重置抽奖（清空报名池与中奖记录）
  if (pathname === '/api/lottery' && req.method === 'DELETE') {
    lottery = { pool: [], rounds: [] };
    broadcastLottery();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 移除单个报名（主持人纠正错误昵称 / 重复报名）
  if (pathname.startsWith('/api/lottery/join/') && req.method === 'DELETE') {
    let id;
    try { id = decodeURIComponent(pathname.slice('/api/lottery/join/'.length)); } catch (e) { id = ''; }
    const before = lottery.pool.length;
    lottery.pool = lottery.pool.filter(p => p.id !== id);
    if (lottery.pool.length === before) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未找到该报名' }));
      return;
    }
    broadcastLottery();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 静态页面
  if (req.method === 'GET' && STATIC_ROUTES[pathname]) {
    serveStatic(res, STATIC_ROUTES[pathname]);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(PORT, () => {
  const ips = lanIPs();
  console.log('==============================================');
  console.log('  普泰法尔 2026 新春年会 · 弹幕上墙');
  console.log('==============================================');
  console.log(`  大屏端:  http://localhost:${PORT}`);
  console.log(`  手机端:  http://localhost:${PORT}/phone`);
  for (const ip of ips) {
    console.log(`  局域网:  http://${ip}:${PORT}  （手机连此网段）`);
  }
  console.log('  手机连同一 WiFi，扫大屏右下角二维码参与');
  console.log('==============================================');
});
