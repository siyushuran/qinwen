#!/usr/bin/env node
/**
 * 提交前门禁：把复盘里反复踩过的坑变成可执行检查。
 *
 *   node scripts/preflight.mjs            # 常规检查（秒级）
 *   node scripts/preflight.mjs --full     # 追加全部回归测试
 *   node scripts/preflight.mjs --bump 2026-12-03.1   # 同步版本水印后退出
 *
 * 退出码：0 全部通过（允许 WARN）；1 有 FAIL。
 * 每条检查都对应一次真实事故，见 AGENTS.md「门禁表」。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const FULL = args.includes('--full');
const DEPLOY = args.includes('--deploy');
const bumpAt = args.indexOf('--bump');

const results = [];
const add = (level, id, title, detail = '') => results.push({ level, id, title, detail });
const git = (a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const TEXT_EXT = new Set(['.mjs', '.js', '.jsx', '.css', '.md', '.json', '.html', '.yml', '.yaml']);
const SKIP_DIR = /(^|\/)(node_modules|dist|data|__pycache__|\.git)(\/|$)/;

// 后端源码范围：主文件 + 拆出去的路由模块。门禁只看主文件时，路由里的违规永远看不见。
const routeFiles = () => {
  const dir = path.join(ROOT, 'server/routes');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort().map((f) => `server/routes/${f}`);
};
const backendFiles = () => ['server/server.mjs', ...routeFiles()];
// 注释里提一句不算数，也不能掩盖真违规：先剥注释再匹配
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

/** 版本水印：server 的 build 与 web/index.html 的 meta 必须一致，否则线上无法自证跑的是哪版 */
function readServerBuild() {
  const m = read('server/server.mjs').match(/build:\s*'([^']+)'/);
  return m ? m[1] : null;
}
function readHtmlBuild(file) {
  const m = read(file).match(/name="qw-build"\s+content="([^"]+)"/);
  return m ? m[1] : null;
}

