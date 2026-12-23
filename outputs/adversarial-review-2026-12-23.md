# 对抗性审查报告 2026-12-23

审查对象：`qingwen-practice`（工作区干净，`main` 与 `origin/main` 同步，HEAD = `df30716`「追问改提示阶梯与费曼关」）。
审查范围：`server/server.mjs`（3025 行）、`server/routes/{path,material}.mjs`、`server/option-order.mjs`、`server/text-guard.mjs`、`scripts/preflight.mjs`、`verify.js`、`docker-compose.yml`、`.githooks/pre-commit`、`.github/workflows/ci.yml`、`web/src` 中的 `api.js` / `App.jsx` / `hooks/useRequestGuard.js` / `pages/{Learn,Building,MaterialDetail}.jsx`。
审查方式：逐行审读 + 起临时库（`DATA_DIR` 指向 `os.tmpdir()`，**未触碰 `server/data/qingwen.db`**）+ 模拟模型做真实探针；门禁正则用 `node -e` 单独验证。**未修改仓库任何源码**。
结论：**3 个高危、9 个中危、14 个低危**。上一轮（2026-12-02）的 11 条里 6 条已修、3 条部分修、2 条已修但留了尾巴。

---

## 高危

### H1. `readBody` 用字符串累加 Buffer，中文在分片边界被截断成乱码
**位置**：`server/server.mjs:1289-1300`（`for await (const chunk of req) { raw += chunk; }`）

**触发**：任何较大的中文请求体。`chunk` 是 Buffer，`raw += chunk` 会对每个分片单独做 UTF-8 解码，跨分片的多字节字符被替换成 U+FFFD。

**实际行为（已实测复现）**：POST `/api/materials` 提交 120000 个中文字符，落库后字符数变成 120006，出现 **10 处 U+FFFD**（原文 0 处）。资料切块、摘要、出题、问答全部基于被污染的文本。

**影响**：资料正文静默损坏，用户看到的「原文」不是他粘贴的内容；没有任何报错，`content_hash` 还会把坏内容当成正常内容做幂等。

**修复**：`req.setEncoding('utf8')` 后再累加；或 `chunks.push(chunk)` 收完后 `Buffer.concat(chunks).toString('utf8')`；或用 `TextDecoder` 的 `{ stream: true }`。

---

### H2. 「按资料拆清单」再点一次，静默清空整个领域的学习历史
**位置**：`server/routes/material.mjs:185-218`（`let domainId = idIn(b.domain_id) || material.domain_id;` → 复用已关联领域 → 193-207 行逐表 DELETE）；前端 `web/src/pages/MaterialDetail.jsx:52-60` 无任何确认。

**触发**：资料已关联领域（第一次拆解过），在资料详情页再点一次「按资料拆清单」。

**实际行为（已实测复现）**：拆解前后对比 `attempt 2→0`、`question 2→0`、`mistake 1→0`、`mastery_evidence 1→0`、`review_slot 1→0`，`node` 数量不变（重建了）。接口返回 200，前端只弹「知识清单已生成」。

**影响**：一次普通点击不可逆地删掉全部作答、错题、复习计划、掌握度证据。没有任何确认、备份或删除行数回报。同类路径还有 `POST /api/domains/:id/build`（`purgeNodes`，`server.mjs:1633-1644`）。

**修复**：已关联领域时先返回 409 或要求显式 `confirm_replace: true`；或改成增量合并（按 `source_key` 补缺）；至少在响应里返回被删除的行数，让前端二次确认。

---

### H3. 答案在 HTTP 层是敞开的，「不代答」只约束在 prompt 层
**位置**：`server/server.mjs:1800-1819`（`GET /api/questions` 清单接口）与 `server/server.mjs:2222-2307`（`POST /api/attempts`）

**触发**：
1. 登录后 `GET /api/questions?node_id=<id>`；
2. `POST /api/attempts {"question_id": <id>, "answer": ""}`。

