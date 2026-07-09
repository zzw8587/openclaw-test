# Phase 1：客户端层与 Gateway 通信解析

> 本文档基于 OpenClaw 源码顶层结构，聚焦**第一层客户端**如何与 Gateway 通信、各客户端在构建与实现上的异同，以及二次开发接入指南。  
> 不涉及函数级实现细节；需要深入时可沿文内路径继续阅读。

---

## 1. 总览：一层客户端、一条控制面协议

OpenClaw 的「客户端层」不是多个独立后端的前端，而是**多种形态的控制面消费者**，全部通过 **Gateway WebSocket JSON 协议**（当前版本 **v4**）与同一个 Gateway 进程通信。

```
┌─────────────────────────────────────────────────────────────────┐
│                        客户端层（第一层）                          │
├──────────┬──────────┬──────────┬──────────┬──────────────────────┤
│ Control  │ CLI/TUI  │ macOS    │ iOS /    │ 外部 HTTP 集成        │
│ UI       │          │ App      │ Android  │ (OpenAI 兼容等)       │
│ (浏览器)  │ (终端)    │ (Swift)  │ (Swift/Kotlin) │ (REST)        │
└────┬─────┴────┬─────┴────┬─────┴────┬─────┴──────────┬─────────┘
     │          │          │          │                │
     │    WebSocket JSON (connect → hello-ok → req/res/event)
     │          │          │          │                │
     └──────────┴──────────┴──────────┴────────────────┘
                              │
                    ┌─────────▼─────────┐
                    │  Gateway :18789   │
                    │  src/gateway/     │
                    └───────────────────┘
```

**例外：** TUI 的 `--local` 模式不连 Gateway，在进程内直接跑 Agent；外部 HTTP 客户端走 **HTTP** 而非 WebSocket，但背后仍进入同一套 Gateway Agent 管线。

---

## 2. 共同通信契约（所有 WS 客户端共享）

### 2.1 协议版本与规范源

| 项              | 值 / 位置                                                            |
| --------------- | -------------------------------------------------------------------- |
| 当前协议版本    | `PROTOCOL_VERSION = 4`（`packages/gateway-protocol/src/version.ts`） |
| 最低客户端版本  | `MIN_CLIENT_PROTOCOL_VERSION = 4`                                    |
| 帧与握手 Schema | `packages/gateway-protocol/src/schema/frames.ts`                     |
| 官方说明        | `docs/gateway/protocol.md`                                           |
| RPC 方法列表    | `docs/reference/rpc`（文档站）                                       |

### 2.2 传输与握手流程（相同）

所有 WebSocket 客户端遵循同一顺序：

1. 建立 `ws://` 或 `wss://` 连接（默认本地 `ws://127.0.0.1:18789`）
2. 服务端可能先发 `event: connect.challenge`（含 `nonce`）
3. 客户端发 **第一条应用帧**：`type: "req"`, `method: "connect"`, `params: ConnectParams`
4. 服务端回复 `hello-ok`（含 `protocol`、`auth`、`policy`、`snapshot` 等）
5. 之后使用 `req`/`res` RPC 与 `event` 推送

`ConnectParams` 核心字段（各客户端都必须对齐）：

- `minProtocol` / `maxProtocol`
- `client`: `{ id, version, platform, mode, … }` — 见 `packages/gateway-protocol/src/client-info.ts`
- `role`: `"operator"` 或 `"node"`
- `scopes`: operator 权限列表（如 `operator.read`）
- 可选：`caps`、`commands`、`permissions`、`device`（设备签名）、`auth`（token/password/deviceToken/bootstrapToken）

### 2.3 客户端身份注册表（相同约束）

Gateway 只接受**闭集**内的 `client.id` 与 `client.mode`（`client-info.ts`）：

**Client ID 示例：**

| 常量          | 字符串值              | 使用方            |
| ------------- | --------------------- | ----------------- |
| `CONTROL_UI`  | `openclaw-control-ui` | Control UI        |
| `TUI`         | `openclaw-tui`        | 终端 TUI          |
| `CLI`         | `cli`                 | CLI / callGateway |
| `MACOS_APP`   | `openclaw-macos`      | macOS 应用        |
| `IOS_APP`     | `openclaw-ios`        | iOS 应用          |
| `ANDROID_APP` | `openclaw-android`    | Android 应用      |
| `NODE_HOST`   | `node-host`           | 无头节点宿主      |
| `PROBE`       | `openclaw-probe`      | 健康探测          |

