// 对抗性修复回归：把审查中发现的攻击场景固化为断言。
// 运行：node server/hardening-test.mjs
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
  let theoryCalls = 0;
  const mock = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
      const p = JSON.parse(raw || '{}').messages?.[0]?.content || '';
      const reply = o => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(o) } }] })); };
      if (p.includes('知识体系拆解教练')) return reply({ facets: [
        { name: '第一章', points: [{ name: '概念甲', cognitive_level: 2 }, { name: '概念乙', cognitive_level: 2 }] },
        { name: '第二章', points: [{ name: '概念丙', cognitive_level: 2 }] }] });
      if (p.includes('写一份理论卡')) { theoryCalls++; return reply({ content: '第一段讲概念 [0]。\n\n第二段讲边界 [99]。' }); }
      if (p.includes('校对练习题的文字编辑')) return reply({ stem: '润色题干', options: ['正确项', '干扰一'], answer: 'A', explanation: '解析' });
      if (p.includes('擅长「知识迁移」')) {
        const block = p.split('【关联知识点（考场/工具）】')[1]?.split('【桥接方式】')[0] || '';
        const rn = [...block.matchAll(/「([^」]+)」/g)].map(m => m[1])[0] || '关联点';
        return reply({ type: 'single', stem: `结合${rn}的题？`, options: ['正确项', '干扰一'], answer: 'A', explanation: `解析${rn}`, bridge: `${rn}桥接`, bridge_type: 'contrast' });
      }
      if (p.includes('判定结果')) return reply({ judged: '对', explanation: '讲解', followups: [] });
      return reply({ type: 'single', stem: '普通题？', options: ['正确项', '干扰一'], answer: 'A', explanation: '解析' });
    });
  });
  const mockPort = await freePort(); await new Promise(r => mock.listen(mockPort, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-hard-'));
  const apiPort = await freePort();
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, WEB_DIR }, stdio: 'ignore' });
  let token = '';
  const call = async (p, o = {}) => { const r = await fetch(`http://127.0.0.1:${apiPort}` + p, { ...o, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(o.headers || {}) } }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  const post = (p, b) => call(p, { method: 'POST', body: JSON.stringify(b || {}) });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await call('/api/health')).data.ok) break; } catch {} await wait(100); }
    token = (await post('/api/auth/setup', { password: 'test1234' })).data.token;
    await post('/api/settings', { llm_base_url: `http://127.0.0.1:${mockPort}/v1`, llm_api_key: 'sk-test', llm_chat_model: 'mock-chat' });
    const dom = (await post('/api/domains', { name: '加固测试', level: '零基础' })).data;
    await post(`/api/domains/${dom.id}/build`, {});
    const detail = (await call(`/api/domains/${dom.id}`)).data;
    const pts = detail.nodes.filter(n => n.parent_id);
    const main = pts[0], cross = pts.find(n => n.parent_id !== main.parent_id);

    // M1：显式传无效关联节点必须 400，不能被静默替换
    const m1 = await post('/api/questions', { node_id: main.id, difficulty: 1, related_node_ids: [main.id], regenerate: true });
    assert(m1.status === 400, `M1 无效关联节点应 400，实际 ${m1.status}`);

    // M2：负数 domain_id 必须 400，不能被钳到 1
    const m2 = await post('/api/challenge/question', { domain_id: -1 });
    assert(m2.status === 400, `M2 负数 domain_id 应 400，实际 ${m2.status}`);

    // M2b：所有 ID 参数同一条规则——给了非法值就拒绝，不许钳到 1（历史复发 3 次）
    const badQuery = await call('/api/questions?domain_id=-1');
    assert(badQuery.status === 400, `M2b questions?domain_id=-1 应 400，实际 ${badQuery.status}`);
    const badNode = await call('/api/nodes/candidates?exclude_id=-1');
    assert(badNode.status === 400, `M2b candidates?exclude_id=-1 应 400，实际 ${badNode.status}`);
    const badAttempt = await post('/api/attempts', { question_id: -1, answer: 'x' });
    assert(badAttempt.status === 400, `M2b attempts question_id=-1 应 400，实际 ${badAttempt.status}`);
    // 缺省仍然合法：不带筛选参数要能正常返回，不能被误判成 0 号实体
    const noFilter = await call('/api/questions?limit=1');
    assert(noFilter.status === 200, `M2b 省略 ID 参数应正常，实际 ${noFilter.status}`);
    // exclude_id=0 是「不排除」的哨兵值，必须 200（前端未选主节点时会发它）
    const zeroExclude = await call('/api/nodes/candidates?exclude_id=0');
    assert(zeroExclude.status === 200, `M2c candidates?exclude_id=0 应 200，实际 ${zeroExclude.status}`);

    // M3：理论卡并发只生成一次
    const before = theoryCalls;
    const [t1, t2] = await Promise.all([call(`/api/nodes/${main.id}/theory`), call(`/api/nodes/${main.id}/theory`)]);
    assert(theoryCalls === before + 1, `M3 并发生成只应调用一次模型，实际 ${theoryCalls - before}`);
    assert(!(t1.data.cached && t2.data.cached), 'M3 至少一个响应是新生成');
    // 幻觉编号剔除只在有资料时生效。直接造资料和切块，用一个新节点验证
    const mdb = new DatabaseSync(path.join(dataDir, 'qingwen.db'));
    const mid = mdb.prepare('INSERT INTO material (domain_id, title, created_at) VALUES (?, ?, ?)')
      .run(dom.id, '资料', new Date().toISOString()).lastInsertRowid;
    mdb.prepare('INSERT INTO material_chunk (material_id, idx, content, created_at) VALUES (?, ?, ?, ?)')
      .run(mid, 0, '概念甲的边界只在特定条件下成立。', new Date().toISOString());
    mdb.prepare('INSERT INTO material_chunk (material_id, idx, content, created_at) VALUES (?, ?, ?, ?)')
      .run(mid, 1, '概念甲的具体用法说明。', new Date().toISOString());
    mdb.close();
    const fresh = pts[pts.length - 1];
    const t3 = await call(`/api/nodes/${fresh.id}/theory`);
    assert(t3.status === 200 && t3.data.card.source === 'material', 'M3 有资料时来源标为 material');
    assert(!t3.data.card.content.includes('[99]'), 'M3 幻觉编号 [99] 应被剔除');

    // L1：同题同日重复提交只计一次
    const q = (await post('/api/questions', { node_id: main.id, difficulty: 1, interleave: false })).data.question;
    for (let i = 0; i < 5; i++) await post('/api/attempts', { question_id: q.id, answer: '正确项', duration_ms: 100 });
    const db = new DatabaseSync(path.join(dataDir, 'qingwen.db'), { readOnly: true });
    const ev = db.prepare('SELECT correct_count, last_question_id FROM mastery_evidence WHERE node_id = ?').get(main.id);
    assert(ev.correct_count === 1, `L1 同题同日重复提交只计一次，实际 ${ev.correct_count}`);
    assert(ev.last_question_id === q.id, 'L1 记录了最后题目 ID');
    db.close();

    // H1：记忆卡复习与作答共用证据表
    const db2 = new DatabaseSync(path.join(dataDir, 'qingwen.db'));
    db2.prepare('INSERT INTO memory_card (node_id, room, cue, answer, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(main.id, '房间', '线索', '答案', new Date().toISOString());
    const cardId = db2.prepare('SELECT last_insert_rowid() id').get().id;
    db2.close();
    const rev = await post(`/api/memory-cards/${cardId}/review`, { remembered: true });
    assert(rev.status === 200 && typeof rev.data.mastery_level === 'string', 'H1 复习返回掌握等级');
    const db3 = new DatabaseSync(path.join(dataDir, 'qingwen.db'), { readOnly: true });
    const after = db3.prepare('SELECT correct_count, level FROM mastery_evidence WHERE node_id = ?').get(main.id);
    assert(after.correct_count >= 2, `H1 复习应计入证据，实际 ${after.correct_count}`);
    db3.close();

    // H2：挑战题并发去重（连点两次复用同一题）
    const ddb = new DatabaseSync(path.join(dataDir, 'qingwen.db'));
    const days = [0, 1, 2].map(d => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10));
    for (const n of pts) ddb.prepare(`INSERT INTO mastery_evidence (node_id, correct_count, wrong_count, correct_days, correct_difficulties, recent_results, streak, level, updated_at) VALUES (?,5,0,?,'["2","3"]','["1","1","1"]',3,'familiar',?) ON CONFLICT(node_id) DO UPDATE SET level='familiar', correct_count=5, recent_results='["1","1","1"]'`).run(n.id, JSON.stringify(days), new Date().toISOString());
    ddb.close();
    const [c1, c2] = await Promise.all([
      post('/api/challenge/question', { domain_id: dom.id, seq: 0 }),
      post('/api/challenge/question', { domain_id: dom.id, seq: 0 }),
    ]);
    assert(c1.status === 200 && c2.status === 200, 'H2 两次挑战都成功');
    assert(c1.data.question.id === c2.data.question.id, 'H2 并发挑战复用同一题，不产生重复题');

    // M4：删领域后新表无孤儿
    await call(`/api/domains/${dom.id}`, { method: 'DELETE' });
    const db4 = new DatabaseSync(path.join(dataDir, 'qingwen.db'), { readOnly: true });
    const orphanTheory = db4.prepare('SELECT COUNT(*) n FROM theory_card WHERE node_id NOT IN (SELECT id FROM node)').get().n;
    const orphanMastery = db4.prepare('SELECT COUNT(*) n FROM mastery_evidence WHERE node_id NOT IN (SELECT id FROM node)').get().n;
    assert(orphanTheory === 0 && orphanMastery === 0, `M4 无孤儿数据，实际 theory=${orphanTheory} mastery=${orphanMastery}`);
    db4.close();

    console.log('HARDENING OK: 15 项攻击场景全部加固通过');
  } finally {
    child.kill('SIGTERM'); mock.close();
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    await wait(300);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 临时目录残留不影响测试 */ }
  }
}
run().catch(e => { console.error(e.message); process.exitCode = 1; });
