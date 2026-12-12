# Change Log

## Unreleased

## 1.3.2 - 2026-12-12

- 加快本地 token 估算、模型目录匹配和缓存面板刷新。多个连接可复用同一份公开模型目录的索引。
- 减少大工具参数、图片和长会话的重复复制与解析。Claude 在校验历史签名时同步生成本轮摘要，Responses 可复用已验证的回放数据。
- 加快三种协议的 SSE 事件解析。取消请求后停止分发已排队的事件，避免继续交付工具调用。
- 拒绝损坏的 UTF-8 数据、冲突的回放身份和与可见历史不一致的工具参数。修复部分异常响应导致的重复请求。

## 1.3.1 - 2026-12-12

- 刷新模型目录时，聊天和输入 token 计数会核对所选上游模型，避免名称中的协议后缀导致请求发往其他模型。
- 升级后，若同名多协议模型或带协议后缀的模型失去原选择，请在模型列表中重新选择。视觉代理使用这类模型时也需在管理菜单中重选。
- Chat 遇到冲突的选项索引或工具调用 ID 时拒绝整批工具。认证、额度和模型错误会保留原始失败，避免误触发非流式重试。
- Responses 校验工具名称、响应 ID、错误事件和完成数据，拦截互相矛盾的工具调用与会话回放。
- Claude 校验工具参数、块索引、结束顺序和思考签名，避免丢失参数或在结束后交付工具。
- 缓存读取量超过总输入时，宿主用量、诊断面板和调试日志统一将该值视为缺失。

## 1.3.0 - 2026-12-12

本次 Marketplace 更新包含 1.0.1 至 1.2.0 的改动。

- 通过「WeaveNet: 打开缓存诊断面板」按线路对比请求命中率、整体输入复用率和命中时复用率，展开查看逐笔用量。
- 同一模型新增另一种协议时，原协议的缓存统计保持连续。模型 ID 中的协议后缀也能正确区分。
- 修复工具参数交付、历史续接、凭据迁移和图片预算问题。可验证的 1.0.0 签名历史可在原连接中继续使用。
- 扩展三协议异常事件和多轮对话回归。安装包在最低支持版、1.149.0 和最新稳定版 VS Code 上分别验证。

## 1.2.0 - 2026-12-12

- 新增缓存诊断面板，可按线路对比最近 5、20、100 次和全部成功请求，查看每笔缓存读写、未缓存输入及上游诊断原因。

## 1.1.0 - 2026-12-12

- 统一三种协议的工具交付与回放校验。已确认工具参数作为最终上报和历史续接的共同来源。
- 分开处理连接、目录、会话回放和统计身份，按实际请求的匿名线路隔离缓存统计。

## 1.0.2 - 2026-12-12

- 缓存统计隔离中转地址、凭据和路由请求头。扩大图片预算后可重新生成被截短的描述。
- Chat 非流式回退仅针对明确的流式能力错误。凭据格式升级保留有效离线目录，重复模型声明保留匹配的扩展字段。

## 1.0.1 - 2026-12-12

- 修复模型显示名、其他模型声明和缓存诊断开关影响工具历史续接的问题，兼容可验证的旧版回放。
- 保护 Responses 已确认的工具参数，兼容空加密字段。Claude 拒绝错位的工具参数增量。
- 清除连接密钥后保留凭据绑定保护，迁移失败时保留其他窗口的并发修改。

## 1.0.0 - 2026-12-12

本次 Marketplace 更新包含 0.9.8 至 0.10.1 的改动。

- 三种协议统一检查工具完整性、拒答和截断边界，补充中转站返回互相矛盾的完成信息时的保护。
- 通过「WeaveNet: 查看缓存统计」查看请求命中、输入复用、缓存读写和缺失数据。可按模型启用 Responses 缓存差异诊断。
- 升级时将旧密钥绑定到当前中转地址。地址更改后需要重新设置密钥。补齐跨版本迁移和多个宿主同时运行时的回归测试。
- 增加 Agent Host 选模、上下文预算、图片和推理续接验证。支持范围与配置要求见 README。

## 0.10.1 - 2026-12-12

- 通过固定的 VS Code 源码验证 Agent Host 模型枚举、上下文总预算和模型可见性。
- 安装包回归覆盖系统指令、带图工具结果和对话内推理档位变更。

## 0.10.0 - 2026-12-12

- 新增缓存统计命令，按连接、模型和协议统计请求命中率、输入复用率和缺失计数。
- Responses 可在明确配置后请求缓存差异诊断与保留时长。按能力统一解析请求参数。

## 0.9.9 - 2026-12-12

- 细分 Responses 截断和 Claude 拒答，提示有状态请求需提供完整历史。连接测试检查流式结束原因。
- 视觉代理筛选排除明确禁用图片的模型。OpenRouter 目录全量解析失败时保留上次有效缓存。

## 0.9.8 - 2026-12-12

- Chat Completions 在流正常结束后交付工具，拒绝跨帧重复调用和冲突终态。Responses 同时检查响应与工具的完成状态。
- 连接密钥与中转地址绑定，模型编辑保留暂不支持的声明及扩展字段。
- Claude 无参工具回放沿用初始输入，按明确的模型能力选择思考模式。

## 0.9.7 - 2026-12-09

- 连接管理保留其他原始配置，批量清除仅处理确认时选中的连接及密钥。
- Chat Completions 在交付工具调用前验证整批 ID。Responses 按输出项和内容位置合并增量与完成快照，支持末帧中的可见推理摘要。
- Responses 默认将开头的系统指令放入首条 `developer` 消息。开启 `debug` 后可按请求 ID 对比脱敏的前缀摘要，查看 SSE 事件顺序和完成事件中各类输出的数量。
- 逐请求推理档位与模型能力不匹配时，使用界面选择的有效档位。
- 连接测试识别单 token 探针的正常截断，校验 Responses 响应结构，并优先选择支持输出限额的模型。

## 0.9.6 - 2026-12-03

- 兼容 VS Code 1.149.0：Agent Host 契约测试固定到 1.149.0 官方源码，并验证三协议经桥接后在上游报告缓存命中时保留 `cached_tokens`。

## 0.9.5 - 2026-11-30

- 将历史评估、计划和审查文档移到 `docs/`，同步更新 README 链接和 `.vscodeignore`；这些文档仍不进入发布包。
- 补充命令处理器、管理菜单分发、初始连接提示和严格 JSON Schema 边界的测试，`connectionCommands.ts` 语句覆盖率约 62% 提升到约 85%，`schema.ts` 提升到约 100%；覆盖率阈值同步上调，防止回退。
- 将 visionProxy 的 UTF-8 截断工具抽到 `src/utf8.ts` 并补充直接测试；宿主私有 API 访问集中到 `src/copilot/hostApi.ts`。
- 开发依赖更新到各自范围内的最新版本，并将 `@vscode/vsce` 升到 4.x；打包文件清单与 3.x 完全一致。开发依赖的 npm 审计提示从 26 项降到 2 项（均为打包工具的传递依赖，不进入发布包），生产依赖仍为零。
- 声明受限模式与虚拟工作区支持：未受信任的工作区不能通过工作区设置改变 API 版本、缓存键、模型前缀、Token 上限和能力开关；新增清单测试，防止新增的可覆盖设置漏掉受限声明。
- 启用类型感知的 ESLint 规则并清零 49 项发现；`scripts/` 与 `test/integration/` 也纳入 lint。

