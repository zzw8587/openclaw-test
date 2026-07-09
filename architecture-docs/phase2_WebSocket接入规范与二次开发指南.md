# Phase 2：WebSocket 标准接入方式、接口规范与二次开发指南

> 目标：在“Gateway 是完整后端、只要通过 WebSocket 接入即可复用大部分能力”这一认知基础上，
> 结合源码给出 **① 标准接入方式与核心功能模块 ② 客户端 ↔ Gateway 的输入/输出接口规范 ③ 二次开发新客户端需要关注的技术细节**。
>
> 本文所有结论均以源码为准，关键路径以仓库相对路径标注，可直接跳转核对。

---

## 0. 一页速览（TL;DR）

| 维度         | 结论                                                                                             | 源码锚点                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| 传输         | 单条 **WebSocket** 长连接，收发 **JSON 文本帧**                                                  | `packages/gateway-protocol/src/schema/frames.ts`                              |
| 协议版本     | 当前 `PROTOCOL_VERSION = 4`，握手时协商 min/max                                                  | `packages/gateway-protocol/src/version.ts`                                    |
| 帧类型       | 三种：`req`（请求）/ `res`（响应）/ `event`（服务端推送）                                        | `frames.ts` `RequestFrameSchema` / `ResponseFrameSchema` / `EventFrameSchema` |
| 握手         | 连接后服务端先推 `connect.challenge`（带 nonce），客户端再发 `connect` 请求，服务端回 `hello-ok` | `docs/gateway/protocol.md`、`src/gateway/client.ts`                           |
| 身份         | `client.id` + `client.mode` + `role`(operator/node) + `scopes`                                   | `packages/gateway-protocol/src/client-info.ts`                                |
| 鉴权         | token / password / deviceToken / bootstrapToken + 可选 Ed25519 设备签名                          | `ConnectParamsSchema.auth` / `.device`                                        |
| 复用面       | **hello-ok 后所有 RPC 方法 + 事件流全部可用**，无需改 Gateway                                    | `src/gateway/server-methods-list.ts`                                          |
| 官方客户端库 | `@openclaw/gateway-client`（`GatewayClient` 类，跨端复用）                                       | `packages/gateway-client/src/client.ts`                                       |

一句话：**新客户端 = 建立 WebSocket → 完成 `connect` 握手 → 用 `req/res` 调方法、用 `event` 收推送。Gateway 端 0 改动即可复用。**

---

## 1. 标准接入方式与核心功能模块

### 1.1 接入的物理路径

Gateway 默认监听 `18789`（HTTP + WebSocket 同端口）。WebSocket 升级发生在同一个 HTTP server 上：

- HTTP 路由与升级入口：`src/gateway/server-http.ts`、`src/gateway/server.impl.ts`
- WebSocket 连接处理器：`src/gateway/server/ws-connection.ts`
  （负责 pre-auth 限额、握手鉴权、presence 登记、消息处理器挂载）

连接 URL 形态（以浏览器 Control UI 为例）：

```
ws://127.0.0.1:18789/           # 本地
wss://<host>:<port>/            # 远程 / TLS
```

> Token 通常通过 URL fragment（`#token=...`）或 `auth` 字段传入，**不要**放在 query string 里（会进日志）。

### 1.2 标准接入的 6 个步骤（源码级）

以官方 `GatewayClient`（`src/gateway/client.ts` → 复用 `packages/gateway-client/src/client.ts`）为参照，一次完整接入是：

```
1) 打开 WebSocket 连接                     ws = new WebSocket(url)
2) 等待服务端事件 connect.challenge         { event:"connect.challenge", payload:{ nonce } }
3) 用 nonce 组装并发送 connect 请求          { type:"req", method:"connect", params:{...} }
4) 服务端校验 → 回 hello-ok                  { type:"res", ok:true, payload:{ type:"hello-ok", ... } }
5) 读取 hello-ok.features / .auth / .policy  得到可用方法、已授予 scope、载荷上限
6) 之后自由收发：req→res 调 RPC，订阅 event   进入正常工作态
```

对应源码：

