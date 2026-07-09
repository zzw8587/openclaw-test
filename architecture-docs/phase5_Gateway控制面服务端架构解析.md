# Phase 5：Gateway 控制面「服务端」架构解析

> 五层脊柱中的 **② Gateway 控制面**。phase1/phase2 从**客户端视角**讲了协议；本文从**服务端视角**拆解 Gateway 进程本身：怎么启动、怎么把单端口切成多种能力、怎么鉴权配对、怎么把 RPC 方法注册并按 scope 授权、怎么把事件广播回客户端、怎么热重载配置。
>
> 所有结论以源码为准，关键路径以仓库相对路径 + 行号标注（可直接跳转核对）。核心目录：`src/gateway/`（尤其 `server.impl.ts`、`server-http.ts`、`server/ws-connection*`、`server-methods*`、`methods/`、`server-broadcast.ts`、`config-reload*.ts`）。
>
> **提醒**：Gateway 是单进程；"控制面"与"Core Runtime"是同进程内的逻辑分层。本文只讲控制面（对外协议面 + 连接/方法/事件/配置治理），Agent 内核见 phase4，插件装载见 phase6。

---

## 0. 一页速览（TL;DR）

| 维度                  | 结论                                                                                                   | 源码锚点                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| 启动入口              | `server.ts` 动态 import `server.impl.ts`，把重依赖图挡在外面                                           | `src/gateway/server.ts:19`（`loadServerImpl`）、`:31`（`startGatewayServer`）                               |
| 启动编排              | `startGatewayServer()` 分阶段：配置→秘钥→插件预备→运行时状态→早期运行时→方法注册→WS attach→post-attach | `src/gateway/server.impl.ts:551`                                                                            |
| 单端口多路复用        | HTTP 请求按 `requestStages` 有序匹配（先到先得）；WS 走 `upgrade` 事件从同端口分流                     | `src/gateway/server-http.ts:381`、`:827`                                                                    |
| 连接鉴权              | connect 时校验 token/password/device/bootstrap + 限流                                                  | `src/gateway/auth.ts:456`、`server/ws-connection/auth-context.ts:126`                                       |
| 方法注册              | 每个方法必须有 spec（scope/advertise/startup），无 spec 直接抛错                                       | `src/gateway/methods/core-descriptors.ts:286`                                                               |
| 方法授权              | connect-time → 每方法 scope → 每事件 scope → 写限流，四层                                              | `server-methods.ts:646`、`method-scopes.ts:151`、`server-broadcast.ts:67`、`control-plane-rate-limit.ts:35` |
| 事件广播              | 按订阅连接推送、每客户端单调 seq、慢连接丢帧/踢下线                                                    | `src/gateway/server-broadcast.ts:100`                                                                       |
| 能力发现              | `hello-ok.features.{methods,events}` 动态反映当前实际加载的方法/事件                                   | `server-methods-list.ts:32`、`:39`                                                                          |
| 配置热重载            | chokidar 监视 + diff + plan，区分 hot / restart / none                                                 | `src/gateway/config-reload.ts:113`、`config-reload-plan.ts:324`                                             |
| 冷启动 sidecar 未就绪 | 部分方法回 `UNAVAILABLE` + `retryAfterMs`，就绪后自动放行                                              | `server.impl.ts:1440`、`methods/core-descriptors.ts:241`                                                    |

一句话：**Gateway 服务端 = 一个单端口 HTTP/WS 服务，启动时分阶段拉起（含插件与 sidecar），把每个 WS 连接经握手鉴权后接入「方法注册表 + 事件广播器」，并按四层授权治理每一次 RPC 与每一条事件。**

---

## 1. 启动时序：`server.ts` → `server.impl.ts`

### 1.1 入口的动态 import 间接层

```19:31:src/gateway/server.ts
// loadServerImpl(): 动态 import("./server.impl.js")
// startGatewayServer(): await loadServerImpl() 后委托其实现
```

`server.ts` 是**公共入口**，只做一件事：动态加载 `server.impl.ts` 再委托。这样 CLI / `gateway run` 等调用方 import `server.ts` 时**不会**把 Gateway 的重依赖图（插件、Agent、媒体等）拉进来 —— 与仓库"懒加载/热路径优化"原则一致。

### 1.2 `startGatewayServer()` 的有序启动阶段

真正实现从 `src/gateway/server.impl.ts:551` 开始，按顺序编排（括号为大致行段）：

