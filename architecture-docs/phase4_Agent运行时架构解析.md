# Phase 4：Agent 运行时（Agent Runtime）内核架构解析

> 目标：把 OpenClaw **Agent 内核**从"底层框架 → 大模型接入 → 能力接入(Skills/MCP/Tools) → 记忆 → 会话"逐层拆到源码级，并补全通用清单里遗漏的关键模块。
>
> 本文所有结论以源码为准，关键路径以仓库相对路径 + 行号标注。核心目录：
>
> - `packages/agent-core/` — 自研 Agent 运行时（循环 / harness / 会话 / 压缩）
> - `packages/llm-core/` — 与厂商无关的类型契约（`Model` / `Message` / 事件流 / `StreamFn`）
> - `packages/llm-runtime/` — 按 `model.api` 分发的传输注册表
> - `src/agents/` — OpenClaw 侧编排层（工具装配 / 会话 / 记忆 / 运行）
> - `src/llm/`、`src/plugins/`、`src/mcp/`、`src/skills/` — LLM、插件、MCP、Skills 接入

---

## 0. 总览

### 0.1 一页速览（TL;DR）

| 模块     | 结论                                                              | 核心源码锚点                                                                          |
| -------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 底层框架 | **自研**（非 LangChain 等），ReAct 式循环 + harness               | `packages/agent-core/src/agent-loop.ts:172`                                           |
| LLM 接入 | 按 `model.api` 分发的三段式 + 声明式 provider 插件                | `src/plugin-sdk/llm.ts:19`、`packages/llm-runtime/`                                   |
| Tools    | 原生 `AgentTool`（可执行），走工具策略管线                        | `src/agents/tool-catalog.ts`、`tool-policy-pipeline.ts:127`                           |
| MCP      | 外部 server 工具**投影成** `AgentTool`（`pluginId:"bundle-mcp"`） | `src/agents/agent-bundle-mcp-materialize.ts:231`                                      |
| Skills   | **提示词注入，非 tool**                                           | `src/skills/loading/session.ts:124`、`packages/agent-core/src/harness/skills.ts:5`    |
| 记忆     | 会话内 compaction + 跨会话插件化 SQLite 向量库                    | `packages/agent-core/.../compaction/compaction.ts`、`src/plugins/memory-state.ts:145` |
| 会话     | 树状 JSONL 存储 + `sessions.json` 索引 + session-key 路由         | `packages/agent-core/.../session/session.ts:106`、`src/routing/session-key.ts`        |
| 编排     | Embedded Agent Runner 装配一次真实 run                            | `src/agents/embedded-agent-runner/*`                                                  |

### 0.2 一次 Agent 运行的调用栈（从外到内是包含关系）

```
Embedded Agent Runner (src/agents/embedded-agent-runner/*)
  装配 tools / session / model / memory / 最终工具策略 / attempt-retry
      │
      ▼
CoreAgentHarness (packages/agent-core/src/harness/agent-harness.ts:217)
  会话状态 · 上下文压缩 · 流式回调 · steering/followUp/nextTurn 三队列 · hooks
      │
      ▼
runAgentLoop (packages/agent-core/src/agent-loop.ts:172)
  ReAct 循环：调模型 → 若 toolUse 则执行工具 → 结果回灌 → 再调模型
      │
      ▼
StreamFn  (src/agents/runtime/index.ts:14 → plugin-sdk/llm.ts:19 → llm-runtime)
  以 model.api 为键在注册表分发 → provider.streamSimple → 具体厂商 HTTP/SSE
```

### 0.3 三个易混概念的精确定义（承接 phase 早期讨论）

- **Core Runtime**：Gateway 进程内的"执行引擎层"（逻辑分层，非单个文件），并列容纳 Agent、Channel、插件、会话、MCP 等子系统。
- **Agent**：Core Runtime 里专门跑 LLM 对话循环的执行体。
- **Agent Runtime**（`src/agents/runtime/index.ts`）：把通用 `agent-core` 的 `Agent` 接到具体 LLM 调用实现（`completeSimple`/`streamSimple`）的**装配层**。

```19:23:src/agents/runtime/index.ts
export class Agent extends CoreAgent {
  constructor(options: CoreAgentOptions = {}) {
    super({ runtime: openClawAgentCoreRuntime, ...options });
  }
}
```

三者是**从大到小的包含关系**，不是等价关系。

---

## 1. 底层 Agent 技术框架

**结论：OpenClaw 使用自研 Agent 框架，不依赖 LangChain / LlamaIndex / AutoGen。** 内核由三个内部包组成：`agent-core`（运行时）、`llm-core`（类型契约）、`llm-runtime`（分发）。

### 1.1 三层结构

