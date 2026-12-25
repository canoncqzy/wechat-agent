# wechat-agent 实现计划

- 日期：2026-12-25
- 设计依据：`docs/specs/2026-12-25-wechat-agent-design.md`（已批准，421 行）
- 项目目录：`~/wechat-agent`（WSL Ubuntu，Node v26.15.1）
- 运行时依赖：零（只用 Node 内置模块：`node:sqlite`、`node:test`、`fetch`、`child_process`）
- 测试：`node --test tests/*.test.ts`

## 0. 已确认的接入层事实（实现时直接依赖）

- `wx` 4.15.0，`~/.local/bin/wx`；daemon `http://127.0.0.1:6174`，pid 77469，`/health` → `{"status":"ok"}`。
- 账号 alias `bot`，id `<account-id>`，ownUsername `<BOT_WXID>`，昵称 canon。
- 主人 `<OWNER_WXID>`（ybzy）；群 `<GROUP_ID>@chatroom`。
- API token 文件 `~/.config/agent-wechat/bot-agent.token`（600）；`Authorization: Bearer <token>`。
- 事件流：`wx --json --account bot events watch --cursor-file <私有目录内的文件>`，stdout 每行一个 JSON：
  `{accountId, createdAt, cursor, kind, data}`；我们只处理 `kind === "message.committed"` 且 `data.direction === "incoming"`，
  其 `data = {direction, messageId, origin, threadId}`。
  `--cursor-file` 必须位于 owner 私有目录（0700），否则报 `cursor file requires a private owned directory`；文件内容是
  `{"accountId":...,"cursor":"149","progress":"emission","schemaVersion":1,"serverId":"..."}`。CLI 自己写。
- 取消息详情：`wx --json --account bot messages get <threadId> <messageId>` → 字段：
  `id, threadId, peerId, senderId, direction, type, body, createdAt, serverId, mentions:{all,self,source,state,userIds}, quote, media:[] , appMessageType, link`。
  - `type` 1=文本，3=图片，49+`appMessageType` 6=文件；其它（视频/语音/链接/红包…）= other。
  - 群消息里 `mentions.self` 为 true 表示 @ 了机器人；body 里含 `@canon` 文本。
  - `messages list <thread> --limit N` → `{items:[...], asOfEventCursor, ...}`（同一结构）。
  - `messages media <thread> <id> --cached-only` → 元数据 `{kind:"image|file", filename, contentType, byteLength, state, ...}`。
  - `messages media <thread> <id> --output <新文件路径> --quality best` → 下载，输出里带 `output`、`byteLength`、`contentType`、`sha256`、`state`。
- 发送文本：`wx --json --account bot messages send <thread> --text <text> --idempotency-key <key>` → `{id, state:"accepted", serverId, localMessageId, ...}`。
  图片：`--image <path>`；文件：`--file <path>`；可加 `--text <caption>`。`--wait` 默认 30 秒（附件最多 3600）。
- 联系人显示名：`wx --json --account bot contacts get <wxid>` → `displayName` / `nickname` / `remark`。
- 事件里 `send.updated`、`message.committed`(outgoing) 等都是我们自己发送产生的，忽略。

## 1. 文件清单

```
~/wechat-agent/
  package.json            type=module, scripts: start / test
  .gitignore              .env, data/, node_modules/
  .env.example            配置模板
  .env                    用户自填（600，不进 git）
  README.md               部署、配置、命令、验证步骤
  docs/specs/...          设计文档副本
  docs/plans/...          本计划副本
  src/
    main.ts               入口：装配 config/store/wx/router/queue/loop
    config.ts             读取 .env + 默认值 + 校验
    log.ts                JSON 行日志（data/logs/agent.log）+ 控制台
    util.ts               时间、hash、token 估算、路径安全、文本截断
    store.ts              node:sqlite 封装（sessions/messages/processed/memories）
    wx.ts                 wx CLI 封装：事件子进程、getMessage、listMessages、媒体下载、发送
    router.ts             归一化 + 过滤（白名单/@/去重/命令识别）
    queue.ts              每 thread 串行队列 + 1.5s 批量合并 + 全局并发 2
    context.ts            上下文组装、滚动摘要、token 估算
    llm.ts                OpenAI 兼容 chat/completions 客户端（tools、重试、超时）
    loop.ts               agent 循环（工具调用 → 确认 → 结果 → 再调模型）
    confirm.ts            危险操作确认（发消息、等「确认」/「取消」、超时）
    prompts.ts            system prompt、摘要 prompt、确认文案
    tools/index.ts        工具注册表（按渠道过滤 + schema）
    tools/search.ts       web_search（AnySearch）
    tools/outbox.ts       download_file / save_text_file
    tools/files.ts        read_file / write_file / list_dir
    tools/shell.ts        run_command + 只读白名单
    tools/media.ts        send_image / send_file
    tools/memory.ts       memory_read / memory_update
  tests/
    util.test.ts  store.test.ts  router.test.ts  context.test.ts
    confirm.test.ts  tools.test.ts  loop.test.ts  queue.test.ts
```

