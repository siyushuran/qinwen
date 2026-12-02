#!/usr/bin/env node
/**
 * 部署后验收：以前只看 HTTP 200，白屏照样通过。
 * 现在改为「线上真实返回的 HTML 与它引用的资源」是否自洽，任何一环断了都失败。
 *
 *   node verify.js https://qw.icge.top:1487 web/dist
 *   node verify.js http://127.0.0.1:3000 web/dist ./out/result.json
 *
 * 检查项：
 *   1. /api/health 可达且 ok
 *   2. 首页 HTML 引用的每个 assets 都能 200，且字节数与本地 dist 一致
 *   3. 线上 HTML 引用的资源集合 == 本地 dist 引用的集合（否则发的是旧包）
 *   4. 线上 HTML 的 qw-build 与 /api/health 的 build 一致（否则改动没生效）
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const target = process.argv[2] || 'http://127.0.0.1:3000';
const webDir = process.argv[3] || path.join(__dirname, 'web', 'dist');
const outFile = process.argv[4] || '';

const client = target.startsWith('https:') ? https : http;
const base = target.replace(/\/$/, '');

function req(p) {
  return new Promise((resolve) => {
    const r = client.get(base + p, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, type: res.headers['content-type'] || '', bytes: buf.length, body: buf.toString('utf8') });
      });
    });
    r.on('error', (e) => resolve({ status: 0, bytes: 0, body: '', error: e.message }));
    r.setTimeout(15000, () => { r.destroy(); resolve({ status: 0, bytes: 0, body: '', error: 'timeout' }); });
  });
}

const refsOf = (html) => {
  const set = new Set();
  for (const m of html.matchAll(/(?:src|href)="\.?\/?(assets\/[^"]+)"/g)) set.add(m[1]);
  return [...set];
};
const buildOf = (html) => {
  const m = html.match(/name="qw-build"\s+content="([^"]+)"/);
  return m ? m[1] : null;
};

(async () => {
  const problems = [];
  const rows = [];

  const health = await req('/api/health');
  let healthJson = null;
  try { healthJson = JSON.parse(health.body); } catch { /* 下面统一报错 */ }
  rows.push(['/api/health', health.status, health.bytes]);
  if (health.status !== 200 || !healthJson) problems.push(`/api/health 不可用（status=${health.status}${health.error ? ', ' + health.error : ''}）`);
  else if (healthJson.ok !== true) problems.push('/api/health 返回 ok!=true');

  const index = await req('/');
  rows.push(['/', index.status, index.bytes]);
  if (index.status !== 200) problems.push(`首页不可用（status=${index.status}${index.error ? ', ' + index.error : ''}）`);

  // 关键：从「线上返回的 HTML」解析资源，而不是从本地 dist
  const servedRefs = refsOf(index.body);
  if (!servedRefs.length) problems.push('线上 HTML 没有引用任何 assets，可能是错误页或白屏');

  const localRefs = fs.existsSync(path.join(webDir, 'index.html')) ? refsOf(fs.readFileSync(path.join(webDir, 'index.html'), 'utf8')) : [];
  if (localRefs.length) {
    const missing = localRefs.filter((r) => !servedRefs.includes(r));
    const extra = servedRefs.filter((r) => !localRefs.includes(r));
    if (missing.length) problems.push(`线上缺少本次构建的资源：${missing.join(', ')}（部署没覆盖成功，或漏传文件）`);
    if (extra.length) problems.push(`线上引用了本地不存在的资源：${extra.join(', ')}（线上是旧包，或本地没重新构建）`);
  }

  for (const ref of servedRefs) {
    const r = await req('/' + ref);
    const local = path.join(webDir, ref);
    const localSize = fs.existsSync(local) ? fs.statSync(local).size : null;
    rows.push(['/' + ref, r.status, r.bytes]);
    // SPA 兜底会把找不到的资源返回 200 + index.html，只看状态码等于没看
    const expectType = ref.endsWith('.js') ? /javascript/ : ref.endsWith('.css') ? /text\/css/ : null;
    const servedAsHtml = /text\/html/.test(r.type);
    if (r.status !== 200) {
      problems.push(`线上 HTML 引用的 /${ref} 打不开（status=${r.status}）→ 白屏`);
    } else if (expectType && (!expectType.test(r.type) || servedAsHtml)) {
      problems.push(`/${ref} 返回的是 ${r.type}，不是预期的静态资源 → 被 SPA 兜底成 HTML，等于白屏`);
    } else if (localSize !== null && r.bytes !== localSize) {
      problems.push(`/${ref} 字节数不一致（线上 ${r.bytes} / 本地 ${localSize}）→ 上传被截断或是旧文件`);
    }
  }

  const servedBuild = buildOf(index.body);
  const healthBuild = healthJson && healthJson.build;
  if (!servedBuild) problems.push('线上 HTML 缺少 qw-build 水印，无法判断版本');
  else if (healthBuild && servedBuild !== healthBuild) {
    problems.push(`版本不一致：页面=${servedBuild} 后端=${healthBuild}（前端或后端有一个没部署成功）`);
  }

  const summary = {
    target,
    served_build: servedBuild,
    health_build: healthBuild || null,
    served_assets: servedRefs,
    problems,
    ok: problems.length === 0,
  };

  console.log(`目标：${target}`);
  for (const [p, s, b] of rows) console.log(`  ${String(s).padEnd(4)} ${String(b).padStart(8)}B  ${p}`);
  console.log(`\n页面版本=${servedBuild || '?'}  后端版本=${healthBuild || '?'}`);

  if (problems.length) {
    console.log('\n验收失败：');
    problems.forEach((p, i) => console.log(`  ${i + 1}. ${p}`));
  } else {
    console.log('\n验收通过：线上 HTML 与它引用的资源自洽，版本一致。');
  }

  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
  }
  process.exit(summary.ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