```mermaid
flowchart TD
    A["① 清理 + 网络运行时 bootstrap<br/>~551-574"] --> B["② 配置加载<br/>loadGatewayStartupConfigSnapshot<br/>server-startup-config.ts:106"]
    B --> C["③ 秘钥激活 + 应用配置<br/>createRuntimeSecretsActivator / prepareGatewayStartupConfig<br/>server-startup-config.ts:172/433"]
    C --> D["④ Control-UI allowed-origins 播种<br/>~683-693"]
    D --> E["⑤ 插件 bootstrap 预备<br/>prepareGatewayPluginBootstrap<br/>server-startup-plugins.ts:47"]
    E --> F["⑥ 运行时状态（HTTP/WS 组件）<br/>createGatewayRuntimeState ~927-956"]
    F --> G["⑦ 早期运行时<br/>startGatewayEarlyRuntime<br/>server-startup-early.ts:73（含插件发现/Bonjour）"]
    G --> H["⑧ 订阅/服务 + 方法注册表构建<br/>~1179-1262"]
    H --> I["⑨ WS attach<br/>~1550-1586"]
    I --> J["⑩ post-attach<br/>startGatewayPostAttachRuntime<br/>server-startup-post-attach.ts:1072（warmup/update/memory/sidecars）"]
```

**`server-startup-*.ts` 家族分工：**

| 文件                                  | 职责                                                                               |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `server-startup-config.ts`            | 配置快照加载（`:106`）、秘钥激活器（`:172`）、应用 auth/override/secrets（`:433`） |
| `server-startup-plugins.ts`           | 插件 bootstrap 预备（`:47`）+ 两遍插件运行时加载（见 phase6 §4）                   |
| `server-startup-early.ts`             | 早期运行时（`:73`）：插件发现/Bonjour（`:30`）、remote-skills、任务维护            |
| `server-startup-post-attach.ts`       | attach 之后（`:1072`）：warmup、更新检查、记忆后端、插件服务、sidecar 就绪         |
| `server-startup-memory.ts`            | 记忆后端启动 `startGatewayMemoryBackend`（`:51`）                                  |
| `server-startup-session-migration.ts` | 清理孤儿 session key `runStartupSessionMigration`（`:17`）                         |
| `server-startup-log.ts`               | 紧凑启动摘要 `logGatewayStartup`（`:31`）                                          |

### 1.3 sidecar 就绪门（冷启动的 `UNAVAILABLE`）

Gateway 冷启动时，部分依赖 sidecar 的方法还不能服务。机制：

- 标志 `startupSidecarsReady`（`server.impl.ts:870`）+ `isGatewayStartupPending()`（`:892`）。
- 未就绪期间不可用的方法集 `STARTUP_UNAVAILABLE_GATEWAY_METHODS` 作为 `unavailableGatewayMethods` 注入分发（`server.impl.ts:1440`）。该集合由 `methods/core-descriptors.ts:241` 定义 —— 所有 `startup: true` 的核心方法（如 `models.list`、`sessions.list/create/send/abort`、`chat.*`、`agent.wait`、`tools.effective`），descriptor 里体现为 `startup: "unavailable-until-sidecars"`（`core-descriptors.ts:303`）。
- 就绪回调 `onSidecarsReady` 置 `startupSidecarsReady = true` 并激活计划服务（`server.impl.ts:1714-1716`）；post-attach 把这些方法从不可用集移除（`server-startup-post-attach.ts:1276`）。

> **客户端契约（呼应 phase2 §3.2）**：冷启动期 `connect` 或调用这些方法可能回 `UNAVAILABLE` + `details.reason:"startup-sidecars"` + `retryAfterMs`，应在预算内**重试**而非当终态失败。

### 1.4 Boot echo guard（旁路防护）

`src/gateway/boot-echo-guard.ts`：跟踪每个 session 当前生效的 BOOT.md 提示（`setBootEchoContextForSession:45`），在出站发送里剥离对该提示的大段逐字回显（`containsSubstantialBootEcho:81`、`stripBootEchoFromOutboundText:106`）。这是在分隔符法 `stripInternalRuntimeContext` 之上的纵深防护，由 message 工具消费，不属核心 RPC 路径。

---

## 2. 单端口多路复用（默认 18789）

Gateway 在**同一个 HTTP server 上**同时承载 HTTP 路由与 WebSocket 升级。

