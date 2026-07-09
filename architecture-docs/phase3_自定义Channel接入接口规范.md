# Phase 3：自定义 Channel 接入接口规范与对接指南

> 目标：把 OpenClaw **channel（消息通道）插件的统一输入/输出接口规范**讲清楚，指引你后续开发一个自定义 channel 并正确对接到当前系统。
>
> 本文所有契约均以源码为准，关键路径以仓库相对路径标注。核心契约文件：
>
> - `src/channels/plugins/types.plugin.ts`（插件根契约 `ChannelPlugin`）
> - `src/channels/plugins/types.core.ts`（能力/消息/会话 grammar）
> - `src/channels/plugins/types.adapters.ts`（配置/安全/配对/网关/生命周期等适配器）
> - `src/channels/plugins/outbound.types.ts`（出站适配器）
> - `src/channels/message/types.ts`（message 适配器 / receipt / durability）
> - `src/plugin-sdk/channel-contract.ts`（对外导出的 channel 契约门面）
> - `docs/plugins/sdk-channel-plugins.md`（官方开发指南）

---

## 0. 一页速览（TL;DR）

| 维度           | 结论                                                                                                | 源码锚点                                       |
| -------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| channel 是什么 | 外部消息平台的**收/发适配器**,进程内被 core 加载                                                    | `src/channels/**`(核心)+ `extensions/*`(实现)  |
| 接入契约       | 实现一个 `ChannelPlugin` 对象,经 `defineChannelPluginEntry` 注册                                    | `types.plugin.ts:66`                           |
| 核心分工       | **core 拥有** `message` 工具/prompt/session-key/分发;**插件拥有** 配置/安全/配对/会话语义/出站/线程 | `docs/plugins/sdk-channel-plugins.md:21`       |
| 入站(inbound)  | 插件收平台事件 → 归一化 → `record + dispatch` 交给 core → Agent                                     | `openclaw/plugin-sdk/channel-inbound`          |
| 出站(outbound) | core 调插件的 `outbound` / `message.send` 适配器发回平台,返回 `MessageReceipt`                      | `outbound.types.ts:149`、`message/types.ts:84` |
| 必填最小面     | `id` + `meta` + `capabilities` + `config`                                                           | `types.plugin.ts:66`                           |
| 能力声明       | `capabilities` 静态声明 chatTypes/media/reactions/threads…                                          | `types.core.ts:304`                            |
| 注册入口       | `defineChannelPluginEntry({ id, plugin, registerFull })`                                            | `docs:569`                                     |

一句话:**自定义 channel = 实现一个 `ChannelPlugin` 对象 → 声明能力 → 写入站(把平台消息喂给 core)和出站(把回复发回平台)两条适配器 → 用 entry 注册。core 的对话/会话/分发全部复用。**

---

## 1. Channel 在系统中的角色与边界

### 1.1 core 与插件的分工（先记死这条线）

来源 `docs/plugins/sdk-channel-plugins.md:21`：

**core 拥有（你不用写）：**

- 共享的 `message` 工具、prompt 装配
- 外层 session-key 形状、通用 `:thread:` 记账、分发
- 审批的同聊 `/approve`、通用审批按钮与回退投递

**插件拥有（你要实现）：**

- **Config** — 账号解析与设置向导
- **Security** — 私信策略与白名单
- **Pairing** — 私信配对审批
- **Session grammar** — 平台会话 id(群/话题/线程)如何映射到 base 会话
- **Outbound** — 把文本/媒体/投票发回平台
- **Threading** — 回复如何串线程
- **Heartbeat typing** — 可选的“正在输入”信号

### 1.2 数据流回顾（承接 phase1/系统架构）

```
外部平台 ──►[入站] Channel 插件 ── 归一化 ──► core(session/agent) ── 产出回复 ──►[出站] Channel 插件 ──► 外部平台
```

- 入站/出站都在 **Gateway 进程内**,插件通过进程内函数调用与 core 交互,**不经过 WebSocket control plane**。
- core 把产生的 `chat`/`agent` 事件广播给 control plane 客户端(观测),这是旁路。

---

## 2. 插件根契约：`ChannelPlugin`

这是接入的总入口对象(`src/channels/plugins/types.plugin.ts:66`)。字段极多但**绝大多数可选**,按需实现即可。