## 0.9.4 - 2026-11-30

- 修正 Claude 流式响应中无参数工具调用失败的问题：上游只发送空的 `input_json_delta` 时，沿用 `content_block_start` 中的初始输入，不再报告无效工具参数。
- 仅当 `anthropicVersion` 为 `YYYY-MM-DD` 日期格式且不早于 2026-10-21 时才省略 `temperature/top_p`；非日期格式的值不再被字符串比较误判。
- 补齐 5 个文件的末尾换行，并新增 `.gitattributes` 固定仓库文本文件为 LF。

## 0.9.3 - 2026-11-30

- 模型名称默认使用 `[WN]` 前缀，例如 `[WN] GPT-6.2 Astra`。模型说明和思考工作量提示支持简体中文，档位值保留 Low、Medium、High、Extra High 和 Max 等英文名称。
- Copilot Chat 的长上下文模型可选择默认窗口、可用的 512K 中间档和最大窗口。输入加预留输出最多为 1,000,000 tokens，并遵守模型或用户设置的更低上限。
- 修正模型卡缓存读写参考价的浮点尾数。支持 OpenRouter 按输入长度分档的报价，可悬停中间档位查看对应费率。

- 图片 Base64 解码复用新分配字节的 Uint8Array 视图，减少一次完整复制；视觉缓存描述每组只验证、解析和计量一次，历史描述保持原始字节。
- 删除无消费者的模型刷新入口和重复保存的连接状态，三协议共用响应上下文类型；协议测试仅复用纯装配，保留各套件默认值和全部断言。
- 集成宿主回归在同一 suite 中复用一次已校验的官方桥接装载，保留缺失、损坏缓存的失败检查。

## 0.9.2 - 2026-11-09

- 修正思考参数优先级：有效逐请求值覆盖宿主自动填入的默认配置；显式 `includeEncryptedThinking: false` 不再返回协议或视觉回放载体，新增三协议与视觉真实宿主 RPC 回归。

- 接通 Agent Host 的 `modelConfiguration.reasoningEffort` 和逐请求输出上限、采样参数；保留直接 LM API 兼容、模型能力及 API 版本约束。
- 协议与视觉历史使用有界、版本化 opaque reasoning 载体跨越 Agent Host Responses 桥接；恢复后仍验证身份、结构和容量，不把内部封装转发为上游 reasoning。
- 确定截断及不支持的 Claude 暂停续接显式失败，LM 流保留部分文本但不发布未完成工具，避免宿主误报正常完成；当前 Agent Host 错误路径仍会丢弃其部分输出。
- 新增固定官方源码、SHA-256 校验和离线缓存的 Agent Host 契约测试，并纳入 CI/发布；真实宿主生产 provider 覆盖三协议完整桥接往返、输出限制、签名/加密 reasoning/phase、视觉缓存丢失与截断失败，明确缓存统计仍受宿主限制。

## 0.9.1 - 2026-11-09

- 三协议服务端用量经 `usage` 数据响应回传给 VS Code，接入 Agent Host BYOK 用量通道；累计事件仅合并一次，缓存计数与未知值保持原语义。助手历史回放忽略统计数据，避免作为非图片附件被拒绝或发送给模型。

- 视觉代理加入源回合任务上下文和按 callId 的图片分组，保留多图编号与原位置；同组一次识图，不再拒绝合法多工具图片。
- 视觉描述与本地计数统一使用每图 1024 token 的保守预算，新描述另受目标输入窗口和剩余空间约束；正常输出截断不再因内部取消清理而丢失已生成内容。
- 成功的视觉描述随宿主会话 metadata 回放，按连接、凭据、模型、指令、原图和归属匹配；缓存丢失后无需重新识图，历史描述保持原文以兼容签名前缀。原图不由扩展持久化。

- 合并完整响应与公开元数据的有界正文读取、Relay 请求选项、消息角色转换及宿主 thinking 能力检测；连接状态重置与 URL 输入复用既有方法，删除重复配置常量和单调用转发层。
- Responses/Claude 只使用协议层已完成的原生回放结果，移除 provider 的备用拼装、重复工具解析和无消费者的推理条目回调；工具整批发布、取消及截断处理继续保留。
- 模型目录统一执行一次元数据补充与过滤；工具 Schema 复用已计算的 JSON 字节数，原生图片校验不再计算仅视觉代理缓存需要的哈希，缓存键保持一致。
- 删除已被连接测试覆盖的独立 Responses 探测脚本，移除旧的自动协议推断；额度错误分类与结构化错误详情统一调用已有方法。
- 启动迁移只写回必要的旧字段转换，不再用运行时过滤结果覆盖用户配置；无效或未知模型条目和自定义字段保留原值，单条无法迁移的声明不影响其他模型。
- Claude 工具调用统一在响应终止后校验并发布，要求明确的 tool_use 停止原因、已关闭的内容块及合法参数；保留 [DONE] 结束标记兼容，但缺失或未知停止原因不发布工具。截断响应保留文本，不提前解析半截工具 JSON，也不自动重试。
- OpenAI Chat 工具参数严格按增量追加，移除前缀相似即视为累计快照的猜测，修复合法嵌套 JSON 被拼坏的问题，保留 Unicode 与累计字节边界。
- 连接测试绑定配置与凭据变更，失效任务不再继续后续探测或写回成功；过期调用不会取消当前有效测试，诊断删除与写入按序执行。测试模型复用实际目录过滤与能力合并，同协议优先选择支持输出上限的模型。模型枚举在最终异步密钥查询后遵守取消和绑定修订。
- Schema 清理保留 $id 的引用语义；严格转换补齐格式与公开容量限制，对不支持或不能安全确认的约束沿用非严格模式而不删除原约束。
- 统一 token 预算的正整数归一化，异常配置、目录及旧快照预算使用既有默认值，避免归零或阻断整个模型列表。
- 显式使用 Claude API 2026-10-21 或更新版本时省略已移除的 temperature/top_p；默认 API 版本保持 2023-06-01。
- 连接测试的进度、成功与失败提示显示实际连接名称，避免把插件品牌 WeaveNet 误认为目标 Relay；详情保留主机、HTTP 状态和安全的端点路径。
- 模型目录返回 HTML、空正文或损坏 JSON 时提供具体诊断，HTML 页面提示检查 API Base URL（例如 New API 需要 `/v1`）和登录/网关拦截；保留响应类型与请求 ID，不记录正文，不重试解析失败或自动改写路径。

## 0.9.0 - 2026-10-19