**① `Agent` 类**（`packages/agent-core/src/agent.ts:204`）——有状态包装器：持有 transcript、tools、model、监听器，提供 `prompt()` / `continue()` / `steer()` / `followUp()` / `abort()` / `waitForIdle()`，把状态快照交给下层循环执行。

**② `runAgentLoop`**（`packages/agent-core/src/agent-loop.ts:172`）——真正的 agent 循环，两层 while：

```306:373:packages/agent-core/src/agent-loop.ts
  while (true) {
    let hasMoreToolCalls = true;
    // Inner loop: process tool calls and steering messages
    while (hasMoreToolCalls || pendingMessages.length > 0) {
      ...
      // Stream assistant response
      const message = await streamAssistantResponse(...);
      newMessages.push(message);
      ...
      const toolCalls = message.content.filter((c) => c.type === "toolCall");
      ...
      if (message.stopReason === "toolUse" && toolCalls.length > 0) {
        const executedToolBatch = await executeToolCalls(...);
        toolResults.push(...executedToolBatch.messages);
        hasMoreToolCalls = !executedToolBatch.terminate;
        ...
      }
```

这是经典 **ReAct 循环**：模型输出 → 若 `stopReason === "toolUse"` 则执行工具 → 工具结果回灌上下文 → 再调模型，直到无工具调用且队列排空。

**③ `CoreAgentHarness`**（`packages/agent-core/src/harness/agent-harness.ts:217`）——在裸循环之上叠加会话状态、上下文压缩、流式回调、三条队列、hooks。`createLoopConfig`（`agent-harness.ts:486`）把这些编织进 loop。

### 1.2 关键框架特性

- **事件驱动**：循环通过 `AgentEvent` 发事件（`agent_start` / `turn_start` / `message_start|update|end` / `tool_execution_start|update|end` / `turn_end` / `agent_end`），监听器被顺序 `await`（`agent.ts:568-620`）。这是流式输出、会话持久化、Gateway 事件广播的**统一入口**。
- **工具执行模式**：并行 `executeToolCallsParallel`（`agent-loop.ts:673`）/ 串行 `executeToolCallsSequential`（`agent-loop.ts:608`）。默认 `parallel`（`agent.ts:265`）；任一工具标 `executionMode:"sequential"` 会整批强制串行（`agent-loop.ts:558-587`）。
- **工具调用生命周期**：`prepareToolCall`（校验参数 `validateToolArguments` + `beforeToolCall` hook，可 block）→ `executePreparedToolCall`（`tool.execute`，支持 `onUpdate` 增量）→ `finalizeExecutedToolCall`（`afterToolCall` hook 可改写结果）。见 `agent-loop.ts:841-1010`。
- **可打断**：全程 `AbortSignal`。`stopIfAborted`（`agent-loop.ts:281`）在每个关键点检查并写入一条 aborted 终态消息，保证会话后处理不会从中断的 toolUse 继续。
- **三条注入队列**：
  - **steering**（`agent.ts:313`）：下一次 assistant 回复前注入 —— 打断/引导当前思路。
  - **follow-up**（`agent.ts:318`）：agent 本要停下时注入 —— 续问。
  - **nextTurn**（harness 层，`agent-harness.ts:791`）：并进下一轮 prompt。
  - drain 模式 `all` / `one-at-a-time` 可配（`agent.ts:155-190`）。
- **prepareNextTurn**：每轮结束可刷新 model/thinking/context（`agent-loop.ts:381-404`），harness 借此在每轮之间 flush 会话写入并重建 turnState（`agent-harness.ts:528-537`）。

### 1.3 harness 的其他内建能力

- `compact()`（`agent-harness.ts:808`）：手动/自动上下文压缩（见 §4）。
- `navigateTree()`（`agent-harness.ts:887`）：会话树分支切换 + branch summary（见 §5）。
- `setModel` / `setThinkingLevel` / `setActiveTools` / `setResources`（`agent-harness.ts:1033+`）：运行期热调整，写入会以 `pendingSessionWrites` 排队并在安全点 flush（`flushPendingSessionWrites`，`agent-harness.ts:552`）。

---

## 2. 大模型接入方式与支持的模型类型

### 2.1 分层：内核无关 + 声明式 provider 插件 + 按 API 家族分发

```
agent-core 只依赖注入的 StreamFn/CompleteSimpleFn
  └─ src/agents/runtime/index.ts:14   把 SDK 的 streamSimple 绑成 runtime deps
       └─ src/plugin-sdk/llm.ts:19    公共 SDK 门面（re-export）
            └─ src/llm/stream.ts:5    加载时 registerBuiltInApiProviders()
                 └─ packages/llm-runtime/src/stream.ts  以 model.api 查注册表并分发
                      └─ api-registry.ts  Map<api, {stream, streamSimple}>
                           └─ 内置 src/llm/providers/*.ts 或插件注册的自定义 API
```