**Client Mode 示例：** `webchat`、`cli`、`ui`、`node`、`backend`、`probe`、`test`

> **二次开发注意：** 若需新增 `client.id`，须同步修改 `GATEWAY_CLIENT_IDS`、协议 Schema、服务端策略（`src/gateway/` 内 role/client 校验），并重新生成 Swift 协议（`pnpm protocol:gen:swift`）。不建议在未改核心的情况下随意自定义 id。

### 2.4 角色与权限（相同模型、不同申请集）

| `role`     | 用途                         | 典型 RPC                                      |
| ---------- | ---------------------------- | --------------------------------------------- |
| `operator` | 运维、聊天、配置、审批、配对 | `chat.*`、`sessions.*`、`config.*`、`agent.*` |
| `node`     | 设备能力暴露                 | `node.invoke.*`、`node.event.*`               |

Operator **scopes** 闭集定义于 `src/gateway/operator-scopes.ts`：

- `operator.admin`
- `operator.read`
- `operator.write`
- `operator.approvals`
- `operator.pairing`
- `operator.talk.secrets`

服务端按 `src/gateway/method-scopes.ts` 将每个 RPC 方法映射到所需 scope。

### 2.5 认证方式（相同选项、不同默认组合）

| 方式                           | 说明                                   | 典型场景               |
| ------------------------------ | -------------------------------------- | ---------------------- |
| `auth.token`                   | 与 `gateway.auth.token` 一致的共享密钥 | 首次连接、脚本         |
| `auth.password`                | 密码模式                               | 部分部署               |
| `device` + `connect.challenge` | Ed25519 设备身份 + nonce 签名          | 浏览器、原生 App、CLI  |
| `auth.deviceToken`             | 配对后下发的设备 token                 | 持久连接               |
| `auth.bootstrapToken`          | QR / 引导配对                          | iOS/Android onboarding |
| TLS 指纹 pinning               | `wss` + 证书指纹                       | 远程 macOS/iOS/Android |

配对流程：带 device 身份连接 → `PAIRING_REQUIRED` → 已有 operator 客户端审批 → `hello-ok.auth` 下发 device token。

---

## 3. 各客户端：构建过程与实现异同

### 3.1 总对比表

| 维度                      | Control UI                         | CLI                                                       | TUI (Gateway)           | TUI (`--local`)               | macOS                               | iOS                       | Android               | 外部 HTTP           |
| ------------------------- | ---------------------------------- | --------------------------------------------------------- | ----------------------- | ----------------------------- | ----------------------------------- | ------------------------- | --------------------- | ------------------- |
| **源码目录**              | `ui/`                              | `src/cli/` + `src/gateway/call.ts`                        | `src/tui/`              | `src/tui/embedded-backend.ts` | `apps/macos/`                       | `apps/ios/`               | `apps/android/`       | 任意 HTTP 客户端    |
| **构建工具**              | Vite 8                             | tsdown（随根 `pnpm build`）                               | 同上                    | 同上                          | SwiftPM / Xcode                     | XcodeGen + Xcode          | Gradle (Kotlin)       | 无（调 API 即可）   |
| **产物**                  | `dist/control-ui/`                 | `dist/` Node 包                                           | `openclaw` CLI          | 同左                          | `.app` / CLI 二进制                 | `.ipa` / App Store        | APK/AAB               | —                   |
| **WS 库**                 | 浏览器 `WebSocket`                 | `ws`（经 gateway-client）                                 | `ws`                    | **无**                        | URLSession                          | URLSession                | OkHttp                | **无（HTTP）**      |
| **协议实现**              | 自研 `GatewayBrowserClient`        | `@openclaw/gateway-client` + `src/gateway/client.ts` 门面 | 同 CLI                  | —                             | OpenClawKit                         | OpenClawKit               | Kotlin 手写           | OpenAI 兼容 REST    |
| **依赖 gateway-protocol** | 直接 import 源码路径               | workspace 包                                              | workspace 包            | —                             | 生成 Swift（`GatewayModels.swift`） | 同左                      | Kotlin 镜像           | 仅 HTTP 契约        |
| **client.id**             | `openclaw-control-ui`              | `cli`                                                     | `openclaw-tui`          | —                             | `openclaw-macos`                    | `openclaw-ios`            | `openclaw-android`    | N/A                 |
| **client.mode**           | `webchat`                          | `cli`                                                     | `ui`                    | —                             | `ui` / `node`                       | `node` + `ui`             | `node` + `ui`         | N/A                 |
| **连接数**                | 1（operator）                      | 1（operator）                                             | 1（operator）           | 0                             | 1（可另开 node）                    | **2**（node + operator）  | **2**                 | N/A                 |
| **典型 scopes**           | admin+read+write+approvals+pairing | 全部 6 个（含 talk.secrets）                              | 由认证解析决定          | —                             | 完整 operator                       | operator 子集 + bootstrap | approvals+read+write  | Gateway HTTP 鉴权   |
| **设备身份**              | 浏览器 Ed25519                     | 文件系统密钥                                              | 可选（loopback 可放宽） | —                             | Keychain                            | Keychain                  | `DeviceIdentityStore` | 通常仅 Bearer token |