**实际行为（两条都已实测复现）**：
1. 清单接口返回的题目**带 `answer` 与 `explanation`**（实测 `answer="对的乙"`）。单题接口 `GET /api/questions/:id` 走 `publicQuestion` 是干净的，清单接口不是。
2. 空答案提交返回 200、`is_correct=0`，同时返回 `correct_index` 与完整讲解（实测 `correct_index=1`），并且照常写入 attempt / mistake / 掌握度证据 / 复习槽。

**影响**：`df30716` 把「答案不下发给模型」做成了服务端硬约束，但学习者本人可以零成本绕过：控制台一条请求就能看到任意题目的答案与解析，而且还会把掌握度、错题本、复习计划一起污染。前端不调用清单接口（已全量 grep 确认），所以这是纯 API 旁路。

**修复**：清单接口默认剥离 `answer`/`explanation`，仅在显式 `?with_answer=1`（或独立脚本凭据）时返回；`POST /api/attempts` 对非排序题的空答案直接 400，且未作答成功前不返回 `correct_index`。

---

## 中危

### M1. 选项重排不同步解析里的裸字母引用，讲解与答案互相矛盾
**位置**：`server/option-order.mjs:24`（`LETTER_REF_RE` 只认「选项 / 答案是 / 选」前缀）、`:120`（`hasInlineLetterList` 只挡行首 `A.` 形式）、`:146-147`

**触发**：解析里出现「B 把利息计入本金」「A 说的是单利」这类不带前缀词的裸字母引用（模型很常这么写，prompt 也没有禁止）。

**实际行为（已实测复现）**：4 选项题重排后正确项落到 C，解析仍写「B 把利息计入本金，所以才是复利」，而 B 现在是「复利与单利结果相同」。`refs=0`、`missed=0`——护栏对这种情况完全无感，既不改写也不报警。

**影响**：讲解直接指向错误选项，比没有讲解更糟；`shuffle-answers.mjs` 重排存量题时会批量制造这种矛盾。

**修复**：把句首/逗号后的裸 `A~F + 空白` 纳入 `remapLetterRefs`；无法安全映射时按 `reason: 'bare-letter-ref'` 放弃重排（与 `inline-letter-list` 一致）。

---

### M2. 领域 `overall_mastery` 被父节点（知识面）稀释
**位置**：`server/server.mjs:2292-2293`（`SELECT AVG(mastery) FROM node WHERE domain_id = ?`，未排除 `parent_id IS NULL`）

**实际行为（已实测复现）**：一个知识面 + 2 个知识点的领域，`domain.overall_mastery=0.12`，全体平均 0.12，叶子平均 **0.18**。父节点永远没有作答记录，`mastery` 恒为 0。

**影响**：首页/报告页显示的领域掌握度系统性偏低，且与 `challengeStatus`（只数叶子，`server.mjs:1111-1113`）口径不一致——正好撞上 AGENTS「同一事实不要两处计算」。

**修复**：加 `AND parent_id IS NOT NULL`。

---

### M3. 容器没有 TZ，掌握度「本地日历日」的修复在线上失效
**位置**：`docker-compose.yml`（无 `TZ` 环境变量，node:24-alpine 默认 UTC）；`server/server.mjs:1134-1136`

**触发**：线上用户在中国时区凌晨作答。

**实际行为（静态推断，机制确定）**：`updateMasteryEvidence` 用 `new Date(createdAt).getFullYear()/getMonth()/getDate()` 取**服务端**本地日。容器里本地日就是 UTC 日，注释里「UTC+8 的用户凌晨作答不该被算成前一天」的修复在线上等于没做；跨天升级条件最多偏移 8 小时。

**影响**：升级「熟悉/已掌握」需要的「跨不同日期」条件与用户感知的天不一致；同一天跨 UTC 零点作答会被算成两天，反向也能刷。