### 2.1 HTTP：有序 request stages

`src/gateway/server-http.ts`：

- `createGatewayHttpServer()`（`:483`）建 HTTP/HTTPS server 并挂请求处理。
- `runGatewayHttpRequestStages()`（`:381`）按 `requestStages` 数组（定义于 `~588-807`）**有序匹配，第一个认领请求的 stage 胜出**。
- 路由判定谓词（`~204-218`）：`isOpenAiModelsPath` / `isEmbeddingsPath` / `isOpenAiChatCompletionsPath` / `isOpenResponsesPath` / `isToolsInvokePath`；探针端点走 `GATEWAY_PROBE_STATUS_BY_PATH`（`~159-164`）。

单端口按 stage 顺序切分为：

| 顺序 | 能力                                         | 核心文件                                                                          |
| ---- | -------------------------------------------- | --------------------------------------------------------------------------------- |
| 1    | 健康/就绪探针                                | `server-http.ts` 探针表                                                           |
| 2    | Control UI 静态资源（SPA）                   | `control-ui.ts`、`server-control-ui-root.ts`                                      |
| 3    | OpenAI 兼容 chat/models/embeddings/responses | `openai-http.ts`、`models-http.ts`、`embeddings-http.ts`、`openresponses-http.ts` |
| 4    | HTTP 工具调用                                | `tools-invoke-http.ts`                                                            |
| 5    | MCP HTTP 端点                                | `mcp-http.ts`                                                                     |
| 6    | Hooks（外部事件注入）                        | `hooks.ts`                                                                        |
| 7    | 插件 HTTP 路由                               | `src/plugins/http-registry.ts`（见 phase6 §6）                                    |

### 2.2 WebSocket：从同端口 `upgrade` 分流

- `attachGatewayUpgradeHandler()`（`server-http.ts:827`）处理 WS `upgrade` 事件 —— WS 流量不进 request stages，而是在同端口上被升级处理器接管。
- `attachGatewayWsConnectionHandler()`（`server/ws-connection.ts:220`）拥有连接生命周期；`attachGatewayWsMessageHandlerOnDemand()`（`:184`）**懒加载**消息处理器。

握手路径（`server/ws-connection.ts` 各行段）：connect challenge/nonce（`~388-392`）→ pre-auth 载荷上限（`~394-401`）→ 握手超时（`~328-340`）→ 协议版本协商（`~806-835`）→ role/scope 解析（`~837-853`）→ 浏览器 origin 校验（`~860-900`）→ device 身份（`~902-1179`）→ 配对（`~1181-1700`）→ device token 签发（`~1703-1767`）→ node 版本不匹配处理（`~1939-1971`）。

---

## 3. 连接鉴权 / 配对 / device token / 限流

### 3.1 鉴权中枢 `auth.ts`

`src/gateway/auth.ts` 统一 HTTP/WS 授权：

- `authorizeGatewayConnect()`（`:456`），HTTP 变体 `authorizeHttpGatewayConnect()`（`:587`）、WS Control UI 变体 `authorizeWsControlUiGatewayConnect()`（`:598`）。
- 判定辅助：`isLocalDirectRequest`（`:173`）、`hasForwardedRequestHeaders`（`:157`）、`resolveTailscaleClientIp`（`:145`）、`authorizeTrustedProxy`（`:305`）、`authorizeTokenAuth`（`:390`）、`authorizePasswordAuth`（`:413`）。
- `connection-auth.ts` 的 `resolveGatewayConnectionAuth()`（`:28`）解析 connect 凭据（含 `SecretRef` 输入，服务端/客户端共享）。
- `connection-details.ts` 的 `buildGatewayConnectionDetailsWithResolvers()`（`:24`）构建目标详情并**拒绝**对非 loopback 主机的明文连接。

握手期鉴权状态在 `server/ws-connection/auth-context.ts`：`resolveConnectAuthState()`（`:126`）、`resolveConnectAuthDecision()`（`:188`）解析 shared-secret / bootstrap-token / device-token 并跑限流。

### 3.2 两层限流