- 修复异步连接变更竞态：聊天读取密钥及准备请求后复用配置/凭据一致性校验，避免组合旧地址与新密钥；晚到的本地目录恢复不再覆盖新配置已完成的刷新。
- 外部视觉目录复核等待支持当前请求取消，取消后及时释放等待监听器，共享复核仍可服务其他请求。
- 严格工具 Schema 按官方支持子集判定；无法安全转换的组合/条件约束保留原 Schema 并使用非严格模式，避免自动封闭对象改变合法参数语义。
- Responses 的 arguments.done 与 output_item.done 统一在有效完成时按工具身份收尾，消除重复回调、参数解析和用量统计；截断响应保留文本，不解析或发布未完成工具，完整事件校验及原子工具发布保持不变。
- Claude 签名前缀改为单次遍历与增量哈希，历史指纹格式不变；保留系统提示、工具、此前消息及签名内容的完整性验证。
- OpenRouter 缺少合法 data 数组的响应不再覆盖已有目录缓存；空值、非法类型或溢出的参考价格保持未知，合法零价与空目录仍正常接受。
- Claude 接入共享传输诊断并读取原生 request-id；调试请求摘要复用传输层字节统计，减少重复序列化，不增加外发请求或正文日志。
- 工具 Schema 清理改为按语义遍历，保留 properties/$defs 等映射里的业务键和 enum/const/default/examples 数据，修复名为 errorMessage、$schema 等合法参数被误删的问题。
- 用量日志按请求一次结算，累计值覆盖而不累加，缺失值保留未知；补充 OpenAI cache_write_tokens 与 Claude 5m/1h 缓存写入细分，避免缓存命中和输入总量误报。
- 明确声明 claude.automaticCaching 的模型采用顶层 cache_control，同时关闭显式块断点；其他 Relay 保持原有缓存方式。删除 gpt- 名称缓存键猜测，改为模型能力或显式自定义键，false 始终否决。
- 统一 Claude system 的文本块格式，修复仅开关缓存就因前缀指纹变化而误拦截签名思考续聊的问题；签名数据与真正的前缀变化校验保持不变。
- 管理菜单新增输入 Token 对比：为明确支持的 Responses 模型调用 /responses/input_tokens，对比手动样本文本与本地估算；不读取会话、不自动校准、不增加日常聊天前置请求。
- 同值目录与无关元数据刷新不再重复通知模型选择器或清空视觉缓存；连接健康状态仍独立更新。Token 估算的字符串快速路径也会遵守取消。
- 固化已安装 VSIX 回归：CI 只打包一次，最低和最新宿主安装测试同一产物；发布测试其将要发布的同一文件。隔离用户与扩展目录，三协议 Schema、自动缓存与手动计数纳入真实宿主回归。
- 真实宿主回归补齐已注册模型的 sendRequest/token 计数、三协议工具与 reasoningEffort、签名状态 RPC 跨轮回放、CRLF/分片 Unicode、取消及失败单 POST；使用独立测试扩展承载注册，不改变生产清单。安装后的 VSIX 已在 Linux VS Code 1.116.0 与 1.142.0 验证。
- 修复宿主回归发现的 Claude 空成功流自动重发问题：空流、心跳流和截断响应直接报告错误，不再尝试第二次非流式生成；同一次请求返回完整 JSON 的兼容处理保留。
- 优化 OpenRouter 元数据匹配：每批构建大小写规范化的完整 ID / 裸 ID 索引，替代逐模型全目录扫描；保留完整 ID 优先、裸 ID 歧义拒绝和已有能力覆盖规则，不引入跨请求缓存。
- 优化 Chat 工具参数流：普通增量分片只计量新增 UTF-8 字节，避免反复扫描/展平累计字符串；保留完整快照处理、4 MiB/512 调用上限，并正确计量跨分片的 Unicode 代理对。
- 新增 npm run benchmark 本地 CPU 基准，覆盖目录匹配、大小工具参数与文本计数；校验输出并记录预热后中位数，不作为 CI 耗时门槛。
- 删除已替代的 createProfile/switchProfile/setDefaultConnection 命令、旧宿主选项别名、Provider 转导出与无调用辅助函数；移除最早期全局连接格式的启动自动重置，保留当前连接/密钥/目录的数据升级迁移。旧快捷键与脚本需改用 addConnection/manageConnections。
- 精简模型准备与刷新：一次枚举按连接复用配置和展示上下文；公开元数据更新只重组已验证的本地目录，不再拉取所有 Relay 或重复强刷；请求专用设置变化不再清理视觉缓存或触发目录枚举。
- 新增、编辑连接的网络刷新移出写事务，慢 Relay 不再阻塞后续配置修改；刷新异常保留已成功保存的配置和密钥。
- 统一 npm run check，移除 CI 与发布中的重复编译；发布使用同一个已验证 VSIX，本地发布命令改为 npm run publish:marketplace -- <VSIX 路径>。
- 收窄工具缓冲保护为实际调用数量和累计字节，不再限制索引必须小于 512；移除空成功流触发第二次生成的猜测性兜底，仅保留明确拒绝流式时的一次非流式降级。
- 合并三种协议重复的 SSE 读取循环与响应生命周期；按 WHATWG 规则处理 CRLF/CR/LF、跨分片 UTF-8、多行 data 和 EOF，修复 CRLF 事件误拆，并丢弃没有最终空行的未完成事件。
- 为 Chat 流中未完成的工具调用增加本地累计 4 MiB、512 个调用的资源边界，避免多个小事件绕过单事件限额；该上限是扩展保护策略，不是上游 API 限制。
- 统一所有模型刷新入口的并发调度与取消监听清理；静默枚举只等待缺少目录的连接，已有目录后台刷新，同一运行时总并发不超过 3。取消后的新刷新不会复用已取消的排队任务。
- 复用 Chat/Responses 工具定义转换与目录、回放、迁移的稳定 JSON 排序；保留协议包装差异和既有快照身份格式。
- 对齐 OpenAI 官方 strict 默认语义：Responses 未启用严格模式或工具 schema 不能安全严格化时显式发送 strict: false，避免服务端自动规范化改变可选参数；兼容的显式严格配置继续发送 true，Chat 保留原省略行为。
- 静默枚举不再等待网络：宿主在启动与 Agent 装配阶段以 `silent` 调用时，先返回已持久化的目录并在后台刷新（目录变化事件会让宿主重新枚举）；只有完全没有本地目录的连接才走一次网络请求，保证首次运行不会为空。
- 模型选择器契约守护：新增测试锁定 `capabilities` 只暴露宿主无需 proposed API 即可读取的 `toolCalling`/`imageInput`（返回 `apiType`/`adaptiveThinking`/`editTools` 会让宿主抛错），并锁定清单不声明 `enabledApiProposals`、保留 `languageModelChatProviders` 的管理命令入口。
- 可发现性：`keywords` 增加 `language-models`，使“Chat: Manage Language Models”的 Install Model Providers（`@tag:language-models`）能检索到本扩展；README 补充 Agent 模式工具调用能力与 BYOK 相关宿主设置。
- 新增 `LANGUAGE_MODEL_PROVIDER_ASSESSMENT.md`：记录 1.116.0→1.141.0 的 provider 契约对照、宿主实现证据（无门槛字段、会让宿主抛错的 proposed 能力、`managementCommand` 在两个版本均已弃用）以及迁移到 `configuration` 的取舍与触发条件。

## 0.8.0 - 2026-10-09