**关键：分发键是 `model.api`，不是 `model.provider`。**

### 2.2 支持的模型类型

**内置 API 家族**（`packages/llm-core/src/types.ts:6-15` 的 `KnownApi`）：

- `openai-completions`（OpenAI Chat Completions，及一切 OpenAI 兼容端点）
- `openai-responses`、`azure-openai-responses`、`openai-chatgpt-responses`（ChatGPT/Codex 后端）
- `anthropic-messages`
- `mistral-conversations`
- `google-generative-ai`（Gemini）、`google-vertex`（Vertex）
- `bedrock-converse-stream`（AWS Bedrock）
- `Api = KnownApi | (string & {})` —— 允许插件注册**自定义 API id**

**厂商 provider**（数十个，通过 `extensions/<provider>/` + baseUrl 复用上述家族）：openai、anthropic、google/vertex、xai、groq、cerebras、openrouter、mistral、deepseek、moonshot/kimi、qwen、together、fireworks、bedrock 等；本地/自建 `ollama` / `lmstudio` / `vllm` / `litellm` 走 OpenAI 兼容。

### 2.3 模型能力如何描述（`Model` 类型，`packages/llm-core/src/types.ts:582-632`）

- `api` / `provider` / `baseUrl` —— 路由与端点
- `reasoning: boolean` —— 是否支持思考/推理
- `thinkingLevelMap` —— 把 OpenClaw 归一化档位（`off/minimal/low/medium/high/xhigh/max`）映射到厂商值
- `input: ("text"|"image")[]` —— 多模态输入
- `contextWindow` / `contextTokens` / `maxTokens` —— 窗口与上限
- `compat` —— OpenAI 兼容细节（store / developer-role / reasoning_effort / OpenRouter routing 等）
- `mediaInput.image` —— 图像输入的尺寸/像素限制

流式/传输由 `StreamOptions.transport`（`"sse" | "websocket" | "websocket-cached" | "auto"`）承载；tool-use 由 `Context.tools` 与事件流 `toolcall_*` 承载。

### 2.4 两种 provider 概念（务必分清）

- **(A) `ApiProvider`**（`packages/llm-runtime/src/api-registry.ts:27`）：真正发 HTTP/SSE，`{ api, stream, streamSimple }`，经 `registerApiProvider` 注册。内置 8 个家族在 `src/llm/providers/register-builtins.ts` 用 lazy import 注册。
- **(B) `ProviderPlugin`**（`src/plugins/types.ts:1248`）：面向用户的 provider，负责 `auth`、`catalog`、模型规整（`resolveDynamicModel` / `normalizeResolvedModel` / `normalizeModelId` / `normalizeTransport`）、replay/tool-schema 兼容等。

**绝大多数厂商只写 (B)，复用已有 (A)。** 声明式入口：`defineSingleProviderPluginEntry`（`src/plugin-sdk/provider-entry.ts:221`），把声明转成 `api.registerProvider(...)` + `api.registerModelCatalogProvider(...)`。真实样板见 `extensions/anthropic/register.runtime.ts:736`（`buildAnthropicProvider`）。

### 2.5 模型目录与选择

模型清单三处合并：① 插件清单 `modelCatalog`（静态，如 `extensions/anthropic/openclaw.plugin.json:10-156`）；② 插件运行时 `registerModelCatalogProvider` 的 live/static catalog；③ 用户 config `models.providers.<id>`。选择入口在 agent 侧 `src/agents/simple-completion-runtime.ts`（`resolveSimpleCompletionSelectionForAgent:86`、`prepareSimpleCompletionModel:198`）。`transport` / `thinkingBudgets` / `reasoning` 经 `SimpleStreamOptions` 传到 provider，provider 内部转成厂商参数（如 Anthropic `thinking.budget_tokens`）。

### 2.6 鉴权

请求时 `getApiKeyForModel`（`src/agents/model-auth.ts`）从 env（`src/llm/env-api-keys.ts`，如 `ANTHROPIC_OAUTH_TOKEN` > `ANTHROPIC_API_KEY`）+ auth profiles（`~/.openclaw/agents/<id>/agent/auth-profiles.json`）解析，`github-copilot` 换短期 token，OAuth 走 provider 的 `resolveUsageAuth`，最终以 `StreamOptions.apiKey` 注入。

---

## 3. Skills / MCP / Tools 如何接入

### 3.1 三条路径对照（先记死差异）

