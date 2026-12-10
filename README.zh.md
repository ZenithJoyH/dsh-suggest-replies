# dsh-suggest-replies

为 DeepSeek Harness 补上类 Codex 的**回复建议**：一轮回答结束后，输入框上方出现最多三个由**当前会话模型**写出的具体下一句，点一下填入输入框，`Cmd`/`Ctrl` + 点击直接发送。

推荐行**只走模型**，请求结果放在组件 state 里（早期版本用模块级 store + 订阅，客户端重载后结果可能回不到组件）。这里刻意不做本地启发式兜底：猜出来的“继续 / 展开细节”几乎不会被点，而且会让“模型路线坏了”看起来像“功能正常”。拿不到结果就不显示，一行都不显示。

## 工作方式

```
浏览器                                 Host
  回答结束、输入框空闲
  POST /plugin/suggest-replies/suggest ──▶  ctx.llm.prepareCall(会话路线)
    { sessionId, seq, answer,                → 流式生成提示词
      question, lang }                       → 解析严格 JSON 数组
  成功后渲染筹码     ◀────────────────────  { suggestions: [{label, prompt}] }
  失败则什么都不渲染                           按回答缓存
```

- **上下文**：最新已结束回答的收尾文本（保留头尾、有长度上限）+ 开启这轮对话的用户消息。
- **路线**：优先用回答自己记录的模型（`providerMetadata`），所以建议由真正写出这条回答的模型生成；拿不到时退回配置的 `provider`/`model`，再退回 `agentDefaultModel.currentSelection()`。
- **预算**：`maxOutputTokens` 900、`timeoutMs` 75 秒、`temperature` 0.3，并取该路线最低的推理档位。每条回答只请求一次，并发请求合并，按回答缓存（`cacheSize` 默认 100）。
- **提示词**：固定系统指令，要求按对话语言返回 1–3 个 `{label, prompt}` 对象，外加 JSON 上下文帧。label 上限 40 字符、prompt 上限 240，重复项合并，最多 3 条。
- **失败**：任何非 2xx 或解析失败都记在该条回答上——不显示、不重试风暴、不重复计费。

### 隐私

“收尾回答 + 用户上一句”通过同源、带 cookie 鉴权的插件路由（在 `/api` 之外）发给**你自己的 Host 进程**，再由 Host 发给你配置的模型路线——即产生这条回答的同一个 provider。想彻底关掉就把 `enabled` 设为 `false`。

## 行为

- 仅在一轮已结束、输入框空闲（`phase === "plain"`）、草稿为空、且 Host 已返回建议时出现。
- 点击筹码调用 `inputActions.setDraft(...)` 写入草稿并聚焦输入框；`Cmd`/`Ctrl` + 点击调用 `submit()`。
- `×` 只关闭**这一条回答**的建议，下一条回答会重新出现；关闭记录存 `localStorage`（`dsh-suggest-replies:dismissed`，最多 50 个会话），已关闭的回答不会触发模型调用。
- 标签页在后台时不发请求；切回来会为那条还没请求过的回答补发。
- 文案跟随 DSH 当前语言（中文 / English）；建议语言跟随对话。

## 配置

设置 → 插件 → `dsh-suggest-replies`，或 profile 补丁里的 loader 行：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用回复建议 |
| `provider` / `model` | — | 显式模型路线；留空用 Host 默认选择 |
| `maxOutputTokens` | `900` | 单次请求输出上限（太小会截断 JSON 数组） |
| `timeoutMs` | `75000` | 端到端超时（毫秒，这条路线经常很慢） |
| `minAnswerChars` | `24` | 短于该长度的回答不调模型 |
| `maxAnswerChars` | `6000` | 发给模型的回答字符数 |
| `temperature` | `0.3` | 采样温度 |
| `cacheSize` | `100` | Host 保留的按回答结果条数 |

旧写法 `semantic: false`（0.3 之前）仍被识别为“关闭”。

## 安装

```sh
dsh plugin --profile desktop add github:ZenithJoyH/dsh-suggest-replies
# 或直接装本地目录：
dsh plugin add /path/to/dsh-suggest-replies
```

包内自带 `cordis.patch.yml` bundle 补丁，插入一行 loader 配置；浏览器半边通过 `package.json` 的 `dsh.client` 声明被发现。

## 插槽与服务

| 侧 | 使用 |
| --- | --- |
| 浏览器 | 插槽 `conversation.input.dock`（id `suggest-replies`，order 6）；标准 props `useChat`、`useInput`、`inputActions`；`fetch` 调插件路由 |
| Host | `webServer.register`（精确路由）、`connection.requestRejection`（鉴权围栏）、可选 `llm` + `agentDefaultModel` |

没有生成式 Remote 描述符、不占 `/api`、没有构建步骤——`lib/client.js` 就是最终 bundle。

## 测试

```sh
npm test
```

- `test/host.test.mjs` —— 配置解析、提示词组装、输出解析（JSON/围栏/字符串数组/去重/截断）、请求校验、路线选择、模型调用（路线、token 上限、推理档位、purpose）、回答缓存、HTTP 面（200、缓存命中、401/403、405、400、`enabled: false`）。
- `test/client.smoke.cjs` —— dock 渲染与点击（填入 vs Cmd 点击发送）、隐藏条件、按回答关闭、Host 请求形状与缓存，以及失败/空结果不渲染任何内容。

## 排查

推荐行本来就是静默的，所以“什么都不显示”和“失败”看起来一样。Host 会把每个决策以 NDJSON 写到 `$DSH_HOME/suggest-replies.log`（默认 `~/.dsh/suggest-replies.log`，超过 256 KB 会重置）：

| `event` | 含义 |
| --- | --- |
| `client-loaded` | 当前版本的浏览器半边已加载 |
| `client` + `event: "dock"` | 推荐行的判定：`seq`、`items`、`hidden`、`failed`、`textChars` 等 |
| `request` | 已把某条回答发给 Host（`skip: true` 表示回答太短被跳过） |
| `route` | 实际使用的模型路线 |
| `model-output` | 结束原因、字符数、前 400 字符 |
| `result` | 解析后剩下几条建议 |
| `parse-failed` | 模型有输出但没解析出来（看 `finish`） |
| `error` | 模型调用失败 |

`debug: false` 会同时关掉日志和 `/plugin/suggest-replies/debug` 路由。

升级插件后要**刷新一次页面**：客户端热更新只会重新注册插槽，已经挂载的 dock 实例仍在跑它创建时的代码。另外，失败的回答会自动重试一次，窗口重新获得焦点时还会再试一次，所以模型慢不再需要靠刷新来救。

## 限制

- 筹码要等模型返回才出现，通常比回答结束晚 1–3 秒；没有占位行。
- 每条已结束的回答会在配置的路线产生一次小模型调用。
- 建议质量取决于模型对回答的理解；长回答尾部信息不足时调大 `maxAnswerChars`。

## License

MIT