- 运行时统一使用 apiType，移除 protocol/route/openaiApi 的重复 API 表达；同一 ID 的 Chat、Responses 和 Messages 变体分别保留。
- 每条连接只维护一份成功发现的 directory；v3 快照不再重复保存路由分组和最终模型列表。在线刷新与离线恢复共用目录组装，固定模型和能力覆盖由当前配置重建。
- 旧字段解释集中在升级边界，凭据绑定的 v2 快照可转换为 v3；不恢复无法验证身份的 v1 数据。保留串行写入/删除、迁移回滚、凭据隔离、视觉代理、可选元数据及协议状态回放。
- 修正旧快照身份的历史规范化，包含上下文档位排序/去重、模型 ID、能力、过滤和请求头；旧单 API 目录恢复时补齐已配置变体及元数据。能力覆盖合并后重新验证 effort 默认值，避免保留已排除的继承值。

- 完成剩余文档一致性修复：签名历史保存实际请求前缀并在续接前校验 system/tools/此前消息；缓存断点移动不影响校验，业务 cache_control 保留。旧无指纹状态需新开会话。
- Claude 采样、强制工具使用显式能力，adaptive 支持强制工具时保留思考；effort 使用专属五值集合。OpenAI Chat/Responses 共用采样能力与档位限制，未知能力不盲目继承全局采样。
- model_context_window_exceeded 按截断处理，避免发布未完成工具；修正工具图片按 Base64 计数和 manual 思考漏计。
- 原生模型目录支持有界同端点分页；标准图片移除私有 media_type，保留输出上限/推理/缓存参数，仅显式 legacy-relay 开启旧兼容策略。Responses 推理摘要默认省略，仅在已声明支持的推理模型启用。

- 完成四项协议修复：Claude thinking/signature/redacted_thinking 原样跨轮次回放；DeepSeek Chat 可显式回传全部历史 reasoning_content；Claude 支持明确 manual/adaptive 模式和能力匹配的 effort；Responses 保存原始 phase、消息边界及 output item 顺序，不再推断阶段。
- 新协议状态绑定凭据 HMAC、连接配置、模型与 API，通过有界宿主 metadata 传递；拒绝旧无绑定加密工具状态、跨身份状态、工具历史编辑和正文失配。
- 工具发布延后到有效终止和完整批次校验；取消、截断与无签名响应不发布未完成工具。只在 delta 中返回的 Responses reasoning 也会保留到下一轮。
- 推理回传后的 token 估算避免漏计或重复计数；补充真实解析器的两轮/三轮、签名分片、遮蔽块、纯文本阶段、跨身份和错误边界测试。

- 按最新 VS Code、Anthropic、OpenAI 与 OpenRouter 文档复审：区分总上下文与输入预算，预留输出空间；接受宿主合法的 thinking 字符串数组；增加原生 Provider 管理入口。
- 修正同名多协议的主动诊断与离线迁移；异步迁移提交前核对配置和密钥，避免覆盖迁移准备期间的用户修改。
- 原生 Anthropic 目录请求发送版本头，并解析 display_name、独立 token 上限和结构化视觉/手动 thinking 能力；仅支持 adaptive 的元数据不会自动启用手动预算。
- Required 工具模式明确验证工具可用性，Claude 手动 thinking 与强制工具选择冲突时优先满足工具要求；现代 Chat 诊断遵循显式令牌字段，禁用上限的模型不进行无界付费探测。

- 精简连接协议：新增连接默认 apiType 与模型级覆盖，支持 chat-completions、responses 和 messages；模型发现不再按名称猜测协议。
- 删除后台 Responses 自动探测、GET 可用性判断和探测缓存；刷新只读取模型目录，付费测试仅在用户主动触发时运行，并只测试已配置的 API。
- 移除未一致生效的上下文档位和私有 context_window 参数；保留明确的输入、输出上限和思考工作量。
- 常用命令入口收拢为六个，其他管理操作集中到连接菜单；旧命令 ID 与全局能力开关暂时保留兼容。
- 新增可关闭的 OpenRouter 元数据层，视觉代理继续默认关闭。模型明确的 imageInput: false 可以覆盖公开能力补充。
- 迁移旧 route/openaiApi 与全局协议设置，保留连接 UUID、密钥和已验证的模型协议；完整已验证目录迁入新身份以保留离线恢复；没有快照但有密钥时迁移只读一次目录并固化旧 Claude 覆盖，auto 的未验证 OpenAI 模型不再付费探测。迁移失败回滚配置并停止旧规则下的 Provider 激活。

- 宿主兼容：在本机 VS Code 1.116.0 与 1.141.0 上确认原生 thinking 承载可用；宿主缺少该能力时不再让 Messages/Responses 请求整体失败，改为一次性提示并禁用原样回放，Claude 同时关闭原生 thinking、思考文本按普通文本显示，Chat 的工具调用立即发布而不再等待无法完成的回放。
- 隐私：连接诊断的持久化身份只包含规范化后的请求头名称，不再包含请求头取值，避免弱随机的头部凭据成为可离线比对的摘要；升级后旧诊断条目不再命中，重新测试即可生成新条目。
- 密钥：运行时只读取按连接 UUID 保存的密钥，移除按连接名回退；迁移在目标密钥已存在时清理遗留的按名称条目，写入失败时保留源条目以便重试，该连接需要重新填写密钥。
- 推理计数：显式开启回放的 Responses 模型也计入已回放 reasoning 文本，避免续接时漏算；长会话消息数上限由 512 提升到 2048，累计文本、工具 JSON 与部件上限不变。
- 发布与质量门禁：版本号、锁文件与 CHANGELOG 同步到 0.8.0；Marketplace 流水线校验标签、package.json 与 CHANGELOG 版本一致，重复版本明确失败而不是静默跳过；CI 增加最低宿主与最新稳定版两个扩展宿主冒烟任务，类型定义固定到声明的最低宿主版本；覆盖率门槛提高到接近实测值，新增入口接线、Provider 契约、清单与本地化字符串、缺少承载能力时的降级测试，并修正永不生效的 Responses 探测断言。
- 集成冒烟覆盖真实请求：扩展宿主内启动本地 mock Relay，跑通模型目录发现、Chat Completions / Messages / Responses 三条流式请求、流式工具调用发布、Claude 签名思考跨轮次原样回放，以及前缀变化时拒绝发送无效签名、缺少密钥时不发出网络请求。
- 运行时界面文本本地化：新增 `src/l10n.ts` 与 `l10n/bundle.l10n.zh-cn.json`（125 条），界面文案跟随 VS Code 显示语言，未翻译的条目自动回退英文；守护测试校验键与代码引用一一对应、占位符一致且无空值，避免重命名文案后遗留失效翻译。

## 0.7.11 - 2026-08-08

- 修复长回复可能让 VS Code Remote Extension Host 内存持续增长并最终退出的问题：OpenAI Chat Completions、OpenAI Responses 与 Claude Messages 现在通过共享的有界缓冲器批量发布流式文本和思考片段，避免每个 token 都产生一次跨进程进度调用。在一次实测回复中约 7,500 次调用会被压缩为少量有界批次，从而避免宿主达到约 4 GiB 后触发 V8 OOM、日志页面退出和模型重新加载。
- 流式批处理保持文本、思考、元数据与工具调用的原始顺序，并继续及时响应取消；定时发布异常会在当前请求中安全报告，取消后的缓冲内容不会晚到写入。

