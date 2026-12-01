// 综合挑战回归测试：未解锁拒绝，解锁后出跨章桥接题。
// 运行：node server/challenge-test.mjs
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
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const prompt = body.messages?.[0]?.content || '';
      const reply = (obj) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(obj) } }] }));
      };
      if (prompt.includes('知识体系拆解教练')) {
        return reply({ facets: [
          { name: '第一章', points: [{ name: '甲一', cognitive_level: 2 }] },
          { name: '第二章', points: [{ name: '乙一', cognitive_level: 2 }] },
        ] });
      }
      if (prompt.includes('写一份理论卡')) return reply({ content: '说明。' });
      if (prompt.includes('校对练习题的文字编辑')) {
        return reply({ stem: '润色后的综合题', options: ['桥接正确项', '干扰一', '干扰二'],
          answer: 'A', explanation: '润色解析' });
      }
      if (prompt.includes('擅长「知识迁移」的出题老师')) {
        const block = prompt.split('【关联知识点（考场/工具）】')[1]?.split('【桥接方式】')[0] || '';
        const relName = [...block.matchAll(/「([^」]+)」/g)].map(m => m[1])[0] || '关联知识点';
        return reply({ type: 'single', stem: `把${relName}用进来，哪项成立？`,
          options: ['桥接正确项', '干扰一', '干扰二'], answer: 'A',
          explanation: `解析点明${relName}`, bridge: `${relName}与主知识点共享判断结构`, bridge_type: 'contrast' });
      }
      return reply({ type: 'single', stem: '普通题', options: ['正确项', '干扰一'], answer: 'A', explanation: '解析' });
    });
  });
  const mockPort = await freePort();
  await new Promise(r => mock.listen(mockPort, '127.0.0.1', r));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qingwen-challenge-'));
  const apiPort = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, WEB_DIR },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${apiPort}`;
  let token = '';
  const call = async (p, opts = {}) => {
    const r = await fetch(base + p, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
    });
    const data = await r.json();
    return { status: r.status, data };
  };
  const post = async (p, body) => {
    const r = await call(p, { method: 'POST', body: JSON.stringify(body || {}) });
    if (r.status >= 400) throw new Error(`${p} -> ${r.status}: ${JSON.stringify(r.data)}`);
    return r.data;
  };

  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await call('/api/health')).data.ok) break; } catch {}
      await wait(100);
    }
    token = (await post('/api/auth/setup', { password: 'test1234' })).token;
    await post('/api/settings', {
      llm_base_url: `http://127.0.0.1:${mockPort}/v1`, llm_api_key: 'sk-test', llm_chat_model: 'mock-chat',
    });
    const domain = await post('/api/domains', { name: '综合挑战测试领域', level: '零基础' });
    await post(`/api/domains/${domain.id}/build`, {});
    const detail = await call(`/api/domains/${domain.id}`);
    assert(detail.data.challenge.unlocked === false, '初始未解锁');
    assert(detail.data.challenge.need_nodes === 3, '解锁门槛为三个知识点');

    const blocked = await call('/api/challenge/question', {
      method: 'POST', body: JSON.stringify({ domain_id: domain.id }),
    });
    assert(blocked.status === 403, '未解锁时拒绝出题');

    // 领域只有两个知识点，不足门槛；造一个同章节第三点并让三点都熟悉
    const nodes = detail.data.nodes.filter(n => n.parent_id);
    const db = new DatabaseSync(path.join(dataDir, 'qingwen.db'));
    db.prepare(`INSERT INTO node (domain_id, parent_id, name, cognitive_level, status, created_at)
      VALUES (?, ?, '甲二', 2, 'active', ?)`).run(domain.id, nodes[0].parent_id, new Date().toISOString());
    const all = db.prepare('SELECT id, parent_id FROM node WHERE domain_id = ? AND parent_id IS NOT NULL').all(domain.id);
    const days = [0, 1, 2].map(d => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10));
    for (const n of all) {
      db.prepare(`INSERT INTO mastery_evidence (node_id, correct_count, wrong_count, correct_days,
        correct_difficulties, recent_results, streak, level, updated_at)
        VALUES (?, 5, 0, ?, '["2","3"]', '["1","1","1"]', 3, 'familiar', ?)`)
        .run(n.id, JSON.stringify(days), new Date().toISOString());
    }
    db.close();

    const detail2 = await call(`/api/domains/${domain.id}`);
    assert(detail2.data.challenge.unlocked === true, '三点熟悉且跨两章后解锁');
    assert(detail2.data.challenge.ready_count >= 3, '熟悉知识点计数正确');
    assert(detail2.data.challenge.chapters >= 2, '覆盖章节数正确');

    const q = await post('/api/challenge/question', { domain_id: domain.id, seq: 0 });
    assert(q.challenge === true, '返回标记为综合挑战题');
    assert(q.question.related_node_ids.length === 1, '综合题带一个关联知识点');
    assert(q.question.stem === '润色后的综合题', '综合题经过自动润色');
    assert(q.primary && q.related, '返回桥接的两端信息');
    assert(q.primary.name !== q.related.name, '主知识点与关联知识点不同');

    console.log('CHALLENGE OK: 解锁门槛、跨章出题与自动润色均生效');
  } finally {
    child.kill('SIGTERM');
    mock.close();
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().catch(e => { console.error(e.message); process.exitCode = 1; });