| 限流器           | 文件                                                                 | 语义                                                                                                                                                                                                                                       |
| ---------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **鉴权限流**     | `auth-rate-limit.ts:137`（`createAuthRateLimiter`）                  | 滑动窗口，按 `{scope, clientIp}`；loopback 豁免；scope 含 `shared-secret`/`device-token`/`node-pairing`/`node-reapproval`/`bootstrap-token`/`hook-auth`（`:42-58`）；默认 10 次 / 60s 窗口 / 5 分钟锁定（`:97-99`），映射上限 10k 条防溢出 |
| **控制面写限流** | `control-plane-rate-limit.ts:35`（`consumeControlPlaneWriteBudget`） | 写侧 RPC 限 **3 次 / 60s**（按 device/IP）；bucket map 硬上限 10k（CWE-400 防护）；`resolveControlPlaneRateLimitKey:21`、`pruneStaleControlPlaneBuckets:99`                                                                                |

### 3.3 鉴权四层总览

授权是**分层叠加**的：

```
① connect-time（auth.ts / auth-context.ts：token/password/device/bootstrap + auth 限流）
        ↓
② 每方法 scope（method-scopes.ts，经 handleGatewayRequest）
        ↓
③ 每事件 scope（server-broadcast.ts：EVENT_SCOPE_GUARDS）
        ↓
④ 写限流预算（control-plane-rate-limit.ts）
```

---

## 4. 方法注册表 + scope 强制

### 4.1 策略表：每个方法必须有 spec

`src/gateway/methods/core-descriptors.ts` 是**规范策略表**：

- `CORE_GATEWAY_METHOD_SPECS`（`:21-234`）列出每个核心方法的 `scope`、`advertise?`、`startup?`、`controlPlaneWrite?`。
- `createCoreGatewayMethodDescriptors()`（`:286`）—— **若任何 handler 缺 spec 直接抛错**，任何方法都无法绕过策略。
- `resolveCoreGatewayMethodScope()`（`:258`）、`listCoreAdvertisedGatewayMethodNames()`（`:246`）。

### 4.2 注册表与分发

- `methods/registry.ts` 的 `createGatewayMethodRegistry()`（`:55`）构建只读查表（handler + scope + `isControlPlaneWrite` + advertise）。插件方法经 `createPluginGatewayMethodDescriptor(s)`（`:105`/`:120`）归一化（见 phase6 §6）。
- `server-methods.ts` 是聚合/分发器，`handleGatewayRequest()`（`:646`）流程：
  1. 选中拥有该方法的注册表（`:654-657`）；
  2. `authorizeGatewayMethod()`（`:658`）—— scope 校验；
  3. 若方法在 `unavailableGatewayMethods` 集中 → 回 startup-`UNAVAILABLE` 重试形状（`:663-676`）；
  4. 控制面写预算（`:677-704`）；
  5. handler 查表并分发（`:705+`）。
- `createLazyCoreHandlers()`（`:46`）+ `coreGatewayHandlers`（`:273`）从 `server-methods/` 目录**懒加载** handler 家族。
- 插件方法分发：当启动快照不拥有该方法时，从活跃插件注册表重建（`:653-657`）。

### 4.3 scope 模型

- 常量（`operator-scopes.ts:3-8`）：`operator.admin/read/write/approvals/pairing` + `operator.talk.secrets`；`isOperatorScope()`（`:31`）。
- 解析/授权（`method-scopes.ts`）：`resolveRequiredOperatorScopeForMethod()`（`:77`）、`authorizeOperatorScopesForMethod()`（`:151`，`operator.admin` 通吃）、`resolveLeastPrivilegeOperatorScopesForMethod()`（`:134`）。
- 哨兵 scope `node` 与 `dynamic`（`methods/descriptor.ts`）标记 node 专属方法与 handler 自解析方法。

### 4.4 能力发现清单

`server-methods-list.ts`：`listCoreGatewayMethods()`（`:14`）、`listChannelGatewayMethods()`（`:18`）、`listGatewayMethods()`（`:32`，去重后的 advertised 清单）、`GATEWAY_EVENTS`（`:39`，可订阅事件集）。这两者会填入 `hello-ok.features.{methods,events}`（见 phase2 §2.5），是客户端的**运行期能力清单**。

---

## 5. 事件广播 + 快照 + presence

### 5.1 广播器 `server-broadcast.ts`

`createGatewayBroadcaster()`（`:100`）返回 `broadcast` / `broadcastToConnIds`：