| 维度      | Tools（内置/插件/channel）                                                                             | MCP（client 侧，`bundle-mcp`）                                             | Agent Skills                                                            |
| --------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 最终形态  | `AgentTool`（可执行）                                                                                  | **被投影成** `AgentTool`，带 `pluginId:"bundle-mcp"` 元数据                | 提示词文本，**非 tool**                                                 |
| 来源      | catalog 元数据 + `createOpenClawCodingTools` / 插件 `registerTool`·`agentTools` / channel `agentTools` | 外部 MCP server（stdio/sse/http）→ `listTools` 发现                        | 文件系统 `SKILL.md`（user/project/显式路径/`.agents/skills`）           |
| 装配位置  | `attempt.ts` 汇总；`agent-tools.ts` 第一遍策略                                                         | `agent-bundle-mcp-*`（发现→materialize 投影）→ 汇入 `attempt.ts`           | `agent-session.ts` → `buildSystemPrompt`；或 harness `resources.skills` |
| 授权/过滤 | 工具策略管线两遍（profile→allow/deny→group→sender）                                                    | **复用**工具策略管线 + server 级 `toolFilter.include/exclude`              | **不经**工具策略；仅 `disable-model-invocation`                         |
| 命名      | tool id                                                                                                | `<safeServer><SEP><tool>` 命名空间前缀，冲突加后缀                         | skill `name`（小写连字符）                                              |
| 执行      | `execute()` 直接跑                                                                                     | `execute()` → `runtime.callTool()` → `CallToolResult` 转 `AgentToolResult` | 无执行；注入一次 turn                                                   |

### 3.2 工具契约：`AgentTool`

`AgentTool`（`packages/agent-core/src/types.ts:459-485`）扩展底层 `Tool`，含 `name` / `label` / `description` / `parameters`（TypeBox schema）/ 可选 `prepareArguments` / 必需 `execute(toolCallId, params, signal?, onUpdate?)` / `executionMode`。循环通过 `AgentContext.tools?: AgentTool[]` 拿到工具。

### 3.3 工具目录、策略、有效清单

- **目录（元数据）**：`src/agents/tool-catalog.ts` —— `CORE_TOOL_DEFINITIONS`（`:60-351`，内置工具静态清单）+ profile `minimal/coding/messaging/full`（`CORE_TOOL_PROFILES:363-376`，`full` = allow `*`）+ 工具组 `group:openclaw` 等。catalog **只是授权/描述表，不含 `execute`**。
- **策略管线**：`src/agents/tool-policy-pipeline.ts:127`（`applyToolPolicyPipeline`）—— 分层 allow/deny：`tools.profile → tools.byProvider → tools.allow → agents.<id>.tools → provider → group → sender`。展开 `group:*` / 插件组，审计未知条目。
- **管线跑两遍**：① 核心工具构造时（`agent-tools.ts:1084`）；② 后追加的 bundled 工具（MCP/LSP）在 `src/agents/embedded-agent-runner/effective-tool-policy.ts:58`（`applyFinalEffectiveToolPolicy`，额外叠加 sandbox/subagent/inherited 层）。
- **有效清单**：`src/agents/tools-effective-inventory-build.ts:176`，按元数据把工具归类为 `core | plugin | channel | mcp`。
- **最终装配点**：`src/agents/embedded-agent-runner/run/attempt.ts` —— 核心工具 + channel 工具 + 插件工具 + MCP 工具 → 追加策略 → schema 归一化 → 兼容过滤/隔离 → 交给 harness/loop。

### 3.4 工具来源

- **内置**：`src/agents/agent-tools.ts`（`createOpenClawCodingTools`）组合 `src/agents/tools/*`（exec/read/write/message/cron 等）。
- **插件**：plugin SDK `registerTool` / `agentTools`，运行时元数据 `src/plugins/tools.ts:59`（`setPluginToolMeta`）。
- **channel**：`src/agents/channel-tools.ts:91`（`listChannelAgentTools`）读每个 channel 插件的 `plugin.agentTools`，打 `channelId` 元数据。

### 3.5 MCP 接入

- **client（把外部工具变成 `AgentTool`）**：
  - 传输 `src/agents/mcp-transport.ts:89`（stdio / streamable-http / sse + OAuth）。
  - 发现 `src/agents/agent-bundle-mcp-runtime.ts:490`（session 级 runtime，`listTools` 分页、描述脱敏防注入、并发限制/退避）。
  - 物化 `src/agents/agent-bundle-mcp-materialize.ts:231`（`buildBundleMcpToolsFromCatalog`）：命名空间前缀 `<safeServer><SEP><tool>`、schema 转换、打 `pluginId:"bundle-mcp"` 元数据、`execute` 把 MCP `CallToolResult` 转 `AgentToolResult`（含 image/resource 安全降级）。
  - 因此 **MCP 工具 = 一类特殊的插件工具**，天然复用工具策略管线。
