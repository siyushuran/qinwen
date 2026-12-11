// 提示阶梯 + 费曼关：验证「追问不是代答」是服务端强约束，而不是文案自觉。
// 做法：模拟模型把收到的 prompt 原样流式回吐，于是可以从回复文本里读出服务端到底注入了什么。
// 运行：node server/hint-test.mjs
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(__dirname, 'server.mjs');
const WEB_DIR = path.join(ROOT, 'web', 'dist');

const assert = (cond, msg) => { if (!cond) throw new Error('断言失败：' + msg); };
const freePort = () => new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const wait = ms => new Promise(r => setTimeout(r, ms));

// 模拟模型：把 prompt 分成三段流式回吐，顺便验证分片重组
async function startEchoModel() {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const prompt = String(body.messages?.[0]?.content || '');
      const reply = (obj) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(obj) } }] }));
      };
      if (prompt.includes('知识体系拆解教练')) {
        return reply({ facets: [{ name: '基础概念', points: [{ name: '概念甲', cognitive_level: 1 }] }] });
      }
      if (prompt.includes('出题老师')) {
        return reply({
          type: 'single', stem: '下面哪一个是正确选项？',
          options: ['正确项', '干扰项一', '干扰项二', '干扰项三'], answer: 'A',
          explanation: '因为如此这般',
        });
      }
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const frame = (c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`;
        const cut = Math.ceil(prompt.length / 3);
        res.write(frame(prompt.slice(0, cut)));
        setTimeout(() => {
          res.write(frame(prompt.slice(cut, cut * 2)));
          res.write(frame(prompt.slice(cut * 2)));
          res.end(`data: ${JSON.stringify({ choices: [{ delta: {} }] })}\n\ndata: [DONE]\n\n`);
        }, 10);
        return;
      }
      return reply({ judged: '对', explanation: '讲解', followups: [] });
    });
  });
  const port = await freePort();
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return { server, port };
}

async function waitHealth(base) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return r.json();
    } catch { /* 尚未就绪 */ }
    await wait(100);
  }
  throw new Error('后端未能启动');
}

async function run() {
  assert(fs.existsSync(SERVER), '服务端文件存在');
  const mock = await startEchoModel();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qingwen-hint-'));
  const apiPort = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, WEB_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', c => logs += c);
  child.stderr.on('data', c => logs += c);
  const base = `http://127.0.0.1:${apiPort}`;
  let token = '';

  const call = async (p, opts = {}) => {
    const r = await fetch(base + p, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
    });
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('json') ? await r.json() : await r.text();
    if (!r.ok) throw new Error(`${opts.method || 'GET'} ${p} -> ${r.status}: ${JSON.stringify(data)}`);
    return { data, headers: r.headers };
  };
  const post = (p, body) => call(p, { method: 'POST', body: JSON.stringify(body) });

  // 追问一次，返回模型看到的完整 prompt（就是回吐的正文）
  const chatPrompt = async (payload) => {
    const r = await fetch(base + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    assert(r.ok, `追问接口可建立（${r.status}）`);
    const raw = await r.text();
    const text = raw.split('\n')
      .filter(l => l.startsWith('data:'))
      .map(l => { try { return JSON.parse(l.slice(5).trim()); } catch { return {}; } })
      .filter(ev => ev.content)
      .map(ev => ev.content).join('');
    assert(raw.includes('"done":true'), 'SSE 正常结束');
    return text;
  };

  try {
    await waitHealth(base);
    token = (await post('/api/auth/setup', { password: 'test1234' })).data.token;
    await post('/api/settings', {
      llm_base_url: `http://127.0.0.1:${mock.port}/v1`,
      llm_api_key: 'sk-hint-test', llm_chat_model: 'mock-chat', llm_fast_model: '',
    });
    const domain = (await post('/api/domains', { name: '提示阶梯测试', level: '学过一点' })).data;
    await post(`/api/domains/${domain.id}/build`, {});
    const detail = (await call(`/api/domains/${domain.id}`)).data;
    const point = detail.nodes.find(n => n.parent_id);
    assert(point, '存在知识点');
    const q = (await post('/api/questions', { node_id: point.id, difficulty: 2 })).data.question;

    const EXPLAIN = '因为如此这般';

    // 1) 默认一级：解析根本不下发，模型客观上没法抄答案
    const l1 = await chatPrompt({ question_id: q.id, content: '这题怎么想？', history: [] });
    assert(l1.includes('只允许给第一级提示'), '默认走一级提示：' + l1.slice(0, 120));
    assert(!l1.includes(EXPLAIN), '一级提示不下发解析，模型无从抄答案');

    // 2) 二级：给了解析，但明确禁止说破
    const l2 = await chatPrompt({ question_id: q.id, content: '还是不会', hint_level: 2, history: [] });
    assert(l2.includes('允许给第二级提示'), '二级提示生效');
    assert(l2.includes(EXPLAIN), '二级才把解析交给模型');
    assert(l2.includes('禁止说出正确选项原文'), '二级仍禁止直接报答案');

    // 3) 三级：允许摊牌，但仍要求接在用户思路后面
    const l3 = await chatPrompt({ question_id: q.id, content: '直接告诉我吧', hint_level: 3, history: [] });
    assert(l3.includes('允许摊牌（第三级）'), '三级提示生效');
    assert(l3.includes('先说他的思路差在哪一环'), '摊牌也要先批思路');

    // 4) 越界等级被钳制，不会变成「无限提示」或报错
    const over = await chatPrompt({ question_id: q.id, content: '等级越界', hint_level: 99, history: [] });
    assert(over.includes('允许摊牌（第三级）'), 'hint_level 超上限被钳到 3');
    const under = await chatPrompt({ question_id: q.id, content: '等级越界', hint_level: 0, history: [] });
    assert(under.includes('只允许给第一级提示'), 'hint_level 低于下限被钳到 1');

    // 5) 先想再问：自述思路必须进入 prompt，并要求先批思路
    const withStance = await chatPrompt({
      question_id: q.id, content: '我卡住了', hint_level: 1,
      stance: '我猜是先看条件二，但算到一半不敢确定', history: [],
    });
    assert(withStance.includes('我猜是先看条件二'), '自述思路被带进 prompt');
    assert(withStance.includes('先回应这段思路'), '要求先批思路再给线索');

    // 6) 费曼关：用户来讲，ai 只诊断；不下发答案与解析
    const fey = await chatPrompt({
      question_id: q.id, mode: 'feynman',
      content: '这个东西大概就是把两个条件叠起来一起看，然后取交集。', history: [],
    });
    assert(fey.includes('用户现在要用自己的话讲这个知识点'), '讲解模式提示词生效');
    assert(fey.includes('不要重写他的解释'), '讲解模式禁止代答与改写');
    assert(!fey.includes(EXPLAIN), '讲解模式不下发解析，避免 AI 用解析反推答案');

    // 7) 空内容仍然按老规矩 400
    const empty = await fetch(base + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ question_id: q.id, content: '   ', history: [] }),
    });
    assert(empty.status === 400, '空追问仍是 400');

    // 8) 未登录拒绝
    const anon = await fetch(base + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question_id: q.id, content: 'hi', history: [] }),
    });
    assert(anon.status === 401, '未登录 401');

    console.log('HINT OK: 提示阶梯与费曼关的服务端约束生效');
  } catch (e) {
    if (logs.trim()) console.error('服务端日志：\n' + logs.trim());
    throw e;
  } finally {
    if (token) { try { await post('/api/auth/logout', {}); } catch { /* 已退出 */ } }
    child.kill('SIGTERM');
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    mock.server.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结论 */ }
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

run().catch((e) => { console.error(e.message); process.exit(1); });
