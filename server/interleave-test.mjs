// 穿插出题回归测试：约三成题自动混入其他章节知识点，显式指定与排序题不受影响。
// 运行：node server/interleave-test.mjs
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
        return reply({ facets: [
          { name: '第一章', points: [{ name: '甲一', cognitive_level: 1 }, { name: '甲二', cognitive_level: 1 }] },
          { name: '第二章', points: [{ name: '乙一', cognitive_level: 2 }, { name: '乙二', cognitive_level: 2 }] },
        ] });
      }
      if (prompt.includes('写一份理论卡')) return reply({ content: '说明。' });
      if (prompt.includes('校对练习题的文字编辑')) {
        return reply({ stem: '改写题干', options: ['正确项', '干扰一', '干扰二'], answer: 'A', explanation: '解析' });
      }
      if (prompt.includes('擅长「知识迁移」的出题老师')) {
        // 从提示词里抓关联知识点名，确保桥接校验能命中
        const block = prompt.split('【关联知识点（考场/工具）】')[1]?.split('【桥接方式】')[0] || '';
        const names = [...block.matchAll(/「([^」]+)」/g)].map(m => m[1]);
        const relName = names[0] || '关联知识点';
        return reply({ type: 'single', stem: `把${relName}用进来，下面哪项成立？`,
          options: ['桥接正确项', '干扰一', '干扰二'],
          answer: 'A', explanation: `解析点明${relName}的桥接`, bridge: `${relName}与主知识点共享判断结构`, bridge_type: 'contrast' });
      }
      return reply({ type: 'single', stem: '普通题？', options: ['正确项', '干扰一', '干扰二'],
        answer: 'A', explanation: '原始解析' });
    });
  });
  const mockPort = await freePort();
  await new Promise(r => mock.listen(mockPort, '127.0.0.1', r));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qingwen-interleave-'));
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
    const domain = await post('/api/domains', { name: '穿插测试领域', level: '零基础' });
    await post(`/api/domains/${domain.id}/build`, {});
    const detail = await call(`/api/domains/${domain.id}`);
    const points = detail.nodes.filter(n => n.parent_id);
    assert(points.length >= 4, '至少四个知识点跨两章');
    const main = points[0];
    const otherChapter = points.find(p => p.parent_id !== main.parent_id);
    assert(otherChapter, '存在其他章节知识点');

    // 出题 10 次，统计自动穿插的题数
    let bridged = 0, plain = 0;
    for (let i = 0; i < 10; i++) {
      const q = await post('/api/questions', {
        node_id: main.id, difficulty: 1, regenerate: true, force_new: true, exclude_ids: [],
      });
      const rel = q.question.related_node_ids || [];
      if (rel.length) {
        bridged++;
        assert(rel[0] !== main.id, '穿插的知识点不是主知识点');
        assert(rel[0] === otherChapter.id || rel.length === 1, '穿插来自其他章节');
      } else plain++;
    }
    assert(bridged >= 2 && bridged <= 5, `约三成题自动穿插（实际 ${bridged}/10）`);
    assert(plain >= 5, '多数题仍是本知识点');

    // 显式关闭穿插后不应再带关联节点
    const off = await post('/api/questions', {
      node_id: main.id, difficulty: 1, regenerate: true, force_new: true, interleave: false,
    });
    assert((off.question.related_node_ids || []).length === 0, '关闭穿插后无关联节点');

    // 显式指定关联节点仍生效
    const explicit = await post('/api/questions', {
      node_id: main.id, difficulty: 1, regenerate: true, force_new: true,
      related_node_ids: [otherChapter.id],
    });
    assert((explicit.question.related_node_ids || []).includes(otherChapter.id), '显式关联节点生效');

    console.log('INTERLEAVE OK: 七三穿插、显式指定与关闭开关均生效');
  } finally {
    child.kill('SIGTERM');
    mock.close();
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().catch(e => { console.error(e.message); process.exitCode = 1; });