- **server（OpenClaw 对外暴露工具）**：`src/mcp/*`（`tools-stdio-server.ts`、`plugin-tools-serve.ts`、`channel-server.ts`），供 Claude Code / ACP 等外部客户端调用。

### 3.6 Agent Skills

- **发现**：`src/skills/loading/session.ts:124`（`loadSkillsFromDir`）—— 目录含 `SKILL.md` 即一个 skill 根；解析 frontmatter（name/description/disable-model-invocation）。默认位置 `<agentDir>/skills`、`.openclaw/skills`，外加显式 `skillPaths`（`.agents/skills` 通过挂载纳入）。
- **注入两条路径**：① system prompt（`src/agents/sessions/system-prompt.ts` → `formatSkillsForPrompt`）；② harness `resources.skills`，由 `formatSkillInvocation`（`packages/agent-core/src/harness/skills.ts:5`）包成 `<skill name=... location=...>…</skill>` 文本触发一次 turn。
- **与 tool 的区别**：skill 全程只产出提示词文本，**没有 `execute`，不进 `AgentTool[]`，不受工具策略约束**。唯一"像 tool"的是 `skill_workshop`（`tool-catalog.ts:302`），那是用于创建/修订 skill 的工具，不是 skill 本身。

### 3.7 provider schema 兼容（投影 + 隔离）

- `src/agents/tool-schema-projection.ts`：`projectRuntimeToolInputSchema` 把工具 schema 投影成 provider 安全形态；`filterRuntimeCompatibleTools`（严格）/ `filterProviderNormalizableTools`（宽松）。
- `src/agents/tool-schema-quarantine.ts:77`：投影失败的工具发 `tool.execution.blocked` 诊断、写隔离记录、给 `openclaw doctor` 提示——避免整条 session 因坏 schema 反复 400。

---

## 4. 记忆系统：短期 + 长期

**两层，边界清晰：会话内是 core 内置的上下文管理；跨会话是插件化的长期记忆。**

### 4.1 会话内（短期）= 上下文管理

- **transcript 持久化**：每会话一个 JSONL 文件（见 §5）。回放前经：
  - `src/agents/transcript-policy.ts:304`（`resolveTranscriptPolicy`）—— provider 适配清洗（sanitize、drop thinking、Anthropic/Gemini 轮次校验、Google 轮次排序）。
  - `src/agents/transcript-redact.ts:680`（`redactTranscriptMessage`）—— 密钥/内联图片脱敏，但**刻意保留 provider 签名/加密推理块**（否则工具轮次回放失败）。
- **上下文压缩（compaction）**：`packages/agent-core/src/harness/compaction/compaction.ts`
  - 触发 `shouldCompact:236` —— `contextTokens > contextWindow - reserveTokens`（默认 `reserveTokens=16384`，`keepRecentTokens=20000`，`:142`）。
  - 切点 `findCutPoint:388` —— 从尾部累计到约 `keepRecentTokens`，只在合法边界（user/assistant/bashExecution/summary）切，不切在 toolResult 上。
  - 摘要 `generateSummary:549` —— 结构化模板（Goal / Constraints / Progress / Key Decisions / Next Steps / Critical Context）；已有摘要用更新模板迭代。
  - 产物 `CompactionResult` = `{ summary, firstKeptEntryId, tokensBefore, details }`。
  - **`firstKeptEntryId` 语义**：该 id **之前**的历史折叠进 `summary`（回放为一条 compaction 消息），该 id **及之后**原样保留；下次压缩以上次的 `firstKeptEntryId` 为起点滚动更新，不重复摘要已保留区间。
- **分支摘要（branch summarization）**：`packages/agent-core/src/harness/compaction/branch-summarization.ts:252`（`generateBranchSummary`）—— 会话树切换分支时，把被放弃分支浓缩成一条 `branch_summary` 注入上下文。
- **运行时触发**：`src/auto-reply/reply/agent-runner-memory.ts:722`（`runPreflightCompactionIfNeeded`，回复前按投影 token 触发）；Codex/CLI runtime 跳过（自带压缩）。

### 4.2 跨会话（长期）= 插件化