**修复**：容器加 `TZ=Asia/Shanghai`；或让 `updateMasteryEvidence` 接受客户端时区偏移（`/api/report`、`/api/stats` 已经这么做了，见 `server.mjs:2392`、`2412`，口径应统一）。

---

### M4. `/uploads/*` 不做鉴权
**位置**：`server/server.mjs:2937-2949`

**实际行为（已实测复现）**：匿名 `GET /uploads/probe.png` → **200**，`Content-Type: image/png`，`Cache-Control: public, max-age=86400`。带 token 也是 200。

**影响**：用户上传的资料原图（`POST /api/materials/image` 落盘，`routes/material.mjs:106-110`）对任何拿到链接的人可读，链接会随 `source_url` 进入划线导出、题目来源字段。路径穿越本身是拦住的（实测 `/uploads/..%2f..%2f..%2fetc%2fpasswd` → 404）。

**修复**：加 `authed(req)` 校验，或改签名链接。

---

### M5. 追问流没有守卫也没有取消，切题后旧答案写进新题面板
**位置**：`web/src/pages/Learn.jsx:305-333`（`sendChat` 用闭包里的 `next` 直接 `setChat`，无 guard、无 abort）、`:41-43`（`resetChatState` 不重置 `streaming`）、`web/src/api.js:23-58`（`streamChat` 没有 AbortController）

**触发**：复习模式下答完点「下一道复习题」（`navigate` 到同 pathname，组件不卸载，`loadDomain` 重跑）。

**实际行为（静态推断，代码路径确定）**：在途流的 `onDelta` 执行 `setChat([...next, {role:'assistant', content: acc}])`，把上一题的 AI 回答写进新题的对话面板；`streaming` 仍为 true，新题的输入框、发送按钮、「再给一点提示」按钮一直禁用，直到旧流结束（上游超时 60s）。

**影响**：这正是上一轮 H3 的同类竞态，理论卡与综合挑战已用 `useRequestGuard` 修好，追问流漏了。门禁 C11 拦不住：它在 `api.js` 里，且不含 `seqRef` 字样。

**修复**：`streamChat` 接 `AbortSignal`；`ask()` / `resetChatState()` 里 abort 并 `setStreaming(false)`；或把流式也纳入 `guard.run` 的序号校验。

---

### M6. 限流桶键用 socket 地址，反代后所有客户端共用一个桶
**位置**：`server/server.mjs:1274-1275`（`const key = \`${group}:${req.socket.remoteAddress}\``）

**触发**：线上走 `https://qw.icge.top:1487`（容器是 18321，中间隔着 TLS 终止反代），`remoteAddress` 恒为反代地址。

**实际行为（静态推断）**：登录桶 8 次/10 分钟、作答桶 60 次/分钟、对话桶 20 次/分钟全部变成全局额度。

**影响**：任意匿名流量 8 次失败登录就能让真实用户 10 分钟内登不上（lockout DoS）；刷满作答/对话额度即可让模型功能整体不可用。

**修复**：在受控反代后读取 `X-Forwarded-For` / `X-Real-IP`（只信任反代网段），或改成「token + IP」双键。

---

### M7. 拿到 token 就能把模型 API Key 导出去
**位置**：`server/server.mjs:1516-1554`（`POST /api/settings` 可改 `llm_base_url`）、`:342-363`（`checkBaseUrl` 只挡内网与明文 HTTP）、`:400-406`（`llmChat` 把 `Authorization: Bearer <api_key>` 发到该地址）

**触发**：持 token 者把 `llm_base_url` 指向自己的公网 HTTPS 端点，然后触发任意一次模型调用（追问、出题、摘要都行）。

**实际行为（静态推断，未做外网实测）**：`GET /api/settings` 不回显 key（只给 `api_key_set`），但这条路径可以在不读取 key 的情况下把它发到攻击者服务器。

**影响**：token 与 key 的信任级别被拉平；key 泄露后上游额度可被任意使用。

