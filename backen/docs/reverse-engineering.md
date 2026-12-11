# zs-jianli 插件逆向记录

目标：搞清楚插件「主功能」在服务端需要什么，然后用本机后端 1:1 复刻，并把积分/会员/付费删掉。
本文记录的是从压缩后的产物里读出来的真实契约，字段名与校验规则都照抄自插件代码。

---

## 1. 插件结构

`zs-jianli/manifest.json`：Manifest V3，后台是 ES module 的 service worker，弹出页 + 悬浮球 + 一堆 BOSS 内容脚本。

| 文件 | 作用 |
| --- | --- |
| `background.js`（470 KB） | service worker：BOSS/猎聘/智联 的平台适配、自动投递状态机、消息路由、站点识别库、诊断 |
| `popup.js`（211 KB） | 主 UI（工具页、职位洞察、网申填表、自动筛选面板） |
| `chunks/api-client.js` | **唯一**的云端 HTTP 客户端：base URL、cookie 鉴权、401 刷新、SSE 解析 |
| `chunks/boss-autopilot-cart.js`（45 KB） | 待投列表模型、批量打招呼、ATS 表单细节 |
| `boss-capture.js` | 运行在页面 MAIN world，读 BOSS 自己的 wapi 数据（列表/详情/聊天） |
| `boss-list-score-content.js` / `boss-current-job-content.js` / `boss-conversation-content.js` | BOSS 列表、详情、聊天的 DOM 探针 |
| `boss-autopilot-overlay.js` | BOSS 页面上的自动投递浮层 |
| `floating-host.js` | 所有页面的悬浮球（iframe 加载 `popup.html`） |
| `popup.html` / `styles/*` | UI 结构、样式（含积分/会员/定价弹窗） |

云端地址写死在 `chunks/api-client.js`：

```js
{ apiBaseUrl: "https://www.upcv.tech/api", webBaseUrl: "https://www.upcv.tech", daemonEnabled: "false" }
```

**所以只要改这一处 + 站点识别库地址，插件就会把所有请求打到本地后端。** 本地版的
`scripts/prepare-extension.cjs` 就只改这两处，其它文件原样复制（内容脚本、自动投递都保留）。

---

## 2. 鉴权与「登录态」判定

- 所有请求：`fetch(url, { credentials: "include" })`，靠 Cookie 维持会话。
- 收到 **401/403**：先 `POST /auth/refresh`，成功则重发一次；再失败就抛出 `AUTH_REQUIRED`。
- 登录页是 Web 端的 `/auth/wechat`（插件不自己登录）。
- 状态快照是三个接口并行：

```js
GET /api/user/me          // { id, name|nickname|username, avatarUrl }
GET /api/credits          // { balance } | { credits } | { total }
GET /api/subscription/status  // { subscription: { isActive, status, planType, planName, endDate|expiresAt } }
GET /api/resume           // [] | { items: [] } | { resumes: [] }
```

会员状态映射（`api-client.js` 里的 `it()`）：

```js
active ⇔ (active===true || isActive===true || status==='active')
         && planType ∉ {'free','credits'}
         && !(endDate < now)
```

`GET /api/resume` 的每一项只取 `id / title|name / updatedAt`，编辑链接是 `webBaseUrl + /builder/:id`。

**本地版对策**：不校验登录，`/credits` 返回 99999999，`/subscription/status` 返回 `isActive: true, planType: 'lifetime', endDate: 2099-12-31`。
这样插件里所有依赖「已登录 / 有积分 / 是会员」的分支都会走通。

---

## 3. 计费与会员的踩点位置（要删掉的东西）

| 位置 | 表现 | 处理 |
| --- | --- | --- |
| `popup.js` 额度按钮 | 显示「N 积分」，点了打开定价页 | 后端返回大额余额 |
| `popup.js` `INSUFFICIENT_CREDITS` / HTTP 402 | 提示「积分不足，无法生成网申填值」 | 永不返回 402 |
| 职位洞察「可能消耗积分」文案 | 只是提示 | 后端 `billing.charged=false` |
| 简历图片消息（发给 HR 的图片简历） | 需会员且模板非付费模板 | `subscription.isActive=true` + `check-template` 全放行 |
| 每个 AI 响应里的 `billing.action/charged` | 前端只做展示/埋点 | 全部回 `charged:false` |

