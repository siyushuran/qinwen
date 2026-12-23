# 轻问练（qingwen-practice）项目约定

> 这些规则不是备忘，是门禁。每条都对应一次真实事故，见 `outputs/retrospective-2026-12-02.md`。
> 提交前跑 `node scripts/preflight.mjs --full`，部署后跑 `node verify.js <URL> web/dist`。两项都过才算完。

## 命令
- 后端：`cd server && PORT=3000 node server.mjs`（依赖 Node 24 内置 `node:sqlite`；本机 Node 22，线上 node:24-alpine，以线上为准）
- 前端：`cd web && npm install && npm run dev`；`npm run build` 产出 `web/dist/`（被 .gitignore 忽略，不进 Git），由后端同进程托管
- 测试（临时库 + 模拟模型，不影响线上）：`server/*-test.mjs`，共 20 套，`--full` 会全部跑
- 存量题答案位置重排：`node server/shuffle-answers.mjs --dry-run` 先看分布，去掉 `--dry-run` 才写库（先备份 DB 三件套）
- 答案位置巡检：`node server/verify-answer-order.mjs`（exit 0 才算达标；单选每位置 15%~35%，判断 35%~65%）
- 门禁：`node scripts/preflight.mjs`（秒级）；`--full` 追加全部回归；`--bump YYYY-MM-DD.N` 同步版本水印
- 部署验收：`node verify.js <URL> web/dist`（唯一验收标准，看「线上 HTML 引用的资源是否真实可访问」）
- 一次性文章导入：`QW_TOKEN=<token> node server/seed-article.mjs <站点URL> <资料.md> [领域名]`；令牌也可由 `QW_DB=<只读库副本>` 从 setting 表读取

## 架构
- 单进程 Node：API + SSE + OpenAI 兼容模型抽象 + SQLite 单文件 + 静态托管 `web/dist`；SPA 兜底会把未知路径返回 index.html
- 路由分层：`server/server.mjs` 负责装配与共享上下文，`server/routes/*.mjs` 只放 HTTP 层（鉴权、参数、事务边界），依赖由调用方注入，**模块不许反向 import server.mjs**（门禁 C13）。已拆出 `path`、`material`；资料对话（SSE）仍留在主文件
- 数据：`server/data/qingwen.db`（WAL）；`material`/`material_chunk` 存文章快照与切块；`question`/`chat_turn`/`highlight` 带 `material_id`，题目与划线另有 `chunk_id`
- 资料流：粘贴 Markdown 或图片 data URL → 标题切块（约 1200 字）→ 摘要/清单/出题/SSE 问答；中文双字词 + 英文词关键词召回，不引向量库；回答强制带引用编号，争议按「文章称」
- 记忆卡：`memory_card` 按 node_id 唯一缓存；复习与作答共用证据账本
- 排序题：`type='order'`，answer 与提交值均为选项原文的 JSON 有序数组
- 选项顺序：`server/option-order.mjs` 按批次配额把正确项摊到 A/B/C/D（每 4 题一轮各位置一次，每轮顺序重新随机），判断题按 2 个位置轮转；answer 存原文所以重排不改判分。存量题用 `node server/shuffle-answers.mjs` 重排（先备份库）
- 题库导入幂等靠 `source_key` 前缀，默认 `munger-kb://`；其他来源显式传 `domain_name`/`domain_key`/`source_key_prefix`/`domain_source`
- 自适应难度：`/api/difficulty/advice` 查 `attempt`+`question`，前 3 题定档、同档连对升/连错降、本知识点样本不足时回退领域累计
- 学情：`/api/stats` 的 `weak_nodes` 按知识点聚合；`/api/review` 按逾期 + 薄弱度 + 近 7 天错次排序
- 跨领域题：`question.related_node_ids`/`bridge_type`/`bridge`；缓存按主节点+难度+关联组合+桥接方式隔离；主节点独占记账
- 题类配比：生成题目按理论 7 : 实践 3 轮换（`kindFor`，种子是该知识点已出题总数，取模 10 的 3/6/9 位出实践题，与自动穿插占的 0/1/2 位错开）；题类写进 `prompt_ver`（`-theory`/`-practice`），配比直接查库核对。排序题与综合挑战不参与配比，`framingFor` 不传题类时保持旧轮换
- 学习路径子模板：`/path/:id`，`domain.path_enabled` 开关，`diagnosis_card`/`diagnosis_mark`/`artifact` 三张表独立，不写 mastery
- 划线收藏：`highlight.source` 是白名单常量（`HIGHLIGHT_SOURCES`）；来源决定「能否回到原处高亮」，题目内的按 `question_id` 匹配，理论卡按 `node_id`（同节点共用一份卡）、资料片段按 `material_id + chunk_id` 匹配。未知来源直接 400，不许静默降级
- 追问分档：`/api/chat` 的 `mode`（hint/feynman）+ `hint_level`（1~3）决定 promptChat 注入多少信息——1 级不下发答案与解析，2 级禁止说破，3 级才摊牌；费曼模式收走答案只做诊断。**约束放在服务端，不要退回到只靠一句「不要直接给答案」的文案**

