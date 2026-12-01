// 历史作答迁移测试：老库里已有 attempt 但没有掌握度证据时，启动后自动重建。
// 运行：node server/migrate-test.mjs
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, 'server.mjs');
const WEB_DIR = path.resolve(__dirname, '..', 'web', 'dist');
const assert = (c, m) => { if (!c) throw new Error('断言失败：' + m); };
const freePort = () => new Promise(r => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});
const wait = ms => new Promise(r => setTimeout(r, ms));

async function run() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qingwen-migrate-'));
  const apiPort = await freePort();
  const env = { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, WEB_DIR };

  // 第一次启动：建库并注入历史作答，然后关掉
  let child = spawn(process.execPath, [SERVER], { env, stdio: 'ignore' });
  let token = '';
  const call = async (p, opts = {}) => {
    const r = await fetch(`http://127.0.0.1:${apiPort}` + p, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
    });
    return r.json();
  };
  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await call('/api/health')).ok) break; } catch {}
      await wait(100);
    }
    token = (await call('/api/auth/setup', { method: 'POST', body: JSON.stringify({ password: 'test1234' }) })).token;
    child.kill('SIGTERM');
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
  } catch (e) { child.kill('SIGTERM'); throw e; }

  // 直接写历史数据：一个知识点，跨三天三次答对，跨两个难度；没有任何 mastery_evidence
  const dbPath = path.join(dataDir, 'qingwen.db');
  const db = new DatabaseSync(dbPath);
  const d = db.prepare('INSERT INTO domain (name, status, created_at) VALUES (?, ?, ?)').run('迁移测试', 'ready', new Date().toISOString());
  const f = db.prepare('INSERT INTO node (domain_id, parent_id, name, cognitive_level, created_at) VALUES (?, NULL, ?, 2, ?)')
    .run(d.lastInsertRowid, '第一章', new Date().toISOString());
  const n = db.prepare('INSERT INTO node (domain_id, parent_id, name, cognitive_level, created_at) VALUES (?, ?, ?, 1, ?)')
    .run(d.lastInsertRowid, f.lastInsertRowid, '迁移知识点', new Date().toISOString());
  const q1 = db.prepare(`INSERT INTO question (node_id, type, difficulty, stem, options, answer, created_at)
    VALUES (?, 'single', ?, ?, ?, ?, ?)`).run(n.lastInsertRowid, 1, '题一', '["对","错"]', '对', new Date().toISOString());
  const q2 = db.prepare(`INSERT INTO question (node_id, type, difficulty, stem, options, answer, created_at)
    VALUES (?, 'single', ?, ?, ?, ?, ?)`).run(n.lastInsertRowid, 2, '题二', '["对","错"]', '对', new Date().toISOString());
  const days = [0, 1, 2].map(i => new Date(Date.now() - i * 86400000).toISOString());
  db.prepare(`INSERT INTO attempt (question_id, node_id, answer_given, is_correct, created_at) VALUES (?, ?, ?, 1, ?)`)
    .run(q1.lastInsertRowid, n.lastInsertRowid, '对', days[2]);
  db.prepare(`INSERT INTO attempt (question_id, node_id, answer_given, is_correct, created_at) VALUES (?, ?, ?, 1, ?)`)
    .run(q2.lastInsertRowid, n.lastInsertRowid, '对', days[1]);
  db.prepare(`INSERT INTO attempt (question_id, node_id, answer_given, is_correct, created_at) VALUES (?, ?, ?, 1, ?)`)
    .run(q2.lastInsertRowid, n.lastInsertRowid, '对', days[0]);
  assert(db.prepare('SELECT COUNT(*) AS n FROM mastery_evidence').get().n === 0, '迁移前没有证据记录');
  db.close();

  // 第二次启动：应自动迁移
  child = spawn(process.execPath, [SERVER], { env, stdio: 'pipe' });
  let logs = '';
  child.stderr.on('data', c => { logs += c.toString(); });
  child.stdout.on('data', c => { logs += c.toString(); });
  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await call('/api/health')).ok) break; } catch {}
      await wait(100);
    }
    assert(logs.includes('重建 1 个知识点的掌握度证据'), '启动日志显示迁移了一个知识点');
    const check = new DatabaseSync(dbPath, { readOnly: true });
    const ev = check.prepare('SELECT * FROM mastery_evidence').get();
    assert(ev && ev.correct_count === 3, '历史三次答对已重建');
    assert(JSON.parse(ev.correct_days).length === 3, '跨三天已重建');
    assert(JSON.parse(ev.correct_difficulties).length === 2, '跨两个难度已重建');
    assert(ev.level === 'familiar' || ev.level === 'mastered', '按新规则给出正确等级');
    check.close();

    // 幂等：再启动一次不应重复迁移
    child.kill('SIGTERM');
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    child = spawn(process.execPath, [SERVER], { env, stdio: 'pipe' });
    let logs2 = '';
    child.stdout.on('data', c => { logs2 += c.toString(); });
    child.stderr.on('data', c => { logs2 += c.toString(); });
    for (let i = 0; i < 60; i++) {
      try { if ((await call('/api/health')).ok) break; } catch {}
      await wait(100);
    }
    assert(!logs2.includes('重建'), '第二次启动不再重复迁移');
    console.log('MIGRATE OK: 历史作答重建掌握度证据且幂等');
  } finally {
    child.kill('SIGTERM');
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().catch(e => { console.error(e.message); process.exitCode = 1; });