插件**没有**在客户端强制拦截「打招呼/投递」的积分，真正的配额在原厂服务端。我们把服务端换成自己后，配额自然消失。

---

## 4. AI 接口契约

### 4.1 职位批量评分 `POST /api/extension/ai/boss-job-batch-score`

请求：

```json
{
  "resumeId": "简历 id",
  "options": { "includeReason": true },
  "jobs": [{
    "key": "BOSS 职位 key（加密 id）",
    "title": "", "company": "", "city": "", "salary": "",
    "description": "详情页正文，最多 6000 字符",
    "tags": ["最多 30 个"],
    "activeText": "", "bossTitle": "", "cardText": "",
    "companySize": "", "degree": "", "experience": "", "industry": ""
  }]
}
```

- 客户端一次最多 40 个，内部按「20 个 / 30000 字符」切批。
- 响应校验：必须有 `scores` 数组；每项 `key` 必须能在本批里找到；`status === 'missing'` 时分数作废。

响应：

```json
{
  "requestId": "...",
  "mode": "llm",
  "scores": [{ "key": "...", "mode": "screen", "status": "scored",
               "score": 0-100, "tag": "high|medium|caution", "reason": "" }],
  "warnings": [], "errors": []
}
```

- `tag === 'high'` 或 `score >= scoreThreshold`（面板默认 **80**）才会进「待投列表」。

### 4.2 批量打招呼语 `POST /api/extension/ai/boss-job-greeting-batch`

请求：`{ resumeId, jobs: [{ key, title, company, city, salary, description }] }`（一次 ≤10，插件会循环补）。

响应：

```json
{ "requestId": "...", "results": [{ "key": "...", "status": "ok|missing", "greeting": "要发送的正文" }],
  "warnings": [], "billing": { "action": "EXTENSION_AI_BOSS_JOB_GREETING_BATCH", "charged": false } }
```

- 客户端只把 `status !== 'missing'` 且正文非空的项标成 `ready`；`LLM_OUTPUT_DEGRADED` 会被当成降级告警。
- 正文会直接通过 BOSS 聊天发送，所以必须：单段、无换行、无手机号/邮箱/链接。

### 4.3 聊天回复 `POST /api/extension/ai/boss-conversation-reply`

请求：

```json
{
  "client": { "capabilities": ["boss_conversation_v1"], "name": "upcv-cli-extension" },
  "conversationFingerprint": "会话指纹",
  "history": [{ "from": "candidate|recruiter", "text": "" }],
  "job": { "key": "", "title": "", "company": "", "description": "", "tags": [] },
  "platform": "boss", "requestId": "uuid", "scene": "conversation-reply",
  "schemaVersion": "boss_conversation_reply_v1",
  "selectedResumeId": "简历 id",
  "trigger": "manual|auto|regenerate",
  "previousReplyText": "重新生成时带上一版"
}
```

响应校验（缺一不可）：

- `schemaVersion` 必须与请求一致（**回显**，不要写死）；
- `reply.text` 非空；
- `billing.action === 'EXTENSION_AI_BOSS_CONVERSATION_REPLY'`；
- `context.conversationFingerprint`、`context.selectedResumeId` 要与请求对上。

### 4.4 职位洞察 `POST /api/extension/ai/boss-job-detail-insight[/stream]`

请求（BOSS / ATS 两种平台共用）：

```json
{
  "schemaVersion": "side_panel_job_detail_v1",
  "platform": "boss|ats",
  "scene": "job-detail",
  "selectedResumeId": "简历 id",
  "source": "detail-url|split-detail|ats-page",
  "url": "https://www.zhipin.com/job_detail/xxx.html",
  "fingerprint": "ats|siteId|jobRef|hash",
  "job": {
    "title": "", "company": "", "city": "", "salary": "",
    "description": "≤3000 字符", "descriptionLength": 0, "descriptionLimit": 3000,
    "descriptionTruncated": false, "detailTextLength": 0, "markerCount": 0,
    "tags": [], "siteLabel": "", "activeCardText": "", "salarySource": "", "bossTitle": ""
  }
}
```

响应：

