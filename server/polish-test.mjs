// 润色回归测试：提示词带上文字口径；润色只改文字，答案下标和判题结果不变。
// 运行：node server/polish-test.mjs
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
      if (prompt.includes('校对练习题的文字编辑')) {
        // 按提示词里的原选项顺序逐条改写，答案落在原来的位置。
        // 答案位置入库时已被配额重排过，mock 不能假设正确项永远在 A。
        const rename = { '原始正确项': '改写后的正确项', '原始干扰一': '改写后的干扰一', '原始干扰二': '改写后的干扰二' };
        const opts = [...prompt.matchAll(/^([A-F])\. (.+)$/gm)]
          .map(([, letter, text]) => ({ letter, text: rename[text.trim()] || text.trim() }));
        const originalAnswer = (prompt.match(/原正确答案：(.+)/)?.[1] || '').trim();
        const pos = Math.max(0, opts.findIndex(o => o.text === (rename[originalAnswer] || originalAnswer)));
        if (opts.length) {
          return reply({
            stem: '改写后的题干是什么？',
            options: opts.map(o => o.text),
            answer: opts[pos].letter,
            explanation: '改写后的解析，讲的是原来的依据。',
          });
        }
        return reply({
          stem: '改写后的题干是什么？',
          options: ['改写后的正确项', '改写后的干扰一', '改写后的干扰二'],
          answer: 'A',
          explanation: '改写后的解析，讲的是原来的依据。',
        });
      }
      return reply({ type: 'single', stem: '原题题干是什么？',
        options: ['原始正确项', '原始干扰一', '原始干扰二'], answer: 'A', explanation: '原始解析' });
    });
  });
  const mockPort = await freePort();
  await new Promise(r => mock.listen(mockPort, '127.0.0.1', r));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qingwen-polish-'));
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
    const health = await call('/api/health');
    assert(health.polish_version === 2, '健康接口带润色版本');
    token = (await post('/api/auth/setup', { password: 'test1234' })).token;
    await post('/api/settings', {
      llm_base_url: `http://127.0.0.1:${mockPort}/v1`,
      llm_api_key: 'sk-test', llm_chat_model: 'mock-chat',
    });
    const domain = await post('/api/domains', { name: '润色测试领域', level: '零基础' });
    await post(`/api/domains/${domain.id}/build`, {});
    const detail = await call(`/api/domains/${domain.id}`);
    const point = detail.nodes.find(n => n.parent_id);
    assert(point, '存在知识点');

    const q1 = await post('/api/questions', { node_id: point.id, difficulty: 1 });
    const genPrompt = prompts.find(p => p.includes('【1档·识记】'));
    assert(genPrompt.includes('【题干与选项的文字要求'), '出题提示词带文字口径规则');
    assert(genPrompt.includes('干扰项要对应真实的常见错法'), '出题提示词带命题规范');

    // 出题链路自动润色：生成后应立即调用润色，无需用户点按钮
    assert(prompts.some(p => p.includes('校对练习题的文字编辑')), '出题后自动调用润色');
    assert(q1.question.stem === '改写后的题干是什么？', '出题返回的题干已自动润色');
    // 选项顺序会按答案位置配额重排，这里只验证润色后的文本在选项里，不假设位置
    assert(q1.question.options.includes('改写后的正确项'), '出题返回的选项已自动润色');
    assert(!('answer' in q1.question), '公开题目不带答案');

    // 手动润色接口仍可用于存量题目（批量脚本依赖）
    const polished = await post(`/api/questions/${q1.question.id}/polish`);
    assert(polished.polished === true, '润色接口成功');
    assert(polished.question.stem === '改写后的题干是什么？', '题干已改写');

    // 用改写后的正确项作答，必须判对：证明答案下标回填正确
    const attempt = await post('/api/attempts', {
      question_id: q1.question.id, answer: '改写后的正确项', duration_ms: 1000,
    });
    assert(attempt.is_correct === 1, '润色后原正确答案仍判对');

    // 错误项仍判错
    const wrong = await post('/api/attempts', {
      question_id: q1.question.id, answer: '改写后的干扰一', duration_ms: 1000,
    });
    assert(wrong.is_correct === 0, '润色后干扰项仍判错');

    // 题目清单可用于批量润色
    const list = await call(`/api/questions?domain_id=${domain.id}&limit=10`);
    assert(list.items.length >= 1 && list.items[0].id === q1.question.id, '题目清单返回题目');

    console.log('POLISH OK: 文字口径已注入，润色后判题不变');
  } finally {
    child.kill('SIGTERM');
    mock.close();
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().catch(e => { console.error(e.message); process.exitCode = 1; });