**修复**：Base URL 改白名单；或变更 Base URL 时要求重新输入密码 + 独立限流。

---

### M8. 门禁 C3 / C7 / C10 / C12 有可绕过写法，仓库里已经在用
**位置**：`scripts/preflight.mjs:99-107`（C3）、`:159-166`（C7）、`:188-201`（C10）、`:223-231`（C12）

**实际行为（已实测复现）**：把门禁正则抽出来单独跑：

| 检查 | 写法 | 结果 |
|---|---|---|
| C7 | `catch { /* 兜底 */ }` | **放行** |
| C7 | `catch {\n}` | 拦截 |
| C3 | `UPDATE node SET status = ?, mastery = ?` | **放行** |
| C3 | `UPDATE node\n  SET mastery = ?` | **放行** |
| C10 | `intIn(b.nodeId, …)`（驼峰） | **放行** |
| C12 | `parseModelJson(await llmChat(…))` | **放行** |
| C12 | `safeParseObject(await llmChat(…))` | **放行** |
| C12 | `JSON.parse(await llmChat(…))` | 拦截 |

仓库里已经存在的真实命中：
- 注释型空 catch 8 处，其中 `server.mjs:2696`（记忆卡单张失败）与 `routes/path.mjs:54`（诊断卡降级）**连日志都没有**，违反不变式 3「失败必须可见」；
- 绕过 `llmJson` 的直接消费 3 处：`server.mjs:2686`、`routes/material.mjs:249`、`routes/path.mjs:119`，它们跳过了结构校验与重试；
- C3 只读 `server/server.mjs`，**完全不扫 `server/routes/`**；C7 同样只扫主文件。

**影响**：门禁全绿给人的信心高于它实际能拦的范围；「模型输出必须过 llmJson」这条规则事实上已经有 3 处例外。

**修复**：扫描范围扩到 `server/routes/`；C3/C7 改成去注释后按语句匹配（跨行、列序无关）；C12 改成禁止任何 `await llmChat(` 的直接消费，只允许出现在 `llmJson` 内部；C10 的 ID 识别改成大小写不敏感并覆盖 `Id` 结尾。

---

### M9. `verify.js` 验不出「routes / option-order 被传成旧版本」
**位置**：`verify.js:96-101`（只比对 `qw-build` 与 assets）、`scripts/preflight.mjs:110-118`（水印只在 `server.mjs` + `web/index.html`）

**触发**：NAS 上 `server/routes/*.mjs` 或 `server/option-order.mjs` 是旧文件，`server.mjs` 是新的。

**实际行为（静态推断）**：容器正常启动、`/api/health` 200、build 水印一致、assets 齐全 → `verify.js` 通过，但 `/api/path/*`、`/api/materials/*` 跑的是旧逻辑。AGENTS 部署串第 8 步靠人工抽查 401/404 兜底。

**影响**：部署清单里最容易漏的两项（`routes/` 目录、`option-order.mjs`）恰好是验收工具的盲区，而「唯一验收标准」这个说法会让人以为已经验过了。

**修复**：给路由模块单独加水印（或把 routes 版本写进 `/api/health`），`verify.js` 一并校验。

---

## 低危

