# 微信 AI Agent（wechat-agent）设计文档

- 日期：2026-12-25
- 状态：已按用户答复（1A / 2A / 3B）更新，待用户批准
- 计划项目目录：`~/wechat-agent`（WSL Ubuntu）
- 接入层：agent-wechat `wx` 4.15.0（已安装、已登录、已验证双向收发）

## 1. 背景与意图

用户有一个微信小号（昵称 canon，`<BOT_WXID>`），希望把它变成随身 AI 助手：

- 在指定群里被 @ 时：带联网搜索的聊天机器人；
- 用主号（`<OWNER_WXID>`）私聊时：搜索聊天 + 读写电脑里的文件、跑命令/脚本、办具体的事；
- 群聊和主号私聊都能收发文字、图片、文件（双向）。

接入层已从 Wechaty（puppet-neo 只支持文本）换成 agent-wechat，并实测通过：文本/图片/文件双向、群 @ 识别（`mentions.self`）、HTTP API + SSE 事件流、登录态在 wx daemon 中（重启 bot 不用重新扫码）。旧的 Wechaty `getting-started` 项目已删除。

## 2. 目标 / 非目标 / 反目标

### 目标

- G1 群聊：被 @ 时回答（可搜索），群内其他人可正常看回复。
- G2 私聊：完整 agent（搜索、读/写文件、跑命令、发媒体、记忆）。
- G3 双向媒体：入站图片/文件可被理解处理；出站可发图片/文件。
- G4 会话：每微信会话独立、滚动摘要、持久化续传、长期记忆、`/new` `/compact` `/status`。
- G5 危险操作先确认。
- G6 自启动（WSL systemd + Windows 登录时拉起）。

### 非目标

- 多账号 / 多机器人；Web 管理界面；群聊全量旁听（只 @ + 背景）；Wechaty 兼容；复用 DSH 的模型 key（用户自己配）；定时任务/主动推送（后续可加）。

### 反目标

- 群聊能触达私聊的工具/记忆（权限串线）。
- 重复回复、丢消息、重启丢上下文。
- 危险命令未经确认就执行。
- 密钥进日志或进 git。

## 3. 已定决策（用户拍板）

| 项 | 决定 |
|---|---|
| 架构 | 方案 A：自建轻量 agent 服务（Node，WSL 内） |
| 会话边界 | 每个微信会话一个 session；彼此隔离；群全群共享；不自动过期，`/new` 手动开新 |
| 群聊范围 | 折中：只 @ 的消息（含引用）进历史；每次附最近 N 条群消息当背景（默认 20） |
| 上下文压缩 | 滚动摘要；保留最近 N 轮原文；工具输出截断/摘要；图片只留最近几张 |
| 持久化 | 落盘 SQLite；重启续聊；cursor 续传；messageId 去重 |
| 长期记忆 | 每个私聊用户一份，模型自己维护 |
| 控制命令 | `/new` `/compact` `/status` |
| 模型/搜索 key | 不复用 DSH 的；用户自己配（`.env`） |
| 工具权限 | 危险操作先确认 |
| 部署 | 自启动（systemd + Windows 登录触发） |
| 旧项目 | 删除 `~/getting-started`（已执行） |
| 群聊发媒体（1A） | 群聊只能发本群收到的附件，或本群 outbox 里下载/生成的文件；私聊不限 |
| 确认门（2A） | `run_command` 默认一律确认（只读白名单放行）；覆盖已有文件、读敏感文件要确认；是护栏不是沙箱 |
| 群聊命令（3B） | 白名单群里任何成员都可以用 `/new` `/compact` `/status` |
| 附件用途 | 网上下载的图片/文件、生成的文件，处理后可发给用户 |

## 4. 方案对比

### 方案 A：自建轻量 agent 服务（选中）

