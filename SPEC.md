# 插件规格：Tool pairing guard（工具调用配对兜底）v2

> 交付对象：实现者与维护者。本文即可从零实现、测试、安装，无需阅读原作者代码。
> 运行环境：DeepSeek Harness（DSH）Desktop **0.2.2-rc.5**，Windows，profile 名 `desktop`。
> 本文档对应插件版本 **0.3.0**（0.2.0 的配对兜底 + 0.3.0 的请求体预算）。v1 的根因结论已在本版第 1.2 节更正，旧结论不要沿用。

---

## 1. 问题

### 1.1 现象

会话从 OpenAI 兼容路由（`go` / `s3` 等 `llm-pi-ai` 路由）切到 Messages 协议路由（`deepseek-account/*`，DeepSeek 官方 Messages API）后，每次请求都被服务端拒绝：

```
messages.1329.2: `tool_use` ids were found without `tool_result` blocks immediately after:
call_0165651ece4b40f690afb295. Each `tool_use` block must have a corresponding
`tool_result` block in the next message. (request_id: cea90d81-…)
```

- 归类为 `INVALID_REQUEST`（HTTP 400），**不可重试**；重发同一请求必失败。
- 同一段历史在 OpenAI 兼容网关（`go` 路由）上完全正常，因为那边不校验配对。
- 连续两轮（turn 61、62）都以**同一个 index、同一个 callId** 失败，说明失败状态是稳定的，不是随机竞态。

### 1.2 实测复核：旧结论「请求体被截短约 1750 条」不成立

用真实会话 `session-ddfb9598-…`（14108 条事件）按 DSH 自己的 surface 折叠规则（`@deepseek-ai/dsh-session` 的 `foldSurface`：append 追加；replace 按 `startSeq..endSeq` 的**位置区间**替换并插入新节点）重建了失败请求（`request/header` seq 14091）的完整历史，再按 `dsh-llm-deepseek` 的 `serialize()` 规则（同角色合并、system/developer 延迟到下一个 assistant、tool_result 排在 user 内容最前）生成 wire 消息。结论：

| 事实 | 数据 |
|---|---|
| surface 节点数 | 1820（失败请求 seq 14091 之前；整段会话 1821） |
| 完整工具轮 | 803 轮，**0 处未配对、0 个孤儿结果、0 个重复 callId** |
| 出错调用 `call_0165…` 的 assistant 消息 | seq **12307**，其 tool 结果就在下一条 surface 消息 seq **12311** |
| 该请求的 wire 消息数 | **约 1655**（不是 3411） |
| 旧规格中的「3411 条」 | 是 session 事件/消息事件条数，不是 wire 消息数 |
| 旧规格中的「37 处违规」 | 来自 `test/fixtures/session-head.json` 这段**手工截断**的前 120 条，不是真实请求 |

因此「服务端看到的 1329 与 DSH 认为的 3087 相差 1750，所以中途截短」是把 **事件条数**和 **wire 消息序号**混为一谈：服务端的 `messages.N` 数的是合并后的 wire 数组，两者本来就不等长。**没有证据表明传输层截断了请求体。**

那么服务端为何拒绝？本机 DSH 0.2.2-rc.5 的 DeepSeek serializer 在发送前会校验配对（`dsh-llm-deepseek/lib/index.js` 第 1758–1769 行），但它有一个已核实的**校验洞**：`assistant` 分支直接 `pending = new Set(calls…)`，**没有先检查上一轮 pending 是否已清空**；只有 `user` 分支会检查。于是下面这种 wire 会本地放行、服务端拒绝：

```
assistant(tool_use)  →  system（developer 更新被 flush）  →  assistant
```

结论（可验证的部分）：

1. **持久会话日志本身是配对的**，不存在「历史损坏」。
2. 失败请求的组装过程（incremental `series` / resume / 路由切换）可能在**进程内**产生了一份与 durable surface 不一致的装配视图，或者正好命中了 serializer 的校验洞；durable 日志无法区分这两者。
3. 无论属于哪一种，**在请求的最后一个边界修复都是正确的兜底**：不改历史、不改适配器，拿到最终要发的那份 `messages` 再修。第 12 节给出把根因钉死的 instrumentation 方案。

### 1.3 为什么还要做请求侧兜底

不管截断/装配来自哪一层，**只要请求在最后一步之前是合法可修的，就在最后一步修**：

- 拿到最终要发的那份 `messages`，把「有 call 无 result / 有 result 无 call」修掉，再交给适配器序列化；
- 顺带补上 serializer 校验洞覆盖的形态（未答复调用后直接跟 system/developer/assistant）；
- 无论上游怎么裁剪、压缩、缓存或切路由，发出的报文都满足严格协议。

### 1.4 请求体预算（0.3.0 新增）

严格 Messages 路由之外还有第二类失败：**请求体过大**。本机在 `api.dshapi.icu` 实测：
8.00 MiB 通过，8.10 MiB 在约 60 秒后返回 `408 Timed out while reading request body`；
同一请求体在无上限的网关上正常，所以会话在路由间切换时只有被限流的那条失败。

0.3.0 在配对修复**之前**先做请求体预算：按估计字节数从最旧内容开始裁剪，直到低于
`maxRequestBytes`（默认 7 MiB，给 8 MiB 硬上限留余量）。裁剪顺序：

1. 替换旧 tool 结果为短文本（**保留 callId**，配对不破）；
2. 丢旧图片（替换为文本）；
3. 整条丢弃旧消息（assistant 连同其 tool 结果一起丢），切开的工具轮交给 1.3 的配对修复收尾。

实测本机当前会话单次请求估计 **75.4 MB**，裁剪后 **6.75 MB**（703 条 tool 结果、38 张图片），
`trimmedRequests: 14`、`repairedRequests: 0`。裁剪仅作用于请求，不改会话历史。

---

## 2. 目标与非目标

**目标**