- **core 只提供注册座**：`src/plugins/memory-state.ts:145`（`MemoryPluginCapability`：`promptBuilder` / `flushPlanResolver` / `runtime`）+ `registerMemoryCapability:181`。**core 不含任何具体记忆实现。**
- **实现插件**：
  - `memory-core`（默认，bundled）：文件型记忆 `MEMORY.md` / `memory/*.md`；工具 `memory_search`（`extensions/memory-core/index.ts:200`）、`memory_get`。**没有独立 add/recall 工具**——recall 即 search，写入靠 memory flush 编辑 markdown。
  - `memory-lancedb`：LanceDB 向量后端。
  - `memory-wiki`：编译式知识库（Obsidian 风格 vault），工具 `wiki_search` / `wiki_get` / `wiki_apply` / `wiki_lint` / `wiki_status`（`extensions/memory-wiki/src/tool.ts`）。
- **存储 + 检索**：`src/agents/memory-search.ts:293` —— 存到**每 agent 的 SQLite**（`~/.openclaw/agents/<id>/agent/openclaw-agent.sqlite`），**FTS（unicode61/trigram）+ sqlite-vec 向量**混合检索（默认 vector 0.7 / text 0.3 + MMR + 时间衰减）。分块 400 token / 80 overlap。默认 embedding provider `openai`。
- **写入（memory flush）**：`src/auto-reply/reply/agent-runner-memory.ts:1051`（`runMemoryFlushIfNeeded`）—— 接近上限时跑维护型 run（`trigger:"memory"`），把要点写进 workspace 记忆文件，随后被索引。
- **注入 agent 两种方式**：① 工具（`memory_search` / `memory_get` / `wiki_*`）；② system prompt digest（插件 `promptBuilder` → core `buildMemoryPromptSection`（`memory-state.ts:246`）→ `src/agents/system-prompt.ts:286`（`buildMemorySection`），可 `includeMemorySection:false` 关闭）。

### 4.3 存储位置约定

| 内容                                                            | 路径                                                                   |
| --------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Agent 工作区（含 `MEMORY.md` / `memory/*.md`）                  | `~/.openclaw/workspace`（或各 agent 的 workspaceDir）                  |
| 会话 transcript（JSONL）+ 索引                                  | `~/.openclaw/agents/<id>/sessions/<sessionId>.jsonl` + `sessions.json` |
| 每 agent SQLite（记忆索引 FTS+向量、agent 状态、auth profiles） | `~/.openclaw/agents/<id>/agent/openclaw-agent.sqlite`                  |
| 共享状态 SQLite（全局运行时状态 / 插件 KV）                     | `~/.openclaw/state/openclaw.sqlite`                                    |

---

## 5. Session 会话管理

**设计 = 树状 session 存储 + session-key 路由 + 生命周期/终态归一。**

### 5.1 Session 契约（树状）

`packages/agent-core/src/harness/session/session.ts:106`：薄 API 包裹可插拔 `SessionStorage`。

- 每个 entry 有 `parentId`（`types.ts:359`），`leaf` 指针决定当前可见路径 → **树/DAG**，支持分支。
- entry 判别联合（`types.ts:353-453`）：`message` / `model_change` / `thinking_level_change` / `compaction` / `branch_summary` / `custom` / `custom_message` / `label` / `session_info` / `leaf`。
- 关键方法：`buildContext()`（回放当前分支路径为模型上下文，遇 compaction 用摘要替换旧历史）、`appendMessage()` / `appendCompaction()` / `getBranch()` / `moveTo()`（切分支 leaf 并可写 branch_summary）。
- 存储实现：`JsonlSessionStorage`（`jsonl-storage.ts:211`，version 3 header + 逐行 entry，追加式）；`InMemorySessionStorage`（测试用）。

### 5.2 OpenClaw 侧实现与存储位置（含一处更正）

- **转录 = JSONL 树**：`src/agents/sessions/session-manager.ts`（`SessionManager`，文件命名 `<ts>_<sessionId>.jsonl`）。
- **索引 = `sessions.json`**：`SessionEntry`（sessionId / sessionFile / agentId / 模型覆盖 / ttl / updatedAt），路径 `src/config/sessions/paths.ts:36`。
- **更正**：session **转录与索引都是文件，不是 SQLite**；per-agent 的 `openclaw-agent.sqlite` 装的是 auth-profiles / agent 状态 / 记忆索引，**不是 transcript**（这与仓库 "SQLite-only" 规则有历史张力，属 migration debt）。
- **重要约束**（`src/gateway/server-methods/AGENTS.md`）：禁止直接写裸 `type:"message"` JSONL，必须经 `SessionManager.appendMessage(...)`，否则切断 leaf 路径、破坏 compaction/history。

### 5.3 Session key / 路由

- 派生：`src/config/sessions/session-key.ts:20`（`deriveSessionKey`）+ `src/routing/session-key.ts`。
- 命名空间 `agent:<agentId>:<...>`：
  - **直接会话**：`dmScope=main` 时折叠到 `agent:<id>:main`（`buildAgentMainSessionKey:213`）；也支持 per-peer / per-channel-peer 变体。
  - **群/频道**：`agent:<id>:<channel>:group|channel:<peerId>` 隔离。
  - **线程**：再加 `:thread:<id>` 后缀（`resolveThreadSessionKeys:339`）。
