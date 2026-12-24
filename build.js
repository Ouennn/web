// 构建脚本：把名单/头像/奖品图/背景/字体 全部内嵌进单文件 lottery.html
// 用法：node build.js
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const XLSX = require('xlsx');

const DIR = __dirname;
const TPL = path.join(DIR, 'lottery.template.html');
const OUT = path.join(DIR, 'lottery.html');

// 去掉英文与空白，只保留中文（用于名单与头像文件名匹配）
function zhOnly(s) {
  return String(s || '').replace(/[A-Za-z0-9\s]+/g, '').trim();
}

// 并发受限的 map
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function toB64(buf) { return Buffer.from(buf).toString('base64'); }

// 1) 读取名单（Excel，第一列，去掉表头「姓名」）
function readNames() {
  const wb = XLSX.readFile(path.join(DIR, '人员名单.xlsx'));
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  const names = [];
  for (const r of rows) {
    const z = zhOnly(r[0]);
    if (z && z !== '姓名') names.push(z);
  }
  return names;
}

// 2) 头像：读 头像/ 目录，按「中文名 == 文件名」匹配
function listAvatars() {
  const d = path.join(DIR, '头像');
  return fs.readdirSync(d).filter(f => /\.(png|jpe?g|webp)$/i.test(f)).map(f => ({
    base: path.parse(f).name,          // 文件名（去扩展名），作为姓名或键
    file: path.join(d, f),
  }));
}

async function buildFontCss(family, weight) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
  const url = `https://fonts.googleapis.com/css2?family=${family}:wght@${weight}&display=swap`;
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('字体 CSS 获取失败: ' + family + ' ' + r.status);
  const css = await r.text();
  const bodies = [];
  const re = /@font-face\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const body = m[1];
    const sm = body.match(/url\((https:[^)]+\.woff2)\)/);
    if (!sm) continue;
    bodies.push({ body, url: sm[1] });
  }
  const done = await mapLimit(bodies, 8, async ({ body, url }) => {
    const buf = await fetch(url).then(x => x.arrayBuffer());
    const b64 = Buffer.from(buf).toString('base64');
    return `@font-face {${body.replace(url, 'data:font/woff2;base64,' + b64)}}`;
  });
  console.log(`  字体 ${family}: ${done.length} 个切片`);
  return done.join('\n');
}

async function main() {
  console.log('== 读取名单 ==');
  const names = readNames();
  const avatars = listAvatars();
  console.log('  名单人数:', names.length, '| 头像文件数:', avatars.length);

  // 参与人：名单顺序在前，头像里多出来的（如 吴总/张总/Jenies/Rudolf）追加在后
  const nameSet = new Set(names);
  const extras = avatars.filter(a => !nameSet.has(a.base)).map(a => a.base);
  const allNames = [...names, ...extras];
  if (extras.length) console.log('  头像多出（追加）:', extras.join('、'));

  // 头像压缩并 base64（256px 方形 cover）
  console.log('== 处理头像 ==');
  const avatarB64 = {};
  await mapLimit(avatars, 6, async (a) => {
    const buf = await sharp(a.file).resize(256, 256, { fit: 'cover' }).jpeg({ quality: 80 }).toBuffer();
    avatarB64[a.base] = 'data:image/jpeg;base64,' + (await toB64(buf));
  });

  // 参与人数组
  const participants = allNames.map(n => ({ name: n, avatar: avatarB64[n] || null }));
  const missing = participants.filter(p => !p.avatar).map(p => p.name);
  if (missing.length) console.log('  无头像（用占位）:', missing.join('、'));

  // 3) 奖品图：一等奖/二等奖有文件，三等奖用内置占位（前端兜底）
  console.log('== 处理奖品图 ==');
  async function prizeImg(file) {
    const buf = await sharp(file).resize(800, 800, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
    return 'data:image/jpeg;base64,' + (await toB64(buf));
  }
  const prizeImages = {
    '一等奖': await prizeImg(path.join(DIR, '一等奖.png')),
    '二等奖': await prizeImg(path.join(DIR, '二等奖.png')),
    // 三等奖：无图，前端用 SVG 占位
  };

  // 4) 背景：压缩为 1920 宽 JPEG
  console.log('== 处理背景 ==');
  const bgBuf = await sharp(path.join(DIR, '图片1.png')).resize(1920, null, { withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  const bg = 'data:image/jpeg;base64,' + (await toB64(bgBuf));

  // 5) 标题字体（用户提供的 title.otf，若存在）+ 正文字体下载
  console.log('== 内嵌字体 ==');
  let titleFontCss = '';
  const titleFontPath = path.join(DIR, 'title.otf');
  if (fs.existsSync(titleFontPath)) {
    const titleB64 = await toB64(fs.readFileSync(titleFontPath));
    titleFontCss = '@font-face { font-family: "TitleFont"; src: url(data:font/otf;base64,' + titleB64 + ') format("opentype"); font-weight: 400 700; font-display: swap; }\n';
    console.log('  标题字体 title.otf:', (fs.statSync(titleFontPath).size / 1024 / 1024).toFixed(2) + ' MB');
  } else {
    console.log('  未找到 title.otf，标题字体将回退到正文字体');
  }
  const fontCss = [
    titleFontCss,
    await buildFontCss('Noto+Sans+SC', '500'),
  ].join('\n');

  // 6) 音效
  console.log('== 处理音效 ==');
  const sounds = {};
  const soundFiles = [
    ['spin', '转盘音效.wav', 'audio/wav'],
    ['win', '中奖音效.mp3', 'audio/mpeg'],
  ];
  for (const [key, file, mime] of soundFiles) {
    const p = path.join(DIR, file);
    if (fs.existsSync(p)) {
      sounds[key] = 'data:' + mime + ';base64,' + (await toB64(fs.readFileSync(p)));
      console.log('  音效', key, '=', file, '(' + (fs.statSync(p).size / 1024).toFixed(0) + ' KB)');
    } else {
      console.log('  音效缺失（跳过）:', file);
    }
  }

  // 7) 注入模板
  const embedded = { bg, participants, prizeImages, sounds };
  let html = fs.readFileSync(TPL, 'utf8');
  html = html.replace('/*__FONTS_CSS__*/', fontCss);
  html = html.replace('/*__EMBEDDED__*/null', JSON.stringify(embedded));
  fs.writeFileSync(OUT, html);

  console.log('== 完成 ==');
  console.log('  输出:', OUT);
  console.log('  大小:', (fs.statSync(OUT).size / 1024 / 1024).toFixed(2), 'MB');
  console.log('  参与人数:', participants.length);
}

main().catch(e => { console.error('构建失败:', e); process.exit(1); });