| 编号 | 问题 | 位置 | 证据 |
|---|---|---|---|
| L1 | 重复提交时 `streak` 仍自增（去重只挡 `correct_count`） | `server.mjs:1139-1143` | 已实测：同题连交 4 次正确 → `correct_count=1`、`streak=4` |
| L2 | 记忆卡复习不参与去重（`questionId=0`），可刷 `correct_count`/`streak`/`recent` | `server.mjs:2712-2719` | 静态；难度取最近作答难度或认知层级，同节点几乎恒定，`diffs` 涨不上去 |
| L3 | JSON body 的 ID 类型宽松：`positiveId` 直接 `Number(value)` | `server.mjs:1241-1245` | 已实测：`{"question_id": true}` → 落库 `question_id=1`；`Number([5])`、`Number('1e3')` 同样通过 |
| L4 | `GET /api/domains/:id` 用 `Number(m.id)` 而不是 `idReq`，非法 ID 返 404 而非 400 | `server.mjs:1592` | 静态；与其它路由契约不一致 |
| L5 | 删除节点漏清 `memory_card`；两处删除都漏 `highlight` | `server.mjs:1745-1765`、`:1313-1328` | 已实测：删节点后 `highlight` 残留 1 条，重建领域后仍残留；违反 AGENTS「新增表必须在 purgeNodes() 和两处节点删除里补清理」 |
| L6 | 题库导入/统计的 `source_key LIKE ?` 前缀未转义 `%`/`_` | `server.mjs:1362`、`:1437-1441` | 静态；`source_key_prefix` 来自请求体，可造成幂等键误判 |
| L7 | `POST /api/path/cards/:id` 连着调两次模型，第一次结果被丢弃 | `routes/path.mjs:41-53` + `server.mjs:28-46` | 静态；`out`/`cleaned` 算完不用，接着 `generateCardText` 重新生成 |
| L8 | `readBody` 无超时/无 `Content-Length` 预检；`withModelSlot` 等待队列无上限 | `server.mjs:1289-1300`、`:372-380` | 静态；慢速上传可长时间占连接，模型队列可被放大 |
| L9 | `punctuationIssues` 无条件把中文冒号判为违规，与出题 prompt「公式、比例、时刻的冒号除外」冲突 | `text-guard.mjs:46-53` vs `server.mjs:470` | 静态；合法内容被判定重写，白烧模型调用 |
| L10 | `checkBaseUrl` 只在调用前解析一次 DNS，`fetch` 时会重新解析 → DNS rebinding 可绕过内网校验 | `server.mjs:342-363`、`:400` | 静态；与 M7 叠加 |
| L11 | 缺 CSP / `X-Frame-Options` / `X-Content-Type-Options` 响应头；token 存 localStorage | `server.mjs:2931-3005`、`web/src/api.js:4-5` | 静态；已全量 grep 确认无 `innerHTML`/`dangerouslySetInnerHTML`/`eval`，XSS 面很小，但缺头意味着万一有注入就直接丢 token |
| L12 | `docker-compose.yml` 把 18321 绑到 `0.0.0.0`，与 AGENTS「不要暴露宿主 18321 端口」冲突；容器以 root 运行，代码与数据同挂一个可写卷 | `docker-compose.yml:11`、`:16-18` | 静态 |
| L13 | 每次润色都往 `prompt_ver` 追加 `-polish`，重复润色会无限增长 | `server.mjs:1848` | 静态 |
| L14 | L1 提示「模型客观上无法抄答案」只在答案无法由题干+选项推出时成立 | `server.mjs:733-747` | 静态；选项可推出答案的题，模型仍可能自行说破，建议在文档里写明这条边界 |

---

## 上一轮（2026-12-02）问题复核

| 编号 | 结论 | 依据 |
|---|---|---|
| H1 记忆卡与掌握度两套账 | **已修** | `server.mjs:2712-2719` 走 `updateMasteryEvidence` |
| H2 综合挑战无节点锁 | **已修** | `server.mjs:1911-1921` 加锁 + 近题去重 + 200 上限 |
| H3 前端竞态 | **部分修** | 理论卡/挑战已用 `useRequestGuard`（`Learn.jsx:46-47,237-259,261-270`）；追问流仍是同类竞态（见 M5） |
| M1 显式无效关联被静默替换 | **已修** | `server.mjs:2060`、`2081-2083` 区分「未传」与「传了但无效」 |
| M2 负数 `domain_id` 被钳 | **已修** | `server.mjs:1891` 用 `positiveId` |
| M3 理论卡并发生成 | **已修** | `server.mjs:1677-1679` 锁内二次查缓存 |
| M4 `purgeNodes` 漏表 | **部分修** | `theory_card`/`mastery_evidence`/`diagnosis_*` 已补；`highlight` 仍漏（实测残留） |
| L1 `correct_count` 可无限累加 | **部分修** | 加了同题同日去重（`:1139`），但 `streak` 不受约束，且交替两题即可绕过「同题」限制（实测） |
| L2 挑战缺上限与去重 | **已修** | 同 H2 |
| L3 `/api/mastery` 裸 `JSON.parse` | **已修** | `:1873` `safeLen` |
| L4 启动同步迁移 | **部分修** | 改成每节点一个短事务（`:1192-1201`），仍同步执行，大库照样阻塞监听回调 |