```ts
export type ChannelPlugin<ResolvedAccount = any, Probe = unknown, Audit = unknown> = {
  // —— 必填基础 ——
  id: ChannelId;                       // 通道唯一 id,如 "acme-chat"
  meta: ChannelMeta;                   // 展示元数据(label/docs/blurb…)
  capabilities: ChannelCapabilities;   // 静态能力声明(见 §3)
  config: ChannelConfigAdapter<ResolvedAccount>; // 账号解析(见 §6)

  // —— 常用可选 ——
  configSchema?: ChannelConfigSchema;  // 校验 channels.<id> 配置
  setup?: ChannelSetupAdapter;         // 设置/账号写入
  setupWizard?: ...;                   // 交互式向导
  security?: ChannelSecurityAdapter;   // 私信策略/白名单(见 §6)
  pairing?: ChannelPairingAdapter;     // 私信配对审批
  outbound?: ChannelOutboundAdapter;   // 出站发送(见 §5)
  message?: ChannelMessageAdapterShape;// 现代出站/receipt/durability(见 §5)
  messaging?: ChannelMessagingAdapter; // 目标解析/会话 grammar(见 §7)
  threading?: ChannelThreadingAdapter; // 线程/回复策略
  gateway?: ChannelGatewayAdapter;     // 启停账号 + 入站启动点(见 §4)
  lifecycle?: ChannelLifecycleAdapter; // 配置变更/启动维护
  status?: ChannelStatusAdapter;       // 状态/探针/审计
  doctor?: ChannelDoctorAdapter;       // 配置迁移/修复
  actions?: ChannelMessageActionAdapter; // 参与共享 message 工具
  heartbeat?: ChannelHeartbeatAdapter; // 打字/心跳
  directory?: ChannelDirectoryAdapter; // 通讯录(用户/群列表)
  approvalCapability?: ChannelApprovalCapability; // 审批(多数不用)
  gatewayMethods?: string[];           // 注册的 gateway RPC 方法名
  gatewayMethodDescriptors?: ChannelGatewayMethodDescriptor[];
  agentTools?: ChannelAgentToolFactory | ChannelAgentTool[]; // 通道自带工具
  // …其余高级适配器见源码
};
```

> **最小可用集**：`id` + `meta` + `capabilities` + `config`。要真正收发消息,再加 `gateway`(入站启动)与 `outbound`/`message`(出站)。

---

## 3. 能力声明：`ChannelCapabilities`（输入契约的“自我描述”）

来源 `src/channels/plugins/types.core.ts:304`。core 用它决定给 Agent 暴露哪些操作、如何适配 presentation。

```ts
export type ChannelCapabilities = {
  chatTypes: Array<ChatType | "thread">; // 必填:支持的会话类型 direct/group/channel/thread
  polls?: boolean; // 原生投票
  reactions?: boolean; // 表情回应
  edit?: boolean; // 编辑消息
  unsend?: boolean; // 撤回
  reply?: boolean; // 引用回复
  effects?: boolean;
  groupManagement?: boolean;
  threads?: boolean; // 线程
  media?: boolean; // 媒体收发
  tts?: { voice?: ChannelTtsVoiceDeliveryCapabilities }; // 语音投递
  nativeCommands?: boolean; // 原生命令(slash)
  blockStreaming?: boolean; // 分块流式
};
```

> 只声明**平台真正支持**的能力。声明为 `true` 但没实现对应适配器,会导致 core 走到你没实现的路径。

---

## 4. 入站接口（Inbound）：把平台消息喂给 core

入站是**插件主导**的:每个 channel 拥有自己的入站管线(`docs:663` 明确“Inbound message handling is channel-specific”)。核心模式如下。

### 4.1 启动入站监听：`gateway.startAccount`

来源 `types.adapters.ts:342`。Gateway 启动某个账号时调用,你在这里建立与平台的连接(webhook/长连接/轮询),并拿到 `channelRuntime` 用于分发。

```ts
export type ChannelGatewayAdapter<ResolvedAccount> = {
  startAccount?: (ctx: ChannelGatewayContext<ResolvedAccount>) => Promise<unknown>;
  stopAccount?: (ctx: ChannelGatewayContext<ResolvedAccount>) => Promise<void>;
  resolveGatewayAuthBypassPaths?: (params) => string[]; // webhook 免鉴权路径
  loginWithQrStart?/loginWithQrWait?/logoutAccount?: ...; // 需要登录态的通道
};
```