1. 任何发往模型适配器的请求，其 `messages` 满足：每个 assistant `tool-call` 之后在**本轮内**有其 `tool` 结果；不存在无对应调用的 `tool` 消息。
2. 健康请求零开销、零改动（同一个对象，不复制、不加消息，避免 prompt 缓存前缀变化）。
3. 修复只作用于**请求**，不改会话日志、不改适配器的重试策略。
4. 可诊断：能确认插件在运行进程里真的装上了，并且真的看到了请求（`requests` 计数）。
5. 可回滚：卸载/禁用即恢复原行为。
6. 可观察、可演练：`dryRun` 只报告不修改；状态文件记录修复/裁剪计数与最后一次修复。
7. 请求体超预算时**先裁剪再修复**，保证裁剪后仍满足配对协议；裁剪可关闭、可诊断。

**非目标**

1. 不修根因（请求装配路径校正）——见第 12 节的可选后续。
2. 不改 DSH 安装目录里的任何文件（`app.asar` 只读）。
3. 不提供 UI 面板（Host-only bundle，仅 Settings/Plugins 里的清单条目）。
4. 不做模型能力探测、不做路由切换。
5. 不重写 assistant 内容（包括重复 callId 的 assistant 消息）——只补/删 `tool` 消息。

---

## 3. 技术约束与挂载点选择

实现者必须先理解下面这些事实，否则会选错挂载点或写出「看起来装上了、实际没生效」的代码。

| 事实 | 出处 | 影响 |
|---|---|---|
| 循环构建的请求是**深冻结**的 | `@deepseek-ai/dsh-llm` README：*Loop-built requests arrive deep-frozen, so extensions and adapters cannot rewrite them* | 不能在 `llm/stream` 里原地改 `options` |
| `llm/stream` 是 waterfall：`ctx.waterfall(this, "llm/stream", options, () => this.adapterStream(options, prepared))` | `dsh-llm/lib/index.js` 第 2507 行 | 监听器只能包返回的流，不能替换入参 |
| `prepared` 调用路径同样落到 `adapterStream`：`prepareCall()` → `prepared.stream()` → `streamWithRegistration(options, {…dispatch})` | `dsh-llm/lib/index.js` 第 2364、2508 行 | 包 `llm.stream` 不够；`adapterStream` 是**唯一全覆盖**的边界 |
| `adapterStream(options, prepared)` 是**最后一个拿到普通请求对象的边界** | 同上第 2420 行 | 包装它；适配器在它内部才做 file/image/tool 投影和序列化 |
| **`ctx.get('llm')` 返回 Cordis 的 traceable proxy，不是裸服务** | `cordis/lib/index.js` 第 85–90、125–163、1250–1270 行 | 方法属性每次读取都返回**新的影子包装函数**；`llm.adapterStream === guarded` 永远为假 |
| traceable proxy 没有 `getOwnPropertyDescriptor` / `getPrototypeOf` / `defineProperty` 陷阱 | 同上 | `Object.getOwnPropertyDescriptor(llm,'adapterStream')`、`Object.getPrototypeOf(llm)` 都转发到裸对象，可用于**定位和验证** |
| 服务类原型是普通可写对象 | `dsh-llm` 的 `LlmRuntime` 是普通 class | 优先在**原型**的 descriptor 上安装，避免实例 shadow |

**采用方案**：定位 `adapterStream` 的**真实 descriptor 所有者**（实例自有属性优先，否则沿原型链找到第一个自有 descriptor），用 `Object.defineProperty(owner, 'adapterStream', { value: guarded, writable: true, configurable: true })` 安装，然后**用 descriptor 的 `value` 验证**（`owner` 是原型时是普通对象；是实例 Proxy 时 descriptor 读取会转发到裸对象）。

- 健康请求 `yield* original.call(this, next, prepared)`；需要修复时用 `{ ...request, messages: repaired }` 的新对象。
- `this` 保持 Cordis 传入的影子对象；guarded 内部 `original.call(this, …)` 与原调用完全同语义（`this.ctx` 仍是调用方上下文）。
- **兼容旧版**：0.1.x 写坏了实例自有属性（`installed:false` 但 wrapper 已挂上）。新版检测到 `PATCH_MARK` 但无 `ORIGINAL_MARK` 的实例 wrapper 时删除该自有属性并重挂；若它挂在原型上则直接报错，提示重启。
- 新版 wrapper 在自身记录 `ORIGINAL_MARK`，后续 HMR / 重复 apply 可以解包重挂，不会叠罗汉。

不要做的替代方案（都不可行）：

- 改 `agent/request`：只是 config waterfall，且明确禁止改 provider/model。
- 改会话日志：只能追加，无法在中间插入 `tool_result`。
- 只包 `llm.stream`：`prepareCall` 的 prepared 路径绕过它。
- 在 `llm/stream` 监听器里改 `options`：入参已深冻结，`next` 闭包捕获的是原对象。
- 用 `llm.adapterStream = guarded` 后读回比较：traceable proxy 每次返回新影子函数，身份比较必假，会误判失败（0.1.0 的实际故障）。

---

## 4. 包结构

目录：`<workspace>/.dsh-plugins/tool-pairing-guard/`