- Node 单进程，直接对接 wx 的 HTTP API/CLI；自己的 agent loop、SQLite 会话库。
- 优点：上下文/会话完全可控（滚动摘要、群背景、命令、记忆）；低延迟（无子进程启动开销）；不依赖 DSH 桌面端；重启只影响 bot，不影响微信登录。
- 缺点：agent loop、工具、确认、摘要都要自己写（约一两千行）。

### 方案 B：私聊转给 DSH headless（放弃）

- 私聊消息 → `dsh.cmd headless`（`--session-id` 续会话）→ DSH 的现成工具 → 结果回微信；群聊另写轻量管道。
- 优点：成熟工具多。
- 缺点：每条消息起进程、延迟高；会话/摘要颗粒度不可控（藏在 DSH session 里）；依赖 DSH 桌面端；权限策略要调。

### 方案 C：套现成 agent 框架（如 LangChain/LangGraph、OpenClaw 等）（放弃）

- 优点：生态、现成模式。
- 缺点：依赖重、抽象层厚、排查难；微信接入仍要自己写；与「轻量」目标冲突。Anthropic 的建议也是从简单、直接调用 API 开始。

### 为什么选 A

用户要的会话设计（六项）在 A 里完全可控；wx 已提供事件流与发送接口；Node 26 内置能力足够（`fetch`、`node:sqlite`、`node:test`）→ 零运行时依赖。

## 5. 参考的公开设计

| 来源 | 要点 | 本设计怎么用 |
|---|---|---|
| Anthropic《Building effective agents》(2024-12) | 从简单做起，能不用框架就不用；agent = LLM 在工具循环里自主决策；工具设计（ACI）要和提示词一样认真；设置停止条件 | 不引框架，原生 Node + fetch；工具描述写清楚、参数用绝对路径；`MAX_TOOL_ROUNDS` 限制 |
| Anthropic《Effective context engineering for AI agents》 | 上下文是有限的注意力预算；compaction（摘要后重开窗口）、structured note-taking（外部笔记）、just-in-time 检索；工具输出要省 token | 滚动摘要（checkpoint）；`memories` 表；文件用工具按需读，不预加载；工具结果截断 |
| OpenClaw docs — Agent loop | 同一 session 的 turn 串行；有 lifecycle（start/end/error）；超时与重试；空回复重问一次 | 每 thread 串行队列；turn 状态机；重试策略 |
| OpenClaw docs — Compaction | checkpoint 结构（Goal / Pending asks / In progress / Next / Done / Decisions / Constraints / Exact identifiers / Unverified）；保留最近原文；`/compact` 可带指导；压缩前做 memory flush；旧工具结果裁剪 | 摘要提示词用同样分节；`summary_upto_seq`；`/compact [指导]`；压缩前记忆更新 |

## 6. 总体架构

```
  微信
   │
   ▼
 wx daemon（agent-wechat，127.0.0.1:6174）── 登录态、收发、媒体、事件
   │  events watch --json --cursor-file（NDJSON，续传）
   ▼
 wechat-agent（Node 26 单进程，~/wechat-agent）
   ├─ router：白名单 / @ / 命令 / 去重
   ├─ queue：每 thread 串行；短时间合并
   ├─ context：system prompt + checkpoint 摘要 + 最近 N 轮 + 群背景 + 当前消息
   ├─ agent loop：LLM（OpenAI 兼容 + tools）→ 工具 → … → 回复
   ├─ tools：web_search | download/outbox | 文件 | 命令 | 媒体 | 记忆
   ├─ confirm：危险操作确认
   └─ store：SQLite（sessions / messages / memories / processed）
```

### 技术选型

- 运行时：WSL Ubuntu 的 Node v26.15.1，ESM TypeScript 直接运行（Node 原生类型擦除，无构建步骤）。
- 依赖：**零运行时依赖**（Node 内置 `fetch`、`node:sqlite`、`node:test`、`node:fs`、`child_process`）。`dotenv` 也不需要（`process.loadEnvFile` 或 `--env-file`）。
- 存储：`node:sqlite` → `data/agent.db`；入站媒体落 `data/media/<thread>/`；下载/生成文件落 `data/outbox/<thread>/`；日志 `data/logs/`。
- 进程：单进程；`wx events watch` 作为子进程。
- 测试：`node:test`；用假的 OpenAI 兼容服务（本地 HTTP）做离线测试。