## 三条不变式
1. **单一写入口**：`node.mastery` 只能在 `updateMasteryEvidence()` 内落库。任何新功能（复习、挑战、诊断、产物）都不许自己 `UPDATE node SET mastery`，否则两条路径互相覆盖（H1 事故）。同理，等级只看 `mastery_evidence`，不要另建一套计数。
2. **契约先对齐再写**：路由参数用路径参数 `:id` 不用 query；`is_correct` 是 0/1 不是 boolean；`/api/review` 返回 `nd.*` 且主键字段是 `id`；`/api/chat` 只收 `question_id`。新增接口前先看相邻路由怎么写的，别凭直觉。
3. **失败必须可见**：禁止空 `catch`；禁止用 `disabled` 静默卡住用户；禁止把 HTTP 200 当成功（SPA 兜底会把 404 变成 200 + HTML）。等模型的按钮点击瞬间必须给反馈。

## 边界不变量（2026-12-23 新增，每条都对应一次真实缺陷）
不变量只能写在它成立的边界上。散落在各个 handler 里，就会每加一条代码路径漏一次——
2026-12-23 的对抗性审查里，答案泄露、鉴权缺口、口径漂移、日期错位都是同一个病。
1. **出站脱敏只有一个出口**：题目出参一律走 `publicQuestion`。`GET /api/questions` 清单默认不带 `answer`/`explanation`，脚本确需时显式带 `with_answer=1`；`POST /api/attempts` 必须收到完整答案（空答案、半截排序一律 400），否则「作答前不给答案」是空的。
2. **鉴权在分发层**：`/uploads/*` 与所有非白名单路径都要 `authed()`，不因为「不是 `/api/`」就放行。
3. **破坏性操作要显式确认**：重建/删除领域前先 `countDomainData()`，有用户数据时必须 `confirm_replace: true`，并在响应里回报 `purged`。
4. **口径只有一个定义**：「知识点」= `parent_id IS NOT NULL`（领域掌握度、挑战解锁、薄弱点都按它算）；「哪一天」= `localDayKey()`，容器必须设 `TZ`。
5. **变换必须同步所有引用**：选项重排会改 `options`，解析里带关键词的字母引用由 `remapLetterRefs` 跟着改；裸字母引用（`bare-letter-ref`）无法安全映射，宁可不重排。
6. **请求体按字节收齐再解码**：`readBody` 不许逐片 `toString`（跨分片的中文会被截成 U+FFFD）。
7. **异步流必须可中断**：`streamChat` 收 `signal`，切题/卸载时 `resetChatState()` 要 abort 并复位 `streaming`。
8. **客户端身份只在信任边界上取**：限流键默认用 socket 地址；只有对端在 `TRUSTED_PROXIES` 里才认 `X-Forwarded-For` / `X-Real-IP`。反代后面不认 XFF 就等于全局限流；无条件认 XFF 则可被伪造绕过。启动后第一条请求会打出后端实际看到的对端与转发头，据此填 `TRUSTED_PROXIES`。
9. **密钥只发给白名单主机**：改 `llm_base_url` 必须命中 `LLM_ALLOWED_HOSTS`（回环始终放行）；存量地址继续可用但会打警告。改 Base URL 是把 API Key 发到别处的唯一入口。
10. **部署自证要覆盖所有模块**：`/api/health` 带 `modules_hash` + `modules` 清单，`verify.js` 用同一算法重算比对——只比 build 水印看不出「routes/ 传成了旧版本」。