| 文件 | 作用 |
|---|---|
| `package.json` | bundle 清单，`dsh.bundle.patch` 指向 patch；版本 `0.3.0` |
| `cordis.patch.yml` | `insert` 一行插件条目与默认 config |
| `index.js` | `apply(ctx, config)`：定位/安装/验证 dispatch wrapper、预算裁剪 → 配对修复、计数、状态文件、解包恢复 |
| `sanitize.js` | 纯函数：`sanitizeMessages` / `sanitizeRequest` |
| `trim.js` | 纯函数：请求体预算估计与三档裁剪（`planRequest` / `resolveBudgetOptions`） |
| `locale/en.json`、`locale/zh.json` | `meta.title` / `meta.description` / `meta.detail` |
| `docs/DETAIL.md` | 插件详情页（行为、配置、诊断、限制） |
| `icon.svg` | 64×64 图标 |
| `test/check.mjs` | 纯逻辑 25 例 |
| `test/wiring.mjs` | 挂载 18 例（含 Cordis traceable proxy、旧版恢复、外挂链、accessor 拒绝、裁剪集成） |
| `test/trim.mjs` | 请求体预算 6 例 |
| `test/fixture.mjs` | 真实会话片段回归（健康 + 截断 + 真实切割） |
| `test/fuzz.mjs` | 500 组随机历史的不变量测试 |
| `test/lib/wire.mjs` | 共享 wire 序列化与两套校验器 |
| `test/analyze-session.mjs` | 会话复核工具：折叠 surface、打印配对画像与兜底结果 |
| `test/run.ps1` | 用 Electron 运行时跑全部测试 |
| `test/fixtures/session-around-failure.json` | 真实失败请求附近 72 条 surface 消息（已裁剪长文本） |
| `test/fixtures/session-head.json` | 真实会话前 120 条**手工截断**片段（回归「切在工具轮中间」） |

`package.json` 关键字段：

```json
{
  "name": "@local/dsh-tool-pairing-guard",
  "version": "0.3.0",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./index.js",
    "./sanitize": "./sanitize.js",
    "./trim": "./trim.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "files": ["index.js", "sanitize.js", "trim.js", "cordis.patch.yml", "locale/*.json", "docs", "icon.svg"],
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

`cordis.patch.yml`：

```yaml
- insert:
    - id: tool-pairing-guard
      name: '@local/dsh-tool-pairing-guard'
      config:
        enabled: true