### 目录（计划）

```
~/wechat-agent/
  package.json           # type: module, scripts: start/test
  .env.example           # 配置模板（不含真 key）
  .env                   # 用户填写（600，gitignore）
  src/
    main.ts              # 入口
    config.ts
    wx.ts                # wx 接入：事件子进程、发送、列表、下载
    router.ts            # 过滤、命令、白名单
    queue.ts
    context.ts           # 组装上下文 + 滚动摘要
    llm.ts               # OpenAI 兼容客户端（tools）
    loop.ts              # agent 循环
    confirm.ts
    store.ts             # SQLite
    tools/index.ts, search.ts, files.ts, shell.ts, media.ts, memory.ts
    prompts.ts
  tests/
  docs/specs/            # 本设计（批准后复制入项目）
  data/                  # gitignore：agent.db、media、outbox、logs、cursor
```

## 7. 接入层（wx）

### 7.1 已有事实（已验证）

- daemon：`wx serve --data-dir ~/.local/share/agent-wechat --listen 127.0.0.1:6174 --token-file ~/.local/share/agent-wechat/api-token`（当前 pid 77469）。
- 账号：alias `bot`，id `<account-id>`，昵称 canon，`<BOT_WXID>`。
- API token：`~/.config/agent-wechat/bot-agent.token`（600，68 字符，scopes: read/send/media）。
- 主人：`<OWNER_WXID>`（昵称 ybzy）。
- 群：`<GROUP_ID>@chatroom`（当前唯一群）。
- 能力：mediaKinds image/file/video/voice；mediaSendMaxBytes file 512MB / image ~25MB；textMentions / inlineTextMentions / quotedTextSend = true。
- 已验证：文本发送（HTTP `POST /v1/accounts/{id}/sends` + `Idempotency-Key`，queued→accepted；SSE `send.updated`）；图片/文件发送（CLI `wx messages send <thread> --image|--file`，media job completed / server_accepted）；入站文本/图片；图片下载 `wx messages media <thread> <id> --output <path> --quality best`；群消息 `mentions.self=true`、`userIds`、`senderId`。

### 7.2 事件入口

- 子进程：`wx --json --account bot events watch --after <cursor> --cursor-file <data/events.cursor>`，stdout 逐行 NDJSON；退出按退避重启（1s→2s→…→30s）。cursor 由 CLI 自己维护在文件里。
- 事件里我们关心的：收到的消息事件（字段以实际输出为准：消息 id、threadId、senderId、type、文本、mentions、quote、媒体）。
- 备用：HTTP SSE `GET /v1/accounts/{id}/events/stream?newest=true`。

### 7.3 发送

- 文本：`POST /v1/accounts/{account}/sends`，body `{"threadId": "...", "text": "..."}`，header `Idempotency-Key: agent-<wxMessageId>`（幂等，重试安全）。
- 图片/文件：CLI `wx messages send <thread> --image <path>` / `--file <path>`（已验证）；或 HTTP uploads→media-jobs 流程。发送前检查大小上限。
- 回复失败重试 ≤2 次（同 idempotency key）。

### 7.4 入站归一化

```
{ wxMessageId, threadId, isGroup, senderId, senderName, type: text|image|file|other,
  text, quote?, attachments?: [{path, mime, size, width?, height?}], mentionsSelf }
```

- 群消息：`mentionsSelf = mentions.self`。
- 媒体：收到图片/文件时下载到 `data/media/<threadId>/<wxMessageId>.<ext>`（`wx messages media`），在上下文里以附件形式给模型（见 8.3）。

### 7.5 过滤与路由（顺序）