## 门禁表（`scripts/preflight.mjs` 自动检查）
| 编号 | 检查 | 拦的是哪次事故 |
|---|---|---|
| C1 | 行尾统一 LF | 12-02 用 python 写源码，CRLF 导致 3647 行整文件 diff |
| C2 | 禁止整文件重写式 diff（忽略空白后真改动 <30% 且 >200 行） | 同上，review 时读不出真实改动 |
| C3 | `UPDATE node SET mastery` 只能出现 1 次 | 12-02 H1 记忆卡复习与作答两套账 |
| C4 | `server.mjs` 的 build 与 `web/index.html` 的 qw-build 必须一致 | 11-27「改完仍一样」，无法自证线上版本 |
| C5 | 改了后端必须升水印 | 同上 |
| C6 | `dist` 引用的 assets 必须存在，且不比源码旧 | 12-02 白屏（引用了已删除的旧 JS） |
| C7 | 没有空 catch | 静默失败类 |
| C8 | `server/*-test.mjs` 全部回归全绿（现 21 套，含 `trust-boundary-test`） | 每次改动 |
| C9 | 部署前工作区干净、提交已推送（`--deploy` 才检查） | 11-27 本地没提交就部署，用户「改完仍一样」 |
| C10 | ID 参数不许用钳制的 `intIn` | intIn 钳制类 Bug 复发 3 次 |
| C11 | 前端异步不许手写序号，统一走 `useRequestGuard` | 竞态复发 2 次（11-27、12-02） |
| C12 | 模型输出不许直接 `JSON.parse`，必须走 `llmJson` | 模型输出不可信类 5 次 |
| C13 | 路由模块不许反向 import `server.mjs` | 防止拆分后出现循环引用 |
| C14 | 前端用到的划线来源必须在 `HIGHLIGHT_SOURCES` 里 | 资料片段 `chunk` 曾被静默存成 `explanation`，划了回来不高亮 |
| C15 | 每条 `INSERT INTO question` 附近必须调 `arrangeForStore` | 模型始终把正确项写第一个，判断题选项写死，答案全挤在 A（12-02） |

## 部署（固定串，禁止临场发挥）
1. 先提交并推送：**部署的必须是已入库的代码**，工作区脏或本地提交没推上去，NAS 拉到的就是旧代码
2. `node scripts/preflight.mjs --bump YYYY-MM-DD.N` → `cd web && npm run build` → `node scripts/preflight.mjs --full --deploy`
3. 备份 DB 三件套到 `backup/<原因>-<日期>/`（先停容器）
4. fnOS 上传（PowerShell 调 `fnos-cli.cmd`，profile `home`；Git Bash 传 `/vol2/...` 会被判 Unsupported path）。**必须 `--overwrite replace`**，`rename` 会留 `_1` 副本且旧文件不覆盖。要传的清单：
   - `server/server.mjs` **加整个 `server/routes/` 目录**——拆模块后漏传 routes 会直接启动失败（容器起不来，health 全挂）
   - `server/option-order.mjs`——server.mjs 直接 import，漏传同样是启动即崩（同上，不在 routes 目录里容易漏）
   - `server/text-guard.mjs`——同样是直接 import；它和 `routes/` 一起进模块指纹，传成旧版本会被 `verify.js` 抓出来
   - 要重排存量题时再传 `server/shuffle-answers.mjs`，然后 `docker exec` 进容器跑；不重排可以不传
   - `web/dist/index.html`、`web/dist/assets/` 下新增的哈希文件
   - 上传后核对远端字节数与本地一致，不一致就是没覆盖或传截断
5. 删掉旧哈希 assets（`index.html` 已不引用的）
6. 改过 `docker-compose.yml` 的环境变量（`TZ` / `TRUSTED_PROXIES` / `LLM_ALLOWED_HOSTS`）时必须 `docker compose up -d` 重建容器——`docker restart` 不会重读环境变量；只改代码时 `docker restart qingwen-practice` 即可。`inspect` 看 `RestartCount` 与 `State.Error`，起来就重启说明代码有问题
7. `node verify.js https://qw.icge.top:1487 web/dist` —— 通过才算发完；只看 `curl` 200 或 health 不算。它现在还会比对后端模块指纹（`routes/`、`option-order.mjs`、`text-guard.mjs` 传成旧版本会直接失败），并提示限流键与白名单是否已配置
8. 抽查拆出去的路由是否注册成功：未登录访问 `/api/path/state/1`、`/api/highlights` 应返回 **401 而不是 404**（404 = 模块没加载）
9. 重排过存量题时要额外验分布：容器内跑 `verify-answer-order.mjs`，exit 0 才算达标。容器的 stdout 看不见，只能靠退出码；要留证据就 `--out` 写到静态目录，`curl` 取完立刻删

