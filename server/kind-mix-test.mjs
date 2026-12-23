// 题类配比回归测试：理论题七成、实践题三成，且题类与题型轮换、跨章节穿插互不打架。
// 运行：node server/kind-mix-test.mjs
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, 'server.mjs');
const WEB_DIR = path.resolve(__dirname, '..', 'web', 'dist');
const assert = (c, m) => { if (!c) throw new Error('断言失败：' + m); };
const freePort = () => new Promise(r => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});
const wait = ms => new Promise(r => setTimeout(r, ms));

// 与 server.mjs 的 FRAMINGS 对齐：题类筛过之后，题型必须落在同一类里
const THEORY_KEYS = new Set(['principle', 'concept', 'boundary', 'misconception', 'causal', 'counterexample']);
const PRACTICE_KEYS = new Set(['case-recognize', 'case-explain', 'scenario', 'case-decide', 'transfer', 'analogy']);
const PRACTICE_SLOTS = [3, 6, 9];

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
          { name: '第二章', points: [{ name: '乙一', cognitive_level: 1 }, { name: '乙二', cognitive_level: 1 }] },
        ] });
      }
      if (prompt.includes('出一道排序题')) {
        return reply({ type: 'order', stem: '请把下列步骤按正确顺序排列',
          options: ['第二步做判断', '第一步看条件', '第三步给结论'],
          answer: ['第一步看条件', '第二步做判断', '第三步给结论'],
          explanation: '先看条件再做判断最后给结论。' });
      }
      if (prompt.includes('校对练习题的文字编辑')) {
        if (prompt.includes('排序题')) {
          return reply({ stem: '请把下列步骤按正确顺序排列',
            options: ['第二步做判断', '第一步看条件', '第三步给结论'],
            answer: ['第一步看条件', '第二步做判断', '第三步给结论'],
            explanation: '先看条件再做判断最后给结论。' });
        }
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
      if (prompt.includes('只根据资料')) {
        return reply({ type: 'single', stem: '根据文章，下面哪项成立？',
          options: ['正确项', '干扰一', '干扰二'], answer: '正确项',
          explanation: '依据[0]', chunk_index: 0 });
      }
      return reply({ type: 'single', stem: '普通题？', options: ['正确项', '干扰一', '干扰二'],
        answer: 'A', explanation: '原始解析' });
    });
  });
  const mockPort = await freePort();
  await new Promise(r => mock.listen(mockPort, '127.0.0.1', r));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qingwen-kind-mix-'));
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
    assert(health.kind_mix_version === 1, '健康检查带题类配比版本');
    assert(health.kind_mix === 'theory7:practice3', '健康检查声明七三配比');

    token = (await post('/api/auth/setup', { password: 'test1234' })).token;
    await post('/api/settings', {
      llm_base_url: `http://127.0.0.1:${mockPort}/v1`, llm_api_key: 'sk-test', llm_chat_model: 'mock-chat',
    });
    const domain = await post('/api/domains', { name: '题类配比测试领域', level: '零基础' });
    await post(`/api/domains/${domain.id}/build`, {});
    const detail = await call(`/api/domains/${domain.id}`);
    const points = detail.nodes.filter(n => n.parent_id);
    assert(points.length >= 4, '至少四个知识点跨两章');
    const main = points[0];
    const otherChapter = points.find(p => p.parent_id !== main.parent_id);
    assert(otherChapter, '存在其他章节知识点');

    // 连出 10 道题：种子是该知识点已出题总数，从 0 开始逐题加一
    const generated = [];
    for (let i = 0; i < 10; i++) {
      const before = prompts.length;
      const body = { node_id: main.id, difficulty: 1, regenerate: true };
      // 第 4 道（种子 3，落在实践题窗口）显式指定关联节点：跨领域题也必须按题类出实践题
      if (i === 3) body.related_node_ids = [otherChapter.id];
      const q = await post('/api/questions', body);
      assert(q.cached === false, `第 ${i + 1} 道是新生成的题`);
      const made = prompts.slice(before).filter(p => p.includes('【本题题类】'));
      assert(made.length === 1, `第 ${i + 1} 道只生成一次（实际 ${made.length} 次）`);
      generated.push({ prompt: made[0], question: q.question });
    }

    const kinds = generated.map(({ prompt }) => {
      const theory = prompt.includes('理论题：');
      const practice = prompt.includes('实践题：');
      assert(theory !== practice, '每道题恰好落在一个题类里');
      return practice ? 'practice' : 'theory';
    });
    const theoryCount = kinds.filter(k => k === 'theory').length;
    const practiceCount = kinds.filter(k => k === 'practice').length;
    assert(theoryCount === 7 && practiceCount === 3, `十道题里七理论三实践（实际 ${theoryCount}/${practiceCount}）`);
    kinds.forEach((k, i) => {
      const want = PRACTICE_SLOTS.includes(i) ? 'practice' : 'theory';
      assert(k === want, `第 ${i + 1} 道应为 ${want}（实际 ${k}）`);
    });

    // 题型必须与题类同侧，不能出现「理论题却要求真实场景」这种自相矛盾
    generated.forEach(({ prompt }, i) => {
      const key = (prompt.match(/【本课题型】([a-z-]+)/) || [])[1];
      assert(key, `第 ${i + 1} 道提示词带题型`);
      const set = kinds[i] === 'practice' ? PRACTICE_KEYS : THEORY_KEYS;
      assert(set.has(key), `第 ${i + 1} 道题型 ${key} 与题类 ${kinds[i]} 一致`);
    });

    // 实践题不与自动穿插叠加：自动穿插只占 0/1/2 位，实践题只占 3/6/9 位
    generated.forEach(({ prompt }, i) => {
      const bridged = prompt.includes('擅长「知识迁移」的出题老师');
      if (kinds[i] === 'practice' && i !== 3) assert(!bridged, `第 ${i + 1} 道实践题不该被自动穿插成跨章节题`);
    });
    assert(generated[3].prompt.includes('擅长「知识迁移」的出题老师'), '显式指定的关联节点仍然生效');
    assert(kinds[3] === 'practice', '显式跨领域题在实践题窗口里按实践题出');
    assert((generated[3].question.related_node_ids || []).includes(otherChapter.id), '显式关联节点落库');

    // 排序题是用户显式指定的题型，不参与题类配比
    const beforeOrder = prompts.length;
    const order = await post('/api/questions', { node_id: main.id, difficulty: 1, type: 'order', regenerate: true });
    assert(order.question.type === 'order', '排序题落库为 order');
    const orderPrompts = prompts.slice(beforeOrder);
    assert(orderPrompts.some(p => p.includes('出一道排序题')), '排序题走排序题提示词');
    assert(orderPrompts.every(p => !p.includes('【本题题类】')), '排序题提示词不带题类');

    // ---- 资料出题走同一条配比：种子同样是该知识点已出题总数 ----
    const md = '# 资料题类测试\n\n先看条件再做判断。\n\n## 第一步\n\n文章称质数只能被 1 和自己整除。\n\n## 第二步\n\n复平面横轴是实部，纵轴是虚部。\n';
    const mat = await post('/api/materials', { title: '题类测试资料', content: md });
    const materialId = mat.material.id;
    const built = await post(`/api/materials/${materialId}/build`, { domain_name: '资料题类领域' });
    const matPoint = built.nodes.find(n => n.parent_id);
    assert(matPoint, '资料拆出知识点');

    const kindsOf = (list) => list.map(prompt => {
      const theory = prompt.includes('理论题：');
      const practice = prompt.includes('实践题：');
      assert(theory !== practice, '每道题恰好落在一个题类里');
      return practice ? 'practice' : 'theory';
    });

    // 连出两批，验证配比窗口每 10 道重复一次，而不是只对第一批成立
    for (const round of [1, 2]) {
      const before = prompts.length;
      const batch = await post(`/api/materials/${materialId}/questions`, { node_id: matPoint.id, count: 10, difficulty: 1 });
      assert(batch.created === 10, `资料第 ${round} 批出题 10 道（实际 ${batch.created}）`);
      const made = prompts.slice(before).filter(p => p.includes('只根据资料') && p.includes('【本题题类】'));
      assert(made.length === 10, `资料第 ${round} 批每道题只生成一次（实际 ${made.length}）`);
      const ks = kindsOf(made);
      const t = ks.filter(k => k === 'theory').length;
      const pc = ks.filter(k => k === 'practice').length;
      assert(t === 7 && pc === 3, `资料第 ${round} 批七理论三实践（实际 ${t}/${pc}）`);
      ks.forEach((k, i) => {
        const want = PRACTICE_SLOTS.includes(i) ? 'practice' : 'theory';
        assert(k === want, `资料第 ${round} 批第 ${i + 1} 道应为 ${want}（实际 ${k}）`);
      });
      made.forEach((prompt, i) => {
        const key = (prompt.match(/【本课题型】([a-z-]+)/) || [])[1];
        const set = ks[i] === 'practice' ? PRACTICE_KEYS : THEORY_KEYS;
        assert(key && set.has(key), `资料第 ${round} 批第 ${i + 1} 道题型 ${key} 与题类 ${ks[i]} 一致`);
      });
    }

    // 资料排序题同样不参与配比
    const beforeMatOrder = prompts.length;
    const matOrder = await post(`/api/materials/${materialId}/questions`, { node_id: matPoint.id, count: 1, type: 'order' });
    assert(matOrder.created === 1, '资料排序题落库');
    const matOrderPrompts = prompts.slice(beforeMatOrder);
    assert(matOrderPrompts.some(p => p.includes('出一道排序题')), '资料排序题走排序题提示词');
    assert(matOrderPrompts.every(p => !p.includes('【本题题类】')), '资料排序题提示词不带题类');

    // 配比可以直接从库里核对：题类写进了 prompt_ver
    const dbPath = path.join(dataDir, 'qingwen.db');
    let db;
    try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch { db = new DatabaseSync(dbPath); }
    const rows = db.prepare('SELECT prompt_ver FROM question WHERE node_id = ?').all(main.id);
    const matRows = db.prepare('SELECT prompt_ver FROM question WHERE node_id = ?').all(matPoint.id);
    db.close();
    const dbTheory = rows.filter(r => String(r.prompt_ver || '').includes('-theory')).length;
    const dbPractice = rows.filter(r => String(r.prompt_ver || '').includes('-practice')).length;
    assert(rows.length === 11, `库里该知识点共 11 道题（实际 ${rows.length}）`);
    assert(dbTheory === 7 && dbPractice === 3, `库里 prompt_ver 记下七理论三实践（实际 ${dbTheory}/${dbPractice}）`);
    const matTheory = matRows.filter(r => String(r.prompt_ver || '').includes('-theory')).length;
    const matPractice = matRows.filter(r => String(r.prompt_ver || '').includes('-practice')).length;
    assert(matRows.length === 21, `资料知识点共 21 道题（实际 ${matRows.length}）`);
    assert(matTheory === 14 && matPractice === 6, `资料题库记下十四理论六实践（实际 ${matTheory}/${matPractice}）`);

    console.log('KIND MIX OK: 普通题与资料题都是十道题七理论三实践，题类与题型、穿插、排序题均不冲突');
  } finally {
    child.kill('SIGTERM');
    mock.close();
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().catch(e => { console.error(e.message); process.exitCode = 1; });