- Gateway 侧 canonical 化：`src/gateway/session-store-key.ts`、`server-session-key.ts`。

### 5.4 生命周期

- **找到/创建 + 绑定 agentId**：Gateway `sessions.create`（`src/gateway/server-methods/sessions.ts:1258`）经 `toAgentStoreSessionKey` 规范 → 建 `sessions.json` 条目 + JSONL 转录；`sessions.send` 空 agent-main 会自动建。
- **忙碌（busy）/并发**：`session-active-runs.ts:89`（`hasVisibleActiveSessionRun`）；正在跑时新消息进 steer/followUp 队列，`agent-session.ts` 用 `runWithSessionWriteLock` 串行写；抢占用 `interruptSessionRunIfActive`（`sessions.ts:584`）。
- **idle / max age**：`SessionEntry.ttlMs` + `lastInteractionAt` 驱动，`sessions.cleanup` / store pruning 剪枝。
- **终态归一**：`src/agents/agent-run-terminal-outcome.ts:98`（`buildAgentRunTerminalOutcome`）—— reason ∈ `completed | hard_timeout | timed_out | cancelled | aborted | blocked | failed`；粘性（hard_timeout/cancelled 不被覆盖，`:81`）+ 可合并（`mergeAgentRunTerminalOutcome:196`）。

### 5.5 与 Gateway 的关系

- RPC：`sessions.list`（operator.read）/ `sessions.subscribe` / `sessions.messages.subscribe` / `sessions.get` / `sessions.delete`（admin）等（`src/gateway/server-methods/sessions.ts`）。
- 事件广播：`emitSessionsChanged` → `sessions.changed`；`emitSessionOperation` → `session.operation`（compact 进度），只发给订阅连接、慢连接丢弃。

---

## 6. 通用清单里遗漏的关键模块

以下模块是通用 Agent 架构常被忽略、但 OpenClaw 作为生产级多通道 Agent **必备**的部分。

### 6.1 System Prompt 组装

`src/agents/system-prompt.ts` —— Agent"是谁、能干什么"的定义处：人格/指令、工具提示、记忆 digest（`buildMemorySection:286`）、skill 列表、环境信息拼成系统提示。配套 prompt cache 稳定性 `system-prompt-cache-boundary.ts`（保证 map/set/列表确定性排序，命中厂商 prompt 缓存）。

### 6.2 Reasoning / Thinking 档位

`packages/agent-core/src/reasoning.ts`（`resolveAgentReasoningOption`）+ `Model.thinkingLevelMap`。OpenClaw 归一化档位 `off/minimal/low/medium/high/xhigh/max` → 各厂商 thinking 参数与 token 预算（`thinkingBudgets`）。`clampReasoning` 处理不支持的档位（如 `xhigh→high`）。

### 6.3 Sub-agents / 多智能体

`src/agents/subagent-spawn.ts`、`subagent-registry-run-manager.ts`、`subagent-target-policy.ts`。Agent 可派生子 agent（如 Task 工具），涉及嵌套 run、目标策略、超时（`subagent-run-timeout`）、liveness、命名（`subagent-task-name.ts`）。

### 6.4 工具执行的安全边界（审批 + 沙箱）

- **审批**：exec/plugin approvals（`src/infra/approval-*`），通过 `beforeToolCall` hook 拦截危险操作，等待用户 `/approve`。
- **沙箱/工作区**：`src/agents/workspace.ts`、`src/agents/sandbox/*`（文件系统隔离、只读挂载，如把 `.agents/skills` 只读挂进沙箱）。这是 Agent 能安全执行 shell/文件操作的关键。

### 6.5 Embedded Agent Runner（编排层）

`src/agents/embedded-agent-runner/*` —— OpenClaw 在 agent-core 之上真正跑一次 run 的编排器：装配 model/tools/session/memory、应用最终工具策略（`effective-tool-policy.ts`）、attempt/retry（`run/attempt.ts`）。研究"一条消息如何变成一次 agent run"的入口。

### 6.6 Usage / 成本核算

`src/agents/usage.ts` —— token 用量与成本累计，也回喂给 compaction 的 token 估算。

### 6.7 Timeout / Liveness

`src/agents/timeout.ts` + `agent-run-terminal-outcome.ts` 的 timeoutPhase/liveness，区分 hard timeout vs soft timeout，决定终态优先级。

### 6.8 工具循环检测