## 0.7.10 - 2026-08-08

- 修复 Relay 只返回终止标记时聊天静默结束的问题：OpenAI Chat Completions、OpenAI Responses 与 Claude Messages 现在都会把“零文本、零思考、零工具调用”的完成流识别为错误，并提示用户重试；聊天 POST 不会自动重发，避免重复计费或重复执行工具。
- 加固 OpenAI 流式协议处理：SSE 现在按标准事件边界聚合并支持多行 `data` 字段；`length`、`content_filter`、无效或矛盾的 `finish_reason` 会显示明确错误；工具调用仅在终止语义完整且全部参数均为有效 JSON 对象后原子发布，截断流不会泄漏半成品调用。
- 加固 Relay 传输安全：远程连接必须使用 HTTPS，HTTP 仅允许 `localhost`、`127.0.0.0/8` 与 `::1` 回环地址。升级后仍使用远程 HTTP 的连接需要先配置 TLS，否则会被安全拒绝；本机开发 Relay 不受影响。

## 0.7.9 - 2026-08-07

- 加固模型目录快照与 Responses 能力探测缓存：持久化结果现在绑定到连接配置和 API Key 对应的隐私保护身份，修改地址、请求头、模型规则、协议策略或密钥后不会再恢复或复用旧连接的结果；等价请求头会按真实发送语义规范化，避免仅因大小写或顺序变化而无效刷新。
- 修复大型模型目录的离线恢复边界：写入时对路由快照和最终模型列表一致限制为 2,000 项，并串行化更新、删除与清空操作，避免异步晚到写入覆盖新快照或使删除失效。
- 修复启动时已恢复模型未及时发布以及刷新取消后状态悬空的问题：Relay 暂时不可用或刷新被取消时，已验证的快照会立即出现在模型选择器中，并明确进入降级状态而不是一直显示刷新中。
- 将源码与测试的 TypeScript 检查纳入 CI 和 Marketplace 发布门禁，并修正全部测试类型错误，降低仅在真实扩展宿主中出现回归的风险。
- 升级说明：0.7.9 会丢弃无法验证连接身份的旧版目录与探测缓存，首次启动会重新加载；现有连接配置和保存在 SecretStorage 中的 API Key 不受影响。

## 0.7.8 - 2026-08-07

- 修复 Agent 截图等工具结果中的图片无法通过 Relay 协议发送的问题：图片不再嵌入仅支持文本的工具输出字段，而是在完整的并行工具结果批次之后作为普通用户附件发送；OpenAI Chat Completions、OpenAI Responses 与 Claude Messages 均保持合法的工具调用链和一致顺序。
- 加固工具调用历史规范化：普通用户文本、顶层图片和视觉代理描述都会等待匹配的工具结果；截断历史中的未回答调用会被安全清理，孤立、过期或重复工具结果会明确拒绝。跨多条用户消息延迟的内容继续保留原消息边界、名称和多模态顺序，只有图片的工具结果会添加安全说明且不会把 base64 写入文本。

## 0.7.7 - 2026-08-06

- 编辑连接的向导不再包含“额外请求头 JSON”输入步骤：该步骤紧跟在地址之后，容易让人误以为是 API Key 输入框，而且直接手写 JSON 并不方便。现在编辑连接时只依次询问名称、地址、模型过滤规则和固定模型路由；连接已有的额外请求头保持不变，需要修改时可直接编辑 `settings.json` 中该连接的 `requestHeaders`。

## 0.7.6 - 2026-08-06

- 彻底清除聊天错误气泡中的扩展宿主内部信息：此前错误的 `stack` 会随 RPC 序列化跨进程传递，VS Code 的 `LanguageModelError.tryDeserialize` 又会重建出充满内部帧（如 `at i.tryDeserialize (...extensionHostProcess.js...)`）的新实例，聊天界面因此显示大量无关调用栈。现在错误在离开扩展前统一清洗：剥离 `stack` 并把名称改为 `Error`，使反序列化走干净路径；用户只会看到简短的错误说明（如 `[503] 模型服务暂时过载或不可用。请稍后重试。`），消息、错误码和 `instanceof` 语义不受影响，取消操作（CancellationError）原样透传。

## 0.7.5 - 2026-08-05

- 视觉代理现在可以选择 WeaveNet 自己加载的、具备原生图片输入的模型（例如 `weavenet/gpt-4o`）：命令 `WeaveNet: Pick Vision Proxy Model` 的列表不再排除 WeaveNet 模型，而是通过运行时同款安全检查只展示真正支持图片的候选；运行时查找也使用同一检查，因此“用自己加载的 GPT 给无视觉的 DeepSeek 描述图片”可以直接配置实现。仅靠视觉代理声明图片能力的模型仍不能作为代理，以避免递归。

## 0.7.4 - 2026-08-05

- 修复 canonical 快照拒绝空文本片段导致请求失败并报 “Message 4 part 1 text must be a non-empty string of at most 4194304 UTF-8 bytes.”。空或纯空白的 `LanguageModelTextPart` 是 VS Code API 合法的（例如仅包含工具调用的助手轮次、返回空字符串的工具结果），现已接受；Claude Messages 转换器会跳过空文本块，避免上游拒绝。思考片段的空 `id` 也不再被当作错误。

## 0.7.3 - 2026-08-05

- 修复 0.7.0 引入、0.7.1 未完全解决的严重回归：canonical 请求快照要求消息、内容片段、工具定义和响应选项的字段必须是「自有数据属性」，而 VS Code 宿主还原出的对象把这些字段实现为原型上的 getter，导致所有聊天请求都失败并报 “Message 1.content must be a direct data property and cannot be sent safely.”。现在宿主提供的容器改为「每个属性只读取一次并立即快照」，允许访问器但杜绝重复读取带来的 TOCTOU 差异；Proxy 仍在触发任何陷阱前被拒绝，嵌套的工具输入 schema、结构化图片等不受信任数据继续保持严格的纯对象与 own-descriptor 校验。

## 0.7.2 - 2026-08-05

- 新增命令 `WeaveNet: Pick Vision Proxy Model`：从已安装的 VS Code 语言模型中选择视觉代理目标，自动写入 `weavenet-copilot.visionProxyModel`（`vendor/id`），不再需要手动输入模型 ID。列表会排除 WeaveNet 自身的模型，避免误选导致递归。设置项说明新增可点击的命令链接。

## 0.7.1 - 2026-08-05

- 修复 0.7.0 引入的严重回归：canonical 请求快照会拒绝 VS Code 宿主自身构造的消息与响应选项容器（原型不是 `Object.prototype`/`null`），导致所有聊天请求都失败并报 “Message 1 has an unsupported prototype and cannot be sent safely.”。现在顶层的消息与响应选项容器只校验非 Proxy 且逐属性经 own-descriptor 安全读取，不再要求精确的原型身份；嵌套的工具输入、结构化图片和思考元数据等不受信任数据仍保持原有的严格纯对象校验。