// ---------- --bump：一个命令同步两处水印，杜绝手工改一处漏一处 ----------
if (bumpAt !== -1) {
  const v = args[bumpAt + 1];
  if (!v || !/^\d{4}-\d{2}-\d{2}\.\d+$/.test(v)) {
    console.error('用法: node scripts/preflight.mjs --bump 2026-12-03.1');
    process.exit(1);
  }
  const srvPath = path.join(ROOT, 'server/server.mjs');
  const htmlPath = path.join(ROOT, 'web/index.html');
  const srv = fs.readFileSync(srvPath, 'utf8').replace(/build:\s*'[^']+'/, `build: '${v}'`);
  const html = fs.readFileSync(htmlPath, 'utf8').replace(/(name="qw-build"\s+content=")[^"]+(")/, `$1${v}$2`);
  fs.writeFileSync(srvPath, srv);
  fs.writeFileSync(htmlPath, html);
  console.log(`已把版本水印同步为 ${v}（server.mjs + web/index.html）`);
  console.log('下一步：cd web && npm run build，否则 dist 里还是旧水印');
  process.exit(0);
}

// ---------- C1 行尾一致：python 写过一次源码，整文件 diff 3647 行 ----------
function checkLineEndings() {
  const offenders = [];
  const files = git(['ls-files']).split('\n').filter(Boolean);
  for (const f of files) {
    if (SKIP_DIR.test(f) || !TEXT_EXT.has(path.extname(f))) continue;
    let buf;
    try { buf = fs.readFileSync(path.join(ROOT, f)); } catch { continue; }
    if (buf.includes('\r\n')) offenders.push(f);
  }
  if (offenders.length) {
    add('FAIL', 'C1', '行尾必须是 LF', `${offenders.join(', ')} 含 CRLF；执行 git add --renormalize . 后重提交`);
  } else add('PASS', 'C1', '行尾统一为 LF');
}

// ---------- C2 diff 噪声：忽略空白后真改动不足 30% 就判为整文件重写 ----------
function checkDiffNoise() {
  const parse = (out) => {
    const map = new Map();
    for (const line of out.split('\n')) {
      const [a, d, f] = line.split('\t');
      if (!f) continue;
      map.set(f, (Number(a) || 0) + (Number(d) || 0));
    }
    return map;
  };
  const raw = parse(git(['diff', '--numstat', 'HEAD']));
  const real = parse(git(['diff', '-w', '--numstat', 'HEAD']));
  const bad = [];
  for (const [f, n] of raw) {
    if (n < 200) continue;
    const r = real.get(f) || 0;
    if (r < n * 0.3) bad.push(`${f}（原始 ${n} 行，实质 ${r} 行）`);
  }
  if (bad.length) {
    add('FAIL', 'C2', '禁止整文件重写式 diff', `${bad.join('; ')}；多半是行尾或格式化被整体改写，先还原再改`);
  } else add('PASS', 'C2', '改动粒度正常（无整文件噪声）');
}

// ---------- C3 单一写入口：掌握度只能由 updateMasteryEvidence 落库 ----------
function checkSingleWriter() {
  // 匹配整条语句而不是固定字面量：列序变化（SET status=?, mastery=?）与换行都算写入口
  const re = /UPDATE\s+node\s+SET[^;]*\bmastery\b/gi;
  let total = 0;
  const bad = [];
  for (const f of backendFiles()) {
    const hits = stripComments(read(f)).match(re) || [];
    total += hits.length;
    const allowed = f === 'server/server.mjs' ? 1 : 0;
    if (hits.length > allowed) bad.push(`${f}×${hits.length}`);
  }
  if (total === 1 && !bad.length) add('PASS', 'C3', '掌握度只有一个写入口');
  else {
    add('FAIL', 'C3', '掌握度写入口必须唯一',
      `${bad.join('; ') || `共 ${total} 处`}；只能留在 updateMasteryEvidence 内，否则两张账会互相覆盖（H1 事故）`);
  }
}

// ---------- C4 版本水印一致：否则线上无法自证版本 ----------
function checkBuildMarker() {
  const srv = readServerBuild();
  const html = readHtmlBuild('web/index.html');
  if (!srv) return add('FAIL', 'C4', '未找到 server 的 build 水印', 'server.mjs 里应有 build: \'YYYY-MM-DD.N\'');
  if (srv !== html) {
    return add('FAIL', 'C4', '版本水印不一致', `server=${srv}，web/index.html=${html}；执行 --bump ${srv} 同步`);
  }
  add('PASS', 'C4', `版本水印一致（${srv}）`);
}

// ---------- C5 后端改了但水印没动：线上看不出是否生效（11-27「改完仍一样」） ----------
function checkVersionBumped() {
  const changed = git(['diff', '--name-only', 'HEAD', '--', 'server/server.mjs']).trim();
  if (!changed) return add('PASS', 'C5', '后端未改动，无需升水印');
  const diff = git(['diff', 'HEAD', '--', 'server/server.mjs']);
  if (/^[+-](?![+-]).*build:\s*'/m.test(diff)) add('PASS', 'C5', '后端改动已升版本水印');
  else add('WARN', 'C5', '后端改了但版本水印没变', '部署后无法判断线上是否真的换了代码，建议 --bump');
}

// ---------- C6 构建产物自洽：dist 引用的资源必须存在且不比源码旧 ----------
function checkDistIntegrity() {
  const distDir = path.join(ROOT, 'web/dist');
  const htmlPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(htmlPath)) return add('WARN', 'C6', '没有构建产物', '需要前端验证时先 cd web && npm run build');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)].map((m) => m[1]);
  if (!refs.length) return add('FAIL', 'C6', 'dist/index.html 没有引用任何 assets', '构建异常');
  const missing = refs.filter((r) => !fs.existsSync(path.join(distDir, r)));
  if (missing.length) return add('FAIL', 'C6', 'dist 引用了不存在的资源', `${missing.join(', ')}；重新构建`);

  const distTime = fs.statSync(htmlPath).mtimeMs;
  const srcs = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(jsx?|css)$/.test(e.name)) srcs.push(p);
    }
  };
  walk(path.join(ROOT, 'web/src'));
  srcs.push(path.join(ROOT, 'web/index.html'));
  const newest = Math.max(...srcs.map((p) => fs.statSync(p).mtimeMs));
  if (newest > distTime) {
    return add('WARN', 'C6', 'dist 落后于源码', '改了前端但没重新构建，部署会发旧界面');
  }
  add('PASS', 'C6', `dist 自洽（${refs.length} 个资源齐全）`);
}

// ---------- C7 静默失败：吞异常会让错误变成「看起来成功了」 ----------
function checkSilentCatch() {
  const src = read('server/server.mjs');
  const hits = src.split('\n')
    .map((l, i) => ({ l, i: i + 1 }))
    .filter(({ l }) => /catch\s*(\([^)]*\))?\s*\{\s*\}/.test(l));
  if (hits.length) add('WARN', 'C7', `有 ${hits.length} 处空 catch`, hits.slice(0, 5).map((h) => `L${h.i}`).join(', ') + '；确认不是关键路径');
  else add('PASS', 'C7', '没有空 catch 吞异常');
}