### 3.2 相同点（构建与通信）

1. **同一协议版本 v4**，握手帧形状一致。
2. **同一 Gateway 地址解析逻辑**（Node 系）：`src/gateway/connection-details.ts` — 本地 `ws://127.0.0.1:<port>`，或 `gateway.remote.url`，或 `OPENCLAW_GATEWAY_URL`。
3. **同一 client 身份闭集**（`client-info.ts`），服务端统一校验。
4. **同一 role/scope 授权模型**（`operator-scopes.ts` + `method-scopes.ts`）。
5. **同一配对与 device token 语义**（`docs/gateway/pairing.md`）。
6. **Apple 平台共享 OpenClawKit**（`apps/shared/OpenClawKit/`），Swift 模型由 `scripts/protocol-gen-swift.ts` 从 TS 协议生成，保证与 `gateway-protocol` 不漂移。

### 3.3 不同点（构建与通信）

#### A. 协议 SDK 的复用方式

| 客户端                  | 如何实现协议                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **Node/TS（CLI、TUI）** | 共享 `packages/gateway-client` + 核心门面 `src/gateway/client.ts`（注入设备密钥、token 存储、代理、日志）                     |
| **Control UI**          | **未使用** gateway-client 包；在 `ui/src/ui/gateway.ts` 实现 `GatewayBrowserClient`（浏览器环境、localStorage、无 Node `ws`） |
| **iOS/macOS**           | `OpenClawProtocol`（生成 Swift）+ `OpenClawKit/GatewayChannel.swift`                                                          |
| **Android**             | `GatewaySession.kt` + `GatewayProtocol.kt` 手写 Kotlin，常量与 TS 对齐                                                        |
| **外部 HTTP**           | 不走 WS；使用 `docs/gateway/openai-http-api.md` 等 HTTP 面对                                                                  |

> 官方说明：`docs/gateway/external-apps.md` 明确指出 **`@openclaw/gateway-client` 尚未作为公开 npm 包发布**，外部集成应直接实现 Gateway 协议或调用 CLI。

#### B. 连接架构

| 模式                          | 客户端                                                                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **单 operator 会话**          | Control UI、CLI、TUI、macOS 主连接                                                                                                                                    |
| **双会话（node + operator）** | iOS、Android — 见 `apps/ios/Sources/Gateway/GatewayConnectConfig.swift` 注释；Android `ConnectionManager.buildNodeConnectOptions()` / `buildOperatorConnectOptions()` |
| **无 Gateway**                | TUI `--local` → `EmbeddedTuiBackend`                                                                                                                                  |
| **请求级短连接**              | `src/gateway/call.ts` 的 `callGateway()` — CLI 子命令一次性 RPC                                                                                                       |

移动端双连接原因：

- **node 会话**：暴露相机、屏幕、定位、`node.invoke` 等设备能力
- **operator 会话**：聊天、审批、配置 UI，scopes 更窄，安全边界更清晰

#### C. Scope 申请差异（同源不同量）

```typescript
// Control UI — ui/src/ui/gateway.ts
CONTROL_UI_OPERATOR_SCOPES = [
  "operator.admin", "operator.read", "operator.write",
  "operator.approvals", "operator.pairing",
] // 不含 operator.talk.secrets

// CLI 默认 — src/gateway/method-scopes.ts
CLI_DEFAULT_OPERATOR_SCOPES = [ ... 全部 6 个，含 operator.talk.secrets ]
```