- 收到 challenge 并触发 connect：`packages/gateway-client/src/client.ts:1424`（`evt.event === "connect.challenge"` → `this.sendConnect()`）
- 组装 connect 参数：`assembleConnectParams()` `packages/gateway-client/src/client.ts:1017`
- 缺 nonce 直接 1008 关闭：`packages/gateway-client/src/client.ts:885`（说明 **nonce 是强制的**）

> 关键点：**不是连上就能发请求**。必须先拿到 `connect.challenge` 的 nonce，`connect` 之前发任何业务帧都会被拒绝/超时。

### 1.3 hello-ok 之后可复用的核心功能模块

`hello-ok.features.methods` / `.events` 会**动态列出当前 Gateway 实际加载的方法与事件**（含插件方法），来源：

- 方法目录：`src/gateway/server-methods-list.ts` → `listGatewayMethods()`（core + aux + channel 插件）
- 事件目录：`src/gateway/server-methods-list.ts` → `GATEWAY_EVENTS`

因此“通过 WebSocket 接入即可复用”的核心能力面包括（按 RPC 前缀归类）：

| 功能模块         | 方法前缀（示例）                                               | 输入/输出 Schema 位置                                   |
| ---------------- | -------------------------------------------------------------- | ------------------------------------------------------- |
| 会话/对话        | `chat.send` `chat.history` `chat.abort` `chat.inject`          | `packages/gateway-protocol/src/schema/logs-chat.ts`     |
| 会话管理         | `sessions.list/create/describe/patch/reset/delete/compact`     | `schema/sessions.ts`                                    |
| Agent 运行       | `agent` `agent.wait` `wake` `agents.list/create/update/delete` | `schema/agent.ts` `schema/agents-models-skills.ts`      |
| 渠道（Channels） | `channels.status/start/stop/logout`、`send` `poll`             | `schema/channels.ts` `schema/agent.ts`                  |
| 任务             | `tasks.list/get/cancel`                                        | `schema/tasks.ts`                                       |
| 配置             | `config.get/set/apply/patch/schema`（admin 域）                | `schema/config.ts`                                      |
| 定时任务         | `cron.list/get/add/update/remove/run/runs`                     | `schema/cron.ts`                                        |
| 节点/设备        | `node.pair.* / node.invoke / node.list`、`device.pair.*`       | `schema/nodes.ts` `schema/devices.ts`                   |
| 审批             | `exec.approvals.* / exec.approval.*`、`plugin.approval.*`      | `schema/exec-approvals.ts` `schema/plugin-approvals.ts` |
| 技能/工具        | `skills.* / tools.catalog/effective/invoke`                    | `schema/agents-models-skills.ts`                        |
| 语音 Talk        | `talk.session.* / talk.client.* / talk.catalog/config/speak`   | `schema/agent.ts`（Talk 段）                            |
| 日志/推送        | `logs.tail`、`push.* / webpush.*`                              | `schema/logs-chat.ts` `schema/push.ts`                  |
| 引导向导         | `wizard.start/next/cancel/status`（admin 域）                  | `schema/wizard.ts`                                      |

> 这些方法**不区分客户端类型**：只要 `hello-ok.features.methods` 里出现、且你的 `scopes` 足够，任何 WebSocket 客户端都能调。

---

## 2. 客户端 ↔ Gateway 的输入/输出接口规范

### 2.1 顶层帧信封（所有通信的最外层）

来源：`packages/gateway-protocol/src/schema/frames.ts`

```jsonc
// 请求（客户端 → 服务端）
{ "type": "req", "id": "<唯一字符串>", "method": "<方法名>", "params": <任意/可选> }

// 响应（服务端 → 客户端，与 req.id 配对）
{ "type": "res", "id": "<对应 req.id>", "ok": true,  "payload": <可选> }
{ "type": "res", "id": "<对应 req.id>", "ok": false, "error": { "code","message","details?","retryable?","retryAfterMs?" } }

// 事件（服务端 → 客户端，单向推送）
{ "type": "event", "event": "<事件名>", "payload": <可选>, "seq?": <整数>, "stateVersion?": <...> }
```

要点：