`ChannelGatewayContext`(`types.adapters.ts:244`)提供:

- `cfg` / `accountId` / `account`（解析后的账号）
- `abortSignal`（停止信号,务必监听以优雅关闭）
- `getStatus()` / `setStatus()`（上报运行状态,反映到 `channels status`）
- `channelRuntime`（**关键**:AI 分发/路由/会话/媒体等运行时助手）

### 4.2 收到平台事件后：归一化 → record + dispatch

标准流程(参考 `docs:311` 与 SDK 子路径):

1. **收平台事件**(webhook handler 或长连接回调)。
2. **鉴权/去重/mention 判定**:用 `openclaw/plugin-sdk/channel-mention-gating` 的 `resolveInboundMentionDecision({ facts, policy })` 决定是否处理(群里是否需要 @、命令旁路等)。
3. **构造入站事件上下文并投递**:用 `openclaw/plugin-sdk/channel-inbound` / `openclaw/plugin-sdk/inbound-envelope` 把消息归一化成 core 认识的入站信封,`record`(写入会话历史)+ `dispatch`(触发 agent 运行)。
4. **回复投递**:通过 `channelRuntime.reply.dispatchReplyWithBufferedBlockDispatcher(...)`,在其 `deliver` 回调里调用你的出站发送(见 §5)。

`gateway.startAccount` 文档示例(`types.adapters.ts:281`)展示了 `channelRuntime.reply.dispatchReplyWithBufferedBlockDispatcher` 的用法。

### 4.3 webhook 型入站：注册 HTTP 路由

若你的平台走 webhook(如飞书 webhook 模式),在 `registerFull` 里注册路由(`docs:642`):

```ts
registerFull(api) {
  api.registerHttpRoute({
    path: "/acme-chat/webhook",
    auth: "plugin",           // 插件自管鉴权(自己验签)
    handler: async (req, res) => {
      const event = parseWebhookPayload(req);   // 解析平台事件
      await handleAcmeChatInbound(api, event);  // 归一化 + record + dispatch
      res.statusCode = 200; res.end("ok"); return true;
    },
  });
}
```

> 若走长连接/轮询(如飞书 websocket 模式),则在 `startAccount` 内建立连接,回调里做同样的“归一化 + record + dispatch”。**入口可换(webhook/长连接),后端归一化+分发逻辑复用**。

### 4.4 入站 ack 策略（可选,durable 收信）

来源 `src/channels/message/types.ts:374`。若平台需要显式 ack 且你想控制 ack 时机,声明:

```ts
message: {
  receive: {
    defaultAckPolicy: "after_agent_dispatch", // 或 after_receive_record / after_durable_send / manual
    supportedAckPolicies: ["after_receive_record", "after_agent_dispatch"],
  },
}
```

---

## 5. 出站接口（Outbound）：把回复发回平台

出站是 **core 主导、调用你的适配器**。有两代 API,新通道优先用 `message` 适配器。

### 5.1 现代出站：`message` 适配器（推荐）

来源 `src/channels/message/types.ts:396`。返回**归一化 receipt**,支持重试/恢复/durable。

```ts
message: {
  id?: string;
  send?: {
    text?:    (ctx: ChannelMessageSendTextContext)    => Promise<{ receipt: MessageReceipt; messageId?: string }>;
    media?:   (ctx: ChannelMessageSendMediaContext)   => Promise<...>;
    payload?: (ctx: ChannelMessageSendPayloadContext) => Promise<...>; // 结构化载荷
    poll?:    (ctx: ChannelMessageSendPollContext)    => Promise<...>;
    lifecycle?: { beforeSendAttempt?, afterSendSuccess?, afterSendFailure?, afterCommit? };
  };
  durableFinal?: {                       // 声明可靠最终投递能力(见 5.3)
    capabilities?: DurableFinalDeliveryRequirementMap;
    reconcileUnknownSend?: (ctx) => ...; // 未知态发送对账
  };
  live?: { capabilities?, finalizer? };  // 草稿预览/流式(可选)
  receive?: { defaultAckPolicy?, supportedAckPolicies? };
}
```

**发送上下文关键字段**(`message/types.ts:169`)：`cfg`、`to`、`text`、`accountId`、`replyToId`、`replyToIdSource`("explicit"|"implicit")、`threadId`、`silent`、`signal`。媒体上下文另有 `mediaUrl`/`mediaAccess`/`mediaReadFile`/`audioAsVoice`。