// ---------- C9 部署前置：工作区必须干净，且改动都已推送 ----------
function checkDeployReady() {
  if (!DEPLOY) return add('SKIP', 'C9', '未做部署前置检查', '发版前加 --deploy');
  // 注意：不要对整段输出 trim，porcelain 第一行以空格开头（工作区修改），trim 会吃掉状态位
  const dirty = git(['status', '--porcelain']).split('\n').filter((l) => l.trim());
  if (dirty.length) {
    const files = dirty.slice(0, 8).map((l) => l.slice(3)).join(', ');
    return add('FAIL', 'C9', '工作区不干净', `未提交：${files}${dirty.length > 8 ? ' 等' : ''}；部署的不能是没入库的代码`);
  }
  let ahead = 0;
  try {
    ahead = Number(git(['rev-list', '--count', '@{u}..HEAD']).trim());
  } catch {
    return add('WARN', 'C9', '分支没有上游', '无法确认是否已推送；首次推送后此项自动生效');
  }
  if (ahead > 0) return add('FAIL', 'C9', `有 ${ahead} 个提交未推送`, 'NAS 若从远端拉取会拿到旧代码；先 push 再部署');
  add('PASS', 'C9', '工作区干净且已同步远端');
}

// ---------- C10 参数语义：ID 不许用会钳制的 intIn ----------
function checkIdParams() {
  const bad = [];
  for (const f of backendFiles()) {
    read(f).split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const m of line.matchAll(/intIn\(\s*([^,]+),/g)) {
        const arg = m[1].trim();
        // 下划线、点号、驼峰三种 ID 写法都要认（nodeId 以前会漏过去）
        if (/(?:^|[^A-Za-z])id$|_id$|\.id$|[a-z]Id$/.test(arg)) bad.push(`${f}:${i + 1} ${arg}`);
      }
    });
  }
  if (bad.length) {
    add('FAIL', 'C10', 'ID 参数不能用 intIn', `${bad.slice(0, 6).join('; ')}${bad.length > 6 ? ` 等 ${bad.length} 处` : ''}；ID 用 idIn/idReq，量值才用 intIn`);
  } else add('PASS', 'C10', 'ID 参数已全部走严格校验');
}

// ---------- C11 前端异步统一走守卫，禁止各页面自己发明序号 ----------
function checkRequestGuard() {
  const root = path.join(ROOT, 'web/src');
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.jsx?$/.test(e.name)) continue;
      if (p.endsWith(path.join('hooks', 'useRequestGuard.js'))) continue;
      const rel = path.relative(ROOT, p).split(path.sep).join('/');
      if (/seqRef|SeqRef/.test(fs.readFileSync(p, 'utf8'))) offenders.push(rel);
    }
  };
  walk(root);
  if (offenders.length) add('FAIL', 'C11', '前端请求需走 useRequestGuard', `${offenders.join(', ')} 手写了序号；改用 guard.run / guard.invalidate`);
  else add('PASS', 'C11', '前端异步请求统一走守卫');
}

// ---------- C12 模型输出必须走统一校验层 ----------
function checkModelOutput() {
  // 只允许 llmJson 内部消费 llmChat 的原始输出；parseModelJson / safeParseObject 包装同样算绕过
  const bad = [];
  for (const f of backendFiles()) {
    const lines = read(f).split('\n');
    let inLlmJson = false;
    lines.forEach((l, i) => {
      if (/^\s*async function llmJson\(/.test(l)) { inLlmJson = true; return; }
      if (inLlmJson) { if (/^\}/.test(l)) inLlmJson = false; return; }
      if (/(JSON\.parse|parseModelJson|safeParseObject)\s*\(\s*await\s+llmChat/.test(l)) bad.push(`${f}:${i + 1}`);
    });
  }
  if (bad.length) add('FAIL', 'C12', '模型输出要过 llmJson', `${bad.join(', ')} 直接消费 llmChat 的原始输出；会丢掉结构校验与重试`);
  else add('PASS', 'C12', '模型输出统一走 llmJson');
}

// ---------- C13 路由模块不许反向依赖 server.mjs（否则就是循环引用） ----------
function checkRouteBoundary() {
  const dir = path.join(ROOT, 'server/routes');
  if (!fs.existsSync(dir)) return add('SKIP', 'C13', '还没有拆分的路由模块');
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mjs'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    if (/from\s+['"][^'"]*server\.mjs['"]/.test(src)) bad.push(f);
  }
  if (bad.length) add('FAIL', 'C13', '路由模块反向依赖 server.mjs', `${bad.join(', ')}；依赖应由调用方注入`);
  else add('PASS', 'C13', `路由模块边界清晰（${fs.readdirSync(dir).filter(x => x.endsWith('.mjs')).length} 个模块）`);
}