1. `senderId == 自己` → 忽略（防自回环）。
2. 去重：`processed.wx_message_id` 已存在 → 忽略。
3. 私聊：仅 `OWNER_WXID`；其他人私聊忽略（不回复）。
4. 群聊：仅 `ALLOWED_GROUPS` 内且 `mentionsSelf`（或文本以 `@canon` 开头）。
5. 命令（`/new` `/compact` `/status`）→ 直接处理，不进 LLM（白名单群里任何成员都可用，见 8.7）。
6. 其余 → 进该 thread 队列。
- 其它类型（视频/语音/红包等）首版忽略或回「暂不支持」。

## 8. 会话与上下文

### 8.1 会话模型

- Session key：`direct:<wxid>` / `group:<roomId>`；一个 thread 同时只有一个 active session；`/new` 关旧开新。
- 不自动过期。
- 每 thread 一个串行队列；同一 thread 1.5 秒内的连续消息合并成一批（一次 LLM turn）。

### 8.2 上下文组装（每次调用模型前）

```
[system]  基础人设 + 渠道规则 + 工具说明 +（私聊）长期记忆 + checkpoint 摘要
[user/assistant]  最近 N 轮原文（默认 12 轮）
[system/user]  （群聊）最近 20 条群消息背景（带发送者昵称/时间/是否@，不落历史）
[user]    当前消息（可带图片）
```

### 8.3 附件与 outbox

- 图片：若模型支持视觉（`LLM_VISION`），以 OpenAI content parts（`image_url` data URL）送入；只保留最近 2 张图片，更早的只留文字占位。
- 文件：文本类文件给前若干行预览（≤2000 字符）+ 路径，模型可用 `read_file` 继续读；其它类型给元信息。
- 入站文件保存到 `data/media/<threadId>/`。
- 下载/生成的文件放 `data/outbox/<threadId>/`：`download_file`（网上下载）、`save_text_file`（生成文本文件）；私聊的 `write_file` / `run_command` 写文件时推荐也写到这里。
- 发送限制（1A）：群聊里 `send_image` / `send_file` 的 path 只能是本群 outbox 或本群收到的附件（realpath 校验，防 `../` 和符号链接逃逸）；私聊不限。

### 8.4 滚动摘要（compaction）

- 触发：估算 token > `CONTEXT_TOKEN_BUDGET`（默认 32000）的 75%；或 `/compact`。
- 做法：把「旧摘要 + 最旧的一批消息（保留最近 RECENT_TURNS 轮不动）」交给模型，产出新 checkpoint；`summary_upto_seq` 前移。循环到回到阈值以下。
- checkpoint 分节（参考 OpenClaw）：目标 / 未完成的请求 / 进行中 / 下一步 / 已完成 / 决策 / 约束与偏好 / 精确标识符（路径、命令、URL、数字、报错原文）/ 待验证。
- `/compact [指导]` 可带一段指导（如「重点关注…」）。
- 失败：摘要失败不丢历史，本轮继续；回复里提示压缩失败（可选）。
- token 估算：粗略字符启发式（CJK 1 字≈1 token，其它 4 字符≈1 token）；仅用于触发判断。

### 8.5 工具输出裁剪

- 单条工具结果 ≤ 4000 字符（`TOOL_RESULT_MAX_CHARS`），超出截断并注明「已截断，可再次调用分页读取」。
- 更早的 tool 消息在组装上下文时可替换为一行摘要（工具名 + 结果首行）。

### 8.6 长期记忆

- 每个私聊用户一条 `memories` 记录（markdown 文本）。
- 注入私聊 system prompt；模型通过 `memory_read` / `memory_update` 工具维护。
- 群聊不注入、不可读写。
- 可选：压缩前做一次「memory flush」静默 turn（首版可不做，列为可选）。

### 8.7 命令

| 命令 | 行为 |
|---|---|
| `/new` | 关闭当前 session，新建一个；回复「已开启新会话」。 |
| `/compact [指导]` | 立即压缩；回复压缩前后 token 估算。 |
| `/status` | 回复：session id、创建时间、消息数、估算 token、摘要长度、模型名、渠道、可用工具。 |