```

**不要**声明 `dependencies`：包里只能用 Node 内建模块（`node:fs`、`node:os`、`node:path`）。DSH 的 `@deepseek-ai/*` 包从安装目录解析，profile 里链接的包无法 import 它们。

---

## 5. 配置契约

| 字段 | 类型 | 默认 | 含义 |
|---|---|---|---|
| `enabled` | boolean | `true` | `false` 时完全不挂载（不包装、不写状态文件） |
| `placeholder` | string | 见下 | 合成 `tool_result` 的正文；支持 `{tool}`（工具名）与 `{id}`（callId）两个占位符 |
| `dropOrphanResults` | boolean | `true` | 无对应调用的 `tool` 消息是否丢弃；`false` 时保留并记 `orphan-result-kept`（此时请求仍会被严格路由拒绝，仅用于诊断） |
| `verbose` | boolean | `true` | 每次真正修复时打一行日志（只含 provider/model/kind/callId/index，不含消息内容） |
| `dryRun` | boolean | `false` | 只统计和记录修复/裁剪，分发原始请求（演练/定位用） |
| `maxRequestBytes` | number | `7340032`（7 MiB） | 请求体估计上限；`0` 关闭裁剪 |
| `keepRecentMessages` | number | `12` | 最近 N 条消息不参与裁剪（第 1 条锚点始终保留） |
| `imageEstimateBytes` | number | `1572864`（1.5 MiB） | 单张图片的估计字节 |
| `maxRequestImages` | number | `8` | 超预算时最多保留的新图数量；更旧的图片替换为文本 |
| `trimmedToolText` | string | 见下 | 被裁剪 tool 结果的替换文本 |
| `trimmedImageText` | string | 见下 | 被裁剪图片的替换文本 |

默认占位文案：

```
The tool call was interrupted before it produced a result. Continue from the current state without it.
```

默认裁剪文案：

```
[output trimmed: this result was dropped to keep the request under the provider body limit]
[image omitted to keep the request under the provider body limit]
```

插件**不导出 `Config`**（避免依赖 `@deepseek-ai/schemastery`），配置在 `apply` 内按上表容错读取。

---

## 6. 算法规范

### 6.1 输入输出

```js
sanitizeMessages(messages, options) -> { messages, repairs, anomalies }
sanitizeRequest(request, options)    -> { request, repairs, anomalies }
```

- `messages`：`request.messages`，元素为 DSH `Message`（`role: 'user'|'assistant'|'tool'|'developer'|'system'`，或 request-only 的 user 输入）。
- `repairs`：**已应用**的变更，`[{ kind: 'missing-result'|'orphan-result', toolCallId, index, toolName? }]`。
- `anomalies`：**观察到但未修复**的事实，`[{ kind: 'unusable-call'|'duplicate-call-id'|'orphan-result-kept', index, toolCallId, toolName?, detail? }]`。
- 无修复时**必须返回原数组/原请求对象**（引用相等），这是缓存友好的硬要求。
- 有修复时返回**冻结**的新数组（`Object.freeze(out)`），请求对象也冻结，保持 DSH「请求不可改写」的契约。
- 函数必须**不抛异常**（异常输入按原样返回），外层再兜一层 try/catch。

### 6.2 规则（按 serializer 的合并语义，而不是 raw 角色边界）

维护状态：

- `pending: Map<callId, {name}>` — 当前 **wire assistant** 尚未答复的调用；
- `blockOpen` — 当前 assistant 块是否打开；
- `slotStart` / `slotInputIndex` — 当前 wire **user turn** 在输出/输入中的起点（自本轮 assistant 之后第一条 tool 或 user 消息）；
- `lastWasAssistant` / `metaSinceAssistant` — 下一个 assistant 是否还能与上一个 assistant 合并。

按顺序遍历：

1. `role === 'assistant'`：
   - `merges = lastWasAssistant && !metaSinceAssistant`；
   - **不合并** → 先 flush（关闭上一轮），清空 slot，再压入；**合并** → 不清 pending，直接压入（wire 上合成同一个 assistant 消息）；
   - 压入后 `blockOpen = true`、`lastWasAssistant = true`、`metaSinceAssistant = false`，把 `content` 中的 `tool-call` 加入 pending。
2. `role === 'tool'`：
   - 若块已打开且尚无 slot → `slotStart = out.length; slotInputIndex = i`；
   - `toolCallId` 命中 pending → 删除并压入；否则按 `dropOrphanResults` 丢弃/保留；
   - `lastWasAssistant = false`、`metaSinceAssistant = false`。
3. `role === 'system' | 'developer'`：
   - **透明**：原样压入，**不 flush**，只置 `metaSinceAssistant = true`。理由见 6.3。
4. `role === 'user'` / request-only 输入 / 未知角色：
   - 若块已打开且尚无 slot → 开 slot；
   - 压入，`lastWasAssistant = false`、`metaSinceAssistant = false`；
   - **不关闭工具轮**：serializer 会把连续的 user/tool 合并成同一个 wire user 消息，真实结果仍可随后到达并合法。
5. 遍历结束再 flush 一次。

调用 id 的异常：

- `id` 为空/非字符串 → 记 `unusable-call`（无法合成与之匹配的结果，不修）；
- 同一 assistant 内、或同一 wire assistant（连续合并的 assistant）内已声明过的 id → 记 `duplicate-call-id`；只保留第一次。

**合成结果的插入位置**：

- 有 slot → `out.splice(slotStart, 0, ...synthetic)`：合成结果与真实结果、user 文本合并进**同一个 wire user turn**（serializer 还会把 tool_result 排到最前）；
- 无 slot → 追加在 assistant 块之后、新 assistant 之前（即 `out.splice(out.length, 0, ...)`），创建一个新的 user turn。

这样既不移动、不复制任何真实消息，也不会把随后到达的真实结果挤成孤儿。

合成消息形状（request-only，但带 `source` 以兼容按 durable 形状读取的代码）：

```js
{ role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: [{ type: 'text', text }], isError: true }
```

`index` 字段用于诊断：有 slot 时为 `slotInputIndex`（user/tool 的输入下标），否则为触发关闭的输入下标（新 assistant 或 `messages.length`），不表示输出下标。

### 6.3 为什么按合并语义处理

`dsh-llm-deepseek` 的 `serialize()`：

- `developer`/`system` 被放进 `systemUpdates`，只在**遇到 assistant** 或**结尾**时 `flush`；flush 出的 system 消息会使下一个 assistant **无法**与上一个合并；
- 相邻 assistant 合并且中间没有 system flush 时，合成**一个** assistant 消息；
- 相邻 user/tool 合并成**一个** user 消息，tool_result 排在最前。

由此：

- raw `assistant, developer, tool(result)` 在 wire 上是 `assistant(tool_use), user(tool_result), system`，合法；若 sanitizer 在 developer 处 flush，会凭空插入结果并把真实结果当孤儿删掉。
- raw `assistant(call), user(text), tool(result)` 在 wire 上是 `assistant(tool_use), user(text + tool_result)`，**合法**；若在 user 处 flush，同样会删掉真实结果。
- raw `assistant(a), assistant(b), tool(a), tool(b)` 在 wire 上合并成一个 assistant + 一个 user，**合法**。
- raw `assistant(a), developer, assistant(b)` 在 wire 上是 `assistant(a), system, assistant(b)`；服务端会拒绝（a 无结果），而 DSH 的 serializer 因校验洞放行——这正是必须在 b 之前 flush 的形态。

实测 1820 条 surface 中没有出现前三种「跨 user / 跨合并 assistant」的形态（803 个工具轮全部是紧接着的结果），但实现按 serializer 语义走，避免任何数据丢失。

### 6.4 边界情况（都必须有测试）

| 场景 | 期望 |
|---|---|
| 健康历史 | 返回原数组，`repairs.length === 0`，`anomalies.length === 0` |
| 未答复调用后紧跟新用户消息（**线上真实故障形态**） | 合成结果插在 user slot 起点（user 之前）；user 位置不变；wire 上合并进同一个 user turn |
| 历史以未答复调用结尾 | 末尾追加合成结果 |
| 真实结果在 user 消息之后到达 | **不修复**（wire 合并后合法），真实结果保留 |
| 两个连续 assistant + 各自的结果 | **不修复**（wire 合并），真实结果保留 |
| 并行两个调用、只回了一个 | 只补缺的那个，已回的保持原位 |
| 孤立 `tool` 消息（无 pending） | 丢弃（默认），记录 `orphan-result` |
| 连续两个工具轮都完整 | 不修复 |
| assistant 内容为空（全被过滤） | 不产生悬空 pending |
| 结果乱序到达 | 按 id 配对，不修复 |
| `developer`/`system` 夹在 call 与真实 result 之间 | **不修复**（透明），真实 result 保留 |
| 未答复调用后跟 developer、再跟 assistant | 在新 assistant 前 flush；合成结果放到当前 user slot 起点，无 slot 时在 developer 之后 |
| 冻结的 request | `sanitizeRequest` 返回新的冻结对象，原对象 `messages.length` 不变 |
| 空/非字符串 callId | 记 `unusable-call`，不合成、不抛错 |
| 同一 assistant 内重复 callId | 记 `duplicate-call-id`；只对第一次合成一个结果（适配器仍会报 `duplicate tool call id`，本地无法修） |
| `dropOrphanResults: false` | 保留孤儿，记 `orphan-result-kept`；若同时存在缺结果，仍会为缺结果修改数组（保留的孤儿本身不触发修改） |
| `dryRun: true` | 报告 repairs，但返回原请求对象 |
| 未知 request-only 角色 | 与 user 相同，共享 wire user turn |
| 二次调用 | 幂等：`repairs.length === 0`，返回同一数组 |
| 适配器抛错 | 原样向上抛，不被包装吞掉 |

### 6.5 参考实现（核心片段）

完整实现见 `sanitize.js` 与 `index.js`；下面是不可偏离的部分：

```js
export function sanitizeMessages(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return { messages, repairs: [], anomalies: [] }
  const template = typeof options.placeholder === 'string' && options.placeholder !== ''
    ? options.placeholder : DEFAULT_PLACEHOLDER
  const dropOrphanResults = options.dropOrphanResults !== false
  const repairs = []
  const anomalies = []
  let pending = new Map()
  const out = []
  let changed = false
  let blockOpen = false
  let slotStart = null
  let slotInputIndex = -1
  let lastWasAssistant = false
  let metaSinceAssistant = false

  const flush = index => {
    if (pending.size === 0) return
    const at = slotStart ?? out.length
    const reportIndex = slotStart === null ? index : slotInputIndex
    const synthesized = []
    for (const [id, call] of pending) {
      synthesized.push(syntheticResult(id, placeholderText(template, id, call.name)))
      repairs.push({ kind: 'missing-result', toolCallId: id, index: reportIndex, toolName: call.name })
    }
    out.splice(at, 0, ...synthesized)
    changed = true
    pending = new Map()
  }

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const role = message?.role
    if (role === 'assistant') {
      const merges = lastWasAssistant && !metaSinceAssistant
      if (!merges) { flush(i); blockOpen = false; slotStart = null; slotInputIndex = -1 }
      out.push(message)
      blockOpen = true
      lastWasAssistant = true
      metaSinceAssistant = false
      const seen = new Set()
      for (const call of toolCalls(message)) {
        if (call.id === '') { anomalies.push({ kind: 'unusable-call', index: i, toolCallId: '' }); continue }
        if (seen.has(call.id) || pending.has(call.id)) { anomalies.push({ kind: 'duplicate-call-id', index: i, toolCallId: call.id }); continue }
        seen.add(call.id)
        pending.set(call.id, { name: call.name })
      }
      continue
    }
    if (role === 'tool') {
      if (blockOpen && slotStart === null) { slotStart = out.length; slotInputIndex = i }
      const id = typeof message.toolCallId === 'string' ? message.toolCallId : ''
      if (id !== '' && pending.has(id)) { pending.delete(id); out.push(message) }
      else if (!dropOrphanResults) { out.push(message); anomalies.push({ kind: 'orphan-result-kept', index: i, toolCallId: id }) }
      else { repairs.push({ kind: 'orphan-result', toolCallId: id, index: i }); changed = true }
      lastWasAssistant = false
      metaSinceAssistant = false
      continue
    }
    if (role === 'system' || role === 'developer') {
      out.push(message)
      metaSinceAssistant = true
      continue
    }
    if (blockOpen && slotStart === null) { slotStart = out.length; slotInputIndex = i }
    out.push(message)
    lastWasAssistant = false
    metaSinceAssistant = false
  }
  flush(messages.length)
  return changed ? { messages: Object.freeze(out), repairs, anomalies } : { messages, repairs, anomalies }
}
```

安装侧的关键点（完整版见 `index.js`）：

```js
const PATCH_MARK = Symbol.for('dsh-tool-pairing-guard.patched')
const ORIGINAL_MARK = Symbol.for('dsh-tool-pairing-guard.original')

// 1. 定位真实 descriptor 的所有者（instance 自有优先，否则沿原型链）
// 2. 若当前是旧的 guard：有 ORIGINAL_MARK 就解包重挂；没有且挂在 instance 上就删掉重挂
// 3. guarded[PATCH_MARK] = true; guarded[ORIGINAL_MARK] = original
// 4. Object.defineProperty(owner, 'adapterStream', { value: guarded, writable: true, configurable: true })
// 5. 用 Object.getOwnPropertyDescriptor(owner, 'adapterStream').value === guarded 验证
// 6. disposer 只在自己的 guarded 仍然是当前值时才恢复原 descriptor
```

> 关键点：装不上就**抛错**，让插件行变 `failed`，绝不静默失效。

### 6.6 请求体预算（`trim.js`）

```js
resolveBudgetOptions(config) -> {
  maxRequestBytes, keepRecentMessages, imageEstimateBytes, maxRequestImages,
  trimmedToolText, trimmedImageText,
}
estimateRequestBytes(request, options) -> number
planRequest(request, options) -> { request, stats: { before, after, trimmedToolResults, droppedImages, droppedMessages, changed } }
```

判定与裁剪：

1. 非对象请求、或 `maxRequestBytes <= 0` → 原样返回；
2. 估计值 ≤ 上限 → 原样返回（引用相等）；
3. 否则从**最旧**内容开始，逐档执行：
   - 图片数量上限：从新到旧保留最多 `maxRequestImages` 张，更旧的替换为 `trimmedImageText`（只在已超预算时执行）；
   - 旧 tool 结果 → `trimmedToolText`，**保留 `toolCallId`**；
   - 剩余旧图片 → 文本；
   - 整条丢旧消息：assistant 连同紧随的 tool 结果一起丢；第 0 条保留为锚点，最终仍须以 user/developer 开头；
   - 全程不碰最近 `keepRecentMessages` 条消息；
4. `changed` 为真时返回 `{ ...request, messages }`；否则返回原请求。

在 `apply` 里的顺序是 **先 `planRequest` 再 `sanitizeRequest`**：裁剪可能整条丢掉 assistant 或 tool，配对修复负责收尾。`dryRun` 下不应用裁剪，但仍记录估计字节。

估计是**近似值**（消息/块固定开销、JSON 转义系数、图片按 `imageEstimateBytes`），不解析真实序列化结果；实际 body 可能略大或略小。默认 7 MiB 的余量就是为这种误差留的。

---

## 7. 诊断

### 7.1 状态文件

挂载结果写入 `%TEMP%\dsh-tool-pairing-guard.status.json`（`STATUS_PATH` 常量）：

```json
{
  "installed": true,
  "method": "prototype-descriptor",
  "dryRun": false,
  "requests": 32,
  "repairedRequests": 0,
  "trimmedRequests": 14,
  "repairs": { "missing-result": 0, "orphan-result": 0 },
  "anomalies": { "unusable-call": 0, "duplicate-call-id": 0, "orphan-result-kept": 0 },
  "trims": { "trimmed-tool-results": 9782, "dropped-images": 522, "dropped-messages": 0 },
  "maxRequestBytes": 7340032,
  "lastTrim": {
    "at": "2026-12-12T04:26:07.276Z",
    "provider": "go",
    "model": "deepseek-v4.1-flash",
    "before": 75406466,
    "after": 6755282,
    "budget": 7340032,
    "trimmedToolResults": 703,
    "droppedImages": 38,
    "droppedMessages": 0
  },
  "lastRequest": {
    "at": "2026-12-12T04:26:07.272Z",
    "provider": "go",
    "model": "deepseek-v4.1-flash",
    "messages": 1848,
    "prepared": true,
    "bytes": 75406466
  },
  "version": "0.3.0",
  "pid": 11568,
  "at": "2026-12-12T02:57:58.293Z"
}
```

写盘策略：

- 安装成功 → 立即写；
- 每次**真正修复** → 立即写；
- 每次**真正裁剪** → 该请求结束时立即写（`trimmedRequests > 0` 时后续请求也强制写）；
- 其它请求 → **首个请求必写**，之后最多每 5 秒写一次（避免每步同步 I/O）；
- dispose → 写 `{ installed: false, disposed: true, …计数 }`，并恢复原 descriptor。

`lastRequest` 记录**装配后的请求外形**（消息数、是否 `prepared` 分发、估计字节 `bytes`），不含任何消息内容；用于第 12 节把「进程内装配视图」与 durable surface 对比。`lastRepair.repairs` 里的 `@index` 是**输入消息下标**（user/tool slot 或关闭边界），不是服务端的 wire 下标。

测试用 `DSH_TOOL_PAIRING_GUARD_STATUS` 环境变量重定向状态文件，避免覆盖正在运行的应用的诊断文件。

`installed: false` + `error` 表示包装被拒（此时 `apply` 已抛错，行状态为 `failed`，并带 `diagnostics`：实例是否冻结/密封、原型链、是否有自有 `adapterStream`）。

### 7.2 判断「真的在跑」

不要只看 `fiberPhase: active`。按下面任一方式确认：

1. **liveness**：发一条消息后读状态文件，`requests` 必须自增。首个请求必写，所以不需要等 5 秒。这是最强证据：说明 wrapper 真的接到了真实请求。
2. **修复日志**：`[tool-pairing-guard] repaired tool pairing for deepseek-account/deepseek-flash: missing-result:call_xxx@1329`。
3. 实机验证记录（本机，0.2.2-rc.5）：`fiberPhase: active`、`installed: true`、`method: "prototype-descriptor"`；连续 100+ 次真实请求（含工具轮与 `prepared` 分发）后 `requests` 持续自增、`repairedRequests: 0`（健康请求零改动）。`lastRequest` 实测记录到 `messages: 1802, prepared: true`。
4. HMR 重载插件时，旧实例的 dispose 会短暂写入 `{ installed: false, disposed: true }`；等一秒再读，最终态由新实例写回。不要用一次读取的瞬时值判断失效。

### 7.3 演练模式

把 `dryRun` 设 `true` 后，状态文件与日志会照常记录将要发生的修复，但分发原请求、不复制对象。用于确认「当前会话会不会被修」而不改变实际流量。

---

## 8. 测试规范

跑法（本机无 PATH node，用 Electron 自带运行时；`&` 对 GUI 子系统进程不可靠地等待，`run.ps1` 用 `ProcessStartInfo` 重定向输出）：

```powershell
pwsh -NoProfile -File <path>\test\run.ps1            # 全部
pwsh -NoProfile -File <path>\test\run.ps1 -Only check
```

### 8.1 纯逻辑（`test/check.mjs`，25 例）

覆盖 6.4 表格，并断言：

- 健康输入 `result.messages === messages`；
- 修复后同时通过**两套**校验器（`test/lib/wire.mjs`）：
  - `strictViolations`：与服务端一致的严格规则（assistant/system 边界都不得有 pending）；
  - `adapterWalkViolations`：复刻 0.2.2-rc.5 serializer 的 walk（含其 assistant 不检查 pending 的洞）；
- 修复幂等、原消息引用与顺序保留、合成结果数量 = `missing-result` 数量、修复数组被冻结。

### 8.2 挂载（`test/wiring.mjs`，18 例）

用伪 `ctx` + **忠实模拟 Cordis traceable proxy** 的假服务（每次函数读取返回新影子包装；descriptor/prototype 读取转发到裸对象）：

- 安装后**原型 descriptor** 被替换且验证通过，实例无自有属性；
- 用坏请求驱动，内层收到修复后的副本；健康请求引用相等；
- `prepared` 第二参数原样透传；内层抛错原样传播；
- dispose 恢复原方法；重复 apply 解包重挂不叠罗汉；
- 0.1.x 遗留的实例 wrapper 被清除并重挂；
- 其它插件挂在实例上的未标记 wrapper 被**保留在链上**（guarded → 它 → 原方法）；
- `enabled:false` 不注册 effect、不写状态；
- 无 `adapterStream` / 原型被冻结 / 实例上有 accessor 遮蔽 → 抛错 + `diagnostics`；
- `dryRun` 分发原对象但计数；`request.messages` getter 抛错时回退原请求；
- 超预算请求**先裁剪再修复**：分发对象是新对象、tool 结果被替换、`trimmedRequests`/`trims`/`lastTrim` 计数正确、裁剪后仍通过两套 wire 校验；在预算内的请求保持引用相等；
- 状态文件 `requests` 自增、`lastRepair`/`lastRequest` 内容正确、dispose 后 `installed:false`。

### 8.3 请求体预算（`test/trim.mjs`，6 例）

- 默认值与上下界（负数回落到默认；`maxRequestBytes: 0` 关闭）；
- 预算内请求返回原对象；
- 旧 tool 结果被替换且 **callId 保留**，裁剪后通过配对校验；
- 超预算时图片数量上限只丢最旧图片、保留最新；
- 整条丢旧消息时锚点保留、首条仍是 user，丢完再由配对修复通过校验；
- 字节估计随 payload 增长。

### 8.4 真实数据回归（`test/fixture.mjs`，3 例）

- `session-around-failure.json`（真实失败请求附近的 72 条 surface 消息）：`strictViolations == 0`，`sanitize` 零修复、引用相等；并断言出错调用与其结果的**相邻性**（surface 下标 `+1`）。
- `session-head.json`（真实会话手工截断的前 120 条）：修复前 **37** 处违规 → 修复后 **0**，repairs 全为 `missing-result` 且 callId 非空。**注意：这 37 是截断片段的数字，不是真实请求的数字。**
- 把健康的真实历史在某个真实 assistant 工具调用处**截断**：复现线上故障形态（≥1 处违规），修复后 0 违规、末尾是合成结果。

### 8.5 不变量（`test/fuzz.mjs`，500 组）

随机生成角色序列（含并行调用、孤儿结果、developer/system 插入、轮中间截断），断言：

- 永不抛错；
- 无修复 ⇒ 引用相等；有修复 ⇒ 新冻结数组；
- 输出同时通过两套 wire 校验；
- 二次调用幂等；
- 存活消息引用与相对顺序不变，只有孤儿 `tool` 消息会被丢弃；
- 合成结果数 = `missing-result` 数；
- 冻结请求只在有修复时被复制；`dryRun` 永不改请求。

### 8.6 会话复核工具（`test/analyze-session.mjs`）

第 1.2 节与附录 A 的结论可以用该工具复现（直接以脚本文件运行，不要用 `-e` 包裹）：

```powershell
$env:ELECTRON_RUN_AS_NODE = "1"
& "D:\Program Files\DSH\DeepSeek Harness.exe" <path>\test\analyze-session.mjs `
    "$env:DSH_HOME\sessions\<workspace>\<session>\session.v4.jsonl.zstd" --seq 14091
```

输出失败请求之前的 surface 规模、工具轮数、wire 消息数、两套校验结果，以及兜底会做多少修复。`--json` 输出机器可读结果。实测输出：

```
surface  1820 messages, 803 tool rounds
wire     1655 messages
violations  strict 0, adapter 0
guard    healthy (identity), repairs 0, anomalies 0
```

### 8.7 端到端（人工）

1. 打开之前失败的 CSharp 会话；
2. 模型切到 `deepseek-account/deepseek-flash`；
3. 发一条消息；
4. 通过 = 不再出现 `messages.N.M ... tool_result`；状态文件 `requests` 自增，必要时出现 `repaired ...` 一行。

---

## 9. 安装与回滚

安装（推荐，走官方路径）：

```
plugin_manager action=install_bundle target=<绝对包目录>
```

期望返回 `application: applied`、`warnings: []`；随后 `list_plugins` 中找到 `include:tool-pairing-guard`，`fiberPhase: active`。

**已安装但代码更新后**：HMR 会自动重载这个链接目录里的插件；若行状态停在 `failed` 或状态文件停在 `disposed`，用官方开关强制干净重挂：

```
plugin_manager action=set_plugin target=include:tool-pairing-guard enabled=false
plugin_manager action=set_plugin target=include:tool-pairing-guard enabled=true
```

回滚：

```
plugin_manager action=set_plugin target=<entryId> enabled=false
```

或 `remove_bundle`；也可以只把 patch 里的 `enabled` 改 `false`。

**不要**手写 profile 的 `package.json` / `cordis.patch.yml`，也不要手工 pnpm。

---

## 10. 验收清单

- [x] `test/check.mjs` 25 例全过
- [x] `test/wiring.mjs` 18 例全过
- [x] `test/trim.mjs` 6 例全过
- [x] `test/fixture.mjs`：真实健康片段零修复；截断片段 `37 -> 0`
- [x] `test/fuzz.mjs` 500 组不变量全过
- [x] 安装行状态 `active`（`include:tool-pairing-guard`）
- [x] 状态文件 `installed: true`、`method: "prototype-descriptor"`
- [x] 真实请求后 `requests` 持续自增（实机 100+ 次，含 `prepared` 分发）
- [x] 超预算请求先裁剪再修复：实机 `trimmedRequests: 14`，单次 `75.4 MB -> 6.75 MB`，`repairedRequests: 0`
- [x] 状态文件记录 `trims`、`maxRequestBytes`、`lastTrim`、`lastRequest.bytes`
- [ ] 健康会话无回归（普通对话、子代理、会话标题生成均正常）
- [ ] 端到端：切换到 `deepseek-account/*` 后不再报错
- [ ] 端到端：在 8 MiB 上限网关上不再出现 `408 Timed out while reading request body`
- [ ] 卸载后恢复原行为（可选验证）

> 已实测（2026-12-12，本机 DSH 0.2.2-rc.5）：行状态 `active`，状态文件 `installed: true`、`method: "prototype-descriptor"`、`version: 0.3.0`；连续 100+ 次真实请求（普通对话 + 工具轮 + `prepared` 分发）后 `requests` 持续自增、`repairedRequests: 0`；请求体实测 `75,406,466 -> 6,755,282` 字节（14 次裁剪、703 条 tool 结果、38 张图片）。端到端「切换到 `deepseek-account/*` 后不再报错」与「8 MiB 网关不再 408」需要带故障历史/受限网关的真实会话与可用额度，尚未在本机复演；子代理与会话标题生成也未单独覆盖。

---

## 11. 已知限制

1. **只修请求不改历史**：会话每次请求都会重新补一次；导出的会话记录仍是被截断的样子。
2. **合成结果有损**：那条工具的产出本来就不在请求里，模型只能看到「工具被中断」。
3. **健康请求零影响**：不复制、不加消息；但一旦修复，该请求的前缀与上一轮不同，prompt 缓存会从修复点失效。
4. **依赖内部方法名**：DSH 若重命名 `adapterStream`，`apply` 会抛错使插件行变 `failed`，请求不受影响（不会带病运行）。
5. **原型级安装是进程级副作用**：同一进程内所有 `LlmRuntime` 实例共享同一 class 原型；这对单服务应用无碍，但若未来出现隔离实例，需要改为实例级安装。
6. **旧版残留的自恢复**：0.1.x 没有记录被包裹的原函数，只能删除实例自有属性来恢复原型方法；若旧 wrapper 恰好装到了原型上，只能重启。新版已记录 `ORIGINAL_MARK`，不会再出现该问题。
7. **重复 callId 无法修**：同一 assistant 内重复 id 会被适配器以 `INVALID_REQUEST` 拒绝；本插件只记 `duplicate-call-id`，不改 assistant 内容。
8. **只治标**：不阻止未来的截断/装配漂移；每轮要重新兜一次。
9. **`isError: true`** 会让部分模型对占位结果更保守（可能重复调用工具确认），可接受但需知晓。
10. **透明规则按 Messages 语义**：若某个非 Messages 路由把 developer 消息原样插在 call 与真实 result 之间，本插件不会在这里 flush（保持透明）。实测 1820 条 surface 中该形态 0 例；若未来出现，严格路由仍会在最后一个 assistant 边界被 flush 兜住。
11. **裁剪是有损的**：旧 tool 输出、图片、整条消息会被替换或丢弃，模型看到的历史变短；prompt 缓存会从裁剪点失效。默认只动最旧的内容，并保留最近 `keepRecentMessages` 条。
12. **字节估计是近似值**：不解析真实序列化结果；极端情况下实际 body 仍可能超过上限。默认 7 MiB 是给 8 MiB 硬上限留的余量，可按网关实测调整 `maxRequestBytes`。
13. **`maxRequestImages` 只在请求已超预算时生效**，不是无条件的图片总数上限；预算内但图片很多的请求不会被它裁剪。

---

## 12. 可选后续（根因修复，另行排期）

1. **钉死装配视图**：`lastRequest.messages` 已记录每次请求的消息数（以及是否 `prepared`）；把 `dryRun: true` 下的消息数与 durable surface 的节点数按 `request/header` 时段对比。若两者不一致，问题就在装配/投影层，而不是传输层。
2. **复用 DSH 的平衡检查**：`@deepseek-ai/dsh-compaction` 已导出 `toolPairingBalancedBefore/After(session, seq)`；任何裁剪/压缩在选 cut 时都应调用它，落在工具轮中间就回退到上一个完整轮之后。
3. **补 serializer 校验洞**：向 `dsh-llm-deepseek` 上游提交「assistant 分支先检查 pending」的修复；根治后本插件可作为旧会话兼容层保留。
4. **回归测试**：构造「切点落在 tool_use 与 tool_result 之间」的会话，断言切后 wire 体 0 违规。

---

## 附录 A：复核方法与数据（可复现）

1. 会话文件：`%DSH_HOME%\sessions\<workspace>\session-ddfb9598-…\session.v4.jsonl.zstd`。它是**逐帧拼接的 zstd 容器**（8540 帧）；`zstdDecompressSync` 只解第一帧，需按 DSH `scanZstdFrames` 的帧结构逐帧解压。
2. surface 折叠：`append` 追加节点；`replace` 用 `nodes.indexOf(startSeq)` / `indexOf(endSeq)` 取**位置区间**，删除后把新节点（其 seq = 事件 seq）插回 `startIdx`（`dsh-session/lib/index.js` 第 366–374、473–477 行）。`compaction/prune` 事件不单独处理，它对应的 `tool/result` replace 已表达。
3. wire 序列化：按 `dsh-llm-deepseek` 的 `serialize()`；系统/开发者延迟、同角色合并、tool_result 提前。
4. 结果：失败请求的 surface 1820 节点、803 个工具轮、0 违规；出错调用 seq 12307 与结果 seq 12311 相邻；wire 约 1655 条。相关证据已固化为 `test/fixtures/session-around-failure.json` 与 `test/fixture.mjs`，复核脚本为 `test/analyze-session.mjs`。

## 附录 B：版本记录

- **0.1.0**：请求边界兜底；实例赋值/`defineProperty` 安装；状态文件只记录安装结果。
- **0.2.0**（2026-12-12）：
  - 修复**安装误判**：Cordis traceable proxy 下不能用读回身份验证，改为 prototype/instance descriptor 安装 + descriptor 验证；实机从 `failed` 变为 `active`。
  - 新增 `ORIGINAL_MARK` 解包重挂与 0.1.x 实例残留恢复。
  - 配对语义按 serializer 的合并模型修正：`system`/`developer` 透明；user/tool 合并成一个 wire user 轮，合成结果插入该轮；连续 assistant 合并；真实结果不再被误删。
  - 新增 `dryRun`、`{tool}`/`{id}` 占位符、不可修异常（`unusable-call`/`duplicate-call-id`/`orphan-result-kept`）、`requests`/`lastRequest`/`lastRepair` 诊断。
  - 测试扩展为 25+17+3+500 组，含真实健康片段与 traceable proxy 模拟；更正根因叙述（附录 A）。
- **0.3.0**（本版）：
  - 新增请求体预算（`trim.js`）：先裁剪再配对修复；默认 7 MiB 上限，三档从旧到新；裁剪计数、`lastTrim`、`lastRequest.bytes` 进入诊断。
  - 实机验证：单次请求 75.4 MB → 6.75 MB，14 次裁剪，配对修复 0。
  - 状态文件支持 `DSH_TOOL_PAIRING_GUARD_STATUS` 重定向，测试不再覆盖运行中应用的诊断。
  - 测试扩展为 25+18+6+3+500 组，新增 `test/trim.mjs` 与裁剪集成挂载测试。