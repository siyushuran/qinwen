import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// 资料库路由与存储（/api/materials/*）。
// 从 server.mjs 拆出：这里只管资料本身的入库、摘要、拆清单、出题与核验；
// 资料对话（SSE 流式）仍留在 server.mjs，避免把流式处理混进来。
export function registerMaterialRoutes(routes, ctx) {
  const {
    db, json, authed, readBody, text, intIn, idIn, idReq, now, transaction, limitOrThrow, modelAvailable, llmChat, llmJson, invalidOutput, retrieveChunks, cleanTags, normalizeQuestion, publicQuestion, answerIndex, parseOrderAnswer, autoPolish, mentionsNode, promptMaterialSummarize, promptMaterialList, promptMaterialQuestion, promptMakeQuestion, promptMakeOrderQuestion, promptBridgeQuestion, promptCrossVerify, promptImageDescribe, promptExplain, framingFor, kindFor, applyPolishedText, scanGenerated, safeParseObject, contentHash, fail, parseTags, splitMaterial, getSetting, parseModelJson, llmConfig, PROMPT_VER, DATA_DIR, arrangeForStore, countDomainData,
  } = ctx;

function loadMaterial(id) {
  const m = db.prepare('SELECT * FROM material WHERE id = ?').get(idIn(id));
  if (!m) fail(404, '资料不存在');
  const chunks = db.prepare('SELECT * FROM material_chunk WHERE material_id = ? ORDER BY idx').all(m.id)
    .map(c => ({ ...c, tags: parseTags(c.tags) }));
  return { m, chunks };
}
function storeChunks(materialId, chunks, claimPolicy) {
  const insert = db.prepare('INSERT INTO material_chunk (material_id, idx, heading, content, tags, claim_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const c of chunks) insert.run(materialId, c.idx, c.heading, c.content, '[]', claimPolicy, now());
}
function materialPublic(m) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM material_chunk WHERE material_id = ?').get(m.id).n;
  const domain = m.domain_id ? db.prepare('SELECT name FROM domain WHERE id = ?').get(m.domain_id) : null;
  return { ...m, chunk_count: count, domain_name: domain?.name || '' };
}
let materialChatStreams = 0;

routes['GET /api/materials'] = (req, res) => {
  if (!authed(req)) return json(res, 401, { error: '未登录' });
  const rows = db.prepare('SELECT * FROM material ORDER BY id DESC').all().map(materialPublic);
  json(res, 200, { materials: rows });
};
// 所有资料入口共用同一条落库链路：哈希幂等 → 切块 → 事务写入
function createMaterial({ title, source = '', content, domainId = null, claimPolicy = 'article_claim', sourceType = 'article' }) {
  const hash = contentHash(content);
  const dup = db.prepare('SELECT * FROM material WHERE content_hash = ? ORDER BY id LIMIT 1').get(hash);
  if (dup) return { material: materialPublic(dup), reused: true };
  const chunks = splitMaterial(content);
  if (!chunks.length) fail(400, '资料切块为空');
  const id = transaction(() => {
    const r = db.prepare('INSERT INTO material (domain_id, title, source_url, source_type, content_hash, claim_policy, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(domainId, title, source, ['article', 'note', 'doc', 'image'].includes(sourceType) ? sourceType : 'article', hash, claimPolicy, '', now());
    storeChunks(Number(r.lastInsertRowid), chunks, claimPolicy);
    return Number(r.lastInsertRowid);
  });
  return { material: materialPublic(db.prepare('SELECT * FROM material WHERE id = ?').get(id)), reused: false };
}
routes['POST /api/materials'] = async (req, res) => {
  if (!authed(req)) return json(res, 401, { error: '未登录' });
  limitOrThrow(req, 'material-create', 10, 60 * 1000);
  const b = await readBody(req, 2e6);
  const title = text(b.title, 120).trim();
  const source = text(b.source_url, 500).trim();
  const content = typeof b.content === 'string' ? b.content.trim().slice(0, 1000000) : '';
  const domainId = idIn(b.domain_id);
  const claimPolicy = ['article_claim', 'verified', 'mixed'].includes(b.claim_policy) ? b.claim_policy : 'article_claim';
  if (!title) return json(res, 400, { error: '资料标题不能为空' });
  if (!content) return json(res, 400, { error: '资料内容不能为空' });
  if (domainId && !db.prepare('SELECT 1 FROM domain WHERE id = ?').get(domainId)) return json(res, 404, { error: '领域不存在' });
  const created = createMaterial({ title, source, content, domainId, claimPolicy, sourceType: b.source_type });
  json(res, 200, { ok: true, ...created });
};
// 图片资料：视觉模型输出结构化描述 → 同一条资料流水线。看不清的部分保留在 uncertain，不编造。
routes['POST /api/materials/image'] = async (req, res) => {
  if (!authed(req)) return json(res, 401, { error: '未登录' });
  limitOrThrow(req, 'material-image', 10, 60 * 1000);
  const b = await readBody(req, 6e6);
  const dataUri = typeof b.image === 'string' ? b.image : '';
  const match = dataUri.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return json(res, 400, { error: '仅支持 PNG / JPEG / WebP / GIF 的 data URL 图片' });
  if (match[2].length > 5e6) return json(res, 413, { error: '图片过大，请使用 3MB 以内的图片' });
  if (!modelAvailable()) return json(res, 500, { error: '模型未配置：请先在设置页填写模型配置' });
  let data;
  try {
    data = await llmJson([{ role: 'user', content: [
      { type: 'text', text: promptImageDescribe(text(b.hint, 400)) },
      { type: 'image_url', image_url: { url: dataUri } },
    ] }], {
      opts: { model: 'fast' },
      tries: 1, // 视觉调用贵，结构不对直接交给下面的 502，不重复烧钱
      validate: (x) => { if (!x || typeof x !== 'object' || typeof x.description !== 'string' || !x.description.trim()) invalidOutput('缺少图片描述'); },
    });
  } catch {
    return json(res, 502, { error: '图片描述失败：当前模型可能不支持视觉输入，或输出不可用' });
  }
  if (!data || typeof data !== 'object' || typeof data.description !== 'string' || !data.description.trim()) {
    return json(res, 502, { error: '图片描述失败：模型输出为空或格式异常' });
  }
  const list = key => (Array.isArray(data[key]) ? data[key] : []).filter(x => typeof x === 'string' && x.trim()).slice(0, 20).map(x => x.slice(0, 300));
  const lines = [`# ${(typeof data.title === 'string' && data.title.trim() ? data.title.trim() : '图片资料').slice(0, 120)}`, '', '> 由视觉模型转写，需与原图核对；未经独立核实。', '', '## 画面概述', data.description.slice(0, 2000), ''];
  const section = (name, key, ordered) => {
    const items = list(key);
    if (!items.length) return;
    lines.push(`## ${name}`, '');
    items.forEach((x, i) => lines.push(ordered ? `${i + 1}. ${x}` : `- ${x}`));
    lines.push('');
  };
  section('关键元素', 'elements', false);
  section('图中文字', 'texts', false);
  section('流程 / 步骤', 'flow', true);
  section('不确定 / 未识别', 'uncertain', false);
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const uploadDir = path.join(DATA_DIR, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const file = `${contentHash(match[2])}.${ext}`;
  fs.writeFileSync(path.join(uploadDir, file), Buffer.from(match[2], 'base64'));
  const imageUrl = `/uploads/${file}`;
  const title = text(b.title, 120).trim() || (typeof data.title === 'string' ? data.title.trim().slice(0, 120) : '') || '图片资料';
  const created = createMaterial({ title, source: imageUrl, content: lines.join('\n').trim(),
    domainId: idIn(b.domain_id), claimPolicy: 'article_claim', sourceType: 'image' });
  json(res, 200, { ok: true, ...created, image_url: imageUrl, uncertain: list('uncertain') });
};
routes['GET /api/materials/:id'] = (req, res, m) => {
  if (!authed(req)) return json(res, 401, { error: '未登录' });
  const { m: material, chunks } = loadMaterial(m.id);
  json(res, 200, { material: materialPublic(material), chunks });
};
routes['DELETE /api/materials/:id'] = (req, res, m) => {
  if (!authed(req)) return json(res, 401, { error: '未登录' });
  const { m: material } = loadMaterial(m.id);
  transaction(() => {
    // 题目保留来源链接，只解除与资料的关联，避免影响已有作答/错题
    db.prepare('UPDATE question SET material_id = NULL, chunk_id = NULL WHERE material_id = ?').run(material.id);
    db.prepare('UPDATE chat_turn SET material_id = NULL WHERE material_id = ?').run(material.id);
    db.prepare('UPDATE highlight SET material_id = NULL, chunk_id = NULL WHERE material_id = ?').run(material.id);
    db.prepare('DELETE FROM memory_card WHERE material_id = ?').run(material.id);
    db.prepare('DELETE FROM material_chunk WHERE material_id = ?').run(material.id);
    db.prepare('DELETE FROM material WHERE id = ?').run(material.id);
  });
  json(res, 200, { ok: true });
};
routes['POST /api/materials/:id/summary'] = async (req, res, m) => {
  if (!authed(req)) return json(res, 401, { error: '未登录' });
  limitOrThrow(req, 'material-summary', 10, 60 * 1000);
  const { m: material, chunks } = loadMaterial(m.id);
  if (material.summary) return json(res, 200, { summary: JSON.parse(material.summary), cached: true });
  if (!modelAvailable()) return json(res, 500, { error: '模型未配置：请先在设置页填写模型配置' });
  let summary;
  try {
    const d = await llmJson([{ role: 'user', content: promptMaterialSummarize(material.title, chunks) }], {
      opts: { model: 'fast' },
      validate: (x) => { if (!x || typeof x !== 'object' || (typeof x.one_line !== 'string' && !Array.isArray(x.points))) invalidOutput('摘要结构不完整'); },
    });
    summary = {
      one_line: typeof d.one_line === 'string' ? d.one_line.slice(0, 300) : '',
      points: (Array.isArray(d.points) ? d.points : []).filter(x => typeof x === 'string').slice(0, 10).map(x => x.slice(0, 120)),
      timeline: (Array.isArray(d.timeline) ? d.timeline : []).filter(x => typeof x === 'string').slice(0, 10).map(x => x.slice(0, 160)),
    };
    if (!summary.one_line && !summary.points.length) throw new Error('empty summary');
  } catch {
    return json(res, 502, { error: '摘要生成失败：模型输出不可用，请重试' });
  }
  db.prepare('UPDATE material SET summary = ? WHERE id = ?').run(JSON.stringify(summary), material.id);
  json(res, 200, { summary, cached: false });
};
routes['POST /api/materials/:id/build'] = async (req, res, m) => {
  if (!authed(req)) return json(res, 401, { error: '未登录' });
  limitOrThrow(req, 'build', 5, 60 * 1000);
  const { m: material, chunks } = loadMaterial(m.id);
  const b = await readBody(req);
  if (!modelAvailable()) return json(res, 500, { error: '模型未配置：请先在设置页填写模型配置' });
  const levelDesc = text(b.level, 200) || '没学过';
  let data;
  try {
    data = await llmJson([{ role: 'user', content: promptMaterialList(material.title, chunks, levelDesc) }], {
      validate: (x) => { if (!x || typeof x !== 'object' || !Array.isArray(x.facets)) invalidOutput('拆解结果缺少 facets'); },
    });
  } catch {
    return json(res, 502, { error: '拆解失败：模型输出不可用，请重试' });
  }
  if (!data || !Array.isArray(data.facets)) return json(res, 502, { error: '拆解失败：模型输出格式异常' });
  const cleaned = [];
  for (const f of data.facets.slice(0, 8)) {
    const name = typeof f?.name === 'string' ? f.name.trim().slice(0, 80) : '';
    const points = (Array.isArray(f?.points) ? f.points : []).slice(0, 12).map(p => ({
      name: typeof p?.name === 'string' ? p.name.trim().slice(0, 80) : '',
      cognitive_level: intIn(p?.cognitive_level, 1, 4, 1),
    })).filter(p => p.name);
    if (name && points.length) cleaned.push({ name, points });
  }
  if (!cleaned.length) return json(res, 502, { error: '拆解失败：知识清单为空' });
  let domainId = idIn(b.domain_id) || material.domain_id;
  if (!domainId) {
    const domainName = text(b.domain_name, 120) || material.title;
    const key = `article://material/${material.id}`;
    const r = db.prepare('INSERT INTO domain (name, source, status, level, created_at, source_key) VALUES (?, ?, ?, ?, ?, ?)')
      .run(domainName, 'material', 'ready', levelDesc, now(), key);
    domainId = Number(r.lastInsertRowid);
  }
  // 复用已关联的领域时，拆解会清空该领域已有的题目与全部练习记录：有数据必须显式确认，
  // 否则资料详情页再点一次「按资料拆清单」就静默删掉全部学习历史。
  const doomed = countDomainData(domainId);
  if (doomed.total > 0 && b.confirm_replace !== true && b.confirm_replace !== 'true') {
    return json(res, 409, {
      error: '这份资料已关联领域，重新拆解会清空该领域已有的题目与练习记录，确认后重试',
      purged: doomed, need: 'confirm_replace',
    });
  }
  const nodes = transaction(() => {
    const old = db.prepare('SELECT id FROM node WHERE domain_id = ?').all(domainId).map(r => r.id);
    const ph = old.map(() => '?').join(',');
    if (ph) {
      db.prepare(`DELETE FROM chat_turn WHERE question_id IN (SELECT id FROM question WHERE node_id IN (${ph}))`).run(...old);
      db.prepare(`DELETE FROM mistake WHERE node_id IN (${ph})`).run(...old);
      db.prepare(`DELETE FROM attempt WHERE node_id IN (${ph})`).run(...old);
      db.prepare(`DELETE FROM question WHERE node_id IN (${ph})`).run(...old);
      db.prepare(`DELETE FROM review_slot WHERE node_id IN (${ph})`).run(...old);
    db.prepare(`DELETE FROM theory_card WHERE node_id IN (${ph})`).run(...old);
    db.prepare(`DELETE FROM mastery_evidence WHERE node_id IN (${ph})`).run(...old);
      db.prepare(`DELETE FROM memory_card WHERE node_id IN (${ph})`).run(...old);
      db.prepare(`DELETE FROM progress WHERE node_id IN (${ph})`).run(...old);
      db.prepare(`DELETE FROM node WHERE id IN (${ph})`).run(...old);
    }
    for (const facet of cleaned) {
      const fr = db.prepare('INSERT INTO node (domain_id, parent_id, name, cognitive_level, created_at) VALUES (?, NULL, ?, 2, ?)')
        .run(domainId, facet.name, now());
      for (const point of facet.points) {
        db.prepare('INSERT INTO node (domain_id, parent_id, name, cognitive_level, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(domainId, fr.lastInsertRowid, point.name, point.cognitive_level, now());
      }
    }
    db.prepare('UPDATE material SET domain_id = ? WHERE id = ?').run(domainId, material.id);
    return db.prepare('SELECT * FROM node WHERE domain_id = ? ORDER BY parent_id NULLS FIRST, id').all(domainId);
  });
  json(res, 200, { ok: true, domain_id: domainId, facets: cleaned, nodes, purged: doomed });
};
routes['POST /api/materials/:id/questions'] = async (req, res, m) => {
  if (!authed(req)) return json(res, 401, { error: '未登录' });
  limitOrThrow(req, 'material-question', 10, 60 * 1000);
  const { m: material, chunks } = loadMaterial(m.id);
  const b = await readBody(req);
  const count = intIn(b.count, 1, 20, 5);
  const difficulty = intIn(b.difficulty, 1, 5, 1);
  if (!material.domain_id) return json(res, 400, { error: '请先把资料关联到领域或先拆解知识清单' });
  let nodes = db.prepare('SELECT * FROM node WHERE domain_id = ?').all(material.domain_id);
  if (b.node_id) {
    const one = nodes.find(n => n.id === idIn(b.node_id));
    if (!one) return json(res, 404, { error: '知识点不存在' });
    nodes = [one];
  } else nodes = nodes.filter(n => n.parent_id !== null);
  if (!nodes.length) return json(res, 400, { error: '领域还没有知识点，请先拆解清单' });
  if (!modelAvailable()) return json(res, 500, { error: '模型未配置：请先在设置页填写模型配置' });
  const interests = getSetting('interests') || '';
  const created = [], failed = [];
  for (let i = 0; i < count; i++) {
    const node = nodes[i % nodes.length];
    const picked = retrieveChunks(chunks, node.name, 6);
    try {
      const wantOrder = b.type === 'order';
      const framingCount = db.prepare('SELECT COUNT(*) AS n FROM question WHERE node_id = ? AND difficulty = ?').get(node.id, difficulty).n;
      // 题类配比用该知识点已出题总数做种子；本批每插入一题计数就前进一格，批量出题同样守住七三开
      const kind = kindFor(db.prepare('SELECT COUNT(*) AS n FROM question WHERE node_id = ?').get(node.id).n);
      const prompt = wantOrder
        ? promptMakeOrderQuestion(node.name, node.cognitive_level, difficulty, interests, picked)
        : promptMaterialQuestion(node.name, node.cognitive_level, difficulty, picked, interests, framingFor(difficulty, framingCount + i, kind), kind);
      // 批量出题，单道失败跳过即可，不回炉重试（否则一轮变两轮）；结构校验统一走 llmJson
      const q = await llmJson([{ role: 'user', content: prompt }], {
        tries: 1,
        validate: (x) => { if (!x || typeof x !== 'object' || typeof x.stem !== 'string' || !x.stem.trim()) invalidOutput('题目缺少题干'); },
      });
      if (!q || typeof q.stem !== 'string' || !q.stem.trim()) throw new Error('invalid stem');
      let type, options, answer;
      if (wantOrder) {
        if (q.type !== 'order') throw new Error('not an order question');
        options = (Array.isArray(q.options) ? q.options : []).filter(o => typeof o === 'string' && o.trim()).map(o => o.trim().slice(0, 120)).slice(0, 6);
        const steps = parseOrderAnswer(q.answer).slice(0, 6);
        if (options.length < 3 || steps.length !== options.length) throw new Error('invalid order steps');
        if (new Set(options).size !== options.length || steps.some(s => !options.includes(s))) throw new Error('order mismatch');
        type = 'order'; answer = JSON.stringify(steps);
      } else {
        type = q.type === 'judge' ? 'judge' : 'single';
        const rawOptions = (Array.isArray(q.options) ? q.options : []).filter(o => typeof o === 'string' && o.trim()).slice(0, 6).map(o => o.trim().slice(0, 300));
        options = type === 'judge' ? ['正确', '错误'] : [...new Set(rawOptions)];
        answer = typeof q.answer === 'string' ? q.answer.trim().slice(0, 300) : '';
        if (options.length < 2 || !answer || answerIndex(answer, options, true) < 0) throw new Error('invalid answer');
      }
      const idx = intIn(q.chunk_index, 0, 10000, picked[0]?.idx ?? 0);
      const chunk = chunks.find(c => c.idx === idx) || picked[0];
      const ordered = arrangeForStore({ type, options, answer, stem: q.stem, explanation: q.explanation });
      const row = transaction(() => {
        const r = db.prepare('INSERT INTO question (node_id, type, difficulty, stem, options, answer, explanation, model, prompt_ver, created_at, source_key, source_url, source_type, material_id, chunk_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(node.id, type, difficulty, ordered.stem.slice(0, 1000), JSON.stringify(ordered.options), ordered.answer,
            typeof ordered.explanation === 'string' ? ordered.explanation.slice(0, 4000) : '', llmConfig().chat_model, PROMPT_VER + (wantOrder ? '-order' : `-material-v1-${kind}`), now(),
            `article://material/${material.id}/q/${crypto.randomBytes(8).toString('hex')}`, material.source_url || '', 'material', material.id, chunk?.id || null);
        return Number(r.lastInsertRowid);
      });
      created.push({ id: row, node_id: node.id, chunk_idx: chunk?.idx ?? null });
    } catch (e) {
      // 单道失败不阻断整批，但要留下原因，否则只能看到「failed: 3」
      console.warn('[qingwen] 资料出题失败', node.name, e.message);
      failed.push({ node_id: node.id, reason: e.message });
    }
  }
  json(res, 200, { ok: true, created: created.length, failed: failed.length, errors: failed.slice(0, 3), questions: created });
};
// 多文档交叉核验：每篇资料先按主张召回片段，模型判断后逐条回溯真实原文
routes['POST /api/materials/verify'] = async (req, res) => {
  if (!authed(req)) return json(res, 401, { error: '未登录' });
  limitOrThrow(req, 'verify', 10, 60 * 1000);
  const b = await readBody(req);
  const claim = text(b.claim, 500).trim();
  if (!claim) return json(res, 400, { error: '请填写要核验的主张' });
  let materials = db.prepare('SELECT id, title, source_url FROM material ORDER BY id').all();
  if (Array.isArray(b.material_ids) && b.material_ids.length) {
    const ids = b.material_ids.map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 8);
    materials = materials.filter(m => ids.includes(m.id));
  } else materials = materials.slice(0, 8);
  if (!materials.length) return json(res, 400, { error: '没有可核验的资料' });
  if (!modelAvailable()) return json(res, 500, { error: '模型未配置：请先在设置页填写模型配置' });
  const sources = [], blocks = [];
  for (const material of materials) {
    const chunks = db.prepare('SELECT * FROM material_chunk WHERE material_id = ? ORDER BY idx').all(material.id);
    for (const c of retrieveChunks(chunks, claim, 3)) {
      sources.push({ material_id: material.id, idx: c.idx, heading: c.heading, content: c.content,
        claim_status: c.claim_status, source_url: material.source_url });
      blocks.push(`资料 id=${material.id} 标题「${material.title}」片段编号=${c.idx} 章节「${c.heading}」口径=${c.claim_status === 'article_claim' ? '文章声称，未经核实' : '资料原文'}\n${c.content.slice(0, 700)}`);
    }
  }
  if (!sources.length) return json(res, 200, { claim, summary: '资料里没有可用片段，无法核验。', items: [], covered: false });
  let parsed;
  try {
    parsed = await llmJson([{ role: 'user', content: promptCrossVerify(claim, blocks.join('\n\n---\n\n')) }], {
      opts: { model: 'fast' },
      validate: (x) => { if (!x || typeof x !== 'object' || !Array.isArray(x.items)) invalidOutput('核验结果缺少 items'); },
    });
  } catch { return json(res, 502, { error: '核验失败：模型输出不可用，请重试' }); }
  const items = [];
  for (const it of (Array.isArray(parsed?.items) ? parsed.items : []).slice(0, 8)) {
    const mid = Number(it?.material_id), idx = Number(it?.idx);
    const src = sources.find(s => s.material_id === mid && s.idx === idx);
    if (!src) continue;
    const quote = text(it.quote, 80).trim();
    if (!quote || !src.content.includes(quote)) continue; // 引用必须逐字命中，杜绝模型伪造证据
    const relation = ['support', 'contradict', 'unrelated'].includes(it.relation) ? it.relation : 'unrelated';
    let note = text(it.note, 120).trim();
    if (src.claim_status === 'article_claim' && !note.startsWith('文章称')) note = `文章称，${note}`;
    items.push({ material_id: mid, idx, heading: src.heading, relation, quote, note, source_url: src.source_url });
  }
  json(res, 200, { claim, summary: text(parsed?.summary, 800) || '未给出总结。', items,
    covered: items.length > 0, sources_checked: sources.length });
};

// ---------- 子模板「先弄懂」接口 ----------
// 这一组接口只读领域与节点，写诊断卡、诊断结果和产物三张独立表。
// 出题和作答继续走原版 /api/questions 与 /api/attempts，这里不碰掌握度和任何原版账本。
  return { loadMaterial, materialPublic, createMaterial };
}