## 已知坑（门禁没覆盖的部分，靠自觉）
- **ID 参数用 `idIn`/`idReq`，不要用 `intIn`**。`intIn` 是钳制语义（`-1` 变 1、缺失变下限），对 ID 等于绕过校验，已复发 3 次。`intIn` 只留给难度、条数、天数、时区、阶段这类量值；门禁 C10 会拦
- **带「不生效」语义的 ID 哨兵值（如 `exclude_id=0`）**：前端别发这个参数，后端要在校验前显式放行 0（其余非正整数仍 400）。12-02 严格校验上线后没放行 0，学习页刷新必弹「参数必须是正整数」
- 异步请求统一用 `web/src/hooks/useRequestGuard.js`：`guard.run()` 处理「旧响应覆盖新状态」，`{ single: true }` 处理连点，切题时 `guard.invalidate()`。不要再手写 `useRef(0)` 记序号（竞态已复发 2 次），门禁 C11 会拦
- 出题/理论卡/挑战凡是「查缓存 → 调模型 → 写库」的段落，整体包 `withNodeLock()`
- 新增表必须在 `purgeNodes()` 和两处节点删除里补清理，否则孤儿数据累积
- 模型输出一律当不可信：走 `llmJson(messages, { validate })`，它负责容错解析（含 ```json 包裹）、结构+语义校验、失败重试一次。校验里用 `invalidOutput()` 报错才会重试；网络/鉴权错误不重试。不要在新代码里直接 `JSON.parse(await llmChat(...))`
- 同一事实不要两处计算：统计口径（本节点 vs 本领域）、掌握度（证据 vs 直接改）都踩过
- NAS 用 fnOS profile `home`；Git Bash 传 `/vol2/...` 报 Unsupported path，用 PowerShell 调 `fnos-cli.cmd`
- 线上 DB 下载链接会被脱敏；需要 token 时在 NAS 内起临时 node 容器挂载目录读取，用完删容器与临时文件
- 本机 `git push` 偶发 `schannel: failed to receive handshake`；用 `git -c http.sslBackend=openssl push origin main`
- `SEED_RESULT_FILE` 只写非敏感结果到静态目录，验证后必须删除
- **清单接口默认不带答案**：`GET /api/questions` 走 `publicQuestion`，批量脚本要答案必须显式带 `with_answer=1`（`polish-bank.mjs` 只用 id 与题干，不需要）
- **图片原图要 token**：`/uploads/*` 已收口到统一鉴权，浏览器直接打开会 401；前端本来就没渲染原图。要能在浏览器里看，需要签名链接或带 token 的下载接口
- **容器必须设 `TZ`**：`docker-compose.yml` 已加 `TZ=Asia/Shanghai`；不设时 `localDayKey()` 拿到的是 UTC 日，凌晨作答会被算成前一天
- **门禁扫描范围**：`C3`/`C7`/`C10`/`C12` 已扩到 `server/routes/`；`C12` 现在也认 `parseModelJson`/`safeParseObject` 包装的 `await llmChat(...)`，`C10` 认驼峰 `xxxId`
- **限流键靠 `TRUSTED_PROXIES`**：线上有反代时必须填反代的对端地址，否则所有客户端共用一个桶。填之前先看启动日志里那行「限流键来源：对端=… XFF=…」，确认反代确实透传了 `X-Forwarded-For`；没透传就只能在反代上补，或接受按对端限流
- **改模型 Base URL 要先动白名单**：`LLM_ALLOWED_HOSTS` 为空时，除本机回环外一律拒改（存量地址继续可用）。换服务商时先把新主机加进白名单再 `docker compose up -d`

## Don't
- 不要把文章里的时效性声明当事实出题；统一 `article_claim / 待核实`
- 不要直接改线上 SQLite；不要暴露宿主 18321 端口（对外只用 `https://qw.icge.top:1487`）
- 不要跳过对应测试就改接口；不要用 python 批量读写源码（行尾会被改写），改用编辑工具
- 不要把内部概念（诊断维度、判级、掌握度、提示词规范）写进用户界面文案