---

## 门禁逐条评估

| 编号 | 拦得住 | 拦不住 |
|---|---|---|
| C1 行尾 LF | 已跟踪文本文件的 CRLF | 未跟踪的新文件（`git ls-files` 之外） |
| C2 整文件重写 | 忽略空白后实质改动 <30% 且原始 >200 行 | 已提交的重写；实质改动 ≥30% 的重写 |
| C3 单一写入口 | `server.mjs` 里字面量 `UPDATE node SET mastery` 出现第二次 | 列序变化、换行、`server/routes/` 里的任何写法 |
| C4 水印一致 | 两处水印不等 | 两处一起被改成同一个错值 |
| C5 改了后端必须升水印 | —— | **只 WARN，不 FAIL**，门禁仍然 exit 0 |
| C6 dist 自洽 | 引用缺失 | dist 缺失或落后于源码时**只 WARN** |
| C7 空 catch | 纯空 `catch {}`（含跨行） | 注释型 `catch { /* … */ }`（仓库内 8 处）；`routes/` 不扫 |
| C8 回归 | 套件失败/超时 | 断言本身失效、mock 过于听话 |
| C9 部署前置 | 仅 `--deploy` 时检查 | 手动上传文件的字节一致性不查 |
| C10 ID 不用 intIn | `xxx_id` / `.id` 结尾 | 驼峰 `xxxId`；`routes/` 不扫 |
| C11 前端用守卫 | 出现 `seqRef`/`SeqRef` 的组件 | 其它命名的手写序号；`api.js` 里的流式（见 M5） |
| C12 模型输出过 llmJson | `JSON.parse(await llmChat(…))` | `parseModelJson`/`safeParseObject` 包装（仓库内 3 处）；`routes/` 不扫 |
| C13 路由不反向依赖 | `from '…server.mjs'` | —— |
| C14 划线来源登记 | `hlFor('x')` / `source: 'x'` 字面量 | 变量来源、双引号、模板串 |
| C15 入库过选项编排 | `INSERT INTO question` 附近 12 行内有 `arrangeForStore(` | 调用了但没用返回值；封装到更远的辅助函数 |

---

## 已核查且未发现问题

- **SQL 注入**：全部参数化。`tz` 拼进 SQL 字符串（`server.mjs:2393`、`2413-2416`）但经 `intIn` 钳成数字，无法注入；`ORDER BY`/`LIMIT` 均为常量。
- **路径穿越**：`/uploads` 与静态托管都用 `path.resolve` + 前缀校验；`new URL().pathname` 不解码百分号。实测 `/uploads/..%2f..%2f..%2fetc%2fpasswd` → 404。
- **判分正确性**：单选/判断/排序答案定位统一走 `answerIndex`/`parseOrderAnswer`，`answer` 存选项原文，重排不改判分；空值、缺字段、类型错误都不会崩。
- **提示阶梯的 prompt 层**：L1 与费曼分支确实不含答案与解析（`promptChat` 全分支复核 + `hint-test.mjs` 断言）；`history` 由客户端提供、服务端不回读 `chat_turn`，因此不存在「上一轮把答案带进下一轮」的通道。
- **SSE**：按 `\n\n` 缓冲分片、客户端断开即 abort、并发闸门 2 路、`finally` 归还计数。
- **XSS**：`web/src` 全量 grep 无 `innerHTML` / `dangerouslySetInnerHTML` / `eval` / `new Function`；上传仅允许 png/jpeg/webp/gif（无 SVG）。
- **跨站**：未设置任何 CORS 头；鉴权走 `Authorization: Bearer`，表单 CSRF 不可行；密码用 scrypt + `timingSafeEqual`，无密码时也做等价运算。
- **幂等**：题库 `source_key`、资料 `content_hash`、诊断卡与产物 `UNIQUE` + `ON CONFLICT`。
- **导出安全**：`/api/export` 剔除 token / 密码哈希 / API Key 后再 `VACUUM`（`server.mjs:2895-2928`），快照不落在静态目录，响应结束即删。