## 0.7.0 - 2026-08-05

- 新增默认关闭的纯文本模型视觉代理：用户精确配置已安装的原生视觉模型后，扩展会将当前图片、视觉指令和有界消息布局交给该模型生成描述，再把经过长度前缀 JSON 安全 framing 的描述发送给目标 WeaveNet 模型。原生视觉模型仍直接接收图片；代理不自动选模、不 fallback，也不允许递归使用仅靠代理获得图片能力的模型。
- 视觉代理增加完整的隐私、计费、provenance、缓存和资源边界：最多 8 张当前图片、单张 10 MiB、合计 20 MiB，描述只进入 64 条/512 KiB/30 分钟的进程内缓存且目标请求成功后才提交；视觉流最多 4,096 个 chunk，90 秒无响应或 120 秒总耗时即取消并失败。
- 加固聊天请求捕获与协议转换：在首个异步边界前生成拒绝 Proxy/accessor 的不可变 canonical 快照，严格限制消息、part、JSON 和文本规模；OpenAI、Responses 与 Claude 转换只接受该快照，并对非法 role/part、非图片 DataPart 和不支持的图片 MIME 类型 fail closed。

## 0.6.4 - 2026-08-04

- 改进聊天错误提示：常见 HTTP 状态码现在显示简短、可操作的中英文说明，例如 503 显示“模型服务暂时过载或不可用，请稍后重试”，不再把上游响应正文、request ID 和 Extension Host 调用栈直接暴露在聊天界面。
- 流式响应中断、速率或额度限制、上下文窗口超限、仅支持 WebSocket 的 Responses 端点及长对话网关失败均提供针对性提示；完整的安全结构化信息仍保留在扩展诊断日志中供排查。

## 0.6.3 - 2026-08-02

- `openai.reasoningSummary` 默认开启：Responses 请求自动带 `reasoning.summary: "auto"`，无需配置；网关不支持该字段时可在固定模型上显式声明 `false` 关闭。

## 0.6.2 - 2026-08-02

- `weavenet-copilot.openaiApiStrategy` 默认值由 `auto` 改为 `chat`。Responses 与 Chat Completions 的规范化前缀不同，自动探测把已有连接切到 Responses 会造成 Prompt 缓存整体冷启动、首字时延上升；改为默认 Chat Completions 后不再自动切换协议，需要 Responses 时显式选择 `responses` 或 `auto`。
- 修复固定模型与自动发现模型合并时抹掉能力元数据的缺陷。此前合并按整体展开，固定模型未声明的字段会以 `undefined` 覆盖发现结果——只想补一条 `openai` 能力的固定模型会连带丢掉 `toolCalling`、`maxInputTokens`、`name` 等元数据，进而导致工具调用被整体禁用。现在固定模型只覆盖它真正声明过的字段，`openai` 能力对象亦按字段合并；元数据来源标注只对被覆盖的字段更新。
- 新增 `openai.reasoningSummary` 能力（仅 Responses 协议，默认关闭）：启用后请求带 `reasoning.summary: "auto"`，模型在最终答案前流式输出可读的思考摘要，缩短长推理场景的可见空窗期。不支持该字段的网关可能返回 400，关闭即可；调试日志新增 `reasoningSummary=` 字段。

## 0.6.1 - 2026-08-01

- 新增应用级 `weavenet-copilot.openaiApiStrategy` 设置（`auto` / `chat` / `responses`）。协议决策采用安全否决优先级：全局或固定模型任一处显式 `chat` 都强制 Chat Completions；没有 `chat` 时显式 `responses` 强制 Responses；均未指定时才执行现有能力探测。强制策略和模型级声明会跳过无意义的 Responses 探测，设置变化会自动失效旧目录快照并刷新模型。

## 0.6.0 - 2026-08-01

- 拆分 `extension.ts` 以消除 UI 与事务逻辑的混杂（架构风险 #7）：命令控制器（`src/commands/connectionCommands.ts`）、连接变更服务（`src/config/connectionMutations.ts`）与状态栏 presenter（`src/ui/statusBarPresenter.ts`）各自独立成模块，`extension.ts` 只保留激活编排。命令 ID、配置读写、globalState 提示语义与状态栏行为均保持不变，无用户可见变化。
- 澄清模型路由字段的语义（架构风险 #4）：`route` 收窄为目录分组 key（`RouteKey`，`chatgpt` 为历史遗留别名），新增 `catalogSource` 区分模型来自 Relay 自动发现（`discovery`）还是用户固定配置（`configured`）；`protocol` 明确为 wire protocol（Claude Messages / OpenAI 兼容）；`openaiApi` 明确为 OpenAI 协议族内部 variant，`undefined` 等价 `chat`，统一经 `resolveOpenAIApiVariant` 解析。`claude-` 前缀识别收敛为单一 `isClaudeModelId` helper。去重与快照恢复按目录分组隔离，旧快照自动回填 `catalogSource`。行为不变，无用户可见变化。
- 拆分 `provider.ts`（架构风险 #3）：连接池与状态机（`src/copilot/connectionRuntimeManager.ts`，含 profile 同步、代际/修订号守卫的刷新、快照恢复与密钥失效）、模型目录加载与快照持久化（`src/copilot/modelCatalogService.ts`）、picker 模型绑定（`src/copilot/modelBindingRegistry.ts`）、连接诊断探测（`src/copilot/connectionTestService.ts`）各自独立成模块，`provider.ts` 只保留 Provider API 与编排。公共导出与 re-exports 保持不变，行为不变，无用户可见变化。

## 0.5.9 - 2026-08-01

- 持久化 Responses 能力探测结论：探测 verdict 写入 `globalState`，扩展重启后不会立刻对所有模型重新发起付费 `POST /responses` 探测；TTL（与 `metadataRefreshHours` 对齐）与手动刷新清理语义不变。连接删除、配置修订或密钥变更时同步清除对应持久化条目。
- 持久化每个连接最近一次成功的模型目录：Relay 在扩展重启后不可用时，模型选择器仍能恢复上次成功加载的模型列表（按路由分组保留），连接状态显示为降级而非无模型可用。配置修订或 API 密钥移除时同步清除对应快照，避免展示过期模型。

## 0.5.8 - 2026-08-01

- 修复切换到 Responses API 后提示词缓存命中率骤降的问题：Responses 请求此前未发送 `prompt_cache_key`，上游失去缓存亲和路由，多轮请求被分散到不同实例导致前缀缓存大量失效。现在 Responses 请求与 Chat Completions 一致：`openaiPromptCaching` 开启且模型支持时发送相同的 `prompt_cache_key`（含图像的请求仍省略该提示字段）。

## 0.5.7 - 2026-08-01