```kotlin
// Android operator — apps/android/.../ConnectionManager.kt
scopes = listOf("operator.approvals", "operator.read", "operator.write")
```

客户端申请的 scopes 是**请求**；Gateway 在 `hello-ok.auth.scopes` 中返回**实际授予**的集合。

#### D. 构建与发布流水线差异

| 客户端     | 开发命令                 | 构建命令                             | 与 Gateway 集成方式                                    |
| ---------- | ------------------------ | ------------------------------------ | ------------------------------------------------------ |
| Control UI | `pnpm ui:dev` (:5173)    | `pnpm ui:build` → `dist/control-ui/` | 生产由 Gateway 静态托管；开发时 `?gatewayUrl=ws://...` |
| 后端/CLI   | `pnpm gateway:watch:raw` | `pnpm build`                         | 同进程或子进程启动 Gateway                             |
| TUI        | `pnpm tui:dev`           | 随根包构建                           | `openclaw tui` / `openclaw tui --local`                |
| macOS      | Xcode / `pnpm mac:*`     | SwiftPM                              | 菜单栏 App 连本地或远程 Gateway                        |
| iOS        | `pnpm ios:open`          | Xcode Archive                        | App Store；QR/bootstrap 配对                           |
| Android    | Gradle                   | `./gradlew assemble`                 | Play Store；Setup Code / Manual                        |

#### E. 能力声明（caps / commands）

- TUI 在连接时声明 `tool-events` cap（`GATEWAY_CLIENT_CAPS`）。
- Android/iOS **node 会话**动态组装 `caps` 与 `commands`（相机、屏幕、短信等，随权限与设备能力变化）。
- Control UI / CLI operator 通常不声明 node 型 commands。

---

## 4. 源码导航：各客户端关键文件

### 4.1 协议与共享库

| 路径                                    | 作用                               |
| --------------------------------------- | ---------------------------------- |
| `packages/gateway-protocol/src/`        | 协议 Schema、版本、client-info     |
| `packages/gateway-client/src/client.ts` | Node WS 客户端（可注入 host deps） |
| `src/gateway/client.ts`                 | OpenClaw 运行时门面                |
| `src/gateway/call.ts`                   | 一次性 RPC 调用                    |
| `src/gateway/connection-details.ts`     | URL 解析                           |
| `src/gateway/server/ws-connection.ts`   | 服务端握手（对照客户端实现）       |
| `scripts/protocol-gen-swift.ts`         | TS → Swift 协议生成                |

### 4.2 Control UI（Web）

| 路径                           | 作用                                 |
| ------------------------------ | ------------------------------------ |
| `ui/src/main.ts`               | Vite 入口                            |
| `ui/src/ui/gateway.ts`         | `GatewayBrowserClient`、握手、scopes |
| `ui/src/ui/app-gateway.ts`     | 连接生命周期、事件分发               |
| `ui/src/ui/device-identity.ts` | 浏览器 Ed25519                       |
| `ui/src/ui/device-auth.ts`     | device token 持久化（localStorage）  |
| `ui/vite.config.ts`            | 构建与 dev server                    |

### 4.3 CLI / TUI

| 路径                          | 作用                   |
| ----------------------------- | ---------------------- |
| `src/entry.ts`                | CLI 总入口             |
| `src/cli/gateway-cli/`        | `openclaw gateway`     |
| `src/tui/tui.ts`              | TUI 入口，选择 backend |
| `src/tui/gateway-chat.ts`     | Gateway 模式 TUI       |
| `src/tui/embedded-backend.ts` | `--local` 模式         |

### 4.4 原生应用

| 路径                                                                   | 作用                   |
| ---------------------------------------------------------------------- | ---------------------- |
| `apps/shared/OpenClawKit/Sources/OpenClawKit/GatewayChannel.swift`     | Swift WS 客户端        |
| `apps/shared/OpenClawKit/Sources/OpenClawProtocol/GatewayModels.swift` | 生成协议模型           |
| `apps/macos/Sources/OpenClaw/GatewayConnection.swift`                  | macOS 单例连接         |
| `apps/ios/Sources/Gateway/GatewayConnectConfig.swift`                  | iOS 双会话配置         |
| `apps/android/.../gateway/GatewaySession.kt`                           | Android WS 会话        |
| `apps/android/.../node/ConnectionManager.kt`                           | Android 双会话 options |

