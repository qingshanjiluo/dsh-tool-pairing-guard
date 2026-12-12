# tool-pairing-guard

给 DSH 出站请求做的**最后一道兜底**：先把过大的请求体裁到预算内，再把「工具调用 / 工具结果」的配对修好。
健康请求**零改动**（同一对象、不复制、不加消息，prompt 缓存前缀不受影响）。

> 作者：最中幻想 · 微信 **andyloveanny**
> 版本 **0.4.0** · 实测基线 DSH Desktop **0.2.2-rc.5** / Windows / profile `desktop`

## 它修的两类发送期失败

| 失败 | 触发条件 | 典型报文 |
|---|---|---|
| 配对拒绝 | assistant 的 `tool_use` 后紧跟的不是它的 `tool_result` | `messages.1329.2: tool_use ids were found without tool_result blocks immediately after: call_...` |
| 读取超时 | 请求体超过网关硬上限 | `408: {"message":"Timed out while reading request body"}` |

两类都发生在**发送阶段**：同一个请求重发必然再失败，DSH 把它当可重试错误只会白等。

## 为什么修在适配器边界

DSH 每一步都从持久会话日志重建请求并**深冻结**，插件不能改写历史；`llm/stream` 只能包住返回的流，改不了入参。
最后一个仍拿到普通请求对象的边界是 LLM 服务的适配器分派（`adapterStream`）。本插件包装它，在**副本**上修好后交给原方法，其余 `llm/stream` 监听器照常运行。

## 第一步：请求体预算

实测 `api.dshapi.icu`（`dsh` / `guan` 路由）：**8.00 MiB 通过，8.10 MiB 在约 60 秒后返回 408**；
同一请求体在 `s3.ink`、`gs.mfawa.top` 上 9 MiB 仍可通过（只是慢）。

超预算时按以下顺序裁剪，**最新的 `keepRecentMessages` 条消息永不动**：

1. 旧工具结果 → 换成简短占位文本，`toolCallId` 保留（配对不破）
2. 旧图片 → 换成确定性文本占位（单张按 `imageEstimateBytes` 计入预算）
3. 丢弃整段旧消息 → 从开头裁，第 1 条留作锚点，随后由配对修复收尾

估算按 UTF-8 字节计算，文本额外留 5% 转义余量，因此在中文内容上不会低算。

每条路由可单独设预算，其余回落到 `maxRequestBytes`：

```yaml
providerBudgets:
  deepseek-account: 1048576   # 严格 Messages 路由收紧，避免上游截断落在工具轮中间
```

## 第二步：配对修复

按 wire 顺序扫一遍，遇到「有 call 无 result」或「有 result 无 call」就补/删，只为真正断掉的那一轮补一条合成结果；
正常轮次、真实结果、合并后的 assistant 都不会被动。

## 配置（全部有默认值）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `maxRequestBytes` | `7340032`（7 MiB） | 请求体上限；`0` 关闭裁剪 |
| `keepRecentMessages` | `12` | 最新保留条数，永不被裁 |
| `imageEstimateBytes` | `1572864` | 单图按此字节数计入预算 |
| `maxRequestImages` | `8` | 单请求图片上限，超出从最旧丢；`0` 不限 |
| `providerBudgets` | `{ deepseek-account: 1048576 }` | 按路由覆盖预算 |
| `dryRun` | `false` | 只报告、不修改 |

完整契约见 [SPEC.md](SPEC.md)，实现细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 安装（bundle 形态）

包内自带 `cordis.patch.yml`，`package.json` 用 `dsh.bundle.patch` 声明，装进 profile 即自动插入装配层：

```powershell
$profile = "$env:USERPROFILE\.dsh\profiles\desktop"

# 1) 链接成本地包
cmd /c mklink /J "$profile\node_modules\@local\dsh-tool-pairing-guard" "G:\tool-pairing-guard"

# 2) profile 的 package.json
#    dependencies += "@local/dsh-tool-pairing-guard": "link:G:\\tool-pairing-guard"
#    bundles      += "@local/dsh-tool-pairing-guard"

# 3) 重启宿主（Node 侧改动）
```

已装后的验证：

```powershell
# 诊断状态文件（插件 apply 时写）
Get-Content "$env:USERPROFILE\.dsh\tool-pairing-guard-status.json"
```

## 自检

```powershell
cd G:\tool-pairing-guard
node test\check.mjs
# ok: 25 checks passed
```

覆盖：占位文本与 token 逐次应用、`dryRun` 只报告、修复幂等、非列表消息不动、不可用 callId 报告、
重复 callId 报告、孤儿结果可保留、多余 role 结束轮次、原消息对象复用、每次修复只补一条合成结果、
user 轮之后的真实结果保留、合并 assistant 之后的结果保留、部分应答的合并对修复。

## 边界

- 只作用于**出站请求**，不改会话日志、不改适配器重试策略、不改 `llm/stream` 的返回流。
- 健康请求零改动，因此不会影响 prompt 缓存命中率。
- 裁剪只影响请求侧，会话历史完整保留。

## License

MIT · Copyright (c) 2026 最中幻想（WeChat: andyloveanny）