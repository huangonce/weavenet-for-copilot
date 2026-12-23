# WeaveNet for Copilot

在 GitHub Copilot Chat 中使用你自己的 Relay 中转站。支持 Chat Completions、Responses 和 Anthropic Messages 三种 API，可同时启用多条连接，并提供连接测试、缓存诊断和可选的视觉代理。

如果只需接入一个标准网关，也可以直接使用 VS Code 内置的 [Custom Endpoint](https://code.visualstudio.com/docs/agent-customization/language-models#_add-a-custom-endpoint-model)。

## 快速开始

需要 VS Code 1.116.0 或更高版本。

1. 安装扩展，在命令面板运行 `WeaveNet: 新建 Relay 连接`。
2. 依次填写连接名称、Base URL、API 类型和 API Key。
3. 在 Copilot 的模型选择器中选择带 `[WN]` 前缀的模型。

Base URL 填 API 根路径，例如 `https://relay.example.com/v1`。扩展不会自动补 `/v1`。远程地址必须使用 HTTPS，只有 localhost 和回环 IP 可以使用 HTTP。地址不能包含用户名、密码、查询参数或片段。

| API 类型 | 请求端点 | 认证方式 |
| --- | --- | --- |
| `chat-completions` | `/chat/completions` | `Authorization: Bearer` |
| `responses` | `/responses` | `Authorization: Bearer` |
| `messages` | `/messages` | `x-api-key` |

## 使用范围

| 入口 | 说明 |
| --- | --- |
| Copilot Chat 与本地 Agent | Agent 模式只显示声明了工具调用能力的模型 |
| Copilot Agent Host | 通过 VS Code 的 BYOK 桥接使用，受宿主版本、组织策略和 `chat.agentHost.byokModels.enabled` 设置影响 |
| 其他 VS Code 扩展 | 通过语言模型 API 选择供应商 `weavenet` |

独立的 Copilot CLI、Claude Code、Codex 和云端 Agent 不读取本扩展的连接设置。

## 命令

命令面板中的入口：

- `WeaveNet: 新建 Relay 连接`
- `WeaveNet: 管理 Relay 连接`
- `WeaveNet: 刷新模型`
- `WeaveNet: 测试 Relay 连接`
- `WeaveNet: 打开缓存诊断面板`
- `WeaveNet: 查看缓存统计`
- `WeaveNet: 打开设置`
- `WeaveNet: 显示调试日志`

编辑、复制、删除连接，管理密钥，刷新元数据，选择视觉代理模型和对比输入 Token，都在“管理 Relay 连接”菜单中。

## 连接与模型配置

所有连接同时启用，每个模型只向其所属连接发送请求。刷新模型只读取 `/models`，不产生生成费用。某条连接刷新失败时，会继续使用它上次成功获取的目录。

新发现的模型沿用连接的 API 类型，扩展不会根据模型名称猜测协议。同一 Relay 混用多种协议时，请在 `weavenet-copilot.profiles` 中为对应模型指定 `apiType`：

```json
{
  "weavenet-copilot.profiles": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "name": "Work Relay",
      "baseUrl": "https://relay.example.com/v1",
      "apiType": "responses",
      "excludeModels": ["embedding"],
      "models": [
        {
          "id": "company-claude",
          "apiType": "messages",
          "toolCalling": true,
          "imageInput": true,
          "thinking": true,
          "claude": { "thinkingMode": "adaptive" }
        }
      ]
    }
  ]
}
```

连接的 `id` 由扩展生成，请通过命令新建连接，再编辑生成的配置。

连接还支持：

- `includeModels`、`excludeModels`：用正则表达式筛选模型。
- `requestHeaders`：附加请求头，以普通设置保存，不要填写密钥。认证和协议相关的请求头由扩展管理。

### 模型字段

`models` 可以覆盖已发现的模型，也可以添加目录中没有的模型。除 `id` 外都可以省略，只有填写的字段会生效。

| 字段 | 作用 |
| --- | --- |
| `name` | 显示名称 |
| `apiType` | 覆盖连接的 API 类型 |
| `toolCalling`、`imageInput`、`thinking` | 工具调用、图片输入和推理能力 |
| `contextWindow` | 输入与输出合计的总窗口 |
| `maxInputTokens`、`maxOutputTokens` | 输入、输出上限 |
| `openai`、`claude` | 对应协议的可选能力，见下表 |

多数可选参数只有在声明支持后才会发送。启用以下能力前，请先确认 Relay 支持。

| `openai` 字段 | 作用 |
| --- | --- |
| `reasoningEfforts`、`defaultReasoningEffort` | 可选的思考档位和默认档位 |
| `reasoningSummary` | 请求推理摘要，仅用于 Responses |
| `encryptedReasoning` | 请求并在后续轮次回传加密推理，仅用于 Responses |
| `replayReasoningContent` | 在后续轮次回传推理正文。DeepSeek 思考模型配合工具使用时需要开启 |
| `sampling`、`samplingEfforts` | 是否允许 `temperature` / `top_p`，以及允许的思考档位 |
| `tokenLimitField` | 输出上限字段：`max_tokens`、`max_completion_tokens` 或 `omit` |
| `strictTools`、`parallelToolCalls` | 严格工具参数和并行工具调用 |
| `developerRole` | 使用 developer 消息。Responses 默认开启，不支持时设为 `false` |
| `assistantPhase` | 设为 `false` 时，不向 Responses 回传消息阶段 |
| `promptCacheKey`、`promptCacheTTL`、`promptCacheDiagnostics` | 缓存选项，见“提示词缓存” |
| `tokenCounting` | 支持 `/responses/input_tokens`，用于手动对比 Token |
| `store` | Chat 请求中发送 `store: false`。Responses 始终发送 |
| `clientRequestId` | 发送客户端请求 ID，便于排查问题 |
| `imageCompatibility` | 旧网关不接受标准图片格式时设为 `legacy-relay` |

| `claude` 字段 | 作用 |
| --- | --- |
| `thinkingMode` | `adaptive` 或 `manual`，按模型支持的模式填写 |
| `reasoningEfforts`、`defaultReasoningEffort` | 可选的思考档位和默认档位 |
| `sampling` | 非思考请求是否允许采样参数 |
| `forcedToolChoice` | 是否支持强制工具调用 |
| `automaticCaching` | 是否支持顶层自动缓存 |

### 上下文大小

可用输入超过 128,000 tokens 的模型，会在模型菜单中显示“上下文大小”。档位包含预留的输出空间，总窗口最高为 1M。例如总窗口达到 1M、预留 128,000 输出的模型可选 256K、512K 和 1M。

模型没有提供上限时，默认使用 128,000 输入和 16,384 输出，可通过 `weavenet-copilot.maxInputTokens` 和 `weavenet-copilot.maxOutputTokens` 调整。Agent Host 是否应用所选档位取决于宿主。

## 提示词缓存

缓存由 Relay 和上游模型服务处理，扩展负责发送相应参数并保持请求前缀稳定。

- **Chat Completions 和 Responses：** 为模型设置 `openai.promptCacheKey: true`，或填写 `weavenet-copilot.openaiPromptCacheKey` 后，才会发送缓存键。
- **Claude：** 默认添加缓存断点。模型声明 `claude.automaticCaching: true` 时改用顶层自动缓存。有效期由 `weavenet-copilot.claudePromptCachingTTL` 设置。
- **保留时间：** Responses 模型可将 `openai.promptCacheTTL` 设为 `30m` 或 `12h`，启用前请确认计费规则。

缓存诊断面板按连接和模型显示请求命中率、输入复用率和逐笔用量。`–` 表示上游没有返回该数据，不代表没有命中。统计只保存在当前扩展宿主的内存中，重启后重新累计。

需要排查 Responses 未命中的原因时，可为模型设置 `openai.promptCacheDiagnostics: true`，并开启 `weavenet-copilot.debug`。

## 视觉代理

纯文本模型可以借助另一个已安装的视觉模型处理图片。该功能默认关闭：

1. 在“管理 Relay 连接”菜单中选择视觉代理模型。
2. 开启 `weavenet-copilot.visionProxyEnabled`。

图片及相关的用户文本、工具结果会发送给所选视觉模型的提供方，可能单独计费。扩展不会自动换用其他模型。原生支持图片的模型直接接收图片，不经过代理。

每个请求最多 8 张图片，单张不超过 10 MiB，合计不超过 20 MiB。

## 模型元数据

扩展默认使用 OpenRouter 的公开目录补充 Relay 未提供的模型能力和参考价格。Relay 数据和你的配置始终优先，实际费用以 Relay 为准。关闭 `weavenet-copilot.modelMetadataEnabled` 后不再使用该目录。

## 常见问题

**模型列表为空，或提示返回了网页**
检查 Base URL 是否为 API 根路径，通常需要包含 `/v1`。然后运行 `WeaveNet: 测试 Relay 连接`。测试会对每种已配置的 API 发送极小的请求，可能产生少量费用。

**Agent 模式中看不到模型**
确认 Relay 在 `/models` 中声明了工具调用能力，或为该模型设置 `"toolCalling": true`。

**提示模型连接已更改**
地址、密钥或模型配置发生了变化。请刷新模型并重新选择。更换 Base URL 后需要重新填写 API Key。

**提示需要新开会话**
切换模型、协议或密钥后，原有的推理和工具历史可能无法继续使用。编辑或裁剪历史消息也可能触发此提示。

**响应中断或返回 502**
聊天请求不会自动重发，以免重复计费。只有 Relay 明确表示不支持流式时，才会改用非流式再请求一次。请开启 `weavenet-copilot.debug`，通过 `WeaveNet: 显示调试日志` 查看状态码和请求 ID。日志不记录 API Key、提示词或工具参数。

## 工作区信任

连接、视觉代理和元数据开关只能在用户级设置中配置。工作区未受信任时，VS Code 还会忽略工作区对协议版本、缓存键、模型前缀、Token 上限和模型能力等设置的修改。

## 隐私

API Key 保存在 VS Code SecretStorage 中。扩展不收集遥测数据。对话、代码、工具结果和图片会发送到你配置的 Relay 及其上游服务。详见 [隐私说明](PRIVACY.md)。

## 开发

```bash
npm ci
npm run check             # lint、类型检查和单元测试
npm run test:agent-host   # Agent Host 契约测试，可离线运行
npm run test:integration  # 在隔离的 VS Code 中测试
npm run benchmark         # 本地 CPU 基准，不联网
```

`test:integration` 可通过 `VSCODE_VERSION` 指定版本，或通过 `VSCODE_EXECUTABLE_PATH` 使用本机的 VS Code。设置 `VSCODE_TEST_VSIX` 可直接测试已打包的安装文件。

Agent Host 契约测试使用 `test/integration/fixtures/vscode-agent-host` 中固定的 VS Code 源码，加载前会校验 SHA-256。

界面翻译位于 `l10n/` 和 `package.nls.*.json`，单元测试会检查翻译是否完整。

发布步骤：

1. 更新 `package.json`、`package-lock.json` 和 `CHANGELOG.md` 中的版本。
2. 推送到 `main`，等待 CI 通过。
3. 推送 `v<版本号>` 标签，流水线会重新检查、打包并发布到 Marketplace。

问题反馈见 [SUPPORT.md](SUPPORT.md)，版本变化见 [CHANGELOG.md](CHANGELOG.md)。
