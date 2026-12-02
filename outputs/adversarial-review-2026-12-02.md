# 学习闭环改动对抗性审查报告

审查范围：`ffbe654` ~ `6831f44` 四次提交，server.mjs +428/-11，Learn.jsx +78/-11，新增 7 个测试文件。
审查方式：逐行审读 + 本地起服务构造极端输入、异常顺序、并发与重复调用探针。
结论：发现 3 个高危、4 个中危、4 个低危问题。下面按严重程度排序，每条给出位置、触发场景、影响和修复建议。

---

## 高危

### H1. 记忆卡复习与掌握度证据两套账，mastery 反复横跳
**位置**：`server.mjs:2549-2568` 的 `POST /api/memory-cards/:id/review`，对比 `updateMasteryEvidence()`（约 857-897 行）

**触发**：任意节点先作答形成 `mastery_evidence`，然后复习它的记忆卡并点「记住了」，接着再做一道题。

**实际行为**：复习接口仍用旧公式 `mastery + 0.1` 直接改 `node.mastery`，完全不写 `mastery_evidence`。探针实测复习后 `mastery=0.30` 但 `level` 仍是 `learning`。下一次作答时 `updateMasteryEvidence` 按证据重算，把 mastery 覆盖回 `0.43`，复习的加成被抹掉。如果用户只复习不作答，mastery 会被抬到 0.8，但 `level` 和综合挑战解锁状态纹丝不动，界面显示 80% 却仍未解锁。

**影响**：两条独立路径写同一个 `node.mastery`，状态不一致；用户对进度条的信任被破坏；综合挑战解锁只看证据表，复习带来的进步无法兑现。

**修复**：复习接口也走 `updateMasteryEvidence(nodeId, remembered, difficulty, now())`，用卡片关联题目的难度。如果复习不应等同作答，就新增独立的 `review_boost` 字段并让 mastery 由「证据等级 + 近期正确率 + 复习加成」统一算出，绝不要让两个入口各自直接改 mastery。

---

### H2. 综合挑战出题没有节点锁，并发调用产生重复题与重复记账
**位置**：`server.mjs:1547-1599` 的 `POST /api/challenge/question`，对比普通出题 `1726` 行的 `withNodeLock(node.id, ...)`

**触发**：用户快速连点「综合挑战」按钮两次，或脚本并发调用。seq 相同（前端固定传 `challenge.ready_count`）。

**实际行为**：接口没有任何锁，两次请求用同一个 `mainId` 和 `other`、同一个 `bridgeType`，各自调用模型并 INSERT。SQLite 事务保证写入不丢，但会生成两道几乎相同的题，都记在同一个主节点上，且没有去重。普通出题路径有 `withNodeLock` 串行化，这里遗漏了。

**影响**：题库污染、额度浪费（两次模型调用）、掌握度与出题计数被意外推进。

**修复**：把整个生成+落库包进 `withNodeLock(main.id, async () => {...})`；同时在锁内按 `prompt_ver='*-challenge' AND related_node_ids` 加去重检查，命中最近 N 题就复用或换 seq。

---

### H3. 前端理论卡与综合挑战都存在请求竞态，旧响应覆盖新状态
**位置**：`Learn.jsx:238-244`（`loadTheory`）、`219-236`（`startChallenge`）

**触发**：
- 打开题目 A 的理论卡（模型生成慢），立即点「下一题」切到 B；A 的响应回来后 `setTheory(data.card)`，B 显示 A 的理论卡。
- 快速连点两次综合挑战，第一道的响应后到，覆盖第二道，`phase` 与 `question` 错配。

**实际行为**：`loadTheory` 没有请求序号，也没有在切题时取消在途请求；`startChallenge` 直接 setPhase('asking') 后 await，无 in-flight 保护。同文件里 `adviceSeqRef` 已经用序号解决过同类问题，新增代码没有沿用这个已验证的模式。

**影响**：答错回链展示错误知识点的理论依据，是比没有更糟的错误信息；挑战题与作答状态错配。

**修复**：给理论卡加 `theorySeqRef`，每次 load 递增，响应回来比对序号再 set；切题时递增序号使在途响应作废。挑战按钮加 `challenging` state 防重复点击，或用同一序号模式。

---

## 中危

### M1. 显式传入无效关联节点被静默替换成自动穿插
**位置**：`server.mjs:1686-1704`

**触发**：`POST /api/questions` 传 `related_node_ids:[node_id]`（只有主节点自己）或其他全无效的 ID。

**探针实测**：HTTP 200，返回的题 `related_node_ids=[5]`，即系统自动挑了一个跨章节点，而老逻辑会返回 400「关联知识点不可用（不能与主知识点相同）」。原因是 `rawRelated` 非空但 `relatedIds` 被过滤成空，随后自动穿插逻辑把它当「用户没指定」接管了。

**影响**：语义冲突。用户明确指定了关联节点却拿到完全不同的题；原来用于拦截误操作的 400 消失，自动化测试里依赖该错误的调用方会失效。

**修复**：区分「未传」和「传了但无效」。仅当 `rawRelated.length === 0` 时才进入自动穿插；否则保持 400。

---

### M2. 负数 domain_id 被钳到 1，绕过非法参数拦截
**位置**：`server.mjs:1551` 的 `challenge/question`，以及 `intIn()` 全局行为（958 行）

