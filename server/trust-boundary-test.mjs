// 信任边界回归：限流键只在信任的对端上认 XFF；模型 Base URL 只允许白名单主机。
// 运行：node server/trust-boundary-test.mjs
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(__dirname, 'server.mjs');
const WEB_DIR = path.join(ROOT, 'web', 'dist');
const assert = (cond, msg) => { if (!cond) throw new Error('断言失败：' + msg); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const ALLOWED_IP = '93.184.216.34';   // 公网 IP 字面量：不需要 DNS，且不在内网段
const OTHER_IP = '1.1.1.1';           // 同样公网，但不在白名单里

async function boot(env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-trust-'));
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), WEB_DIR, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch { /* 尚未就绪 */ }
    await wait(100);
  }
  assert(up, '服务未启动');
  return { base, child, dataDir };
}

const call = async (base, p, { method = 'GET', token, body, headers = {} } = {}) => {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let data = null; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
};

const run = async () => {
  // ---------- A：信任对端 → 按 XFF 分桶；Base URL 白名单生效 ----------
  const a = await boot({ TRUSTED_PROXIES: '127.0.0.1,::1', LLM_ALLOWED_HOSTS: ALLOWED_IP });
  try {
    const health = await call(a.base, '/api/health');
    assert(health.data.rate_limit_key === 'xff', `信任对端时限流键应为 xff，实际 ${health.data.rate_limit_key}`);
    assert(health.data.llm_allowlist === 'on', '白名单应处于开启状态');
    assert(typeof health.data.modules_hash === 'string' && health.data.modules_hash.length === 16, 'health 应带模块指纹');
    assert(Array.isArray(health.data.modules) && health.data.modules.includes('routes/material.mjs'), 'health 应带模块清单');

    const setup = await call(a.base, '/api/auth/setup', { method: 'POST', body: { password: 'trust-test-pass' } });
    const token = setup.data.token;
    assert(token, '初始化登录失败');

    // 白名单：不在名单里的公网主机直接拒
    const denied = await call(a.base, '/api/settings', {
      method: 'POST', token, body: { llm_base_url: `https://${OTHER_IP}/v1` },
    });
    assert(denied.status === 400 && String(denied.data.error || '').includes('白名单'),
      `非白名单主机应被拒，实际 ${denied.status} ${JSON.stringify(denied.data)}`);
    // 名单里的主机放行
    const allowed = await call(a.base, '/api/settings', {
      method: 'POST', token, body: { llm_base_url: `https://${ALLOWED_IP}/v1` },
    });
    assert(allowed.status === 200, `白名单主机应放行，实际 ${allowed.status} ${JSON.stringify(allowed.data)}`);
    // 本机回环始终放行（本地 Ollama 场景）
    const loop = await call(a.base, '/api/settings', {
      method: 'POST', token, body: { llm_base_url: 'http://127.0.0.1:11434/v1' },
    });
    assert(loop.status === 200, `回环地址应放行，实际 ${loop.status} ${JSON.stringify(loop.data)}`);

    // 限流键：不同 XFF 各自一个桶（8 次/10 分钟的登录桶不会被别人吃光）
    for (let i = 1; i <= 8; i++) {
      const r = await call(a.base, '/api/auth/login', {
        method: 'POST', body: { password: 'wrong-password' }, headers: { 'X-Forwarded-For': `203.0.113.${i}` },
      });
      assert(r.status === 401, `不同 XFF 的第 ${i} 次登录应只是密码错（401），实际 ${r.status}`);
    }
    // 同一个 XFF 连续 9 次：第 9 次必须 429
    const same = [];
    for (let i = 0; i < 9; i++) {
      same.push(await call(a.base, '/api/auth/login', {
        method: 'POST', body: { password: 'wrong-password' }, headers: { 'X-Forwarded-For': '198.51.100.7' },
      }));
    }
    assert(same.slice(0, 8).every((r) => r.status === 401), '同一 XFF 前 8 次应为 401');
    assert(same[8].status === 429, `同一 XFF 第 9 次应 429，实际 ${same[8].status}`);
    console.log('TRUST A OK: 信任对端时按 XFF 分桶；Base URL 白名单生效');
  } finally {
    a.child.kill('SIGTERM');
    await Promise.race([new Promise((r) => a.child.once('exit', r)), wait(3000)]);
    try { fs.rmSync(a.dataDir, { recursive: true, force: true }); } catch { /* 文件句柄释放延迟 */ }
  }

  // ---------- B：不信任对端 → XFF 被忽略（伪造不能绕过限流） ----------
  const b = await boot({ LLM_ALLOWED_HOSTS: ALLOWED_IP });
  try {
    const health = await call(b.base, '/api/health');
    assert(health.data.rate_limit_key === 'socket', `未配置 TRUSTED_PROXIES 时限流键应为 socket，实际 ${health.data.rate_limit_key}`);
    await call(b.base, '/api/auth/setup', { method: 'POST', body: { password: 'trust-test-pass' } });
    const codes = [];
    for (let i = 1; i <= 9; i++) {
      const r = await call(b.base, '/api/auth/login', {
        method: 'POST', body: { password: 'wrong-password' }, headers: { 'X-Forwarded-For': `203.0.113.${i}` },
      });
      codes.push(r.status);
    }
    assert(codes.slice(0, 8).every((c) => c === 401), `伪造不同 XFF 也不该分桶，前 8 次应 401，实际 ${codes.join(',')}`);
    assert(codes[8] === 429, `不信任对端时第 9 次应 429（XFF 被忽略），实际 ${codes[8]}`);
    console.log('TRUST B OK: 不信任对端时忽略 XFF，伪造头无法绕过限流');
  } finally {
    b.child.kill('SIGTERM');
    await Promise.race([new Promise((r) => b.child.once('exit', r)), wait(3000)]);
    try { fs.rmSync(b.dataDir, { recursive: true, force: true }); } catch { /* 文件句柄释放延迟 */ }
  }

  console.log('TRUST-BOUNDARY OK: 限流键信任边界与 Base URL 白名单均按预期生效');
};

run().catch((e) => { console.error(e.message); process.exit(1); });
