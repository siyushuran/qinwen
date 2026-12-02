// 理论卡回归测试：知识点理论卡按需生成并缓存；答错时回填相关理论段落。
// 运行：node server/theory-test.mjs
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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
  const prompts = [];
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const prompt = body.messages?.[0]?.content || '';
      prompts.push(prompt);
      const reply = (obj) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(obj) } }] }));
      };
      if (prompt.includes('知识体系拆解教练')) {
        return reply({ facets: [{ name: '基础概念', points: [{ name: '概念甲', cognitive_level: 1 }] }] });
      }
      if (prompt.includes('写一份理论卡')) {
        return reply({ content: '概念甲是把输入转成判断的过程。\n\n它只在有明确边界时成立，边界之外会失效。' });
      }
      if (prompt.includes('校对练习题的文字编辑')) {
        return reply({ stem: '改写后的题干是什么？', options: ['正确项', '干扰一', '干扰二'],
          answer: 'A', explanation: '改写后的解析' });
      }
      if (prompt.includes('判定结果')) {
        return reply({ judged: '错', explanation: '讲解内容', followups: [] });
      }
      return reply({ type: 'single', stem: '概念甲的边界是什么？',
        options: ['有明确边界时成立', '任何时候都成立', '只在群体中成立'], answer: 'A', explanation: '原始解析' });
    });
  });
  const mockPort = await freePort();
  await new Promise(r => mock.listen(mockPort, '127.0.0.1', r));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qingwen-theory-'));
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
      llm_base_url: `http://127.0.0.1:${mockPort}/v1`,
      llm_api_key: 'sk-test', llm_chat_model: 'mock-chat',
    });
    const domain = await post('/api/domains', { name: '理论卡测试领域', level: '零基础' });
    await post(`/api/domains/${domain.id}/build`, {});
    const detail = await call(`/api/domains/${domain.id}`);
    const point = detail.nodes.find(n => n.parent_id);
    assert(point, '存在知识点');

    // 首次取理论卡触发生成
    const first = await call(`/api/nodes/${point.id}/theory`);
    assert(first.cached === false, '首次生成理论卡');
    assert(first.card.content.includes('概念甲'), '理论卡内容正确');
    assert(first.card.source === 'generated', '无资料时标为通用解释');
    const second = await call(`/api/nodes/${point.id}/theory`);
    assert(second.cached === true, '再次取用命中缓存');
    assert(second.card.content === first.card.content, '缓存内容一致');

    // 出题并答错，应回填理论卡中与题干相关的段落
    const q = await post('/api/questions', { node_id: point.id, difficulty: 1 });
    const wrong = await post('/api/attempts', {
      question_id: q.question.id, answer: '任何时候都成立', duration_ms: 1000,
    });
    assert(wrong.is_correct === 0, '答错判定正确');
    assert(wrong.theory_excerpt && wrong.theory_excerpt.includes('边界'), '答错回填理论卡相关段落');
    assert(wrong.theory_node_id === point.id, '回填的知识点正确');

    // 答对时不应带理论段落，避免打扰
    const right = await post('/api/attempts', {
      question_id: q.question.id, answer: '正确项', duration_ms: 1000,
    });
    assert(right.is_correct === 1, '答对判定正确');
    assert(!right.theory_excerpt, '答对不回填理论段落');

    // 理论卡正文可划线：前端「原处高亮」的判定是 同知识点 + 同来源 + 卡内含该片段，
    // 这里按同样条件回查一次，确保划下的句子真能回到理论卡里标出来
    const card = first.card.content;
    const picked = card.slice(0, 12).trim();
    assert(picked.length >= 2, '理论卡正文可用于划线');
    const hl = await post('/api/highlights', {
      text: picked, source: 'theory', node_id: point.id, domain_id: domain.id, question_id: q.question.id,
    });
    assert(hl.highlight.source === 'theory', '理论卡划线来源被改写');
    const list = await call('/api/highlights');
    const back = list.items.find(h => h.node_id === point.id && h.source === 'theory' && card.includes(h.text));
    assert(back && back.text === picked, '理论卡划线没能回到原处高亮');

    console.log('THEORY OK: 理论卡生成缓存、答错回链与正文划线均生效');
  } finally {
    child.kill('SIGTERM');
    mock.close();
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().catch(e => { console.error(e.message); process.exitCode = 1; });
