# UP 求职助手 · 本地后端（zs-jianli 逆向复刻）

把 `zs-jianli/` 这个 BOSS 直聘自动投递插件的**云端服务换成本机 Node 服务 + 你自己的 DeepSeek Key**：
保留插件的主功能（职位评分、批量打招呼语、聊天回复、职位洞察、网申表单填值、自动投递、简历 PDF/图片、求职记录），
**删掉积分、会员、付费模板等所有收费逻辑**。

> 投递动作始终在浏览器里由插件自己完成。后端只提供「文本 + 简历 + 记录」，不直接调用 BOSS 的任何接口。

---

## 1. 能力对照

| 原插件 | 本地版 | 实现位置 |
| --- | --- | --- |
| 微信/UPCV 账号登录 | 无需登录，扩展直接可用 | `server.js` 开放鉴权 |
| 积分余额与扣费 | 无限额度，永不 402 | `GET /api/credits` |
| 会员 / 付费模板 | 终身会员 + 模板全解锁 | `GET /api/subscription/*` |
| 简历云端存储 | 本机 `data/workspace.json` | 工作台 `/` + `/builder/:id` |
| AI 职位批量评分 | DeepSeek 打分（≤40 岗/批，内部再分片） | `POST /api/extension/ai/boss-job-batch-score` |
| 批量打招呼语 | DeepSeek 逐岗生成 + 联系方式清洗 | `POST /api/extension/ai/boss-job-greeting-batch` |
| 聊天回复草稿 | DeepSeek 结合聊天记录生成 | `POST /api/extension/ai/boss-conversation-reply` |
| 职位洞察（匹配诊断） | DeepSeek JSON + SSE 流式 | `POST /api/extension/ai/boss-job-detail-insight[/stream]` |
| 网申一键填表 | DeepSeek 填值 + 选项/格式校验 | `POST /api/extension/ai/ats-form-fill` |
| 文本助手对话 | DeepSeek 流式（保留多轮历史与会话） | `POST /api/agent-chat/chat` |
| 简历 PDF / 图片（发给 HR） | 本机 Chrome 无头导出 A4 PDF 与 PNG | `GET /api/resume/print/:id[/image]` |
| 求职记录回写 | 本地记录 + 事件幂等 | `POST /api/extension/application-records` |
| 远端站点识别库 | 返回空文档，沿用插件内置识别库 | `GET /extension/site-registry.json` |
| 聊天里「帮我操作页面」的工具调用 | 未复刻（只保留文本问答） | — |

自动投递的主链路（采集 → 筛选 → 详情 → 评分 → 待投列表 → 打招呼 → 确认投递 → 回写记录）**完全保留**，
因为这套流程原本就跑在插件的 BOSS 内容脚本里，后端只参与「评分、打招呼语、记录」三处。

---

## 2. 快速开始

前置：Node.js **22.9+**、Chrome/Edge（导出简历 PDF/图片用），已在 `.env` 配好 DeepSeek Key。

```powershell
cd backen
npm.cmd run start:bg     # 后台启动：没有窗口，最小化/关终端都不影响服务
npm.cmd run logs         # 另开一个窗口跟随日志（Ctrl+C 只退出跟随，不影响后端）
```

> 为什么不用 `npm.cmd start` 直接顶着窗口跑？Windows 控制台在**窗口被最小化、或鼠标点进窗口（快速编辑选中）**时会暂停读取输出，
> Node 写日志随即阻塞，整个后端跟着卡住——表现就是"最小化一下插件就不响应了"。`start:bg` 用无窗口方式启动，
> 日志写进 `data/backend.log`，`npm.cmd run logs` 再把文件还原成终端样式跟着刷，窗口随便关。