---

## 5. 二次开发：接入新客户端指南

### 5.1 先选集成形态

| 你的目标                  | 推荐路径                                            | 文档                                      |
| ------------------------- | --------------------------------------------------- | ----------------------------------------- |
| 脚本 / CI 触发 Agent      | `openclaw agent` CLI 或 HTTP `/v1/chat/completions` | `docs/gateway/external-apps.md`           |
| 自定义 Dashboard / 管理台 | 实现 Gateway WS 协议 + RPC                          | `docs/gateway/protocol.md`、RPC reference |
| 浏览器内嵌聊天            | 参考 Control UI `gateway.ts` 模式                   | `ui/src/ui/`                              |
| Node/TS 服务内嵌          | 参考 `src/gateway/call.ts`（内部）                  | 待 gateway-client 公开发布                |
| 手机/桌面伴侣 App         | 参考 OpenClawKit 或 Android GatewaySession          | `apps/shared/OpenClawKit/`                |
| 设备能力（相机/GPS/屏幕） | `role=node` 双会话或单 node 连接                    | `docs/gateway/pairing.md`                 |
| 仅模型 API                | HTTP OpenAI 兼容（非完整 Agent）                    | `docs/gateway/openai-http-api.md`         |

### 5.2 Gateway 侧配置（必做）

1. **启动 Gateway**

   ```bash
   openclaw gateway run
   # 或开发：pnpm gateway:watch:raw
   ```

2. **认证**（`~/.openclaw/openclaw.json`）
   - `gateway.auth.mode`: 通常 `token`
   - `gateway.auth.token`: 共享密钥（CLI/UI 连接用）
   - 远程：`gateway.mode: "remote"` + `gateway.remote.url`（`wss://...`）
   - 可选 TLS：`gateway.tls.enabled`

3. **绑定与可达性**
   - 默认 `gateway.bind: "loopback"` — 仅本机
   - 要让手机/其他机器连接，需改 bind 或 SSH 隧道 / Tailscale（见 `docs/gateway/remote.md`、`docs/gateway/tailscale.md`）

4. **HTTP API（若走 REST）**
   - OpenAI 兼容端点默认关闭，需在配置中显式启用（见 `openai-http-api.md`）

5. **设备配对（若用 device 身份）**
   - 准备一个带 `operator.pairing` 的客户端审批新设备
   - 或使用 bootstrapToken（移动 App QR 流程）

### 5.3 客户端侧配置（必做）

| 配置项                      | 说明                                                  |
| --------------------------- | ----------------------------------------------------- |
| **Gateway URL**             | `ws://host:port` 或 `wss://host:port`                 |
| **协议版本**                | `minProtocol`/`maxProtocol` = 4                       |
| **client.id / client.mode** | 使用闭集内已有值，或按 2.3 节扩展                     |
| **role**                    | `operator`（控制/聊天）或 `node`（设备）              |
| **scopes**                  | 按最小权限申请所需 `operator.*`                       |
| **auth**                    | token / password / device / deviceToken               |
| **device 密钥**             | 若走配对：持久化 Ed25519 密钥与 per-role device token |

**Control UI 开发环境示例：**

```
http://localhost:5173/?gatewayUrl=ws%3A%2F%2F127.0.0.1%3A18789#token=<gateway-token>
```

**TUI 远程示例：**

```bash
openclaw tui --url ws://<host>:<port> --token <gateway-token>
```

### 5.4 建议的实现顺序（功能切入点）

```mermaid
flowchart TD
    A[1. 连接与握手] --> B[2. health / status 探测]
    B --> C[3. operator.read 类 RPC]
    C --> D[4. sessions.list / chat 订阅]
    D --> E[5. agent 或 chat.send]
    E --> F[6. event 流处理]
    F --> G[7. 审批 / 配对 / node.invoke]
```

