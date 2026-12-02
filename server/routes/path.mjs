// 学习路径子模板的路由（/api/path/*）。
// 这里只放 HTTP 层：鉴权、参数、事务边界；提示词与领域逻辑仍留在 server.mjs，
// 通过 ctx 注入，避免把 3000 行的单文件一次性拆成互相引用的网状结构。
export function registerPathRoutes(routes, ctx) {
  const {
    db, json, authed, readBody, text, intIn, now, transaction, limitOrThrow,
    modelAvailable, llmChat, llmJson, invalidOutput,
    generateCardText, generateCheckedText, safeParseObject, safeParseArray,
    pathDomain, pathContext, pathContentHash, loadPathState,
    PATH_DIMENSIONS, PATH_FALLBACK_CARDS, PATH_TEXT_FIELDS,
    promptPathCards, promptPathStage, promptPathTransfer,
  } = ctx;

  routes['GET /api/path/state/:id'] = (req, res, m) => {
    if (!authed(req)) return json(res, 401, { error: '未登录' });
    json(res, 200, loadPathState(pathDomain(m.id)));
  };

  routes['POST /api/path/toggle/:id'] = async (req, res, m) => {
    if (!authed(req)) return json(res, 401, { error: '未登录' });
    const d = pathDomain(m.id);
    const b = await readBody(req);
    const enabled = b.enabled === true || b.enabled === 'true';
    db.prepare('UPDATE domain SET path_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, d.id);
    json(res, 200, { ok: true, enabled });
  };

  routes['POST /api/path/cards/:id'] = async (req, res, m) => {
    if (!authed(req)) return json(res, 401, { error: '未登录' });
    limitOrThrow(req, 'path-generate', 20, 60 * 1000);
    const d = pathDomain(m.id);
    const c = pathContext(d);
    const existing = db.prepare('SELECT idx, dimension, question, why FROM diagnosis_card WHERE domain_id = ? AND content_hash = ? ORDER BY idx').all(d.id, c.hash);
    if (existing.length === PATH_DIMENSIONS.length) {
      return json(res, 200, { cards: existing, fallback: false, cached: true, hash: c.hash });
    }
    let cards = PATH_FALLBACK_CARDS.map(([question, dimension], i) => ({ idx: i + 1, dimension, question, why: '' }));
    let fallback = true;
    if (modelAvailable()) {
      try {
        const out = await llmJson([{ role: 'user', content: promptPathCards(d.name, c.nodes, c.summary) }], {
          opts: { model: 'fast' },
          validate: (x) => { if (!x || typeof x !== 'object' || !Array.isArray(x.cards)) invalidOutput('诊断卡缺少 cards'); },
        });
        const raw = Array.isArray(out?.cards) ? out.cards : [];
        const cleaned = PATH_DIMENSIONS.map((dim, i) => {
          const r = raw.find(x => Number(x?.idx) === i + 1) || {};
          const q = text(r.question, 60).trim();
          return { idx: i + 1, dimension: dim, question: q || PATH_FALLBACK_CARDS[i][0], why: text(r.why, 60).trim() };
        });
        // 文案护栏：生成的问法和理由过一遍禁令，命中就重写一次，仍命中退回通用卡
        const guard = await generateCardText(d, c);
        cards = guard.cards; fallback = guard.fallback;
      } catch { /* 模型输出不合规就降级到通用卡 */ }
    }
    transaction(() => {
      db.prepare('DELETE FROM diagnosis_card WHERE domain_id = ? AND content_hash = ?').run(d.id, c.hash);
      for (const card of cards) {
        db.prepare('INSERT INTO diagnosis_card (domain_id, content_hash, idx, dimension, question, why, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(d.id, c.hash, card.idx, card.dimension, card.question, card.why, now());
      }
    });
    json(res, 200, { cards, fallback, cached: false, hash: c.hash });
  };

  routes['POST /api/path/mark/:id'] = async (req, res, m) => {
    if (!authed(req)) return json(res, 401, { error: '未登录' });
    const d = pathDomain(m.id);
    const b = await readBody(req);
    const marks = Array.isArray(b.marks) ? b.marks.slice(0, 8).map(v => ['clear', 'fuzzy', 'never'].includes(v) ? v : 'fuzzy') : [];
    if (marks.length !== PATH_DIMENSIONS.length) return json(res, 400, { error: '需要答完 8 张问题卡' });
    // 判级规则固定：权重 0/1/1.5，连续两张没听过额外降级
    const w = x => x === 'clear' ? 0 : x === 'fuzzy' ? 1 : 1.5;
    let streak = 0, penalty = 0;
    for (const x of marks) { if (x === 'never') { streak++; if (streak >= 2) penalty++; } else streak = 0; }
    const sum = (a, z) => marks.slice(a, z).reduce((t, x) => t + w(x), 0);
    let stage = 4;
    if (sum(0, 2) > 0 || penalty >= 2) stage = 1;
    else if (sum(2, 5) > 0) stage = 2;
    else if (sum(5, 7) > 0) stage = 3;
    else if (w(marks[7]) > 0) stage = 5;
    db.prepare(`INSERT INTO diagnosis_mark (domain_id, content_hash, marks, start_stage, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(domain_id, content_hash) DO UPDATE SET marks = excluded.marks, start_stage = excluded.start_stage, updated_at = excluded.updated_at`)
      .run(d.id, pathContentHash(d), JSON.stringify(marks), stage, now());
    json(res, 200, { ok: true, start_stage: stage, marks });
  };

  routes['GET /api/path/content/:id'] = (req, res, m) => {
    if (!authed(req)) return json(res, 401, { error: '未登录' });
    const d = pathDomain(m.id);
    const q = req._query || {};
    const stage = intIn(q.stage, 1, 5, 1);
    const kind = ['intuition', 'micro', 'causal', 'note', 'memory', 'transfer'].includes(q.kind) ? q.kind : 'stage';
    const row = db.prepare('SELECT content, status, result, updated_at FROM artifact WHERE domain_id = ? AND stage = ? AND kind = ?')
      .get(d.id, stage, kind);
    if (row) {
      let content = {}; try { content = JSON.parse(row.content); } catch { /* 空内容 */ }
      return json(res, 200, { content, status: row.status, result: row.result, cached: true, updated_at: row.updated_at });
    }
    json(res, 200, { content: null, cached: false });
  };

  routes['POST /api/path/content/:id'] = async (req, res, m) => {
    if (!authed(req)) return json(res, 401, { error: '未登录' });
    limitOrThrow(req, 'path-generate', 20, 60 * 1000);
    const d = pathDomain(m.id);
    const b = await readBody(req);
    const stage = intIn(b.stage, 1, 5, 1);
    const kind = b.kind === 'transfer' ? 'transfer' : 'stage';
    const c = pathContext(d);
    const force = b.force === true || b.force === 'true';
    const row = db.prepare('SELECT content FROM artifact WHERE domain_id = ? AND stage = ? AND kind = ?').get(d.id, stage, kind);
    if (row && !force) return json(res, 200, { content: safeParseObject(row.content), cached: true });
    if (!modelAvailable()) return json(res, 500, { error: '模型未配置：请先在设置页填写模型配置' });
    const prompt = kind === 'transfer' ? promptPathTransfer(d.name, c.nodes, c.summary) : promptPathStage(stage, d.name, c.nodes, c.summary);
    let content;
    // 文案护栏：所有给用户看的字段过一遍禁令，命中就重写一次
    try {
      const make = async () => safeParseObject(await llmChat([{ role: 'user', content: prompt }], { json: true, model: 'fast' }));
      const checked = await generateCheckedText(make, PATH_TEXT_FIELDS);
      content = checked.out;
    } catch { return json(res, 502, { error: '生成失败：模型输出不可用，请重试' }); }
    if (!Object.keys(content).length) return json(res, 502, { error: '生成失败：内容为空，请重试' });
    db.prepare(`INSERT INTO artifact (domain_id, stage, kind, content, status, updated_at) VALUES (?, ?, ?, ?, 'patch', ?)
      ON CONFLICT(domain_id, stage, kind) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`)
      .run(d.id, stage, kind, JSON.stringify(content), now());
    json(res, 200, { content, cached: false });
  };

  routes['POST /api/path/artifact/:id'] = async (req, res, m) => {
    if (!authed(req)) return json(res, 401, { error: '未登录' });
    const d = pathDomain(m.id);
    const b = await readBody(req);
    const stage = intIn(b.stage, 1, 5, 1);
    const kind = ['stage', 'transfer'].includes(b.kind) ? b.kind : 'stage';
    const status = ['pass', 'patch', 'redo'].includes(b.status) ? b.status : 'patch';
    const result = text(b.result, 2000);
    db.prepare(`INSERT INTO artifact (domain_id, stage, kind, content, status, result, updated_at) VALUES (?, ?, ?, '', ?, ?, ?)
      ON CONFLICT(domain_id, stage, kind) DO UPDATE SET status = excluded.status, result = excluded.result, updated_at = excluded.updated_at`)
      .run(d.id, stage, kind, status, result, now());
    json(res, 200, { ok: true, stage, kind, status });
  };

  return routes;
}