**探针实测**：`domain_id=-1` 返回 HTTP 200，因为 `intIn(-1, 1, ...)` 钳到 1，恰好领域 1 已解锁，于是出了题。`domain_id=999999` 返回 403（未解锁），`abc` 返回 400。

**影响**：参数校验不一致。任何负数都会指向领域 1。这是全局 `intIn` 的固有语义（钳制而非拒绝），新增接口直接沿用会放大它。

**修复**：对 domain_id 这类必须合法的正整数先做 `Number.isInteger(x) && x > 0` 校验再传 `intIn`，或给 `intIn` 加一个 `strict` 模式，超界即 `fail(400)`。

---

### M3. 理论卡并发生成，一个知识点可能被生成两次
**位置**：`server.mjs:1341-1396` 的 `GET /api/nodes/:id/theory`

**探针实测**：两个并发请求都返回 `cached=false`，即都调用了模型，都写库（`ON CONFLICT DO UPDATE` 后写覆盖前写）。

**影响**：额度浪费；如果两次内容不同，用户和答错回链可能读到不同版本；高并发下同一节点被反复生成。

**修复**：用 `withNodeLock(nodeId, ...)` 包住「查缓存 → 生成 → 写入」全过程，并在锁内二次检查已有卡片。

---

### M4. 删除领域/重建知识树不清理两张新表，孤儿数据累积
**位置**：`purgeNodes()`（1013-1022 行）缺少 `theory_card` 和 `mastery_evidence`

**触发**：删除领域，或对领域重新 build（`purgeNodes` 在 1316 行被调用）。

**实际行为**：`chat_turn`/`mistake`/`attempt`/`review_slot`/`memory_card` 都被清理，唯独新增的 `theory_card` 和 `mastery_evidence` 留下孤儿行。node 表用 AUTOINCREMENT 不复用 ID，所以不会串数据，但这些行永远不会被删。

**影响**：存储泄漏；`startup` 的 `migrateMasteryFromHistory` 用 `LEFT JOIN mastery_evidence ... WHERE me.node_id IS NULL` 找待迁移节点，孤儿证据不触发迁移，但会污染统计口径（如果将来按证据表做全局统计）。

**修复**：在 `purgeNodes` 里补两条 DELETE，并在删除节点的两处（1425-1428、2372-2376）同步清理。

---

## 低危

### L1. 掌握度证据的 correct_count 可被无限累加
`updateMasteryEvidence` 每次作答都 +1，无幂等键。探针里同一道题重复提交 5 次，correct_count 涨 5。虽然跨天跨难度条件挡住了「同一天刷到掌握」（实测卡在 learning 0.54），但用户刷够次数后只要换一天换一个难度答对，就能快速升到 mastered。建议用 `(question_id, node_id, 日期)` 做去重，或至少限制单题单日只计一次。

### L2. 综合挑战出题缺少题数与去重保护
普通出题有 `count >= 200` 上限，挑战接口没有；也没有像普通出题那样的 `exclude_ids` 与缓存复用。反复调用会无限往主节点塞题。

### L3. `GET /api/mastery` 直接 `JSON.parse` 无保护
`server.mjs:1492-1495` 对 `correct_days`/`correct_difficulties` 直接 parse。这两列由 `updateMasteryEvidence` 写入，正常是合法 JSON，但历史脏数据或手工改库会导致整个接口 500。`updateMasteryEvidence` 自己读这几列时是有 try/catch 的，出参接口反而没有，不一致。

### L4. 启动时迁移是同步阻塞，大库会拖慢启动
`migrateMasteryFromHistory` 在一个 `transaction` 里遍历所有有 attempt 无 evidence 的节点并重放全部作答。当前线上 84 条作答很快，但如果历史数据很大，启动会阻塞在监听回调里。建议分批迁移并在后台渐进执行，或记录迁移水位。

---

## 已覆盖但未发现问题的检查维度

- **判题安全性**：`applyPolishedText` 强制选项数量不变、下标回填、排序题校验步骤下标序列、判断题固定选项。构造了「模型把答案挪位」「选项数量变化」「重复选项」输入，均被正确拒绝并回退原文。
- **SQL 注入**：所有新 SQL 均使用参数化查询，`domain_id`/`seq`/`node_id` 经 `intIn` 归一化。
- **越权**：新增接口（theory/mastery/challenge/polish/questions 列表）均先 `authed(req)`。单用户模型下无跨用户隔离问题。
- **跨领域桥接校验**：`autoPolish` 后重新校验 `mentionsNode`，润色丢掉关联知识点的题会回退原文。排序题+关联节点正确返回 400。
- **解锁门槛**：未解锁领域打挑战接口返回 403；负数 seq、超大 seq、字符串 seq 均未崩溃。
- **迁移幂等**：第二次启动不再重复迁移，已有专项测试覆盖。
- **回归**：14 套既有测试全绿，新增改动未破坏出题、作答、难度、资料、题库导入等链路。

## 仍存在的潜在风险

- 理论卡内容完全由模型生成，只在 prompt 里约束「有资料时带编号」。没有程序化校验编号是否真的对应片段，`[2]` 可能是幻觉编号，答错回链会把用户导向错误出处。
- 掌握度的跨天判定用 `created_at.slice(0,10)`，即 UTC 日期。中国用户晚上 8 点作答算当天，凌晨作答算前一天，跨天边界与用户感知的「天」不一致。
- 综合挑战复用跨领域桥接 prompt，但没有像普通出题那样对桥接类型做轮换去重，同一对主/关联节点反复出现时题目会趋同。