谁能用（3B）：白名单群里任何成员 @ 后都能用这三个命令（群 session 全群共享，`/new` 会重置大家的上下文）；私聊仅主人。`/status` 只显示 session 概况、估算 token、模型名和工具集，不显示密钥、文件内容或绝对路径。

## 9. 工具

| 工具 | 渠道 | 说明 | 确认 |
|---|---|---|---|
| `web_search(query, count?)` | 群 + 私聊 | 联网搜索，返回 title/url/snippet | 否 |
| `download_file(url, name?)` | 群 + 私聊 | 下载 http(s) 图片/文件到本会话 outbox，返回路径/mime/大小；仅 http/https，禁止内网地址，≤25MB | 否 |
| `save_text_file(name, content)` | 群 + 私聊 | 把文本写成文件放进本会话 outbox（不覆盖，重名加序号） | 否 |
| `read_file(path, offset?, limit?)` | 私聊 | 读文本文件（按行/字符分页） | 敏感路径时 |
| `write_file(path, content)` | 私聊 | 写/覆盖文件 | 覆盖已存在文件时 |
| `list_dir(path)` | 私聊 | 列目录 | 否 |
| `run_command(command, cwd?, timeout_seconds?)` | 私聊 | 在 WSL bash 里执行 | 默认一律确认（只读白名单放行） |
| `send_image(path, caption?)` | 群 + 私聊 | 发图片；群聊 path 只能在本群 outbox 或本群收到的附件里（realpath 校验），私聊不限 | 否 |
| `send_file(path, caption?)` | 群 + 私聊 | 发文件；路径限制同 `send_image` | 否 |
| `memory_read()` / `memory_update(content)` | 私聊 | 读/写长期记忆 | 否 |