- 新增 `openai.encryptedReasoning` 能力（Responses 协议，默认关闭）：启用后请求带 `include: ["reasoning.encrypted_content"]`，扩展把服务端返回的 reasoning item（真实 `id` + 加密载荷）原样寄存在会话历史的思考块上，下一轮按原位逐字回传。这是无状态占位回放的规范替代方案——推理内容由服务端加密、客户端无法构造，而回传加密件不需要服务端存储：请求仍为 `store: false`，且从不发送 `previous_response_id`。若宿主未能带回加密载荷，则退化为不发送任何 reasoning item（绝不发送缺少加密载荷的 reasoning item）。
- 流式与全量响应解析现在完整捕获 reasoning 输出项（`id`、summary、`encrypted_content`），并通过新回调对外提供，供上述回放与诊断使用。
- 修复重放历史输出顺序被打乱的问题：`convertResponsesInput` 不再按“文本→推理→工具调用”三段式合并，而是按原始交错顺序产出 input item，`phase` 标注按分段所处位置正确标记（最后一次工具调用之前的文本为 `commentary`，其后为 `final_answer`）。
- 默认行为不变：未声明 `encryptedReasoning` 的请求不带 `include` 字段；`replayReasoningContent` 的占位推理仍紧邻其后的工具调用组发送，每组连续工具调用只发一次。

## 0.5.6 - 2026-08-01

- 修复 Responses 能力探测缓存跨连接串扰的问题：缓存键改为“连接 UUID + 模型 ID”，两个连接即使共用同一 Relay 地址也不会互相继承探测结论；连接配置修订或删除时同步清除对应缓存。
- 修复探测结果误缓存的问题：只有明确的 HTTP 拒绝（400/404/426）才缓存为“不支持”，超时、限流、5xx 与网络故障等临时失败不再缓存，下次刷新会自动重试。
- 修复推理模型探测误判的问题：`max_output_tokens: 1` 下思考可能耗尽全部 token 预算，返回零可见内容但 HTTP 200 的合法信封。探测成功标准改为“HTTP 200 + 合法响应体”，不再因空输出而误判为失败。
- 模型刷新改为接受取消令牌：选择器打开期间的刷新可随选择器关闭而取消，取消不再被记录为连接错误。
- 手动执行 `Refresh Models` 会先清除对应连接的能力探测缓存，再重新探测全部模型，结果立即可见。
- 修复固定模型 `openaiApi` 显式声明被发现结果覆盖的问题：显式配置优先于自动探测，未声明时才沿用探测结论。
- 探测前按模型 ID 去重，目录重复列出同一模型时只发送一次付费 POST。
- 修复 `scripts/probe-responses.mjs` 中 `WEAVENET_MODELS` 白名单过滤结果未生效的问题。
- 新增固定模型 `openaiApi` 配置字段：`responses`（Responses API）或 `chat`（Chat Completions，默认），显式声明优先于自动探测。

## 0.5.5 - 2026-08-01

- 改进 HTTP 426 的错误提示：部分 Relay 分组以 WebSocket 提供 `/responses`，而本扩展使用 HTTP 流式请求。此时不再原样透传网关的 `WebSocket upgrade required`，而是说明成因并给出处置方式（改用以 HTTP 暴露 Responses 的分组，或将该模型路由到 Chat Completions）。
- 免费的 `GET /responses` 端点探测收到 426 时保持 `unknown`，交由每个模型各自的 POST 探测判定。该 GET 不携带 `model`，按模型分组路由的网关只会以默认分组作答，其结论不能推广到同一 Relay 下的其他模型。

## 0.5.4 - 2026-08-01

- 修复严格 Relay 拒绝 Responses 工具调用历史的问题：默认不再回传合成的 `reasoning` item。规范中的 `reasoning` item 必须携带上游返回的 `id`，重放历史无法提供；部分网关据此将 `reasoning.content` 限制为空数组，返回 `array_above_max_length` 的 HTTP 400。DeepSeek 等要求回传思考内容的 Relay 可通过模型能力 `openai.replayReasoningContent` 显式开启。
- 新增可选的 `openai.assistantPhase` 能力：为重放的 assistant 消息标注 `phase`（工具调用前的文本记为 `commentary`，最终回答记为 `final_answer`）。官方文档指出 Codex 系模型丢失该字段会把前导说明误判为最终答案；因旧网关可能拒绝未知字段，默认关闭。
- 更正 0.5.3 说明中的错误表述：Responses 规范的 input item **接受** `role: "system"`（`EasyInputMessage` 与 `Message` 均允许 `system`/`developer`）。改用顶层 `instructions` 是等效且更通用的写法，并非修复规范违规。

## 0.5.3 - 2026-08-01

- 修复 Responses 请求中 assistant 消息 content 分片类型错误的问题：assistant 文本改为规范的 `output_text`（之前误用 `input_text`），避免严格校验的 Relay 对含 assistant 历史消息的请求返回 `Invalid value: 'input_text'. Supported values are: 'output_text' and 'refusal'` 的 HTTP 400。
- 系统指令改为通过顶层 `instructions` 字段发送（Responses 规范的 input item 不接受 `role: 'system'`，严格 Relay 会拒绝），同时保持对宽松 Relay 的兼容。
- 修正 `reasoning` item 的 `summary` 类型为规范的 `summary_text` 分片数组。

## 0.5.2 - 2026-08-01

- 修复思考模型拒绝 Responses 工具调用历史的问题：在每组 `function_call` 前回传非空 `reasoning` item（优先复用 VS Code 的思考内容），避免 DeepSeek 等 Relay 返回 `reasoning_text ... must be passed back` 的 HTTP 400。

## 0.5.1 - 2026-08-01

- 修复 Responses 请求中 assistant `function_call` 被错误嵌套进消息 `content` 数组的问题；改为顶层 input item（与 `function_call_output` 同级），避免严格校验的 Relay（如 DeepSeek）对含工具调用历史的请求返回 HTTP 400。

## 0.5.0 - 2026-08-01

- 新增 OpenAI Responses API 协议层：通过 `/responses` 端点发起无状态请求（`store: false`、无 `previous_response_id`），包含 SSE 流式事件解析、用量映射与独立的协议错误处理。
- 模型刷新时自动探测 Relay 的 Responses API 支持：先以免费 GET 探测端点可用性，再对受支持端点发送 `max_output_tokens: 1` 的最小化请求验证模型兼容性，并缓存探测结果；不支持的模型回退到 Chat Completions。
- 将支持 Responses API 的模型路由到 `/responses` 流式请求，保留推理、严格工具调用与无状态约束。
- 统一终止状态传播：连接测试与持久化诊断接受 `completed`/`incomplete`，探测如实记录截断（`max_output_tokens: 1` 下常见），不再硬编码为已完成。
- 连接测试新增免费的 `/responses` 端点可用性探测，且不会单独降低整体健康度；纯单协议 Relay 不再因跳过另一协议而显示 degraded。
- 保留 Responses 请求历史中的 assistant `function_call`，使 `call_id` 与 `function_call_output` 配对，避免严格 Relay 拒绝多轮工具调用历史。
- 设置或清除 API Key 时捕获 SecretStorage 故障并给出提示，不再产生未处理的拒绝。
- 强化分层边界，落实全库深度审查发现的修复。

## 0.4.2 - 2026-07-21