## 2. 任务分解（每步可独立验证）

### T1 配置与工具函数
- `config.ts`：`loadConfig(env, baseDir)`，字段与设计 §12 一致（默认值见设计）。校验：OWNER_WXID 非空；数值为正整数。
- `util.ts`：`estimateTokens`（CJK≈1、其它 4 字符≈1）、`truncate`、`sha1`、`todayIso`、`isSensitivePath`、`isSystemPath`、`safeFilename`、`uniquePath`。
- 验证：`node --test tests/util.test.ts`。

### T2 SQLite 存储
- `store.ts`：按设计 §11 建表 + 索引；函数：
  `openStore(dbPath)` → `{getActiveSession, createSession, addMessage, getMessages(sessionId, fromSeq), updateSummary, countMessages, getMemory, setMemory, isProcessed, markProcessed, close}`。
- 语义：`createSession` 先关旧 active（`closed_at`）；`addMessage` 返回 seq；`getMessages` 按 seq 升序。
- 验证：`tests/store.test.ts`（临时文件 db，建表、会话切换、消息 seq、去重、记忆）。

### T3 wx 客户端
- `wx.ts`：`class Wx { constructor(cfg, log) }`
  - `run(args, timeoutMs)` → spawn `wx --json --account <acct> ...args`，解析 stdout JSON。
  - `getMessage(threadId, messageId)`；`listMessages(threadId, limit)`；
  - `mediaInfo(threadId, messageId)`（--cached-only）；`downloadMedia(threadId, messageId, outPath)`；
  - `sendText(threadId, text, idempotencyKey)`；`sendImage(threadId, path, caption?, key?)`；`sendFile(...)`；
  - `contactName(wxid)`（带内存缓存）；
  - `watch(onEvent)`：spawn `events watch --cursor-file <data/events.cursor>`，按行 JSON.parse，出错退避重启（1s→2s→…→30s），支持 `stop()`。
- 验证：单元测试用假 wx 脚本（tests/fixtures/fake-wx.mjs）模拟 NDJSON 与发送；真机 smoke 在 T9。

### T4 路由
- `router.ts`：`normalizeMessage(raw, cfg)` → `{wxMessageId, threadId, isGroup, senderId, senderName, type, text, mentionsSelf, quote, attachments}`；
  `route(msg, cfg)` → `{action:'ignore'|'command'|'enqueue', reason, command?}`。
  - ignore：outgoing、自己发的、未在白名单、群未 @、其他类型（私聊回「暂不支持」可由上层处理）。
  - command：文本以 `/` 开头且是 `/new` `/compact` `/status`（群聊需已 @）。
  - enqueue：其余。
  - 群聊 @ 判定：`mentions.self === true` 或 `text` 以 `@<BOT_NAME>` 开头；去掉开头 `@<BOT_NAME>` 的提及前缀。
- 验证：`tests/router.test.ts`。

### T5 队列
- `queue.ts`：`ThreadQueue({batchWindowMs=1500, concurrency=2, handler})`：`enqueue(threadId, item)`；首条到达后 1.5s 合并成批 → 串行处理；同 thread 上一条没处理完时新批次排队；全局信号量 2。
- 验证：`tests/queue.test.ts`（假定时器或短窗口）。

### T6 上下文 + 压缩
- `context.ts`：
  - `buildSystemPrompt({cfg, isGroup, memory, summary, now})`；
  - `assemble({store, session, recentTurns, background, currentUserContent, vision, ...})` → OpenAI messages；
  - `estimateContextTokens(messages)`；
  - `maybeCompact({store, session, cfg, llm, log, guidance})`：token > 75% 时把旧消息（保留最近 RECENT_TURNS 轮）交给模型总结，更新 `summary` / `summary_upto_seq`；循环直到低于阈值或无旧消息。
  - 摘要 prompt 分节：目标 / 未完成的请求 / 进行中 / 下一步 / 已完成 / 决策 / 约束与偏好 / 精确标识符 / 待验证。
- 验证：`tests/context.test.ts`（假 LLM 返回摘要；断言 seq 前移、旧消息不再进入上下文、recent 保留）。

### T7 LLM 客户端
- `llm.ts`：`chat({messages, tools, timeoutMs})` → `{content, toolCalls:[{id,name,argsRaw}], finishReason, usage}`；
  429/5xx/网络错误重试 1 次；401/403 抛出带提示的错误；`LLM_BASE_URL` 末尾补 `/chat/completions`；`LLM_VISION` 判定 `isVisionEnabled(cfg)`。
- 验证：`tests/loop.test.ts` 里起本地 HTTP 假 LLM 服务。