`src/agents/tool-loop-detection.ts`（+ `tool-loop-detection-config.ts`）—— 防止 Agent 陷入重复调同一工具的死循环。

---

## 7. 关键源码索引

| 主题                                   | 路径                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------- |
| Agent 类（有状态包装）                 | `packages/agent-core/src/agent.ts`                                                    |
| Agent 循环（ReAct）                    | `packages/agent-core/src/agent-loop.ts`                                               |
| Harness（会话/压缩/队列/hooks）        | `packages/agent-core/src/harness/agent-harness.ts`                                    |
| 上下文压缩                             | `packages/agent-core/src/harness/compaction/compaction.ts`                            |
| 分支摘要                               | `packages/agent-core/src/harness/compaction/branch-summarization.ts`                  |
| Session 契约 + JSONL 存储              | `packages/agent-core/src/harness/session/{session,jsonl-storage,storage-base}.ts`     |
| Skill 格式化                           | `packages/agent-core/src/harness/skills.ts`                                           |
| LLM 类型契约（Model/Message/StreamFn） | `packages/llm-core/src/types.ts`                                                      |
| LLM 分发注册表                         | `packages/llm-runtime/src/{stream,api-registry}.ts`                                   |
| Agent Runtime 装配                     | `src/agents/runtime/index.ts`                                                         |
| LLM SDK 门面                           | `src/plugin-sdk/llm.ts`、`src/llm/stream.ts`                                          |
| provider 插件契约/入口                 | `src/plugins/types.ts`、`src/plugin-sdk/provider-entry.ts`                            |
| 工具目录/策略/有效清单                 | `src/agents/{tool-catalog,tool-policy-pipeline,tools-effective-inventory-build}.ts`   |
| 工具装配（一次 run）                   | `src/agents/embedded-agent-runner/run/attempt.ts`                                     |
| MCP client（发现/物化/传输）           | `src/agents/{agent-bundle-mcp-runtime,agent-bundle-mcp-materialize,mcp-transport}.ts` |
| MCP server                             | `src/mcp/*`                                                                           |
| Skills 发现                            | `src/skills/loading/session.ts`                                                       |
| 记忆注册座 / 检索                      | `src/plugins/memory-state.ts`、`src/agents/memory-search.ts`                          |
| transcript 策略/脱敏                   | `src/agents/{transcript-policy,transcript-redact}.ts`                                 |
| session-key 路由                       | `src/config/sessions/session-key.ts`、`src/routing/session-key.ts`                    |
| session 实现/索引                      | `src/agents/sessions/session-manager.ts`、`src/config/sessions/paths.ts`              |
| 运行终态归一                           | `src/agents/agent-run-terminal-outcome.ts`                                            |
| System prompt                          | `src/agents/system-prompt.ts`                                                         |
| Sub-agents                             | `src/agents/subagent-spawn.ts`                                                        |
| 审批 / 沙箱                            | `src/infra/approval-*`、`src/agents/workspace.ts`、`src/agents/sandbox/*`             |

---

## 8. 结论

OpenClaw 的 Agent 运行时是一套**自研、事件驱动、可打断的 ReAct 内核**，通过清晰的分层把"厂商差异、能力接入、记忆、会话"解耦：

1. **框架**：`agent-core` 提供 `Agent`（状态）+ `agent-loop`（ReAct 循环）+ `CoreAgentHarness`（会话/压缩/队列/hooks），OpenClaw 侧 `embedded-agent-runner` 负责真实 run 的编排。
2. **LLM 接入**：以 `model.api` 为键的三段式分发 + 声明式 `ProviderPlugin`，新增模型基本"清单 + 钩子"即可，Core 与厂商彻底解耦。
3. **能力接入**：Tools（原生可执行）/ MCP（投影成 tool，复用工具管线）/ Skills（提示词注入，另走一路）——三条路径归宿不同。
4. **记忆**：会话内 compaction（core 内置、滚动摘要）+ 跨会话插件化（SQLite FTS/向量 + prompt digest），长期记忆完全插件化。
5. **会话**：树状 JSONL 存储 + `sessions.json` 索引 + `agent:<id>:...` session-key 路由 + 粘性终态归一。
6. **遗漏补全**：System Prompt 组装、Reasoning 档位、Sub-agents、审批+沙箱、Embedded Runner、Usage、Timeout、循环检测——这些才让它成为生产级 Agent。

一条消息的**端到端全链路时序**（消息进入 → session 解析 → auto-reply 分发 → 工具/记忆/prompt 装配 → loop → 终态 → 回复投递）见 **[phase8](./phase8_一条消息端到端时序解析.md)**，它把本文各模块与 phase3/phase5/phase6/phase7 串成一条跨层调用链。