- 新增 OpenAI 请求传输生命周期诊断，可在收到 HTTP 响应前安全关联客户端请求 ID、请求体字节数、请求次数和流式模式。
- 明确记录请求是否收到响应、AbortSignal 状态、VS Code 取消或响应超时来源，以及底层网络错误名称和错误码。
- 诊断继续排除请求正文、Prompt、工具参数、URL、认证头和 API Key；聊天 POST 仍不进行网络自动重试。
- 扩展请求、取消、超时和上传阶段网络失败的回归测试覆盖。

## 0.4.1 - 2026-07-21

- 新增可显式启用的 OpenAI 请求能力，包括现代令牌上限、Relay 专用上下文窗口、提示缓存、存储控制、严格及并行工具、developer 消息、客户端请求 ID，以及模型专属的推理强度。
- 默认保留旧版 OpenAI-compatible Relay 请求负载，同时避免一并发送 `temperature` 和 `top_p` 采样参数。
- 新增拒绝信息、结束原因、详细用量、请求 ID、限流和处理耗时诊断，且不记录 Prompt 或工具参数正文。
- 强化严格函数 schema 的安全回退，并记录未来无破坏性迁移到 Responses API 的方案。

## 0.4.0 - 2026-07-20

- 同时启用所有 Relay 连接，并以最多三个连接的并发限制独立刷新和聚合其模型目录。
- 将模型选择器中的每个模型绑定到来源连接、不可变的生效配置和稳定 UUID，避免后续连接选择或改名操作改变请求路由。
- 将配置档身份和 SecretStorage 密钥由名称迁移为 UUID，并提供经过验证、可安全重试的升级流程和连接级诊断失效机制。
- 使用聚合状态和刷新摘要取代默认连接交互；删除连接时始终同时删除其 API Key。

## 0.3.4 - 2026-07-20

- 新增结构化 Relay 诊断，明确检测模型发现以及 OpenAI/Anthropic 流式和非流式协议支持情况。
- 按连接指纹持久化安全的诊断摘要，并在凭据变更时使其失效。
- 改进状态展示与连接管理，支持分阶段编辑、选择性保留 API Key，以及复用孤立密钥。
- 强化有界 Relay 响应处理、取消处理、响应元数据和诊断缓存清理。

## 0.3.3 - 2026-07-16

- 复用已解析的模型目录，直到连接、凭据或元数据变更明确使其失效，从而修复模型目录重复加载问题。
- 将 Copilot provider 重构为职责清晰的模型发现、OpenAI、Claude、连接、辅助工具和请求诊断模块。
- 提升 Relay 响应和流式传输的可靠性，同时保留安全取消、错误映射和请求诊断能力。
- 新增 ESLint 检查、包含覆盖率的 CI、扩展包内容检查、标签与版本校验，以及 VS Code Extension Host 冒烟测试。

## 0.3.2 - 2026-07-16

- 拒绝已认证 Relay 请求的重定向，并在完成或失败路径中可靠释放 JSON、OpenAI SSE 和 Claude SSE 流读取器。
- 拒绝格式错误的模型目录、不安全的连接名称，以及复制或重命名连接时目标位置的孤立 API Key。
- 扩展 UTF-8 流边界、模型目录校验、SecretStorage 生命周期安全和连接工作流的回归测试覆盖。

## 0.3.1 - 2026-07-16

- 串行化连接变更，并确保创建和重命名连接时能够从配置或 SecretStorage 故障中安全恢复。
- 修复密钥删除回滚竞态，并扩展一次性旧配置重置，以清理全局、工作区和工作区文件夹中的旧版 Base URL。
- 按活动连接隔离模型刷新快照，防止切换连接后显示其他 Relay 的过期模型。
- 校验 Relay Base URL 并规范构造端点，防止配置档覆盖 Relay 认证头和协议头。
- 将模型刷新诊断限制为仅在调试模式下输出的结构化错误摘要，不包含原始上游消息。

## 0.3.0 - 2026-07-15

- 使用具名 Relay 连接取代内置的 Default Relay，支持新增、编辑、复制、测试、删除、全部清除和设置默认连接，并通过 SecretStorage 隔离存储 API Key。
- 新增可见的连接状态和结构化连接诊断，安全展示端点、HTTP 状态、响应类型、请求 ID，以及 Claude `/messages` 兼容性。
- 使用一次性重置配置档机制之前的 Base URL 和旧版 API Key，取代含义不明确的旧 Relay 迁移；升级过程不会删除已有配置档连接及其专属密钥。
- 将扩展图标移至 `resources`，收紧 VSIX 内容，并在 Marketplace 发布流程中加入扩展包内容检查。

## 0.2.1 - 2026-07-15

- 将 Relay 响应头默认超时时间从 60 秒提高到 120 秒，以适应较慢的推理和长上下文请求。
- 强化 Claude 工具结果链、流式工具参数、扩展思考采样约束，以及 OpenAI 增量工具调用。
- 将模型发现的超时和取消控制覆盖到响应正文读取，增加响应与模型目录大小限制，并强化元数据缓存校验。
- 新增结构化 Relay 错误映射，隔离 Copilot Chat 激活故障，并要求在 Marketplace 发布前完成编译和测试。

## 0.2.0 - 2026-07-15

- 新增独立路由刷新、固定或私有模型定义、唯一模型选择器 ID，以及显式上游路由。
- 新增响应和流式超时、模型发现 GET 的一次安全重试，以及可感知处理状态且不盲目重试聊天请求的流式降级。
- 改进 OpenAI 和 Claude 的 SSE/JSON 兼容性、推理、用量、增量工具、MIME 校验和严格工具参数解析。
- 新增支持配置 `5m`/`1h` TTL 的 Anthropic 缓存断点、采样控制、工具 schema 清理、更安全的 Relay 错误映射，以及更全面的 token 估算。
- 新增 Vitest 测试，覆盖协议解析、缓存控制、schema 清理和模型路由。

## 0.1.4

- 默认 API 地址改为香港前置 `https://hk-sub2api.huangonce.com/v1`。
- 激活时自动迁移显式配置的旧默认地址；其他自定义地址和 API Key 保持不变。

## 0.1.3

- 修复 VS Code 在流式请求进行中取消 token 时客户端静默返回，进而被 Chat 显示为无响应的问题；现在按 VS Code 的取消语义结束，并写入 WeaveNet 调试输出。

## 0.1.2

- 将 OpenAI 与 Claude 流中的 SSE 错误、异常断流和无内容响应转为明确异常，并写入 WeaveNet 调试输出，避免 Copilot 只显示 `Sorry, no response was returned.`。

## 0.1.1

- 将 `maxInputTokens` 改为模型元数据之上的硬上限，避免 OAuth 上游实际上下文较小时让 Copilot 持续堆积超量输入。
- 识别 JSON/SSE 中的上下文超限错误，并清理 Cloudflare 等网关返回的 HTML 错误页。
- 调试日志增加脱敏的请求体字节数。

## 0.1.0

- 首次公开发布。
- 将 sub2api 模型接入 GitHub Copilot Chat 模型选择器。
- 分离 OpenAI、ChatGPT 和 Claude API Key，并按模型协议路由请求。
- 支持 Claude 原生协议、自动提示缓存、OpenAI 提示缓存和调试日志。
- 支持工具调用、图片输入、推理强度和公开模型价格元数据。
- 提供中文和英文的命令及设置文本。
