# 请求体预算与配对兜底

本插件在请求交给适配器的最后一步做两件事：**先把过大的请求体裁到预算内，再把工具调用与
结果配对修好**。两件事对应两类只在部分线路上出现的失败：

| 失败 | 触发条件 | 典型报文 |
|---|---|---|
| 配对拒绝 | assistant 的 `tool_use` 后紧跟的不是它的 `tool_result` | `messages.1329.2: tool_use ids were found without tool_result blocks immediately after: call_...` |
| 读取超时 | 请求体超过网关硬上限 | `408: {"message":"Timed out while reading request body"}` |

两者都是**发送阶段**的失败：重发同样大小的请求必然再失败，DSH 把它当可重试错误处理只会
白等。

## 为什么在适配器边界修

DSH 每一步都从持久会话日志重建请求并**深冻结**，插件不能改写历史；`llm/stream` 只能包住
返回的流，改不了入参。最后一个仍拿到普通请求对象的边界是 LLM 服务的适配器分发
（`adapterStream`）。插件包装它，在副本上修改后交给原方法，其它 `llm/stream` 监听器照常运行。

健康请求零改动：同一个请求对象、不复制、不加消息，prompt 缓存前缀不受影响。

## 第一步：请求体预算

实测 `api.dshapi.icu`（`dsh` / `guan` 路由）：**8.00 MiB 通过，8.10 MiB 在约 60 秒后返回
408**；同一请求体在 `s3.ink`、`gs.mfawa.top` 上 9 MiB 仍可通过（只是慢）。

超预算时按以下顺序裁剪，**最新的 `keepRecentMessages` 条消息永不动**：

1. 旧工具结果 → 换成简短占位文本，`toolCallId` 保留（配对不破）；
2. 旧图片 → 换成确定性文本占位（单张按 `imageEstimateBytes` 计入预算）；
3. 丢弃整段旧消息 → 从开头裁，第 1 条留作锚点，随后由配对修复收尾。

估算按 UTF-8 字节计算，文本额外留 5% 转义余量，因此在中文内容上不会低估。

### 每条线路单独设预算

`providerBudgets` 覆盖个别路由，其余仍用 `maxRequestBytes`：

```yaml
maxRequestBytes: 7340032          # 默认 7 MiB
providerBudgets:
  deepseek-account: 1048576       # 严格 Messages 线路：更小的前缀
```

`deepseek-account` 走 DeepSeek Messages，除了体积上限，**上游还会按上下文窗口截断历史**；
一旦截断点落在工具轮中间，就会出现上面那条配对拒绝。给它更小的预算，让 DSH 自己先裁，
不给上游裁的机会。

## 第二步：配对修复

- 每个没有结果的 `tool-call`，在它所属的同一个 wire 轮中补一条合成 `tool` 结果
  （DSH 会把连续的 tool/user 消息合并成一条 user 消息，合成结果与真实结果同轮）；
- 没有对应调用的 `tool` 消息默认丢弃（可配置保留并告警）；
- `system` / `developer` 消息对配对透明——DSH 会把它们延迟到下一个 assistant，
  紧跟其后的**真实**结果不会被误删；
- 按 DSH serializer 的合并语义判断轮次边界：真实结果即使跟在 user 文本或另一个合并的
  assistant 之后，只要还没有新的 assistant 轮，就仍然合法、不会被替换。

## 配置

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 是否挂载 |
| `maxRequestBytes` | `7340032`（7 MiB） | 请求体预算；`0` 关闭体积裁剪 |
| `providerBudgets` | `{}` | 按线路名覆盖预算；值为 `0` 表示该线路不裁 |
| `keepRecentMessages` | `12` | 最新多少条消息永不裁剪 |
| `imageEstimateBytes` | `1572864`（1.5 MiB） | 单张图片按 base64 展开后的估算字节 |
| `maxRequestImages` | `8` | 每请求图片张数硬上限；`0` 不限 |
| `trimmedToolText` | 内置句子 | 被裁工具结果的占位正文 |
| `trimmedImageText` | 内置句子 | 被移除图片的占位正文 |
| `placeholder` | 内置句子 | 合成结果正文；支持 `{tool}` 与 `{id}` |
| `dropOrphanResults` | `true` | 丢弃没有对应调用的 `tool` 消息 |
| `verbose` | `true` | 每次裁剪或修复打一行诊断 |
| `dryRun` | `false` | 只报告不修改，分发原始请求 |

```yaml
- id: tool-pairing-guard
  config:
    enabled: true
    maxRequestBytes: 7340032
    providerBudgets:
      deepseek-account: 1048576
```

## 诊断

安装与运行结果写入 `%TEMP%\dsh-tool-pairing-guard.status.json`：

```json
{
  "installed": true,
  "method": "prototype-descriptor",
  "version": "0.4.0",
  "requests": 311,
  "trimmedRequests": 201,
  "repairedRequests": 0,
  "providers": { "go": 128, "guan": 96, "deepseek-account": 4 },
  "trims": { "trimmed-tool-results": 4879, "dropped-images": 259, "dropped-messages": 0 },
  "maxRequestBytes": 7340032,
  "lastRequest": { "provider": "go", "messages": 2233, "bytes": 127796880, "budget": 7340032 },
  "lastTrim": { "before": 73826715, "after": 6749393, "trimmedToolResults": 697, "droppedImages": 37 }
}
```

- `installed: false` 表示包装被拒；此时挂载失败、插件行变 `failed`，不会静默失效。
- `requests` 在真实请求后自增（首个请求必写，之后最多每 5 秒写一次），是「插件真的接到了
  请求」的最强证据；只看到插件行 `active` 不够。
- `providers` 按线路统计，可确认严格线路的请求确实经过本插件。
- `lastRequest.bytes` 是裁剪前体积，`lastRequest.budget` 是该线路实际生效的预算。

## 验证状态

2026-12-12，本机 DSH 0.2.2-rc.5（Electron 0.2.2-rc.5）：

- 插件行 `active`，状态文件 `installed: true`、`method: "prototype-descriptor"`；
- 真实请求持续计数；`lastRequest.bytes` 曾达 **122 MiB**，裁剪后回落到 ≈6.4 MiB；
- 真实会话回归：`session-ddfb9598` 的尾部片段 37 处违规 → 0，33 处 `missing-result`；
- 测试：逻辑 25 项、挂载 18 项、裁剪 6 项、预算 1 项、真实片段回归、500 例模糊测试全通过。

## 限制

- 只修请求不改历史；同一会话每次请求都会重新兜一次。
- 裁剪是有损的：被裁掉的工具结果/图片模型看不到。长会话仍应 `/compact` 或新开会话。
- 合成结果是有损的：那条工具的真实输出本来就不在请求里。
- 一旦裁剪或修复，该请求前缀与上一轮不同，prompt 缓存会从改动点失效。
- 上游若在 DSH 之后再次截断历史，本插件看不到也管不了；只能把预算压到它不会截断的范围。
- 依赖内部方法名 `adapterStream`；DSH 若改名，插件行会 `failed`，请求本身不受影响。
- 同一 assistant 内重复 `callId` 无法修（适配器会先拒绝），只记录 `duplicate-call-id` 异常。
- 原型级安装是进程级副作用；对当前单服务应用无碍。