- `id` 必填、非空字符串，客户端负责生成并保证唯一，用于把 `res` 关联回 `req`。
- 错误统一走 `ErrorShapeSchema`：`code`（字符串枚举，见 `schema/error-codes.ts`）+ `message` + 可选 `retryable`/`retryAfterMs`。
- 事件带 `seq`，客户端可据此**检测丢帧**（官方客户端 `onGap` 回调即基于此）。

### 2.2 connect 请求输入规范（最关键的一帧）

来源：`ConnectParamsSchema`（`frames.ts:30`）。`additionalProperties:false`，**多字段会被拒**。

```jsonc
{
  "type": "req",
  "id": "c1",
  "method": "connect",
  "params": {
    "minProtocol": 1, // 必填，客户端支持的最低协议版本
    "maxProtocol": 4, // 必填，最高（通常 = PROTOCOL_VERSION）
    "client": {
      // 必填，身份信息
      "id": "openclaw-control-ui", // 必须是 GATEWAY_CLIENT_IDS 之一（见 2.4）
      "version": "1.2.3", // 必填
      "platform": "web", // 必填，如 darwin/ios/android/web
      "mode": "ui", // 必填，GATEWAY_CLIENT_MODES 之一
      "displayName": "…", // 可选
      "deviceFamily": "…", // 可选（原生端）
      "modelIdentifier": "…", // 可选（原生硬件型号）
      "instanceId": "…", // 可选（区分同产品多实例）
    },
    "role": "operator", // 可选，operator | node
    "scopes": ["operator.read", "operator.write"], // 可选，申请的 scope
    "caps": ["tool-events"], // 可选，能力声明（node 端如 camera/screen/canvas）
    "commands": ["camera.snap"], // 可选，node 端可执行命令
    "permissions": { "camera.capture": true }, // 可选
    "auth": {
      // 可选，鉴权凭据（见 2.3）
      "token": "…",
      "bootstrapToken": "…",
      "deviceToken": "…",
      "password": "…",
      "approvalRuntimeToken": "…",
      "agentRuntimeIdentityToken": "…",
    },
    "device": {
      // 可选，Ed25519 设备签名（原生/受信设备）
      "id": "device_fingerprint",
      "publicKey": "…",
      "signature": "…", // 对 nonce+role+scopes+… 的签名
      "signedAt": 1737264000000,
      "nonce": "<来自 connect.challenge>", // 必须回填服务端下发的 nonce
    },
    "locale": "en-US", // 可选
    "userAgent": "openclaw-ios/1.2.3", // 可选
    "pathEnv": "…", // 可选（后端/CLI 传递 PATH）
  },
}
```

### 2.3 鉴权方式矩阵

| 方式          | 传入字段              | 适用客户端                      | 说明                                                  |
| ------------- | --------------------- | ------------------------------- | ----------------------------------------------------- |
| Gateway token | `auth.token`          | Control UI / CLI / 自研         | 最常见；配 `gateway.auth.mode=token`                  |
| 密码          | `auth.password`       | 同上                            | 与 token 二选一                                       |
| 设备 token    | `auth.deviceToken`    | 原生 App / 已配对设备           | 首次配对后由 `hello-ok.auth.deviceToken` 下发并持久化 |
| bootstrap/QR  | `auth.bootstrapToken` | 移动端首启                      | 成功后返回 node token + 一个受限 operator token       |
| 设备签名      | `device{}` (Ed25519)  | 原生受信设备                    | 与 nonce 绑定防重放，服务端逐字段校验                 |
| 环回免签      | 省略 `device`         | 同机 `gateway-client`/`backend` | 仅 loopback + 共享 token，内部控制面用                |

输出（`hello-ok.auth`，来源 `frames.ts:105`）：

```jsonc
"auth": {
  "role": "operator",
  "scopes": ["operator.read","operator.write"],  // 实际授予（可能少于申请）
  "deviceToken": "…",        // 若本次签发了设备 token
  "issuedAtMs": 1737264000000,
  "deviceTokens": [ /* bootstrap 场景附带的额外 token（如 operator 交接） */ ]
}
```

> 重要：**申请的 scope ≠ 授予的 scope**。以 `hello-ok.auth.scopes` 为准。方法调用时若 scope 不足会返回权限错误。

### 2.4 客户端身份枚举（policy 依赖）

