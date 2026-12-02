// 模型输出校验层回归：结构不合格要重试一次，两次都不行才失败；代码块包裹要能解析。
// 运行：node server/llm-validate-test.mjs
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
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const wait = ms => new Promise(r => setTimeout(r, ms));

async function run() {
  // 场景开关：由测试逐个切换，mock 按场景返回不合格/合格输出
  let scenario = 'normal';
  const calls = { question: 0, theory: 0 };

  const mock = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
      const p = JSON.parse(raw || '{}').messages?.[0]?.content || '';
      const reply = o => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(o) } }] })); };
      if (p.includes('写一份理论卡')) {
        calls.theory++;
        if (scenario === 'theory-bad-once' && calls.theory === 1) return reply({});
        return reply({ content: '第一段讲概念。' });
      }
      if (p.includes('校对练习题的文字编辑')) return reply({ stem: '润色后的题干', options: ['正确项', '干扰一'], answer: 'A', explanation: '润色后的解析' });
      if (p.includes('知识体系拆解教练')) return reply({ facets: [{ name: '第一章', points: [{ name: '概念甲', cognitive_level: 2 }] }] });
      // 以下都当作出题请求
      calls.question++;
      if (scenario === 'bad-once' && calls.question === 1) return reply({ type: 'single', stem: '答案错位的题', options: ['甲', '乙'], answer: '丙' });
      if (scenario === 'always-bad') return reply({ type: 'single', stem: '答案错位的题', options: ['甲', '乙'], answer: '丙' });
      if (scenario === 'fenced') {
        const body = '```json\n' + JSON.stringify({ type: 'single', stem: '围栏包裹的题', options: ['甲', '乙'], answer: '甲', explanation: '解析' }) + '\n```';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: { content: body } }] }));
      }
      return reply({ type: 'single', stem: '普通题', options: ['正确项', '干扰一'], answer: 'A', explanation: '解析' });
    });
  });

  const mockPort = await freePort(); await new Promise(r => mock.listen(mockPort, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-llm-'));
  const apiPort = await freePort();
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, WEB_DIR }, stdio: 'ignore' });
  let token = '';
  const call = async (p, o = {}) => { const r = await fetch(`http://127.0.0.1:${apiPort}` + p, { ...o, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(o.headers || {}) } }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  const post = (p, b) => call(p, { method: 'POST', body: JSON.stringify(b || {}) });

  try {
    for (let i = 0; i < 60; i++) { try { if ((await call('/api/health')).data.ok) break; } catch {} await wait(100); }
    token = (await post('/api/auth/setup', { password: 'test1234' })).data.token;
    await post('/api/settings', { llm_base_url: `http://127.0.0.1:${mockPort}/v1`, llm_api_key: 'sk-test', llm_chat_model: 'mock-chat' });
    const dom = (await post('/api/domains', { name: '校验测试', level: '零基础' })).data;
    const nodes = [];
    for (let i = 0; i < 4; i++) nodes.push((await post('/api/nodes', { domain_id: dom.id, name: `节点${i}` })).data.id);

    const ask = (nodeId) => post('/api/questions', { node_id: nodeId, difficulty: 1, regenerate: true, interleave: false });

    // 1. 第一次答案不在选项里 → 重试后成功
    scenario = 'bad-once'; calls.question = 0;
    const r1 = await ask(nodes[0]);
    assert(r1.status === 200, `首次不合格应重试成功，实际 ${r1.status} ${JSON.stringify(r1.data)}`);
    assert(calls.question === 2, `应调用模型 2 次（1 次失败 + 1 次重试），实际 ${calls.question}`);
    assert(r1.data.question.type === 'single', '重试后应拿到合法题目');

    // 2. 两次都不合格 → 502，且只重试一次
    scenario = 'always-bad'; calls.question = 0;
    const r2 = await ask(nodes[1]);
    assert(r2.status === 502, `两次不合格应 502，实际 ${r2.status}`);
    assert(calls.question === 2, `最多重试一次，实际调用 ${calls.question} 次`);

    // 3. 代码块包裹的 JSON 要能解析，且不触发重试
    scenario = 'fenced'; calls.question = 0;
    const r3 = await ask(nodes[2]);
    assert(r3.status === 200, `围栏 JSON 应解析成功，实际 ${r3.status}`);
    assert(calls.question === 1, `围栏 JSON 不应重试，实际调用 ${calls.question} 次`);
    assert((r3.data.question.options || []).length >= 2, '围栏 JSON 应生成完整选项');

    // 4. 理论卡结构不合格同样重试
    scenario = 'theory-bad-once'; calls.theory = 0;
    const r4 = await call(`/api/nodes/${nodes[3]}/theory`);
    assert(r4.status === 200, `理论卡应重试成功，实际 ${r4.status}`);
    assert(calls.theory === 2, `理论卡应调用 2 次，实际 ${calls.theory}`);

    console.log('LLM VALIDATE OK: 重试、上限、围栏解析、跨入口一致');
  } finally {
    child.kill('SIGTERM'); mock.close();
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    await wait(300);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 临时目录残留不影响测试 */ }
  }
}
run().catch(e => { console.error(e.message); process.exitCode = 1; });