- 工具参数用绝对路径（Anthropic 的 ACI 建议）；描述写清边界与示例。
- 群聊工具集硬编码为 `web_search` + `download_file` + `save_text_file` + `send_image` + `send_file`，不存在读/写任意文件、命令、记忆工具。
- 「下载网图 / 生成文件 → 处理 → 发给用户」：群聊走 `download_file` / `save_text_file` 落本群 outbox 再 `send_image` / `send_file`；私聊还可以用 `write_file` / `run_command` 生成文件。
- 搜索：接入 [dsh-union-search](https://github.com/drscrewdriver/dsh-union-search)（MIT）的联合引擎，按 `SEARCH_ENGINES` 顺序回退（默认 anysearch → so360 → exa → firecrawl → keenable → bing → ddg）；失败按 auth/quota/bot-wall/transient/invalid-response 分类（冷却或重试一次）、成功结果缓存 5 分钟、输出包 `<untrusted-web-content>` 边界。实现见 `src/search.ts`。

## 10. 危险操作确认（用户选 2A：中间档）

定位：这是防误操作、防被网页或他人内容诱导的**护栏**，不是沙箱（不隔离系统权限）。

- `run_command`：**默认一律确认**，只有「只读白名单」命令免确认。
  - 只读白名单：单一简单命令（不含 `;` `|` `&` `>` `<` `$(` 反引号、换行等 shell 元字符），且程序在：`ls pwd echo date whoami id uname df du wc head tail grep file stat which cat`。带路径参数的只读命令若指向敏感路径仍要确认。
  - 其余一律先确认（`rm`、`sudo`、`chmod/chown`、`dd`、`mkfs`、`shutdown/reboot`、`kill/pkill`、`apt/yum/dnf`、`python -c`、`node -e`、管道、重定向、脚本执行、`git reset --hard`、`git push --force`、`npm publish`、`systemctl stop/disable` 等自然包含在内）。
- `write_file`：覆盖已存在文件、或写到系统目录（`/etc` `/usr` `/boot` `/dev` `/bin` `/sbin` `/lib*` 等）→ 确认。
- `read_file`：`~/.ssh`、`.env`、`*credentials*`、`*token*`、`*.pem`、`*.key`、`/etc/shadow` 等敏感路径 → 确认。
- `download_file` / `save_text_file` / `send_image` / `send_file`：按第 9 节的路径与协议限制执行，不单独确认。
- 流程：agent loop 暂停 → 在会话里发确认消息（工具名 + 参数原文 + 原因）→ 等回复「确认」/「取消」→ 确认才执行；超时（默认 180s）视为取消；取消结果回给模型（「用户取消」）。
- 确认状态在内存里（重启即失效）。
- `run_command` 只出现在私聊（群聊没有该工具），确认都发生在私聊。

## 11. 数据存储（SQLite）

```sql
CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  summary TEXT NOT NULL DEFAULT '',
  summary_upto_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL,            -- user | assistant | tool
  wx_message_id TEXT,
  sender_id TEXT,
  content TEXT NOT NULL,         -- JSON
  created_at TEXT NOT NULL
);
CREATE TABLE processed (
  wx_message_id TEXT PRIMARY KEY,
  thread_id TEXT,
  processed_at TEXT NOT NULL
);
CREATE TABLE memories (
  owner_id TEXT PRIMARY KEY,
  content TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
```

- 索引：`messages(session_id, seq)`、`sessions(thread_id, closed_at)`。
- 归档：`/new` 只改 `closed_at`，旧消息保留可查。
- `data/` 不进 git。

## 12. 配置（.env）

```
# wx
WX_API_BASE=http://127.0.0.1:6174
WX_ACCOUNT=bot
WX_TOKEN_FILE=~/.config/agent-wechat/bot-agent.token

# 访问控制
OWNER_WXID=<OWNER_WXID>
ALLOWED_GROUPS=<GROUP_ID>@chatroom

# 模型（用户自配）
LLM_BASE_URL=
LLM_API_KEY=
LLM_MODEL=
LLM_VISION=auto            # auto | true | false

# 搜索（联合引擎；默认免 key）
SEARCH_ENGINES=anysearch,so360,exa,firecrawl,keenable,bing,ddg
SEARCH_API_KEY=

# 媒体与 outbox
MEDIA_DIR=data/media
OUTBOX_DIR=data/outbox
DOWNLOAD_MAX_BYTES=26214383

# 上下文
CONTEXT_TOKEN_BUDGET=32000
RECENT_TURNS=12
GROUP_BACKGROUND_COUNT=20
TOOL_RESULT_MAX_CHARS=4000
MAX_TOOL_ROUNDS=8

# 确认
CONFIRM_TIMEOUT_SECONDS=180

# 命令
COMMAND_TIMEOUT_SECONDS=30
```

- `.env` 权限 600；`.env.example` 进 git，`.env`、`data/` 在 `.gitignore`。

## 13. 进程与自启动

- `wx daemon install --yes`：安装并启用 wx daemon 的 systemd user service（官方支持）。
- 自写 `~/.config/systemd/user/wechat-agent.service`：
  - `WorkingDirectory=~/wechat-agent`
  - `ExecStart=<node 绝对路径> src/main.ts`
  - `EnvironmentFile=~/wechat-agent/.env`
  - `Restart=always`，`RestartSec=3`
  - `[Install] WantedBy=default.target`
- `loginctl enable-linger "$USER"`（用户级 systemd 无登录也运行）。
- Windows 登录自启：任务计划（登录时）执行 `wsl.exe -d Ubuntu -e /bin/true`，启动 WSL → systemd → 两个服务。若验证发现 VM 仍会空闲退出，任务改为保持一个常驻进程（`sleep infinity`）。
- 日志：`data/logs/agent.log`（JSON lines，滚动）；journald 也有 stdout。

## 14. 错误处理与可靠性

- 事件子进程退出：退避重启，从 cursor 文件续传；不重复处理（processed 表）。
- 发送：幂等键重试 ≤2；失败记日志并尝试发一条简短错误提示。
- LLM：超时（默认 120s）、429/5xx 重试 1 次；401/403 → 提示用户检查 .env。
- 工具：异常转成工具结果字符串（不崩 loop）；命令超时按配置杀掉。
- 队列：每 thread 串行；全局并发 ≤2。
- 启动恢复：中断的 turn 不续跑（简单），但消息已 processed 的话不再重复回复。

## 15. 安全与隐私

- 群/私聊上下文与工具集完全隔离。
- 白名单：`OWNER_WXID`、`ALLOWED_GROUPS`。
- 群聊发送只允许本群 outbox / 本群附件（realpath 校验）；群聊没有命令、任意读写、记忆工具。
- `download_file` 只允许 http/https，禁止 localhost 与内网地址（127.x、10.x、172.16-31.x、192.168.x、::1、169.254.x 等），防 SSRF。
- 密钥只在 `.env`（600），不进日志/回复/git。
- 确认门（见 10）：防误操作/防被诱导的护栏，不是沙箱。

## 16. 验收标准

1. 群里 @canon 提问 → 回复（走搜索）；不 @ → 不回。
2. 主号私聊 → 能读文件、列目录、跑命令（非白名单命令弹确认，取消则不执行；`ls` 等只读白名单直接执行）。
3. 私聊发图片 → 模型能描述/回答（视觉模型）；群聊 @ + 图片同样可。
4. 私聊/群聊发文件 → 能读/处理；机器人发图片、文件 → 微信里能收到。
5. 群里让机器人下载一张网图 / 生成一个文本文件 → 落本群 outbox → `send_image`/`send_file` 发回群；群里让机器人发 `.env` 或别的路径 → 被拒绝（工具返回错误）。
6. `/new` `/compact` `/status` 生效；`/new` 后上下文清空但记忆保留；群成员（非主人）@ 也能用这三个命令（3B）。
7. 长对话触发滚动摘要；重启 bot 后上下文继续。
8. 重启 bot 不需重新扫码（登录态在 wx daemon）。
9. `systemctl --user status wechat-agent` active；`loginctl show-user "$USER" -p Linger` → yes；Windows 重新登录后自动恢复。

## 17. 留给实现的决定

- wx 事件 JSON 的确切字段名（按 `wx events watch --json` 实际输出）。
- 搜索 provider 的具体 HTTP 契约（AnySearch API 文档）。
- token 估算启发式的系数（先粗后调）。
- 媒体上传走 HTTP 还是 CLI（以实测为准）。
- 日志库/格式细节。
- 测试用假 LLM 服务的实现。

## 18. 实施阶段

1. 骨架：config、wx 事件订阅、router、发送（文本回显/echo LLM）。
2. 会话：SQLite、上下文组装、滚动摘要、命令。
3. 工具：搜索、文件、命令、确认、记忆。
4. 媒体：入站下载/视觉、出站 send_image/send_file。
5. 自启动：systemd units、linger、Windows 任务。
6. 测试与验收：node:test + 假 LLM + 真机冒烟（等用户填 .env）。

## 19. 变更记录

- 2026-12-25：按用户对 builder check 三个问题的答复更新 —— 1A 群聊只能发本群收到的附件或本群 outbox 里下载/生成的文件（私聊不限）；2A `run_command` 默认一律确认 + 只读白名单，覆盖已有文件/读敏感文件也要确认，定位为护栏不是沙箱；3B 白名单群成员都能用 `/new` `/compact` `/status`。并补充：网上下载的图片/文件、生成的文件处理后可发给用户 → 新增 `download_file`、`save_text_file` 工具与每会话 outbox（`data/outbox/<threadId>/`）。
- 2026-12-25：搜索接入 dsh-union-search 联合引擎（多引擎回退、失败分类冷却、缓存、不可信内容边界）；新增依赖 dsh-union-search、@deepseek-ai/dsh-tools、@deepseek-ai/schemastery；`.env` 用 `SEARCH_ENGINES` 取代 `SEARCH_PROVIDER` / `SEARCH_API_BASE`。
