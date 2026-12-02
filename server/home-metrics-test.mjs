// 首页领域指标回归：知识点数、到期复习数、今日建议时长。
// 运行：node server/home-metrics-test.mjs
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
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const wait = ms => new Promise(r => setTimeout(r, ms));

async function run() {
  const mock = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
      const p = JSON.parse(raw || '{}').messages?.[0]?.content || '';
      const reply = o => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(o) } }] })); };
      if (p.includes('知识体系拆解教练')) return reply({ facets: [
        { name: '第一章', points: [{ name: '甲一', cognitive_level: 1 }, { name: '甲二', cognitive_level: 1 }] },
        { name: '第二章', points: [{ name: '乙一', cognitive_level: 1 }] }] });
      return reply({ type: 'single', stem: '题', options: ['对', '错'], answer: 'A', explanation: '解析' });
    });
  });
  const mockPort = await freePort(); await new Promise(r => mock.listen(mockPort, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-home-'));
  const apiPort = await freePort();
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, WEB_DIR }, stdio: 'ignore' });
  let token = '';
  const call = async (p, o = {}) => { const r = await fetch(`http://127.0.0.1:${apiPort}` + p, { ...o, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(o.headers || {}) } }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  const post = (p, b) => call(p, { method: 'POST', body: JSON.stringify(b || {}) });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await call('/api/health')).data.ok) break; } catch {} await wait(100); }
    token = (await post('/api/auth/setup', { password: 'test1234' })).data.token;
    await post('/api/settings', { llm_base_url: `http://127.0.0.1:${mockPort}/v1`, llm_api_key: 'sk-test', llm_chat_model: 'mock-chat' });
    const dom = (await post('/api/domains', { name: '首页指标测试', level: '零基础' })).data;
    await post(`/api/domains/${dom.id}/build`, {});

    // 建好后应有 3 个知识点（不含 2 个章节节点），0 个待复习，建议 5 分钟
    let list = (await call('/api/domains')).data.domains;
    let row = list.find(d => d.id === dom.id);
    assert(row.node_count === 3, `知识点数应为 3，实际 ${row.node_count}`);
    assert(row.due_count === 0, '初始无待复习');
    assert(row.suggested_minutes === 5, `初始建议 5 分钟，实际 ${row.suggested_minutes}`);

    // 造 2 个到期复习节点：建议时长应为 ceil(2*0.5+5)=6 分钟
    const db = new DatabaseSync(path.join(dataDir, 'qingwen.db'));
    const nodes = db.prepare('SELECT id FROM node WHERE domain_id = ? AND parent_id IS NOT NULL ORDER BY id').all(dom.id);
    const past = new Date(Date.now() - 86400000).toISOString();
    for (const n of nodes.slice(0, 2)) {
      db.prepare('INSERT INTO review_slot (node_id, due_at, interval_days, ease) VALUES (?, ?, 1, 2.5)').run(n.id, past);
    }
    db.close();
    list = (await call('/api/domains')).data.domains;
    row = list.find(d => d.id === dom.id);
    assert(row.due_count === 2, `待复习应为 2，实际 ${row.due_count}`);
    assert(row.suggested_minutes === 6, `建议应为 6 分钟，实际 ${row.suggested_minutes}`);

    // 章节节点不应计入知识点数：删掉一个知识点后应为 2
    const db2 = new DatabaseSync(path.join(dataDir, 'qingwen.db'));
    db2.prepare('DELETE FROM node WHERE id = ?').run(nodes[0].id);
    db2.close();
    list = (await call('/api/domains')).data.domains;
    row = list.find(d => d.id === dom.id);
    assert(row.node_count === 2, `删除后知识点数应为 2，实际 ${row.node_count}`);

    console.log('HOME-METRICS OK: 知识点数、待复习与今日建议时长均正确');
  } finally {
    child.kill('SIGTERM'); mock.close();
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
}
run().catch(e => { console.error(e.message); process.exitCode = 1; });