来源：`packages/gateway-protocol/src/client-info.ts`

- `GATEWAY_CLIENT_IDS`：`webchat-ui` `openclaw-control-ui` `openclaw-tui` `webchat` `cli` `gateway-client` `openclaw-macos` `openclaw-ios` `openclaw-android` `node-host` `test` `fingerprint` `openclaw-probe`
- `GATEWAY_CLIENT_MODES`：`webchat` `cli` `ui` `backend` `node` `probe` `test`

> **`client.id` 是闭集**（服务端 `normalizeGatewayClientId` 拒绝未知值）。二次开发新客户端时，通常复用最贴近的既有 id（如自研控制台用 `openclaw-control-ui`，自研后端集成用 `gateway-client`），或需在协议包内新增枚举（属协议变更，见 §3.5）。

### 2.5 hello-ok 输出规范（能力发现的唯一来源）

来源：`HelloOkSchema`（`frames.ts:85`）

```jsonc
{
  "type": "hello-ok",
  "protocol": 4,                                  // 协商后的版本
  "server": { "version": "…", "connId": "…" },
  "features": {
    "methods": ["chat.send","sessions.list", …],  // 本 Gateway 实际可调方法
    "events":  ["chat","agent","session.message", …]
  },
  "snapshot": { … },                              // 初始状态快照（session/presence 等）
  "pluginSurfaceUrls": { "canvas": "https://…" }, // 可选，插件托管页 URL
  "auth": { … },                                  // 见 2.3
  "policy": {
    "maxPayload": 26214400,      // 单帧最大字节
    "maxBufferedBytes": 52428800,// 发送缓冲上限
    "tickIntervalMs": 15000      // 心跳间隔
  }
}
```

> 客户端应把 `features.methods` 当作**运行期能力清单**：调用前先判断存在性，避免对未加载插件方法硬编码。

### 2.6 典型业务接口 I/O 举例

**`chat.send`（发消息给 Agent）** — `schema/logs-chat.ts:79`

输入：

```jsonc
{ "type":"req","id":"m1","method":"chat.send","params":{
  "sessionKey":"<会话键>",
  "message":"你好",
  "agentId":"…",            // 可选
  "idempotencyKey":"<必填，幂等键>", // 副作用方法强制
  "deliver": true,           // 可选
  "attachments": [ … ]       // 可选
}}
```

输出：先 `res{ok:true}` 确认受理，随后通过 **`chat` 事件流**推送增量与终态：

`ChatEventSchema`（`schema/logs-chat.ts:194`）是判别联合：

- `state:"delta"` 增量文本（`deltaText`，`replace` 表示整体刷新）
- `state:"final"` 成功终态（`message`/`usage`/`stopReason`）
- `state:"aborted"` 取消终态
- `state:"error"` 失败（`errorKind`: refusal/timeout/rate_limit/context_length/unknown）

所有 chat 事件都带 `runId` + `seq` + `sessionKey`，客户端据此归流、去重、检测丢帧。

**`agent` 事件**（Agent 运行底层流）— `schema/agent.ts:57`：`{ runId, seq, stream, ts, data }`，`data` 为自由记录，承载工具调用/思考等细粒度事件。

> 副作用类方法（`chat.send`、`send`、`message` 动作等）**必须带 `idempotencyKey`**（schema 中为 `NonEmptyString` 必填），用于安全重试。

---

## 3. 二次开发新客户端需要关注的技术细节

### 3.1 优先复用官方客户端库，而非手写协议

`@openclaw/gateway-client`（`packages/gateway-client/src/client.ts`，经 `src/gateway/client.ts` 注入运行时）已封装：
challenge/connect 握手、协议协商、鉴权选择、设备签名、断线重连、心跳/tick 监控、请求超时、丢帧 `onGap`、错误归一化（`GatewayClientRequestError`）。

`GatewayClientOptions`（`src/gateway/client.ts:120`）关键项：`url` `token`/`password`/`deviceToken` `role` `scopes` `caps` `clientName` `mode` `onEvent` `onHelloOk` `onConnectError` `onClose` `onGap` 等。