```json
{
  "schemaVersion": "side_panel_job_detail_v1", "mode": "llm", "insightId": "uuid", "generatedAt": "ISO",
  "jobSummary": { "title": "", "company": "", "city": "", "salary": "", "tags": [], "summary": "" },
  "diagnosis": {
    "matchScore": 0-100,
    "matchLevel": "excellent|strong|medium|weak",
    "headline": "",
    "strengths": [{ "label": "", "detail": "", "evidence": "" }],
    "gaps": [{ "label": "", "detail": "", "evidence": "" }],
    "resumeSuggestions": [{ "priority": 1, "targetSection": "summary|experience|projects|skills|education|other", "text": "" }]
  },
  "greeting": { "text": "" },
  "actions": { "greetingApply": { "available": true, "buttonLabel": "" },
               "optimizeResume": { "available": true, "buttonLabel": "", "openUrl": "/builder/:id" } },
  "billing": { "charged": false }, "warnings": [], "errors": []
}
```

- 前端把 `matchLevel` 限定在四个枚举，`targetSection` 限定六个枚举，`priority` 只能 1/2/3，否则缓存层直接丢弃。
- `/stream` 用 SSE：`{"type":"partial","sequence":1,"data":{jobSummary,diagnosis},"readySections":["diagnosis"]}`
  然后 `{"type":"done","sequence":2,"data":<完整响应>}`；客户端还认 `meta/status/error`，可以不用。
- 流式失败会自动回退到普通 POST（同一 body）。

### 4.5 网申表单填值 `POST /api/extension/ai/ats-form-fill`

请求：

```json
{
  "schemaVersion": "ats_form_fill_v1",
  "resumeId": "简历 id",
  "atsType": "moka|beisen|zhiye|feishu|unknown",
  "fields": [{
    "id": "DOM 上的字段 key", "label": "", "type": "text|textarea|email|tel|number|date|select|radio|checkbox|file",
    "required": true, "section": "", "placeholder": "",
    "options": [{ "label": "本科", "value": "bachelor" }]
  }],
  "pageContext": { "pageTitle": "", "sourceUrl": "", "headings": [], "breadcrumbs": [], "jobHeaderTexts": [] }
}
```

响应：

```json
{ "schemaVersion": "ats_form_fill_v1", "mode": "llm",
  "entries": [{ "id": "字段 id", "value": "值" }],
  "unresolved": [{ "id": "", "reason": "" }],
  "repeatGroupGaps": [],
  "billing": { "action": "EXTENSION_AI_ATS_FORM_FILL", "charged": false },
  "warnings": [], "errors": [] }
```

关键实现细节（来自页内 `ats.fill`）：

- 原生 `<select>` 是 `select.value = entries.value`，所以 **select/radio 必须回 option 的 `value`，不能回 label**。
- `type: file` 永远跳过（附件是单独的 `ats.attach` 流程）。
- 填写失败会按字段回 `errors`，未填的字段进 `unresolved`，前端显示为「需要手动补充」。

### 4.6 文本助手 `POST /api/agent-chat/chat`

请求：

```json
{
  "messages": [{ "id": "uuid", "role": "user", "parts": [{ "type": "text", "text": "" }] }],
  "metadata": { "platform": "chrome_extension", "clientCapabilities": [], "selectedResumeId": "" },
  "selectResumeId": "", "sessionId": "", "sessionTitle": "UP_AGENT"
}
```

响应：`text/event-stream`，帧是 AI SDK 风格的 UI message stream：

```
data: {"type":"text-start","id":"part-uuid"}
data: {"type":"text-delta","id":"part-uuid","delta":"片段"}
data: {"type":"text-end","id":"part-uuid"}
data: [DONE]
```

- 响应头 `X-Session-Id` 决定下一轮会话；`GET /api/agent-chat/sessions/:id/messages` 拉历史，
  `POST /api/agent-chat/sessions/by-title/list` 用 `{"title":"UP_AGENT"}` 列会话。
- 原厂在这里还会下发 `tool-*` 事件（页面操作），本地版只做文本。

---

## 5. 求职记录 `application-records`

自动投递成功后，插件会写一条记录（`status: "applied"`），再补一条事件：

```json
POST /api/extension/application-records
{
  "platform": "boss", "externalRef": "职位 key", "status": "applied",
  "titleLabel": "", "companyLabel": "", "cityLabel": "", "salaryLabel": "",
  "selectedResumeId": "", "sourceAction": "applied_recorded",
  "sourceLabel": "BOSS直聘", "sourceType": "platform_local"
}

POST /api/extension/application-records/:id/events
{ "type": "message_sent",
  "payload": { "channel": "boss", "messageKind": "greeting", "platform": "boss", "sourceType": "platform_local" },
  "idempotencyKey": "...", "occurredAt": "ISO", "statusAfter": "applied" }
```