- **事件 scope 守卫**：`EVENT_SCOPE_GUARDS`（`:23-51`）把每个事件映射到所需 scope，`hasEventScope()`（`:67`）按 role+scope 逐客户端强制（`plugin.*` 事件需 write/admin；node 只收 `NODE_ALLOWED_EVENTS`，`:56`）。**广告了但客户端 scope 不够的事件会被静默跳过。**
- **seq 编号**：按客户端单调 seq，`clientSeq` WeakMap（`:101`/`:156`/`:184-189`）；定向帧（`broadcastToConnIds`）不带 seq。
- **慢消费者处理**：`socket.bufferedAmount > MAX_BUFFERED_BYTES`（`:157`）时，`dropIfSlow` 则丢弃（`:169`），否则以 `1008 "slow consumer"` 关闭（`:175-182`）；大 payload 一次性告警（`:160`）。
- 帧可携带 `stateVersion` 片段（`serializeFrameField:58`）。

### 5.2 快照 / presence / stateVersion

`server/health-state.ts`：

- `buildGatewaySnapshot()`（`:22`）构建 hello-ok 的 `Snapshot`（presence、health 占位、`stateVersion {presence, health}`、uptime、session 默认、updateAvailable；敏感字段仅 admin，`:46-52`）。
- `presenceVersion` / `healthVersion` 计数（`:15-16`）；`incrementPresenceVersion()`（`:64`）、`refreshGatewayHealthSnapshot()`（`:77`，bump 版本并重播）。
- `server/presence-events.ts` 的 `broadcastPresenceSnapshot()`（`:8`）发 `"presence"` 事件，`dropIfSlow: true`。
- 系统 presence 源自 `infra/system-presence.ts`（`listSystemPresence`）；node/device 存活经 `server-node-events.ts` 的 `NODE_PRESENCE_ALIVE` 分支（`:854`）持久化（有节流）。

### 5.3 hello-ok 初始快照

`server/ws-connection/message-handler.ts`：`:2077` 构建快照（admin 才含敏感），health 从缓存合并（`:2080-2084`），`helloOk` 帧（`:2086-2114`）含 `features.{methods,events}` + `snapshot` + `auth{role,scopes,deviceToken…}` + `policy{maxPayload,maxBufferedBytes,tickIntervalMs}`，`:2147` 发送。

### 5.4 会话 / 节点事件

- `server-session-events.ts`：`createTranscriptUpdateBroadcastHandler()`（`:108`）把转录更新序列化为 `session.message` / `sessions.changed` 发给订阅连接（`:206`/`:229`），带 `messageSeq`（`:160-176`）；`createLifecycleEventBroadcastHandler()`（`:246`）发列表刷新。
- `server-node-events.ts`：`handleNodeEvent()`（`:379`）路由设备/节点事件（`voice.transcript`、`agent.request`、`exec.started/finished/denied`、`push.apns.register`、node-presence-alive 等）到 session/心跳，含去重窗口（`:59-61`）与 presence 持久化节流（`:854-895`）。

---

## 6. 配置热重载

### 6.1 监视 → diff → plan

- `config-reload.ts` 的 `startGatewayConfigReloader()`（`:113`）：chokidar 监视配置文件，防抖合并突发（`schedule:165`），变更时 diff → 建 plan → 分派 hot reload vs restart。处理缺失/非法快照（`:185`/`:202`）、进程内写通知（`subscribeToWrites:403`，避免自己写自己重载）、last-known-good 提升（`:320`）、skills 快照失效（`:266-270`）、监视器自愈（原生重试→轮询兜底，`:425`/`:446`）。状态 `hotReloadStatus()`：`"active"` → 重试预算耗尽后 `"disabled"`（`:96`）。
- `config-reload-plan.ts` 的 `buildGatewayReloadPlan()`（`:324`）把变更的点分路径经 `BASE_RELOAD_RULES`（`:56`）+ 尾部规则（`:120`）+ 插件/channel 规则（`listReloadRules:148`）映射为动作。`GatewayReloadPlan`（`:13`）字段驱动：`restartGateway` / `reloadHooks` / `restartCron|Heartbeat|HealthMonitor` / `reloadPlugins` / `disposeMcpRuntimes` / `restartChannels`。规则种类 `restart | hot | none`；**未知路径默认整体 restart**（`:388-391`，fail-safe）。
- `config-diff.ts` 的 `diffConfigPaths()`（`:6`）用 `isDeepStrictEqual` 结构比较，返回差异的点分路径。

> 与 phase7 的关系：配置的 **schema/IO/写入/迁移**是 Core Runtime 的持久化契约（phase7），**热重载的分派与生效**是控制面职责（本节）。