**回执 `MessageReceipt`**(`message/types.ts:84`)——发送后**必须返回**,让 core 能编辑/撤回/对账:

```ts
type MessageReceipt = {
  primaryPlatformMessageId?: string;
  platformMessageIds: string[]; // 一次逻辑发送产生的所有平台消息 id
  parts: MessageReceiptPart[]; // 分段(text/media/voice/poll/card…)
  threadId?: string;
  replyToId?: string;
  editToken?: string;
  deleteToken?: string;
  sentAt: number;
  raw?: readonly MessageReceiptSourceResult[];
};
```

### 5.2 传统出站：`outbound` 适配器（兼容）

来源 `src/channels/plugins/outbound.types.ts:149`。较老通道用,返回 `OutboundDeliveryResult`。

```ts
outbound: {
  deliveryMode: "direct" | "gateway" | "hybrid"; // 必填:发送在本地/经网关/混合
  chunker?: (text, limit, ctx?) => string[];     // 长文本分块
  textChunkLimit?: number;
  presentationCapabilities?: ChannelPresentationCapabilities; // 按钮/菜单/上限
  deliveryCapabilities?: ChannelDeliveryCapabilities;
  renderPresentation?: (params) => ReplyPayload | null;       // 渲染便携 presentation 为原生
  sendText?:  (ctx: ChannelOutboundContext) => Promise<OutboundDeliveryResult>;
  sendMedia?: (ctx: ChannelOutboundContext) => Promise<OutboundDeliveryResult>;
  sendPayload?: (ctx: ChannelOutboundPayloadContext) => Promise<OutboundDeliveryResult>;
  sendPoll?:  (ctx: ChannelPollContext) => Promise<ChannelPollResult>;
  pinDeliveredMessage?, beforeDeliverPayload?, afterDeliverPayload?: ...;
}
```

`deliveryMode` 三选一是关键契约：

- `direct`：插件直接发到平台(大多数)
- `gateway`：必须经 Gateway 主机发(需要主机侧凭据/媒体根)
- `hybrid`：两者皆可

### 5.3 durable / presentation / receipt 三个契约点

- **durableFinal.capabilities**（`message/types.ts:17`）：声明你能可靠保证的能力(`text/media/poll/payload/silent/replyTo/thread/nativeQuote/batch/reconcileUnknownSend/afterSendSuccess/afterCommit`)。**只有在契约测试证明原生副作用与回执后才声明**,否则 core 会误以为可靠。
- **presentationCapabilities**（`outbound.types.ts:49`）：声明按钮/菜单/分隔块支持与上限(maxActions、maxLabelLength、maxValueBytes、markdownDialect…),core 据此把便携 presentation 适配成你的原生能力。
- **receipt**：见 §5.1,发送后返回,支撑编辑/撤回/对账/幂等。

---

## 6. 配置 / 安全 / 配对契约

### 6.1 配置适配器 `config`（必填）

来源 `types.adapters.ts:121`。core 通过它读账号,而不直接读配置树:

```ts
config: {
  listAccountIds: (cfg) => string[];                     // 必填:枚举账号
  resolveAccount: (cfg, accountId?) => ResolvedAccount;  // 必填:解析成运行期账号对象
  defaultAccountId?: (cfg) => string;
  isEnabled?/isConfigured?/disabledReason?/unconfiguredReason?: ...;
  describeAccount?: (account, cfg) => ChannelAccountSnapshot; // 状态快照
  setAccountEnabled?/deleteAccount?: ...;
  resolveAllowFrom?: (params) => Array<string|number>;   // 白名单
}
```

配置校验分两处(`docs:434`)：

- `configSchema`：校验 `plugins.entries.<id>.config`（插件自身设置）
- manifest 的 `channelConfigs.<id>.schema`：校验 `channels.<id>`（账号配置,冷路径用于 setup/UI/schema）

### 6.2 安全适配器 `security`

来源 `types.adapters.ts:844`。定义私信策略与审计:

```ts
security: {
  resolveDmPolicy?: (ctx) => ChannelSecurityDmPolicy | null; // policy + allowFrom + 提示
  collectWarnings?: (ctx) => string[];
  collectAuditFindings?: (ctx) => Array<{ checkId, severity, title, detail, remediation? }>;
  applyConfigFixes?: (params) => ChannelDoctorConfigMutation;
}
```