其它命令：`npm.cmd run status`（是否在跑 / 模型）、`npm.cmd run stop`（停止）、`npm.cmd run tail`（只看最近 60 行，不跟随）。
想回到前台调试：`npm.cmd start`，日志格式完全一样，见 [§5 日志](#5-日志)。

启动后打开：

| 地址 | 用途 |
| --- | --- |
| <http://127.0.0.1:8787/> | 简历工作台（建/改简历、粘贴文本 AI 结构化） |
| <http://127.0.0.1:8787/job-progress> | 求职记录（自动投递写回的结果） |
| <http://127.0.0.1:8787/dashboard/settings> | 模型状态 / 连通性测试 |
| <http://127.0.0.1:8787/healthz> | 健康检查 |

**第 1 步：建一份简历。** 点「粘贴文本 · 新建简历」，把旧简历文字粘进去 →「AI 生成结构」→ 检查后保存。
扩展的评分、打招呼语、表单填值都以这份简历为依据。

**第 2 步：生成指向本地后端的扩展副本。**

```powershell
cd backen
npm.cmd run prepare:extension          # 默认端口 8787，输出 backen/frontend-local
```

**第 3 步：加载扩展。** Chrome 打开 `chrome://extensions` → 打开右上角「开发者模式」→「加载已解压的扩展程序」→
选择 `backen/frontend-local`。工具栏出现「UP 求职助手（本地 AI）」。

**第 4 步：开始用。** 打开 BOSS 直聘并登录 → 点扩展图标 → 弹窗里能看到的账号状态应为「本地用户」、简历下拉里能选到第 1 步的简历。

**第 5 步：自动投递。** 扩展弹窗 →「自动筛选」→ 设城市/关键词/目标数量/评分阈值（默认 80）→ 开始。
跑完后进入「待投列表」→「生成打招呼语」→ 逐条检查 → 勾选 → 确认投递。

> 端口不是 8787 时：`npm.cmd run prepare:extension -- 8899`，并 `$env:PORT='8899'; npm.cmd start`。
> 换了端口或改了后端地址，必须重新生成副本并重新加载扩展。

---

## 3. 模型配置

`backen/.env`（不要提交、不要外发）：

```dotenv
LLM_PROVIDER=deepseek            # 改成 rules 则完全不调模型，只用本地关键词规则
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-chat
LLM_API_KEY=sk-...
# 可选
LLM_TIMEOUT_MS=60000
LLM_MAX_CONCURRENCY=4
LLM_TEMPERATURE=0.7
```

- 任何 OpenAI **Chat Completions** 兼容服务都能用：`LLM_BASE_URL` 填根地址（不要带 `/chat/completions`），
  本机服务可用 `http://127.0.0.1:1234/v1`。
- 密钥只在后端使用，网页和扩展都拿不到。
- 打分/填表用低温度 + JSON 模式；打招呼语/回复用较高温度；失败自动重试 2 次，再失败回退本地模板（会在响应 `warnings` 里标注）。
- 想改文案风格、话术、评分维度：只改 `lib/prompts.js`，不用碰业务代码。

---

## 4. 自动投递是怎么跑通的

```
BOSS 职位列表页
  └─ 内容脚本 boss-capture.js（MAIN world）读页面接口数据
       └─ background.js：采集 → 过滤（城市/关键词/薪资…）→ 抓详情
            └─ POST /api/extension/ai/boss-job-batch-score   ← 本后端 + DeepSeek 打分
                 └─ 超过阈值(默认80)的岗位进入「待投列表」(cart)
                      └─ POST /api/extension/ai/boss-job-greeting-batch  ← 本后端 + DeepSeek 写打招呼语
                           └─ 人工确认 → boss.greet / boss.sendMessage（浏览器内 WebSocket/接口）
                                └─ 可选：GET /api/resume/print/:id/image ← 本后端导出简历 PNG 一起发过去
                                     └─ POST /api/extension/application-records ← 本后端记录投递结果
```

要点：

- **投递一定发生在浏览器里**，用的是你当前登录的 BOSS 会话。后端不持有 BOSS 凭据，也没有绕过风控。
- 后端的 `/resume/print/:id` 返回一个**真实 PDF**（Chrome 无头打印），`/image` 返回 **PNG**，
  对应插件里「发送简历附件 / 发送图片简历」两个动作。
- 阈值、目标数量、每天投递上限都由插件侧控制；后端不做任何限制。
- 建议先小批量（目标 5–10 个、阈值 80）跑一轮，确认打招呼语和投递流程符合预期再放大。

---

## 5. 日志

日志一行一件事，前台（`npm.cmd start`）直接打在终端，后台（`npm.cmd run start:bg`）写进 `data/backend.log` 并由 `npm.cmd run logs` 还原成一样的格式：

```text
14:36:17.094 INFO  POST /api/resume 201 ms=9 from=local rid=c50eac46 hint=resume bytes=1201
14:36:18.292 INFO  llm.ok purpose=score model=deepseek-chat ms=1188 in=659 out=61 chars=146 attempt=1
14:36:18.293 INFO  ai.score rid=677ecbf3 jobs=2 llm=2 fallback=0 mode=llm ms=1190
14:36:18.294 INFO  POST /api/extension/ai/boss-job-batch-score 200 ms=1192 from=local rid=677ecbf3 hint=ai:score bytes=425
14:57:35.337 INFO  POST /api/extension/application-records 201 ms=12 from=ext:jdiaggcj rid=212580ef hint=records bytes=490
14:36:23.300 INFO  resume.export kind=pdf resume=a2e70a6a ms=971 kb=64
```

| 行 | 含义 |
| --- | --- |
| `POST /api/... 200` | 请求结束：状态码、耗时 `ms`、来源 `from`、关联号 `rid`、体积 `bytes` |
| `from=local` / `from=ext:xxxxxxxx` | 本机网页/脚本 vs 扩展发来的请求（扩展 ID 前 8 位） |
| `llm.ok` | 一次模型调用：`purpose`（score/greeting/reply/insight/ats/chat）、耗时、输入/输出 token、返回字符数 |
| `llm.retry` / `llm.fail` | 模型重试（错误码 + 等待时间）/ 最终失败原因 |
| `ai.score` `ai.greeting` `ai.reply` `ai.insight` `ai.ats` `ai.chat` | 业务摘要：处理几条、几条走模型、几条降级、总耗时 |
| `resume.export` | 简历 PDF/PNG 导出耗时与体积 |
| `http.error` / `http.500` | 4xx/5xx 的错误码与消息（5xx 带栈的前几行） |

- `LOG_LEVEL=debug`：额外打印 `llm.http`（每次模型请求）、`resume.export.cached`、404 明细。
- `LOG_FILE=./data/backend.log`：同时写 JSONL（一行一个 JSON），方便事后 `Select-String` / `grep` 检索；超过 5 MB 时下次启动自动轮转为 `backend.log.1`。
- 想临时关掉模型只看本地规则：`.env` 改 `LLM_PROVIDER=rules` 再重启，日志里 `mode=local_rules`。

后台模式（推荐日常使用）：

```powershell
npm.cmd run start:bg   # 无窗口启动，脱离当前终端
npm.cmd run status     # PID / 地址 / 模型
npm.cmd run logs       # 跟随日志；Ctrl+C 只退出跟随，后端继续跑
npm.cmd run tail       # 只看最近 60 行
npm.cmd run stop       # 停止
```

后台进程用 `CreateNoWindow` 拉起（`MainWindowHandle = 0`），父终端退出也不会被带走；日志只走文件，所以
**窗口最小化、被点住、关掉都不会影响后端**。这也是 Windows 控制台"最小化后服务像挂掉"的根治办法。

## 6. 接口清单

除 `/healthz`、静态导出、工作台页面外，全部在 `/api` 下；本地单用户，**不做登录校验**。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | 服务与模型状态 |
| GET | `/api/user/me` | 虚拟本地用户 |
| GET | `/api/credits` | `{balance: 99999999, unlimited: true}` |
| GET | `/api/subscription/status` | 终身会员（`isActive: true, planType: 'lifetime'`） |
| GET | `/api/subscription/check-template/:id` | 模板全部免费 |
| GET/POST | `/api/resume` | 简历列表 / 新建 |
| GET/PUT/PATCH/DELETE | `/api/resume/:id` | 简历读写删 |
| GET | `/api/resume/print/:id` | `{url}` → A4 PDF |
| GET | `/api/resume/print/:id/image` | `{url}` → PNG |
| GET | `/files/:name` | 导出文件下载（`data/exports`） |
| POST | `/api/agent-chat/chat` | 文本助手，SSE（`text-start/delta/end` + `X-Session-Id`） |
| POST | `/api/agent-chat/sessions/by-title/list` | `{title:"UP_AGENT"}` 会话列表 |
| GET | `/api/agent-chat/sessions/:id/messages` | 历史消息 |
| GET | `/api/agent-chat/sessions/:id/suggestions` | 推荐问题 |
| POST | `/api/extension/ai/boss-job-batch-score` | 职位批量评分（≤40） |
| POST | `/api/extension/ai/boss-job-greeting-batch` | 批量打招呼语（≤20） |
| POST | `/api/extension/ai/boss-conversation-reply` | 聊天回复草稿 |
| POST | `/api/extension/ai/boss-job-detail-insight` | 职位洞察 |
| POST | `/api/extension/ai/boss-job-detail-insight/stream` | 同上，SSE |
| POST | `/api/extension/ai/ats-form-fill` | 网申表单填值 |
| GET/POST | `/api/extension/application-records` | 求职记录列表 / 建卡（按 platform+externalRef 去重） |
| GET/PUT/PATCH/DELETE | `/api/extension/application-records/:id` | 记录读写删 |
| GET/POST | `/api/extension/application-records/:id/events` | 事件（按 idempotencyKey 幂等） |
| GET | `/extension/site-registry.json` | 空识别库（沿用内置） |
| POST | `/api/client-diagnostics/events` | 诊断上报（接收即丢弃） |
| POST | `/api/web/structure` | 工作台用：简历文本 → 结构化 JSON |

字段级契约（请求/响应样例、扩展侧校验规则）见 [docs/reverse-engineering.md](docs/reverse-engineering.md)。

---

## 7. 数据与安全

- 简历、记录、会话：`backen/data/workspace.json`（明文，自行备份）。
- 导出的 PDF/PNG：`backen/data/exports/`（按简历版本缓存）。
- 服务只监听 `127.0.0.1`，CORS 只放行 `chrome-extension://<id>` 与本机页面；其它网页来源返回 403。
- **因为取消了登录，本机上任何程序都能访问这些接口**。如果你在意，可以把 `server.js` 里 `applyCors` 的
  `originAllowed` 收紧成只允许你自己的扩展 ID。
- `.env` 不是保险库，别把带 Key 的文件发给别人。

---

## 8. 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 扩展里还是显示登录/积分/会员页 | 加载的是原版 `zs-jianli`，不是 `backen/frontend-local` |
| 扩展请求 `upcv.tech` | 同上，或改了端口没重新生成副本 |
| `npm start` 报端口占用 | `Get-NetTCPConnection -LocalPort 8787`，或换端口重新生成副本 |
| 简历 PDF/图片 503 | 没找到 Chrome：在 `.env` 设 `CHROME_PATH` |
| 模型 401/402/429 | Key 错、余额不足、限流；`/dashboard/settings` 可测连通 |
| 评分全是 `missing` | 模型没返回可解析 JSON，看后端终端日志；可临时 `LLM_PROVIDER=rules` 验证链路 |
| 打招呼语太模板化 | 改 `lib/prompts.js` 的 greeting 提示词；或在简历里补具体成果 |
| 投递失败/未确认 | BOSS 页面结构或风控变化，插件侧问题；把阈值和目标数调小重试 |

---

## 9. 测试

```powershell
cd backen
npm.cmd test                        # 50 项：合约、CORS、记录幂等、LLM 解析/重试/并发、日志、扩展改包
npm.cmd run smoke                   # 真实打到本机 + DeepSeek 的 42 项端到端检查
npm.cmd run smoke -- --no-llm       # 只验本地规则路径
```

`npm run smoke` 会调用真实模型（有少量费用），并往数据文件里写一条测试简历与一条投递记录。

---

## 10. 目录结构

```
backen/
  server.js                HTTP 路由、CORS、积分/会员、简历 CRUD、导出文件
  lib/core.js              错误、JSON/SSE、工作区存储
  lib/log.js               终端日志（级别 / 可选 JSONL 文件）
  lib/llm.js               DeepSeek 客户端（JSON / 流式 / 重试 / 并发闸门）
  lib/prompts.js           全部提示词
  lib/ai.js                6 个 AI 接口 + 文本助手 + 会话
  lib/records.js           求职记录与事件
  lib/resume.js            简历规范化、给模型的摘要、A4 打印 HTML
  lib/chrome.js            Chrome 无头导出 PDF / PNG
  lib/web.js               工作台页面与简历编辑器
  scripts/prepare-extension.cjs   生成指向本机的扩展副本
  scripts/service.ps1             后台启动 / 停止 / 状态 / 跟随日志
  scripts/smoke-live.mjs   端到端冒烟
  test/                    单元 + 集成测试
  docs/reverse-engineering.md     逆向记录（契约与门槛）
```
