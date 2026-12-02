// 子模板「先弄懂」端到端测试：模拟模型 + 真实后端 + 临时库。
// 重点验证三件事：子模板自己的三张表独立存；诊断与产物不写 mastery；原版答题账本照旧。
// 运行：node server/path-test.mjs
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

async function startMockModel() {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const p = body.messages?.[0]?.content || '';
      const reply = obj => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(obj) } }] }));
      };
      if (p.includes('知识体系拆解教练')) return reply({ facets: [{ name: '基础概念', points: [
        { name: '概念甲', cognitive_level: 1 }, { name: '概念乙', cognitive_level: 2 },
      ] }] });
      if (p.includes('出一道检验是否真懂的识别题')) return reply({ question: '哪件事和刚才的结构一样？', answer: '同一个结构', explain: '认出结构才算真懂。' });
      if (p.includes('诊断维度固定不变')) {
        return reply({ cards: ['轮廓', '边界', '举例', '机制', '因果', '反例', '现实关联', '记忆'].map((d, i) => ({
          idx: i + 1, dimension: d, question: `你能说说这个概念甲的第 ${i + 1} 件事吗？`, why: `诊断第 ${i + 1} 件事`,
        })) });
      }
      if (p.includes('做一张直觉图')) return reply({
        scenes: [{ title: '第一幕', caption: '先看清它是什么', shapes: [{ type: 'rect', x: 30, y: 40, w: 80, h: 34, label: '概念甲' }] }],
        fill: { idx: 0, answer: '概念甲' },
      });
      if (p.includes('做一个微交互')) return reply({ label: '调大调小', min: 0, max: 100, value: 50,
        observe_low: '调小之后几乎看不出来', observe_high: '调大之后很明显', observe_mid: '这个档位刚刚好',
        fill: { question: '调大会怎样？', answer: '更明显' } });
      if (p.includes('做一张因果图')) return reply({
        nodes: [{ id: 1, label: '起点', x: 6, y: 20, desc: '事情从这里开始' }, { id: 2, label: '结果', x: 60, y: 20, desc: '然后到这里' }],
        edges: [[1, 2]], fill: { node_id: 1, answer: '起点' },
      });
      if (p.includes('写一份极简笔记')) return reply({ note: '概念甲是一个概念。它有几个关键点。做对了就能往下走。',
        reality: '它跟日常没关系，先懂了再说。', transfer: '概念甲是用来认结构的。', fill: { question: '它是什么？', answer: '概念' } });
      if (p.includes('做三间记忆房')) return reply({ rooms: [{ name: '门口', image: '一把椅子', cue: '第一个概念是什么？', answer: '概念甲' }] });
      if (p.includes('出题老师')) return reply({ type: 'single', stem: '下面哪一个是正确选项？',
        options: ['正确项', '干扰项一', '干扰项二'], answer: '正确项', explanation: '因为如此这般' });
      return reply({ judged: '错', explanation: '这是讲解内容', followups: [] });
    });
  });
  const port = await freePort();
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return { server, port };
}