- 同一 `platform + externalRef` 必须视为同一条（否则重投会刷出一堆重复记录）。
- 事件用 `idempotencyKey` 幂等；同键不同类型要回 409。
- 400 响应会被插件当成「服务端拒绝」，它有降级重试（去掉 `selectedResumeId`、去掉 `occurredAt`、去掉幂等键）。

---

## 6. 站点识别库

`background.js` 会拉 `https://oss.upcv.tech/extension/site-registry.json`：

```json
{ "version": "2024.11.01", "entries": [ { "id", "label", "kind", "floatingHost", "trusted", "patterns": [...] } ],
  "signature": "base64(ECDSA P-256)" }
```

- 有公钥才验签；公钥未配置时「签名跳过」直接采纳（schema 与权限约束仍然生效）。
- 版本号不高于内置版本就忽略；条目按 `id` 与内置库合并，**内置的永远不会丢**。
- 本地版返回 `{version:"9999.12.31", entries:[], signature:""}`：合法、无 entries，插件继续用内置识别库。

---

## 7. 自动投递状态机（客户端，本地版不需要重写）

默认参数（`chunks/boss-autopilot-cart.js`）：

```js
{ activeThreshold: "month", targetCount: 10, scoreThreshold: 80, maxPages: 5, maxDetails: 20,
  excludeCommunicated: true, excludeDelivered: true, excludeKeywords: [],
  search: { city, position, industry, salary, experience, degree, scale, stage, jobType, query } }
```

流程与本地后端的关系：

1. **采集**：滚动 BOSS 列表，`boss-capture.js` 读页面数据，去重后进候选池。
2. **筛选**：按搜索条件 / 排除词 / 已沟通 / 已投递过滤。
3. **详情**：打开职位详情页抓正文（`maxDetails`）。
4. **评分**：`boss-job-batch-score` ← 本后端。
5. **待投列表**：`tag==='high'` 或 `score>=80` 进入，状态 `pending_review`。
6. **打招呼语**：`boss-job-greeting-batch` ← 本后端，逐条回填到 cart。
7. **人工确认**：勾选条目 + 确认弹窗（`selectedCount` 必须等于勾选数）。
8. **投递**：`boss.greet` 建会话 → `boss.sendMessage` 发打招呼（带 `verifyOnly` 二次校验历史消息）→ 可选
   `GET /api/resume/print/:id/image`（本后端出 PNG）→ `boss.sendImage`。
9. **回写**：`application-records` + 事件 ← 本后端。

投递节流：条目之间默认 8–15 秒随机间隔；每天计数按本地日期存。

---

## 8. 本地版的实现差异（有意为之）

| 项目 | 原厂 | 本地版 |
| --- | --- | --- |
| 鉴权 | 微信登录 + Cookie 会话 | 无登录；CORS 只放行扩展与本机 |
| 配额 | 服务端扣积分，402 拦请求 | 无限，`charged:false` |
| 模型 | 原厂自建/托管 | 你的 DeepSeek Key，可在 `.env` 换任意兼容服务 |
| 简历 | 云端 + 模板商城 | 本机 JSON + 工作台编辑器，模板全免费 |
| 简历 PDF/图片 | 云渲染 | 本机 Chrome 无头导出 |
| 评分降级 | 未公开 | 模型失败自动回退关键词规则，响应里标 `mode:"local_rules"` |
| 文本助手工具调用 | 有（页面操作） | 无（只给文本建议） |

---

## 9. 改扩展时要注意的坑

- `manifest.json` 必须保留 `content_scripts`（尤其 `boss-capture.js` 的 `world: "MAIN"`）和 `host_permissions: ["*://*/*"]`，
  否则插件能开但 BOSS 自动投递整条链路失效。
- `chunks/api-client.js` 是**单行压缩**文件，替换时用「精确整串替换」，替换失败就说明插件版本变了，别硬改。
- 扩展的 CSP 不要加 `connect-src` 白名单以外的限制，否则 BOSS 页面的接口请求会被拦。
- `web_accessible_resources` 用了 `use_dynamic_url`，悬浮球 iframe 依赖它，别删。
- Chrome 137+ 的稳定版**不再支持命令行 `--load-extension`**，必须走 `chrome://extensions` 手动「加载已解压的扩展程序」。