- **JS/TS 端**（Web、Node、Electron、自研后端）：直接用 `GatewayClient`。浏览器另有轻量实现参考 `ui/src/ui/gateway.ts`（`GatewayBrowserClient`）。
- **Swift/Apple 端**：复用 `apps/shared/OpenClawKit`（连接配置见 `apps/ios/Sources/Gateway/GatewayConnectConfig.swift`）。
- **Kotlin/Android 端**：参考 `apps/android/.../node/ConnectionManager.kt`（`buildNodeConnectOptions` / `buildOperatorConnectOptions`）。
- **其他语言**：只需实现 §2 的 JSON 帧协议即可，无 SDK 依赖。

### 3.2 握手细节（最易踩坑）

1. **必须等 `connect.challenge`**：连上后不要立刻发 `connect`，先收事件拿 nonce（`client.ts:1424`）。缺 nonce 客户端会以 1008 关闭（`client.ts:885`）。
2. **协议协商**：`minProtocol/maxProtocol` 要覆盖服务端 `PROTOCOL_VERSION`（当前 4）。低于 `MIN_CLIENT_PROTOCOL_VERSION` 会被拒。
3. **启动期重试**：Gateway 冷启动 sidecar 未就绪时，`connect` 可能回 `UNAVAILABLE` + `details.reason:"startup-sidecars"` + `retryAfterMs`，应在预算内**重试**而非当作终态失败（`docs/gateway/protocol.md:100`）。
4. **`additionalProperties:false`**：connect 与各方法 params 都是封闭对象，多传字段直接校验失败。
5. **pre-auth 限额**：握手前有更小的载荷上限（`MAX_PREAUTH_PAYLOAD_BYTES`，`src/gateway/server-constants.ts`），握手前别塞大 payload。

### 3.3 角色与 scope 设计

- 选 `role`：控制台/自动化用 `operator`；提供设备能力（相机/屏幕/canvas/system.run）用 `node`。
- operator scope（`src/gateway/operator-scopes.ts` / `method-scopes.ts`）：`operator.read` `operator.write` `operator.admin` `operator.approvals` `operator.pairing` `operator.talk.secrets`。
- **最小权限**：只申请需要的 scope。`config.*` `exec.approvals.*` `wizard.*` `update.*` 等保留前缀恒定要求 `operator.admin`（`method-scopes.ts` 的 `resolveScopedMethod`）。
- 方法授权校验：`authorizeOperatorScopesForMethod()`（`method-scopes.ts:150`），`operator.admin` 通吃，其余按方法所需 scope 逐一判定。
- CLI 默认全量 scope（`CLI_DEFAULT_OPERATOR_SCOPES`，`method-scopes.ts:34`）仅适用于受信本地 CLI，自研远程客户端不应照搬。

### 3.4 运行期健壮性

- **幂等键**：所有副作用方法带稳定 `idempotencyKey`，网络抖动时安全重试。
- **事件 seq 连续性**：监听 `seq`，出现空洞时按需重拉（`chat.history` / `sessions.describe`）。
- **心跳**：按 `policy.tickIntervalMs` 消费 `tick`/`heartbeat`，超时判定连接假死并重连。
- **载荷上限**：发送前对照 `policy.maxPayload` / `maxBufferedBytes`，大附件走 base64 分片或媒体字段（`send` 的 `buffer`/`mediaUrl`）。
- **错误分类**：读 `error.code`（`schema/error-codes.ts`）+ `retryable`/`retryAfterMs` 决定重试策略，别只看 `message`。
- **重连**：复用 `hello-ok.auth.deviceToken` 免重复配对；持久化仅限受信传输（`wss://`/loopback）。

### 3.5 是否需要改 Gateway？

**绝大多数情况不需要改 Gateway。** 分三档：

| 场景                                      | 是否改 Gateway | 说明                                                      |
| ----------------------------------------- | -------------- | --------------------------------------------------------- |
| 复用现有能力（对话/会话/渠道/任务/配置…） | ❌ 不改        | 握手后即用 `features.methods` 中的方法                    |
| 新客户端沿用现有 `client.id`              | ❌ 不改        | 如自研控制台复用 `openclaw-control-ui`                    |
| 需要全新 `client.id` 或新 client mode     | ⚠️ 改协议包    | `client-info.ts` 是闭集，属协议变更，需版本与 policy 对齐 |
| 需要新增业务能力（新 RPC/事件）           | ✅ 走插件      | 通过 `extensions/*` 注册 gateway 方法/事件，而非改 core   |