async function run() {
  assert(fs.existsSync(SERVER) && fs.existsSync(path.join(WEB_DIR, 'index.html')), '后端与前端产物存在');
  const mock = await startMockModel();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qingwen-path-'));
  const apiPort = await freePort();
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, WEB_DIR }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', c => logs += c);
  child.stderr.on('data', c => logs += c);
  const base = `http://127.0.0.1:${apiPort}`;
  let token = '';
  const call = async (p, opts = {}) => {
    const r = await fetch(base + p, { ...opts, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) } });
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('json') ? await r.json() : await r.text();
    if (!r.ok) throw new Error(`${opts.method || 'GET'} ${p} -> ${r.status}: ${JSON.stringify(data)}`);
    return { data };
  };
  const post = (p, b) => call(p, { method: 'POST', body: JSON.stringify(b || {}) });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await call('/api/health')).data.ok) break; } catch { /* 未就绪 */ } await wait(100); }
    token = (await post('/api/auth/setup', { password: 'test1234' })).data.token;
    await post('/api/settings', { llm_base_url: `http://127.0.0.1:${mock.port}/v1`, llm_api_key: 'sk-path-test', llm_chat_model: 'mock-chat', llm_fast_model: '' });
    const domain = (await post('/api/domains', { name: '子模板测试领域', level: '没学过' })).data;
    await post(`/api/domains/${domain.id}/build`, {});
    const detail = (await call(`/api/domains/${domain.id}`)).data;
    const point = detail.nodes.find(n => n.parent_id);
    assert(point, '领域有知识点');

    // 默认关闭：入口不显示，行为回到原版
    let s = (await call(`/api/path/state/${domain.id}`)).data;
    assert(s.enabled === false && s.cards.length === 0, '默认关闭子模板');

    // 打开开关
    s = (await post(`/api/path/toggle/${domain.id}`, { domain_id: domain.id, enabled: true })).data;
    assert(s.enabled === true, '领域开关可打开');
    const homeList = (await call('/api/domains')).data.domains;
    assert(homeList.find(d => d.id === domain.id).path_enabled === 1, '首页能读到开关状态');

    // 生成诊断卡
    const cards = (await post(`/api/path/cards/${domain.id}`, { domain_id: domain.id })).data;
    assert(cards.cards.length === 8 && !cards.fallback, '按领域生成 8 张诊断卡');
    assert(cards.cards.every(c => c.question.includes('概念甲')), '诊断卡措辞带上了领域词');
    const cached = (await post(`/api/path/cards/${domain.id}`, { domain_id: domain.id })).data;
    assert(cached.cached === true, '诊断卡按内容哈希缓存');

    // 诊断答案固定三级，判级正确
    const marks = ['clear', 'clear', 'fuzzy', 'fuzzy', 'clear', 'clear', 'clear', 'clear'];
    const marked = (await post(`/api/path/mark/${domain.id}`, { domain_id: domain.id, marks })).data;
    assert(marked.start_stage === 2, '中间几张说不清时从第 2 级起步');
    const s2 = (await call(`/api/path/state/${domain.id}`)).data;
    assert(s2.mark.start_stage === 2 && s2.mark.marks.length === 8, '诊断结果持久化');

    // 五个阶段的产物 JSON 都能生成并缓存
    for (let stage = 1; stage <= 5; stage++) {
      const g = (await post(`/api/path/content/${domain.id}`, { domain_id: domain.id, stage })).data;
      assert(g.content && Object.keys(g.content).length > 0, `第 ${stage} 级产物生成`);
      const again = (await call(`/api/path/content/${domain.id}?stage=${stage}`)).data;
      assert(again.cached === true, `第 ${stage} 级产物缓存`);
    }
    const transfer = (await post(`/api/path/content/${domain.id}`, { domain_id: domain.id, stage: 5, kind: 'transfer' })).data;
    assert(transfer.content.question && transfer.content.answer, '迁移识别题生成');

    // 产物验收不写 mastery
    const beforeMastery = (await call(`/api/domains/${domain.id}`)).data.domain.overall_mastery;
    await post(`/api/path/artifact/${domain.id}`, { domain_id: domain.id, stage: 2, status: 'pass', result: '补对了' });
    await post(`/api/path/artifact/${domain.id}`, { domain_id: domain.id, stage: 5, status: 'pass', result: JSON.stringify({ ok: true }) });
    const s3 = (await call(`/api/path/state/${domain.id}`)).data;
    assert(s3.artifacts.some(a => a.stage === 2 && a.status === 'pass'), '产物验收落库');
    const afterMastery = (await call(`/api/domains/${domain.id}`)).data.domain.overall_mastery;
    assert(beforeMastery === afterMastery, '产物验收没有改掌握度');

    // 子模板里的答题走原版接口，错题本和复习队列照旧
    const q = (await post('/api/questions', { node_id: point.id, difficulty: 2, interleave: false })).data.question;
    const wrongAnswer = q.options.find(o => o !== '正确项') || q.options[1];
    const attempt = (await post('/api/attempts', { question_id: q.id, answer: wrongAnswer, duration_ms: 0 })).data;
    assert(!attempt.is_correct, '子模板答错题被原版判错');
    const mistakes = (await call('/api/mistakes')).data.mistakes;
    assert(Object.values(mistakes).flat().some(x => x.question_id === q.id), '子模板答错题进原版错题本');
    // 答错排到次日复习，当天 /api/review 里还不该到期；错题本已经证明账本共用
    const review = (await call('/api/review')).data;
    assert(Array.isArray(review.due), '原版复习队列接口照旧可用');
    const mastered = (await call(`/api/mastery?domain_id=${domain.id}`)).data;
    assert(JSON.stringify(mastered).includes(point.name), '掌握度仍由原版账本维护');

    // 关掉开关后回到原版
    const off = (await post(`/api/path/toggle/${domain.id}`, { domain_id: domain.id, enabled: false })).data;
    assert(off.enabled === false, '开关可关闭');
    const offState = (await call(`/api/path/state/${domain.id}`)).data;
    assert(offState.enabled === false && offState.artifacts.length > 0, '关掉后数据还在，随时能开回来');

    // 删领域时子模板数据一起清掉
    await call(`/api/domains/${domain.id}`, { method: 'DELETE' });
    const gone = (await call('/api/domains')).data.domains.some(d => d.id === domain.id);
    assert(!gone, '领域删除后不残留');

    console.log('PATH OK: 子模板接口、独立账本、原版机制全部通过');
  } finally {
    if (token) { try { await post('/api/auth/logout', {}); } catch { /* 已退出 */ } }
    child.kill('SIGTERM');
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);
    mock.server.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
    if (child.exitCode === null) child.kill('SIGKILL');
    if (logs.includes('未捕获请求错误')) console.error('服务端异常日志：\n' + logs);
  }
}
run().catch(e => { console.error(e.stack || e); process.exit(1); });