---

## 7. Channel monitor / 健康

- `channel-health-monitor.ts` 的 `startChannelHealthMonitor()`（`:80`）返回 `{ stop }`。周期（默认 5 分钟，`:17`）`runCheck()`（`:103`）遍历 `channelManager.getRuntimeSnapshot()` 账号，用 `channel-health-policy.ts` 的 `evaluateChannelHealth` 评估，重启不健康/陈旧运行时，带冷却（`:19`）与每小时上限（默认 10 次，`:20`/`:161`），启动宽限 60s（`:18`/`:111`）。
- `server-channels.ts` 提供 monitor 消费的 `ChannelManager`（`getRuntimeSnapshot` / `startChannel` / `stopChannel` / `resetRestartAttempts` 等）。健康阈值来自配置 `gateway.channelHealthCheckMinutes` / `channelStaleEventThresholdMinutes` / `channelMaxRestartsPerHour`（经 `config-reload-plan.ts:59-73` 触发 monitor 重启）。

> Channel 的**入站/出站契约**属于 ④ Extensions 层（phase3）；本节只讲控制面对 channel 运行时的**健康治理**。

---

## 8. 关键源码索引

| 主题            | 路径                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------- |
| 入口间接层      | `src/gateway/server.ts`                                                                         |
| 启动编排        | `src/gateway/server.impl.ts:551`                                                                |
| 启动阶段模块    | `src/gateway/server-startup-{config,plugins,early,post-attach,memory,session-migration,log}.ts` |
| sidecar 就绪门  | `src/gateway/methods/core-descriptors.ts:241`、`server.impl.ts:1440`                            |
| HTTP 多路复用   | `src/gateway/server-http.ts:381`（stages）、`:827`（upgrade）                                   |
| WS 连接处理     | `src/gateway/server/ws-connection.ts:220`、`server/ws-connection/message-handler.ts`            |
| 连接鉴权        | `src/gateway/auth.ts:456`、`connection-auth.ts:28`、`server/ws-connection/auth-context.ts:126`  |
| 限流            | `src/gateway/auth-rate-limit.ts:137`、`control-plane-rate-limit.ts:35`                          |
| 方法策略表      | `src/gateway/methods/core-descriptors.ts:286`                                                   |
| 方法注册/分发   | `src/gateway/methods/registry.ts:55`、`server-methods.ts:646`                                   |
| scope 解析/授权 | `src/gateway/method-scopes.ts:151`、`operator-scopes.ts:3`                                      |
| 能力清单        | `src/gateway/server-methods-list.ts:32`、`:39`                                                  |
| 事件广播        | `src/gateway/server-broadcast.ts:100`                                                           |
| 快照/presence   | `src/gateway/server/health-state.ts:22`、`server/presence-events.ts:8`                          |
| 会话/节点事件   | `src/gateway/server-session-events.ts:108`、`server-node-events.ts:379`                         |
| 配置热重载      | `src/gateway/config-reload.ts:113`、`config-reload-plan.ts:324`、`config-diff.ts:6`             |
| channel 健康    | `src/gateway/channel-health-monitor.ts:80`                                                      |

---

## 9. 结论

1. **启动**：`server.ts` 靠动态 import 隔离重依赖；`server.impl.ts:551` 分阶段拉起（配置→秘钥→插件→运行时→早期→方法注册→WS attach→post-attach），冷启动期用 sidecar 门 + `UNAVAILABLE` 重试保护尚未就绪的方法。
2. **多路复用**：单端口 18789 —— HTTP 走有序 `requestStages`（探针/UI/OpenAI 兼容/tools/MCP/hooks/插件路由，先到先得），WS 走 `upgrade` 分流。
3. **鉴权四层**：connect-time（token/password/device/bootstrap + 限流）→ 每方法 scope → 每事件 scope → 写限流预算，层层收敛。
4. **方法与事件**：策略表强制每方法有 spec（无 spec 抛错），注册表按 scope 授权分发；`hello-ok.features` 动态反映实际能力面；广播器按订阅 + seq + 慢连接治理把事件推回客户端。
5. **配置治理**：监视→diff→plan，区分 hot/restart/none，未知路径 fail-safe 整体重启；schema/迁移契约见 phase7。

_文档版本：Phase 5 — Gateway 控制面服务端专题；与 phase1/phase2（客户端视角）配套，属五层脊柱的 ② 层。_