---

## 未覆盖与局限

- 只在本地临时库 + 模拟模型上验证，**没有碰线上环境**；反代拓扑、TLS、fnOS 上传链路未验。
- 本轮只跑了快速门禁（15 项全绿）与自建探针，**没有跑 `preflight --full`**（20 套回归），也没有逐套评估测试的 mock 保真度。
- 前端只精读了 `Learn.jsx`、`api.js`、`App.jsx`、`useRequestGuard.js`、`Building.jsx` 与 `MaterialDetail.jsx` 的 build 调用；`Home`/`Map`/`Palace`/`Review`/`Mistakes`/`Stats`/`Report`/`Settings`/`Path`/`Materials` 未逐行审。
- 未做压力测试（并发上限、队列膨胀、SQLite 写锁竞争）；未审 CSS 与无障碍。
- M3/M6/M7/M9/M10 属静态推断：机制在代码里是确定的，但真实部署拓扑与外网行为未实测。

---

## 修复记录（2026-12-23，同日完成）

**根因**：这 26 条不是 26 个独立 bug，而是同一个结构问题——**不变量被写在「使用它的地方」，而不是「它成立的边界」上**。答案保密、鉴权、知识点口径、日期、选项引用各散落在十几个 handler 里，于是每加一条代码路径就多一次静默违反的机会。修复方式是把每个不变量搬回边界，让它只有一个执行点（见 `AGENTS.md` 新增的「边界不变量」）。

| 编号 | 修复 | 验证 |
|---|---|---|
| H1 | `readBody` 按字节收齐后整体解码 | 12 万中文字符 U+FFFD=0、长度与原文一致 |
| H2 | 重建/删除前 `countDomainData()`，有数据必须 `confirm_replace`，响应回报 `purged`；前端 409 时弹确认再重试 | 二次拆解 409 且数据完好；确认后重建并回报删除量 |
| H3 | 清单接口走 `publicQuestion`（脚本用 `with_answer=1`）；作答必须交完整答案，否则 400 | 清单无 answer/explanation；空答案与半截排序均 400 且不落 attempt |
| M1 | 解析含裸字母引用时放弃重排（`bare-letter-ref`），`shuffle-answers.mjs` 统计该原因 | 不再出现「解析指向错项」；带关键词的引用仍正确重映射 |
| M2 | 领域掌握度只算叶子节点 | `overall_mastery` 等于叶子平均 |
| M3 | 抽出 `localDayKey()` 单一实现，容器加 `TZ=Asia/Shanghai` | 静态（时区需在 NAS 容器上生效） |
| M4 | `/uploads/*` 走统一鉴权 | 匿名 401、带 token 200；`phase2-test` 断言同步改为新规则 |
| M5 | `streamChat` 收 `signal`；`resetChatState()` abort 并复位 `streaming`；回调按控制器身份兜底；卸载时 abort | 静态 + 前端构建通过 |
| M8 | 门禁 `C3`/`C7`/`C10`/`C12` 扩到 `server/routes/`；`C3` 改成整条语句匹配、`C10` 认驼峰、`C12` 认包装函数；三处绕过 `llmJson` 的调用改走 `llmJson`；两处无日志的空 catch 补日志 | 门禁 15 项 0 FAIL 0 WARN |
| L1 | `streak` 受同题同日去重约束 | 同题连交 4 次 → `correct_count=1`、`streak=1` |
| L7 | `POST /api/path/cards/:id` 去掉被丢弃的第一次模型调用 | 回归全绿 |
| — | 出题/润色 prompt 增加「解析不要用字母指代选项」，从源头减少 `bare-letter-ref` | 静态 |
| M6 | 限流键改为「信任边界上取身份」：默认 socket 地址，只有对端在 `TRUSTED_PROXIES` 里才认 `X-Forwarded-For`/`X-Real-IP`；启动自诊断打出后端实际看到的对端与转发头 | 新增 `trust-boundary-test`：信任时按 XFF 分桶（第 9 次 429）、不信任时忽略 XFF（伪造头无法绕过） |
| M7 | 改 `llm_base_url` 必须命中 `LLM_ALLOWED_HOSTS`（回环始终放行），白名单在 DNS 解析前判定；存量地址继续可用但打警告 | 新增 `trust-boundary-test`：非白名单公网主机 400、白名单主机 200、回环 200 |
| M9 | `/api/health` 增加 `modules_hash` + `modules` 清单，`verify.js` 用同一算法重算比对；并提示限流键/白名单是否已配置 | 实测：模块一致 exit 0；把 `routes/material.mjs` 改动一行后 exit 1 并指出模块指纹不一致（此时 build 水印与 assets 全部一致） |

