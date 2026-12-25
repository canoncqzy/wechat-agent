# wechat-agent

微信 AI Agent：群聊里 @机器人 用「搜索 + 联网下载/保存 + 发图/发文件」，主号私聊额外可用文件读写、目录列表、命令执行、长期记忆。
接入层用 [agent-wechat](https://github.com/thisnick/agent-wechat)（`wx` CLI + 本地 daemon），模型走 OpenAI 兼容的 `chat/completions`，搜索走 [dsh-union-search](https://github.com/drscrewdriver/dsh-union-search) 的多引擎联合（AnySearch / 360 / Exa / Firecrawl / Keenable / Bing / DDG，按序回退）。

设计文档：[docs/design.md](docs/design.md)；实现计划：[docs/implementation-plan.md](docs/implementation-plan.md)。

## 运行环境

- WSL2 Ubuntu，Node 26（直接跑 `.ts`，类型擦除）；运行时依赖只有搜索用的 3 个 npm 包（`dsh-union-search` + `@deepseek-ai/dsh-tools` + `@deepseek-ai/schemastery`，见 `package.json`，`npm install` 即可），其余用 Node 内置（`node:sqlite`、`fetch`、`spawn`）。
- 接入层 [agent-wechat](https://github.com/thisnick/agent-wechat)：`wx` 4.15.0 在 `~/.local/bin/wx`；扫码登录后 `wx` daemon 作为 systemd user service `agent-wechat-native.service` 运行在 `127.0.0.1:6174`（安装与登录见 agent-wechat 文档：`wx auth login`）。

## 首次配置

```bash
cd ~/wechat-agent
npm install --no-audit --no-fund
cp .env.example .env && chmod 600 .env
# 编辑 .env：OWNER_WXID、LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 必填（搜索默认免 key 可用）
```

`.env` 关键项：

| 变量 | 说明 |
|---|---|
| `LLM_BASE_URL` | OpenAI 兼容的 base（会自动补 `/chat/completions`；带不带 `/v1` 按服务商实际地址写） |
| `LLM_API_KEY` / `LLM_MODEL` | 模型凭据与模型名 |
| `LLM_VISION` | `auto` / `true` / `false`：是否把图片作为 image_url 发给模型 |
| `SEARCH_ENGINES` | 逗号分隔的引擎顺序，默认 `anysearch,so360,exa,firecrawl,keenable,bing,ddg`；留空则 `web_search` 不可用 |
| `SEARCH_API_KEY` | 可选：AnySearch 的 key（不填走匿名额度）；其它引擎不需要 key |
| `OWNER_WXID` / `OWN_WXID` / `ALLOWED_GROUPS` / `BOT_NAME` | 访问控制：`OWNER_WXID` 必填；`ALLOWED_GROUPS` 为允许 @ 的群 ID（留空不启用群聊）；`BOT_NAME` 为群内昵称 |
| `WX_TOKEN_FILE` | 默认 `~/.config/agent-wechat/bot-agent.token`（scopes: read/send/media） |

## 启动 / 自启动

```bash
systemctl --user enable --now agent-wechat-native.service   # wx daemon（登录态在它里面）
systemctl --user enable --now wechat-agent.service          # 本 agent
systemctl --user status wechat-agent.service --no-pager
journalctl --user -u wechat-agent.service -n 50 --no-pager
```

- unit 源文件在 `deploy/`（用 `%h` 表示家目录，假设仓库在 `~/wechat-agent`）；复制到 `~/.config/systemd/user/` 后 `systemctl --user daemon-reload`。
- `loginctl enable-linger "$USER"`（用户级 systemd 无登录也运行）。
- Windows 登录自启：计划任务/启动项运行 `wsl.exe -d Ubuntu -e sleep infinity`（保持 WSL 常驻，systemd 会拉起两个服务）。
- 日志：`data/logs/agent.log`（JSON lines）；数据：`data/agent.db`（SQLite）；媒体：`data/media/<threadId>/`；出站文件：`data/outbox/<threadId>/`。

## 命令（白名单群成员与主号私聊都可用）

- `/new` 开新会话（上下文清空，长期记忆保留）
- `/compact [指导语]` 手动压缩上下文
- `/status` 查看会话/上下文估算/模型/工具

## 目录

```
src/config.ts    .env → Config
src/main.ts      入口：加载 .env、起队列、订阅 wx 事件
src/app.ts       事件 → 路由 → 去重 → 命令/确认/入队；批量处理；媒体落盘
src/loop.ts      agent 循环（LLM ↔ 工具）、发送分块与幂等、群背景
src/context.ts   上下文组装、滚动摘要（maybeCompact）
src/llm.ts       OpenAI 兼容客户端
src/confirm.ts   危险操作确认门（确认/取消/超时）
src/queue.ts     每 thread 串行 + 批量窗口 + 全局并发 2
src/router.ts    归一化与路由（白名单、@、命令、类型）
src/store.ts     SQLite（sessions/messages/processed/memories）
src/wx.ts        wx CLI 封装（get/list/media/download/send/contactName/watch）
src/search.ts    联合搜索：多引擎回退、失败分类/冷却、结果缓存、<untrusted-web-content> 边界
src/tools/       11 个工具：search、outbox(download_file/save_text_file)、files、shell、media、memory
tests/           node:test 单测（47 个）
scripts/check.ts 上线前自检（.env / wx / 登录态 / 模型 / 搜索）
deploy/          systemd user unit
```

## 工具与权限

- 群聊（白名单群且被 @）：`web_search`、`download_file`、`save_text_file`、`send_image`、`send_file`
- 主号私聊：以上 + `read_file`、`write_file`、`list_dir`、`run_command`、`memory_read`、`memory_update`
- 群聊发送只允许本群 `outbox` 里的文件或本群收到的附件（realpath 校验）；私聊不限。
- 确认门（2A，护栏不是沙箱）：`run_command` 默认确认；只读白名单（ls/pwd/echo/date/whoami/id/uname/df/du/wc/head/tail/grep/file/stat/which/cat）且单一简单命令免确认（含通配符/花括号/管道、带路径的程序名、递归选项（-r/-R/--recursive、du -a）、敏感路径参数的一律需要确认）；`write_file` 覆盖/系统目录/敏感路径确认；`read_file` 敏感路径确认；180 秒超时视为取消；确认只接受发起人的回复（群里其他人回「确认」无效）。
- `download_file` 只允许 http/https，禁内网/回环地址（含 IPv4 映射/NAT64 等 IPv6 写法；重定向逐跳校验），≤25MB。

## 搜索（dsh-union-search）

- 引擎顺序由 `SEARCH_ENGINES` 决定，默认 `anysearch → so360 → exa → firecrawl → keenable → bing → ddg`；某个引擎失败/无结果就换下一个，全部失败才返回「搜索失败：没有引擎可用（…各引擎原因…）」。
- 失败分类（按错误文案）：`auth` / `quota` → 该引擎冷却 30 分钟；`bot-wall` → 冷却 60 秒；`transient`（超时/网络/5xx）→ 同一引擎重试一次；`invalid-response` → 只回退不冷却。
- 成功结果缓存 5 分钟（最多 50 条），相同 query 不再打引擎。
- 返回文本包在 `<untrusted-web-content>…</untrusted-web-content>` 里，正文自带的同名标签会被剥掉；系统提示词也声明网页内容是数据不是指令。
- 本机实测（2026-12-25）：免 key 时 so360 / exa / firecrawl / keenable 可用；anysearch 最初可用、随后匿名额度返回 HTTP 402（配额，自动回退到 so360 成功）；bing 当时返回降级页、ddg 被反爬限流（都自动回退）。
- 搜索失败不会让整轮对话失败：工具返回「搜索失败：…」由模型转述给用户。
- 单独冒烟：`node scripts/search-smoke.ts "查询词" 3`（打印耗时、引擎与结果前 1500 字）。

## 上线前自检

填完 `.env` 后先跑一遍（检查 .env 必填项、wx daemon、微信账号登录态、模型接口、搜索接口；全部通过退出码 0）：

```bash
cd ~/wechat-agent
node scripts/check.ts
```

然后 `systemctl --user enable --now wechat-agent.service`，在微信里发一条消息试。

## 测试

```bash
node --test tests/*.test.ts
```

## 排障

- `wx --json accounts list` 看 `authenticated` / `connection`。
- `curl -s http://127.0.0.1:6174/health` → `{"status":"ok"}`。
- `systemctl --user status agent-wechat-native.service` / `wechat-agent.service`。
- 重启 agent 不影响 wx 登录；重启 wx daemon 后账号应自动恢复在线（已实测）。
- 官方 `wx daemon install --yes` 生成的 unit 在本机因 `ProtectHome=read-only` 起不来，已在 `deploy/agent-wechat-native.service` 修正说明。