`ChannelSecurityDmPolicy`(`types.core.ts:322`)含 `policy`、`allowFrom`、`allowFromPath`、`approveHint`、`normalizeEntry`。

### 6.3 配对适配器 `pairing`

私信配对审批流。声明后,新联系人首次私信需通过验证码等方式配对。示例(`docs:505`)用 `pairing.text` 声明 idLabel/message/notify 即可,底层由 SDK 组装。

---

## 7. 会话语义（Session grammar）：`messaging`

这是**平台特有会话 id 如何映射到内部会话**的关键契约,来源 `types.core.ts:491`。若你的平台在会话 id 里编码了话题/线程(如 Telegram topic、飞书 sender scope),必须实现:

```ts
messaging: {
  targetPrefixes?: readonly string[];         // 显式目标前缀(供 core 拒绝跨通道目标)
  normalizeTarget?: (raw) => string | undefined;

  // 【核心】把平台 rawId 解析成 base 会话 + 线程 + 父候选
  resolveSessionConversation?: (params: { kind: "group"|"channel"; rawId: string }) => {
    id: string;
    threadId?: string | null;
    baseConversationId?: string | null;
    parentConversationCandidates?: string[]; // 从最窄父到最宽 base,有序
  } | null;

  resolveSessionTarget?: (params) => string | undefined;   // 反向:会话 → 发送目标
  resolveOutboundSessionRoute?: (params) => ChannelOutboundSessionRoute; // 出站路由/线程身份
  targetResolver?: { looksLikeId?, resolveTarget?, reservedLiterals? }; // 目标解析
  inferTargetChatType?: (params) => ChatType;
}
```

> 会话 grammar 决定了“同一个群里的不同话题会不会被当成同一个会话”。**这是自定义 channel 最容易出错、也最需要实现正确的地方。**
>
> 冷启动兼容：bundled 通道可另外暴露顶层 `session-key-api.ts`(`resolveSessionConversation` 同名导出),供注册表就绪前使用。

---

## 8. 注册入口与打包

### 8.1 package.json + manifest

来源 `docs:380`。`package.json` 的 `openclaw.channel` 标记它是 channel 插件；`openclaw.plugin.json` 声明 kind/channels/configSchema/channelConfigs。

```jsonc
// package.json
{
  "name": "@myorg/openclaw-acme-chat",
  "type": "module",
  "openclaw": {
    "extensions": ["./index.ts"],
    "setupEntry": "./setup-entry.ts",
    "channel": {
      "id": "acme-chat",
      "label": "Acme Chat",
      "blurb": "Connect OpenClaw to Acme Chat.",
    },
  },
}
```

```jsonc
// openclaw.plugin.json
{
  "id": "acme-chat",
  "kind": "channel",
  "channels": ["acme-chat"],
  "name": "Acme Chat",
  "description": "Acme Chat channel plugin",
  "configSchema": { "type": "object", "additionalProperties": false, "properties": {} },
  "channelConfigs": {
    "acme-chat": {
      "schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "token": { "type": "string" },
          "allowFrom": { "type": "array", "items": { "type": "string" } },
        },
      },
      "uiHints": { "token": { "label": "Bot token", "sensitive": true } },
    },
  },
}
```

### 8.2 入口 entry（`index.ts`）

来源 `docs:569`。用 `defineChannelPluginEntry` 注册,自动处理“元数据发现 vs 完整运行时”的分裂:

```ts
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { acmeChatPlugin } from "./src/channel.js";

export default defineChannelPluginEntry({
  id: "acme-chat",
  name: "Acme Chat",
  description: "Acme Chat channel plugin",
  plugin: acmeChatPlugin,
  registerCliMetadata(api) {
    /* 注册 CLI 命令描述符(解析期,不激活运行时) */
  },
  registerFull(api) {
    // 运行时:注册 webhook 路由、gateway RPC 方法等
    // 注意:自定义 gateway 方法用插件前缀;config.*/exec.approvals.*/wizard.*/update.* 为保留 admin 命名空间
  },
});
```

### 8.3 setup entry（`setup-entry.ts`）

轻量入口,供未启用/未配置时的冷路径(status/list/setup)使用,**不得启动客户端/监听器**：

```ts
import { defineSetupPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { acmeChatPlugin } from "./src/channel.js";
export default defineSetupPluginEntry(acmeChatPlugin);
```