门禁：`node scripts/preflight.mjs --full` → **15 项 0 FAIL 0 WARN，20 套回归全绿**；版本水印 `2026-12-23.1`；`web/dist` 已重新构建。
探针：14 项修复验证 + 排序题补充验证全部通过（临时库 + 模拟模型，未触碰 `server/data/qingwen.db`）。

### 线上反代拓扑确认（2026-12-23，只读探测）

| 观测 | 结果 | 含义 |
|---|---|---|
| DNS | `qw.icge.top` → `28.0.0.117` | 公网入口 |
| TLS（1487） | TLSv1.3，证书 `CN=icge.top`，签发者 `YR1`，有效期 2026-12-15 ~ 2027-03-15 | TLS 在反代/隧道层终止，不在应用里 |
| 响应头 | 无 `Server` / `Via` / `X-Powered-By` 等指纹头 | 反代不留痕，无法从外部识别软件 |
| 宿主 18321 | TCP 可连，但 TLS 握手被 RST、明文 HTTP 失败 | 与历史记录一致：未直接对公网开放，无法绕过反代直连应用 |
| 伪造 `X-Forwarded-For` | 响应不回显该头 | 无法从外部判断反代是否透传 XFF |

**结论**：公网流量必经反代，因此容器内 `req.socket.remoteAddress` 恒为反代/网关地址——M6 的前提成立。XFF 是否透传**无法从外部观测**（应用没有回显客户端 IP 的接口），所以不做猜测：改为显式配置 `TRUSTED_PROXIES` + 启动自诊断日志，由部署方看一眼日志即可确认。

**本轮未修**（需要决策，或超出「把不变量搬到边界」的范围）：L2 记忆卡复习可刷证据、L3 ID 类型宽松、L5 `highlight` 孤儿、L6 `LIKE` 前缀未转义、L8 队列与超时、L9 文案护栏误伤中文冒号、L10 DNS rebinding、L11 响应头、L12 端口暴露、L13 `prompt_ver` 膨胀、L14 L1 提示的边界说明。

**修复引入的行为变化（需要知道）**：图片原图现在要 token，浏览器直接打开 `/uploads/...` 会 401（前端本来就没渲染原图）；清单接口默认不带答案，脚本要显式加 `with_answer=1`；重建领域必须显式确认。