### T8 工具 + 确认 + agent loop
- `confirm.ts`：`ConfirmManager`：`request({threadId, toolName, args, reason})` → 发确认文案，等 router 喂入的「确认/取消」，超时 180s → `cancelled`；`handleReply(threadId, text)` 返回是否消费。
- `tools/*`：实现 §9 全部 12 个工具 + schema（OpenAI function calling 格式）。
  - `run_command`：白名单（ls pwd echo date whoami id uname df du wc head tail grep file stat which cat）且无 shell 元字符且路径不敏感 → 免确认；否则确认。`spawn('bash', ['-lc', cmd], {cwd, detached:true})`，超时杀进程组，合并 stdout/stderr，截断 4000 字符。
  - `read_file`：敏感路径确认；返回带行号文本；`write_file`：覆盖/系统目录确认。
  - `download_file`：http/https only；`dns.lookup(all)` 后拒私网/回环/链路本地/保留段；重定向手动跟随（≤5 次，每次重新校验）；流式写盘 ≤ DOWNLOAD_MAX_BYTES。
  - `save_text_file`：写本会话 outbox，重名加 `-2` 序号。
  - `send_image`/`send_file`：群聊路径 realpath 必须在 `OUTBOX_DIR/<threadId>` 或 `MEDIA_DIR/<threadId>` 内；私聊不限；调 wx.sendImage/sendFile。
  - `web_search`：`POST https://api.anysearch.com/v1/search`，`Authorization: Bearer <SEARCH_API_KEY>`，body `{query, max_results}`，解析 `data.results[].{title,url,snippet,content}`；输出标题/链接/摘要（content 截 500 字）。
  - `memory_read`/`memory_update`：读写 memories 表（私聊）。
- `loop.ts`：`runTurn({threadId, isGroup, batch, ...})`：组上下文 → 最多 MAX_TOOL_ROUNDS 轮 → 工具执行（确认门）→ 最终回复 → 存 messages（user、assistant、tool 审计行）→ wx.sendText。空回复重试一次；异常回错误提示。
- 验证：`tests/loop.test.ts`（假 LLM 第一轮返回工具调用 web_search，第二轮返回文本；假 wx 记录发送）；`tests/tools.test.ts`（白名单、路径限制、SSRF 校验、outbox）。

### T9 入口装配
- `main.ts`：加载 config → 建目录（data/media, outbox, logs；chmod 700）→ openStore → new Wx → ConfirmManager → ThreadQueue(handler=runTurn) → wx.watch(事件) → 启动日志；SIGINT/SIGTERM 优雅退出。
- 事件处理：`message.committed` + incoming → getMessage → route → ignore/command/confirm/queue。
- 命令实现：`/new`（createSession 新会话，回复）、`/compact [指导]`（强制压缩，回复前后 token）、`/status`（session 概况）。
- 验证：`node src/main.ts` 启动后日志正常，无 .env 缺 key 时给出提示（不崩）。

### T10 自启动
- 写 `~/.config/systemd/user/wechat-agent.service`：WorkingDirectory、ExecStart=/usr/local/bin/node src/main.ts、EnvironmentFile=.env、Restart=always、RestartSec=3、WantedBy=default.target。
- `loginctl enable-linger "$USER"`；`systemctl --user daemon-reload && enable --now wechat-agent`。
- wx daemon 也做 systemd user service（`wx daemon install --yes` 或手写 unit 指向 `wx serve ...`；注意 wx daemon 目前是手动启动的，重启后要能自起）。
- Windows 计划任务：登录时 `wsl.exe -d Ubuntu -e /bin/true`（验证 WSL 会不会空闲退出；若退出改成常驻）。
- 验证：`systemctl --user status wechat-agent`、`loginctl show-user "$USER" -p Linger`。

### T11 测试与文档
- 全量 `node --test tests/*.test.ts` 通过。
- README：安装/配置/启动/命令/安全边界/验证清单（对应设计 §16 验收标准）。
- 真机冒烟（需用户填 .env）：@群、私聊、图片、文件、确认门、/new /compact /status、重启续聊。

## 3. 风险与对应

- `wx events watch` 子进程异常退出 → 退避重启 + cursor 续传；`processed` 去重。
- LLM 返回格式不标准（如 Ark 的 reasoning 字段）→ 只取 `choices[0].message`，`content` 可能为空时用 `reasoning_content` 兜底？不：只取 content；空则重试一次。
- 图片 base64 过大 → 只放最近 2 张；超 4MB 的图片改文字占位。
- 群消息 body 里的 `@canon` 可能带特殊空白 → 用正则 `/^@\S+\s+/` 去前缀。
- 确认消息被同 thread 的其他消息打断 → ConfirmManager 在 router 层优先消费「确认/取消」。

## 4. 执行顺序

T1 → T2 → T3 → T4 → T5 → T6 → T7 → T8 → T9 → T11（测试穿插）→ T10（自启动）→ 等用户 .env → 真机冒烟。
