// 掌握度回归测试：一次答对不再算掌握，跨天跨难度多次正确才升级，答错掉级。
// 运行：node server/mastery-test.mjs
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
        return reply({ facets: [{ name: '基础概念', points: [
          { name: '概念甲', cognitive_level: 1 }, { name: '概念乙', cognitive_level: 2 },
        ] }] });
      }
      if (prompt.includes('写一份理论卡')) return reply({ content: '说明内容。' });
      if (prompt.includes('校对练习题的文字编辑')) {
        return reply({ stem: '改写后的题干', options: ['正确项', '干扰一', '干扰二'], answer: 'A', explanation: '解析' });
      }
      if (prompt.includes('判定结果')) return reply({ judged: '对', explanation: '讲解', followups: [] });
      return reply({ type: 'single', stem: '下面哪一项正确？', options: ['正确项', '干扰一', '干扰二'],
        answer: 'A', explanation: '原始解析' });
    });
  });
  const mockPort = await freePort();
  await new Promise(r => mock.listen(mockPort, '127.0.0.1', r));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qingwen-mastery-'));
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
    if (!r.ok) throw new Error(`${opts.method || 'GET'} ${p} -> ${r.status}: ${JSON.stringify(data)}`);
    return data;
  };
  const post = (p, body) => call(p, { method: 'POST', body: JSON.stringify(body || {}) });

  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await call('/api/health')).ok) break; } catch {}
      await wait(100);
    }
    token = (await post('/api/auth/setup', { password: 'test1234' })).token;
    await post('/api/settings', {
      llm_base_url: `http://127.0.0.1:${mockPort}/v1`, llm_api_key: 'sk-test', llm_chat_model: 'mock-chat',
    });
    const domain = await post('/api/domains', { name: '掌握度测试领域', level: '零基础' });
    await post(`/api/domains/${domain.id}/build`, {});
    const detail = await call(`/api/domains/${domain.id}`);
    const points = detail.nodes.filter(n => n.parent_id);
    assert(points.length >= 2, '至少两个知识点');
    const node = points[0];

    // 同一天连对 5 次：正确次数够，但只有一天一个难度，不能升级
    for (let i = 0; i < 5; i++) {
      const q = await post('/api/questions', { node_id: node.id, difficulty: 1, regenerate: true });
      const r = await post('/api/attempts', { question_id: q.question.id, answer: '正确项', duration_ms: 5000 });
      if (i === 4) assert(r.mastery_level === 'learning', '同一天连对多次不判为熟悉');
    }
    let archive = await call(`/api/mastery?domain_id=${domain.id}`);
    let row = archive.items.find(x => x.id === node.id);
    assert(row.correct_count === 5, '累计正确次数正确');
    assert(row.days === 1 && row.difficulties === 1, '同一天同一难度被如实记录');

    // 模拟真实跨天：把已有证据里的日期扩展成多天、难度扩展成多档，再作答触发判定
    const db = new DatabaseSync(path.join(dataDir, 'qingwen.db'));
    const days = [0, 1, 2].map(d => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10));
    db.prepare(`UPDATE mastery_evidence SET correct_count = 7, correct_days = ?, correct_difficulties = '["1","2","3"]',
      recent_results = '["1","1","1","1","1"]', streak = 5, wrong_count = 0 WHERE node_id = ?`)
      .run(JSON.stringify(days), node.id);
    db.close();
    const finalQ = await post('/api/questions', { node_id: node.id, difficulty: 4, regenerate: true });
    const finalR = await post('/api/attempts', { question_id: finalQ.question.id, answer: '正确项', duration_ms: 5000 });
    assert(finalR.mastery_level === 'familiar' || finalR.mastery_level === 'mastered',
      '跨天跨难度多次正确后升级');

    // 答错打断连击并掉级
    const wrongQ = await post('/api/questions', { node_id: node.id, difficulty: 2, regenerate: true });
    const wrongR = await post('/api/attempts', { question_id: wrongQ.question.id, answer: '干扰一', duration_ms: 5000 });
    assert(wrongR.mastery_level !== 'mastered', '答错后不能保持已掌握');
    assert(wrongR.mastery < finalR.mastery, '答错后连续值下降');

    archive = await call(`/api/mastery?domain_id=${domain.id}`);
    row = archive.items.find(x => x.id === node.id);
    assert(row.wrong_count >= 1 && row.streak === 0, '证据表记录答错与连击清零');
    assert(archive.levels.includes('familiar') && archive.summary, '档案接口返回等级清单与分布');

    console.log('MASTERY OK: 跨天跨难度判定、升级与掉级均生效');
  } finally {
    child.kill('SIGTERM');
    mock.close();
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().catch(e => { console.error(e.message); process.exitCode = 1; });
