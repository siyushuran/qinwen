// 批量润色：按领域/知识点逐题调用润色接口，只改文字，不动答案和考点。
// 用法:
//   node server/polish-bank.mjs [--url http://127.0.0.1:3000] [--token <token>] [--domain 3] [--node 12]
//          [--limit 100] [--offset 0] [--delay 300] [--dry-run]
const args = process.argv.slice(2);
function opt(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
}
const has = (name) => args.includes(`--${name}`);
const baseUrl = opt('url', process.env.QW_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const token = opt('token', process.env.QW_TOKEN || '');
const domainId = Number(opt('domain', '0')) || 0;
const nodeId = Number(opt('node', '0')) || 0;
const limit = Math.max(1, Math.min(500, Number(opt('limit', '100')) || 100));
const offset = Math.max(0, Number(opt('offset', '0')) || 0);
const delay = Math.max(0, Number(opt('delay', '300')) || 0);
const dryRun = has('dry-run');

if (!token) {
  console.error('缺少 token：请用 --token 或环境变量 QW_TOKEN 提供网站登录 token');
  process.exit(2);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function request(path, options = {}) {
  const resp = await fetch(baseUrl + path, {
    ...options,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(options.headers || {}) },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`${path} HTTP ${resp.status}: ${JSON.stringify(data)}`);
  return data;
}

try {
  const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (domainId) qs.set('domain_id', String(domainId));
  if (nodeId) qs.set('node_id', String(nodeId));
  const { items } = await request(`/api/questions?${qs}`);
  if (!items?.length) {
    console.log('没有可润色的题目');
    process.exit(0);
  }
  let ok = 0, failed = 0;
  console.log(`待处理 ${items.length} 题${dryRun ? '（试运行，不写库）' : ''}`);
  for (let i = 0; i < items.length; i++) {
    const q = items[i];
    try {
      if (dryRun) {
        console.log(`[${i + 1}/${items.length}] 跳过写入 #${q.id} ${q.stem.slice(0, 40)}`);
      } else {
        await request(`/api/questions/${q.id}/polish`, { method: 'POST', body: '{}' });
        ok++;
        console.log(`[${i + 1}/${items.length}] 已润色 #${q.id}`);
      }
    } catch (e) {
      failed++;
      console.warn(`[${i + 1}/${items.length}] #${q.id} 失败：${e.message}`);
    }
    if (delay && i < items.length - 1) await sleep(delay);
  }
  console.log(`完成：成功 ${ok}，失败 ${failed}${dryRun ? '（试运行）' : ''}`);
  if (failed > 0) process.exitCode = 1;
} catch (e) {
  console.error('批量润色失败：', e.message);
  process.exitCode = 1;
}