### 8.4 热路径导入纪律（重要）

`docs:231` + `src/channels/AGENTS.md`：channel 入口文件(`channel.ts`、`channel-plugin-api.ts` 等)是**热导入路径**,不要在其中静态导入 send/monitor/probe/setup 等重运行时模块。把它们放到 `registerFull(...)`、runtime setter 或 lazy 适配器里,保持启动开销低。

---

## 9. 自定义 Channel 接入清单（Checklist）

按顺序落地一个可用的自定义 channel：

1. **建包**：`package.json`(`openclaw.channel`)+ `openclaw.plugin.json`(kind/channels/channelConfigs)。
2. **写插件对象**：`ChannelPlugin`,先给齐 `id`/`meta`/`capabilities`/`config`。可用 `createChatChannelPlugin`(`openclaw/plugin-sdk/channel-core`)声明式组装。
3. **能力声明**：`capabilities` 只标平台真支持的(chatTypes 必填)。
4. **配置/安全/配对**：`config.resolveAccount`(必)、`security.resolveDmPolicy`、`pairing`。
5. **会话 grammar**：`messaging.resolveSessionConversation`(若会话 id 含话题/线程,必须正确实现)。
6. **入站**：`gateway.startAccount` 建连接;webhook 走 `api.registerHttpRoute`;收到事件 → mention 判定 → `record + dispatch`(`channel-inbound`/`inbound-envelope`)→ 回复经 `channelRuntime.reply`。
7. **出站**：优先 `message.send.{text,media,payload,poll}` 返回 `MessageReceipt`;老式用 `outbound.{sendText,sendMedia}` + `deliveryMode`。按平台真实能力声明 `durableFinal.capabilities` / `presentationCapabilities`。
8. **注册**：`index.ts` 用 `defineChannelPluginEntry`;`setup-entry.ts` 用 `defineSetupPluginEntry`。
9. **状态/诊断(可选)**：`status`(探针/快照)、`doctor`(配置迁移)。
10. **测试**：colocated `src/channel.test.ts`,验证 `resolveAccount`/`inspectAccount`/能力等。

---

## 10. 关键源码与文档索引

| 主题                                       | 路径                                                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| 插件根契约 `ChannelPlugin`                 | `src/channels/plugins/types.plugin.ts`                                                              |
| 能力/消息/会话 grammar                     | `src/channels/plugins/types.core.ts`                                                                |
| 配置/安全/配对/网关/生命周期适配器         | `src/channels/plugins/types.adapters.ts`                                                            |
| 传统出站适配器                             | `src/channels/plugins/outbound.types.ts`                                                            |
| 现代 message 适配器 / receipt / durability | `src/channels/message/types.ts`                                                                     |
| 对外 channel 契约门面                      | `src/plugin-sdk/channel-contract.ts`                                                                |
| 入口契约 / bundled entry                   | `src/plugin-sdk/channel-entry-contract.ts`                                                          |
| 官方开发指南（最实用）                     | `docs/plugins/sdk-channel-plugins.md`                                                               |
| 出站/receipt 契约文档                      | `docs/plugins/sdk-channel-outbound.md`                                                              |
| channel 边界规则                           | `src/channels/AGENTS.md`                                                                            |
| 参考实现(真实入站/出站)                    | `extensions/feishu/`、`extensions/telegram/`、`extensions/discord/`、bundled `msteams`/`googlechat` |

---

## 11. 结论

- **统一输入/输出接口 = 一个 `ChannelPlugin` 对象**：`capabilities` 声明能力,`gateway.startAccount` + 入站归一化(`record + dispatch`)承担**输入**,`message.send` / `outbound.*` 返回 `MessageReceipt` 承担**输出**,`config`/`security`/`pairing`/`messaging` 提供账号、安全与会话语义。
- **core 复用面**：对话、session-key、分发、审批、prompt 全部由 core 拥有,你只写“翻译层”。
- **对接要点**：入口可换(webhook/长连接),后端归一化+分发复用;出站按平台真实能力如实声明 durable/presentation;会话 grammar(`resolveSessionConversation`)必须正确;热路径保持 lazy;用 `defineChannelPluginEntry` 注册。

参考 `extensions/feishu/` 和 `extensions/telegram/` 这两个功能完整的真实通道,是落地自定义 channel 时最好的对照样板。