新增能力优先走插件（`src/plugin-sdk/*` + manifest），方法会自动出现在 `hello-ok.features.methods` 中，客户端零额外协议成本即可调用。

### 3.6 最小可用接入伪代码（任意语言）

```text
ws = connect("wss://host:18789/")
on ws.message(frame):
    if frame.type == "event" and frame.event == "connect.challenge":
        nonce = frame.payload.nonce
        send({ type:"req", id:"c1", method:"connect", params:{
                 minProtocol:1, maxProtocol:4,
                 client:{ id:"openclaw-control-ui", version:"0.1.0",
                          platform:"web", mode:"ui" },
                 role:"operator", scopes:["operator.read","operator.write"],
                 auth:{ token: GATEWAY_TOKEN } }})
    elif frame.type == "res" and frame.id == "c1":
        assert frame.ok and frame.payload.type == "hello-ok"
        methods = frame.payload.features.methods    # 能力清单
        scopes  = frame.payload.auth.scopes         # 实际权限
        maxPayload = frame.payload.policy.maxPayload
        # → 进入正常态：req/res 调方法，event 收推送
    elif frame.type == "event":
        route(frame.event, frame.payload, frame.seq) # chat/agent/session.* …
    elif frame.type == "res":
        resolvePending(frame.id, frame)              # 关联业务请求
```

---

## 4. 关键源码索引

| 主题                               | 路径                                                        |
| ---------------------------------- | ----------------------------------------------------------- |
| 帧信封 / connect / hello-ok schema | `packages/gateway-protocol/src/schema/frames.ts`            |
| 协议版本常量                       | `packages/gateway-protocol/src/version.ts`                  |
| 客户端 id / mode / caps 闭集       | `packages/gateway-protocol/src/client-info.ts`              |
| 错误码枚举                         | `packages/gateway-protocol/src/schema/error-codes.ts`       |
| 协议导出总线（类型+校验器）        | `packages/gateway-protocol/src/index.ts`                    |
| 官方客户端库（握手/重连/鉴权）     | `packages/gateway-client/src/client.ts`                     |
| 运行时注入的客户端封装             | `src/gateway/client.ts`                                     |
| 浏览器端 WS 客户端参考             | `ui/src/ui/gateway.ts`                                      |
| 服务端 WS 连接处理                 | `src/gateway/server/ws-connection.ts`                       |
| HTTP/WS server 入口                | `src/gateway/server-http.ts`、`src/gateway/server.impl.ts`  |
| 方法/事件目录（动态能力清单）      | `src/gateway/server-methods-list.ts`                        |
| 方法授权 / scope 解析              | `src/gateway/method-scopes.ts`、`operator-scopes.ts`        |
| 各业务方法 I/O schema              | `packages/gateway-protocol/src/schema/*.ts`                 |
| 官方协议文档                       | `docs/gateway/protocol.md`、`docs/gateway/external-apps.md` |

---

## 5. 结论

1. **标准接入方式**：单条 WebSocket + JSON `req/res/event` 帧；连接后先接 `connect.challenge` 拿 nonce，发 `connect` 完成握手，从 `hello-ok` 读取可用方法、授予的 scope 和策略上限；此后即进入完整可复用的能力面。
2. **接口规范**：外层三种帧信封固定不变；`connect` 输入与 `hello-ok` 输出由 `frames.ts` 严格定义；各业务方法的 params/result 由 `schema/*.ts` 逐一约束（封闭对象、副作用方法强制幂等键、事件带 `seq`）。不同客户端的差异只在 `client.id/mode/role/scopes/auth` 上，**协议帧与方法族完全一致**。
3. **二次开发要点**：优先复用 `@openclaw/gateway-client` 或平台 SDK；握手务必等 challenge、协商协议、处理 startup 重试、遵守封闭字段；按最小权限申请 scope；用幂等键与 seq 做健壮性；复用能力**无需改 Gateway**，扩能力走插件，仅新增 `client.id`/mode 才触及协议包。