// ---------- C15 题目入库必须过选项编排 ----------
// 模型天然把正确项写第一个，判断题的 options 又是写死的 ['正确','错误']。
// 少接一条写入路径，用户就会继续看到「答案全是 A」，而且没有任何报错。
function checkAnswerOrder() {
  const dir = path.join(ROOT, 'server/routes');
  const files = ['server/server.mjs', ...(fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).map((f) => `server/routes/${f}`)
    : [])];
  const missing = [];
  for (const f of files) {
    const lines = read(f).split('\n');
    lines.forEach((line, i) => {
      if (!line.includes('INSERT INTO question')) return;
      // 注释不算数：只在注释里提一句 arrangeForStore 而没真调用，同样是漏接
      const nearby = lines.slice(Math.max(0, i - 12), i + 6)
        .filter((l) => !/^\s*\/\//.test(l)).join('\n');
      if (!/arrangeForStore\s*\(|arrangeQuestion\s*\(/.test(nearby)) missing.push(`${f}:${i + 1}`);
    });
  }
  if (missing.length) add('FAIL', 'C15', '题目入库没做选项编排', `${missing.join(', ')}；正确答案会继续挤在 A，调用 arrangeForStore 后再入库`);
  else add('PASS', 'C15', '题目入库统一走选项编排');
}

// ---------- C14 前端用到的划线来源必须在后端白名单里 ----------
// 来源对不上不会报错，只会「划了但不高亮」。资料片段的 chunk 就是这样丢了高亮的。
function checkHighlightSources() {
  const srv = read('server/server.mjs');
  const m = srv.match(/const HIGHLIGHT_SOURCES = \[([^\]]*)\]/);
  if (!m) return add('FAIL', 'C14', '划线来源白名单缺失', 'server.mjs 找不到 HIGHLIGHT_SOURCES，来源会被静默降级');
  const allowed = new Set([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]));
  const used = new Set();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.jsx?$/.test(e.name)) continue;
      const src = fs.readFileSync(p, 'utf8');
      for (const hit of src.matchAll(/(?:hlFor|hlForNode|hlMeta|meta)\(\s*'([a-z_]+)'/g)) used.add(hit[1]);
      for (const hit of src.matchAll(/source:\s*'([a-z_]+)'/g)) used.add(hit[1]);
    }
  };
  walk(path.join(ROOT, 'web/src'));
  const missing = [...used].filter((s) => !allowed.has(s));
  if (missing.length) add('FAIL', 'C14', '划线来源未在后端登记', `${missing.join(', ')} 不在 HIGHLIGHT_SOURCES；存进去会被拒或对不上原处高亮`);
  else add('PASS', 'C14', `划线来源一致（${used.size} 种，含 ${[...used].sort().join('/')}）`);
}

// ---------- C8 回归测试 ----------
function checkTests() {
  if (!FULL) return add('SKIP', 'C8', '未跑回归测试', '加 --full 运行全部 server/*-test.mjs');
  const dir = path.join(ROOT, 'server');
  const tests = fs.readdirSync(dir).filter((f) => f.endsWith('-test.mjs')).sort();
  const failed = [];
  for (const t of tests) {
    try {
      execFileSync(process.execPath, [path.join(dir, t)], { cwd: ROOT, stdio: 'pipe', timeout: 120000 });
    } catch (e) {
      failed.push(`${t}: ${(e.stderr || e.stdout || '').toString().split('\n').slice(-3).join(' ').trim()}`);
    }
  }
  if (failed.length) add('FAIL', 'C8', `${failed.length}/${tests.length} 套测试失败`, failed.join(' | '));
  else add('PASS', 'C8', `${tests.length} 套回归测试全绿`);
}

checkLineEndings();
checkDiffNoise();
checkSingleWriter();
checkBuildMarker();
checkVersionBumped();
checkDistIntegrity();
checkSilentCatch();
checkDeployReady();
checkIdParams();
checkRequestGuard();
checkModelOutput();
checkRouteBoundary();
checkHighlightSources();
checkAnswerOrder();
checkTests();

const width = Math.max(...results.map((r) => r.title.length));
for (const r of results) {
  const tag = r.level === 'PASS' ? '[PASS]' : r.level === 'FAIL' ? '[FAIL]' : r.level === 'WARN' ? '[WARN]' : '[SKIP]';
  console.log(`${tag} ${r.id} ${r.title.padEnd(width)}${r.detail ? '  ' + r.detail : ''}`);
}
const fails = results.filter((r) => r.level === 'FAIL').length;
const warns = results.filter((r) => r.level === 'WARN').length;
console.log(`\n${fails ? '门禁未通过' : '门禁通过'}：${results.length} 项检查，${fails} FAIL，${warns} WARN`);
if (fails) process.exit(1);