| 阶段   | 目标         | 建议首个 RPC / 能力                                         |
| ------ | ------------ | ----------------------------------------------------------- |
| **P0** | 证明连通     | `connect` → `hello-ok`；可选 `health`                       |
| **P1** | 只读运维     | `scope: operator.read` — `sessions.list`、`channels.status` |
| **P2** | 聊天 MVP     | `chat.send` + 订阅 `chat` / `agent` 事件                    |
| **P3** | Agent 自动化 | `agent` + `agent.wait`                                      |
| **P4** | 管理功能     | `operator.admin` — `config.patch`、`plugins.*`              |
| **P5** | 设备型客户端 | 第二连接 `role=node`，实现 `node.invoke` 响应               |
| **P6** | 审批流       | `operator.approvals`，处理 exec approval 事件               |

### 5.5 实现检查清单

- [ ] 协议版本与 `connect.challenge` nonce 处理正确
- [ ] `client.id` / `mode` 在服务端白名单内
- [ ] 申请的 scopes 覆盖目标 RPC（对照 `method-scopes.ts`）
- [ ] 断线重连与 `hello-ok.policy` 限流遵守
- [ ] device token 按 `deviceId + role` 分槽存储
- [ ] 远程连接使用 `wss` + 指纹/可信网络策略
- [ ] 不将 `gateway.auth.token` 提交到公开仓库

### 5.6 不建议的做法

1. **直接 import `openclaw/plugin-sdk`** 做外部 App — 那是插件进程内 API。
2. **在未扩展注册表的情况下自定义 `client.id`** — 握手会被拒。
3. **假设 `gateway-client` 已公开发布** — 见 `external-apps.md` 警告。
4. **单连接同时混用 node 与 operator 权限** — 移动端的成熟做法是双 WebSocket。

---

## 6. 架构关系图（客户端实现路径）

```mermaid
flowchart LR
    subgraph contract ["共同契约"]
        GP["gateway-protocol v4"]
        CI["client-info / scopes"]
    end

    subgraph impl ["实现路径"]
        GC["gateway-client<br/>(Node)"]
        GBC["GatewayBrowserClient<br/>(浏览器)"]
        OCK["OpenClawKit<br/>(Swift)"]
        AND["GatewaySession<br/>(Kotlin)"]
        HTTP["HTTP OpenAI 兼容"]
    end

    GW["Gateway WS/HTTP<br/>src/gateway/"]

    GP --> GC
    GP --> GBC
    GP --> OCK
    GP --> AND
    CI --> GW

    GC --> CLI["CLI / TUI"]
    GBC --> UI["Control UI"]
    OCK --> MAC["macOS / iOS"]
    AND --> DROID["Android"]
    HTTP --> EXT["外部集成"]

    CLI --> GW
    UI --> GW
    MAC --> GW
    DROID --> GW
    EXT --> GW
```

---

## 7. 总结

| 问题                           | 结论                                                                                               |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| 客户端是否都连同一个 Gateway？ | **是**（TUI `--local` 与纯 HTTP 除外）                                                             |
| 通信协议是否相同？             | **WebSocket 客户端相同**（v4 握手 + RPC + event）                                                  |
| 构建是否相同？                 | **否** — Vite / Node tsdown / Swift / Gradle 各自独立                                              |
| SDK 是否相同？                 | **部分共享** — TS 共享 `gateway-protocol`；UI 自实现；Apple 用生成 Swift；Android 手写 Kotlin      |
| 最大架构差异？                 | **移动双会话（node+operator）** vs **桌面/网页单 operator**；**Control UI 不用 gateway-client 包** |
| 二次开发从哪入手？             | 先读 `protocol.md` → 实现 connect → 按场景选 scopes → 调 RPC reference                             |

---

## 8. 参考文档与源码

| 资源            | 路径                                           |
| --------------- | ---------------------------------------------- |
| Gateway 协议    | `docs/gateway/protocol.md`                     |
| 外部 App 集成   | `docs/gateway/external-apps.md`                |
| 配对            | `docs/gateway/pairing.md`                      |
| Operator Scopes | `docs/gateway/operator-scopes.md`              |
| 认证            | `docs/gateway/authentication.md`               |
| OpenAI HTTP     | `docs/gateway/openai-http-api.md`              |
| TUI 使用        | `docs/web/tui.md`                              |
| 客户端身份注册  | `packages/gateway-protocol/src/client-info.ts` |
| 方法权限映射    | `src/gateway/method-scopes.ts`                 |

_文档版本：Phase 1 — 客户端层专题；与 `architecture-docs/系统架构说明.md` 配套阅读。_
