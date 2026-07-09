# Phase 6：插件系统「装载脊柱」解析

> 五层脊柱中 **③ Core Runtime** 与 **④ Extensions** 的接缝。phase3 讲了怎么**写**一个 Channel 插件、phase4 §2 讲了怎么**写** Provider 插件；本文讲把它们真正"**接上电**"的那条线：插件如何被**发现 → 解析清单 → 决定激活 → 加载并注册 → 汇入活跃注册表 → 被各运行时读取**。这是"核心薄、插件厚"架构的装载引擎。
>
> 所有结论以源码为准，关键路径以仓库相对路径 + 行号标注。核心目录：`src/plugins/`（装载脊柱）与 `src/plugin-sdk/`（对外 SDK 边界）。

---

## 0. 一页速览（TL;DR）

| 阶段           | 做什么                                                     | 核心锚点                                                                                  |
| -------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **根解析**     | 定位 stock（bundled）/ global / workspace 三类插件根       | `src/plugins/roots.ts:18`（`resolvePluginSourceRoots`）                                   |
| **发现**       | 扫描各根，产出 `PluginCandidate[]` + 安全门                | `src/plugins/discovery.ts:1432`（`discoverOpenClawPlugins`）                              |
| **清单注册**   | 解析 `openclaw.plugin.json`，建 canonical 查表 + 重名裁决  | `src/plugins/manifest-registry.ts:933`（`loadPluginManifestRegistry`）                    |
| **激活规划**   | 不 import 运行时，算"触发 X 需要哪些插件"                  | `src/plugins/activation-planner.ts:74`（`resolveManifestActivationPlan`）                 |
| **激活决策**   | enable/disable 的优先级决策机                              | `src/plugins/config-activation-shared.ts:128`（`resolvePluginActivationDecisionShared`）  |
| **加载注册**   | import 模块 → 守卫式 API → 同步 `register(api)`            | `src/plugins/loader.ts:1824`（`loadOpenClawPlugins`）、`:2865`（`runPluginRegisterSync`） |
| **活跃注册表** | 把 `PluginRegistry` 装进进程全局，供全系统读               | `src/plugins/runtime.ts:198`（`setActivePluginRegistry`）                                 |
| **运行时读取** | capability / HTTP / gateway-method 各运行时读注册表        | `capability-provider-runtime.ts`、`http-registry.ts`、`gateway/methods/registry.ts:121`   |
| **SDK 边界**   | 插件只 import `openclaw/plugin-sdk/*`（闭集约 340 子路径） | `scripts/lib/plugin-sdk-entrypoints.json`、`src/plugin-sdk/AGENTS.md`                     |

**一条端到端阅读路径（脊柱）：**

```
roots.ts:18 → discovery.ts:1432 → manifest-registry.ts:933
  → activation-planner.ts:74 / config-activation-shared.ts:128
    → loader.ts:1824 + :2865 → runtime.ts:198
      → capability-provider-runtime.ts / gateway/methods/registry.ts:121
```

---

## 1. 心智模型：控制面 vs 运行时面

`src/plugins/AGENTS.md:22` 定下组织原则：

- **控制面（control plane）**：发现、清单解析、配置校验、setup 提示、**激活规划** —— 必须**在任何插件代码运行前**、仅凭元数据就能工作。
- **运行时面（runtime plane）**：真正 import 并执行插件代码。

配套硬规则：bundled 插件元数据视为**进程稳定**（复用快照/查表，不做逐次 stat/read/hash）；bundled 插件**不得**拥有 external 插件拿不到的后门（`AGENTS.md:28-40`）。

装载管线因此是：**根 → 发现 → 清单注册 → 激活决策 → 加载器（import + register）→ 活跃 `PluginRegistry` → 各运行时读注册表。**

```mermaid
flowchart TD
    R["roots.ts<br/>三类根"] --> D["discovery.ts<br/>PluginCandidate[]（+安全门）"]
    D --> M["manifest-registry.ts<br/>canonical 记录 + 重名裁决"]
    M --> A["activation-planner.ts / config-activation-shared.ts<br/>激活规划 + enable/disable 决策"]
    A --> L["loader.ts<br/>import 模块 → 守卫 API → 同步 register(api)"]
    L --> RT["runtime.ts<br/>setActivePluginRegistry（进程全局）"]
    RT --> CAP["capability-provider-runtime.ts"]
    RT --> HTTP["http-registry.ts"]
    RT --> GM["gateway/methods/registry.ts<br/>createPluginGatewayMethodDescriptors"]
    subgraph CP["控制面（仅元数据，不 import 运行时）"]
        R
        D
        M
        A
    end
    subgraph RP["运行时面（import + 执行）"]
        L
        RT
        CAP
        HTTP
        GM
    end
```

---

## 2. 根解析与发现

### 2.1 三类根 `roots.ts`

`resolvePluginSourceRoots()`（`src/plugins/roots.ts:18`）返回三个根（`:24-27`）：

| 根          | 位置                                  | 含义                                |
| ----------- | ------------------------------------- | ----------------------------------- |
| `stock`     | `resolveBundledPluginsDir(env)`       | **bundled**：随核心 dist 发布、受信 |
| `global`    | `~/.openclaw/extensions`              | 全局安装的 external 插件            |
| `workspace` | `<workspaceDir>/.openclaw/extensions` | 工作区级 external 插件              |

### 2.2 发现 `discovery.ts`

主入口 `discoverOpenClawPlugins(params)`（`:1432`）返回 `PluginDiscoveryResult = { candidates, diagnostics }`（`:69`/`:94`）。分两个追踪阶段：

- **scoped 阶段**（`:1445`）：`plugins.load.paths` 额外路径（origin `"config"`）+ workspace 扩展目录（origin `"workspace"`）。
- **shared 阶段**（`:1510`）：bind-mount 源覆盖 → bundled `stock` 根（`"bundled"`）→ 源码 `extensions/` 兜底 → 安装记录路径（`"global"`）→ 自动扫描的全局根。

结果经 `mergeDiscoveryResult`（`:377`，按 `candidate.source` 去重）+ `addMissingRequiredPluginDiagnostics`（`:406`）。

内部游走器：`discoverInDirectory`（`:922`）、`discoverFromPath`（`:1210`）、`discoverBundleInRoot`（`:801`，识别 Codex/Claude/Cursor bundle）。`addCandidate`（`:725`）在入列前跑**安全门** `isUnsafePluginCandidate`（`:266`：world-writable、属主、符号链接逃逸根，`:130-264`）。

**origin 排名** `PluginOrigin = config | workspace | global | bundled`（`plugin-origin.types.ts`），用于后续重名裁决。

### 2.3 bundled vs external 的真实差异

| 维度 | bundled（`stock`）                                                                                                                                  | external（global/config/workspace）                                                                              |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 来源 | `bundled-dir.ts` 的 `resolveBundledPluginsDir()`（`:303`，缓存），优先 `dist/extensions` → `dist-runtime/extensions` → 源码 `extensions/`（`:166`） | 安装账本路径 `collectInstalledPluginRecordPaths`（`discovery.ts:457`）                                           |
| 信任 | 受信：放宽 hardlink 检查、不强制 built 入口                                                                                                         | 严格：hardlink 拒绝、managed 安装强制 `requireBuiltRuntimeEntry`、属主/权限门、plugin-API 版本兼容检查（`:878`） |
| 开关 | `OPENCLAW_DISABLE_BUNDLED_PLUGINS`（`areBundledPluginsDisabled:24`）；override `OPENCLAW_BUNDLED_PLUGINS_DIR`（trust-gated）                        | 由安装/配置驱动                                                                                                  |

bundled 元数据**不 import 运行时**即可扫描：`bundled-plugin-metadata.ts` 的 `listBundledPluginMetadata()`（`:174`）读清单 + `package.json`；`bundled-plugin-scan.ts` 提供纯路径helper（`resolveBundledPluginScanDir:112` 选 源/dist、`rewriteBundledPluginEntryToBuiltPath:24`）；`bundled-sources.ts` 的 `resolveBundledPluginSources()`（`:39`）建安装命令提示表。

---

## 3. 清单与注册表

### 3.1 清单文件与解析

`src/plugins/manifest.ts`：

- 文件名常量 `PLUGIN_MANIFEST_FILENAME = "openclaw.plugin.json"`（`:26`）。
- `loadPluginManifest(...)`（`:1689`）读取并校验。
- `PluginManifestActivation`（`:165`）含 `onStartup/onProviders/onAgentHarnesses/onCommands/onChannels/onRoutes/onConfigPaths/onCapabilities`；能力枚举 `PluginManifestActivationCapability = "provider"|"channel"|"tool"|"hook"`（`:163`）。

Bundle 清单（Codex/Claude/Cursor）：`bundle-manifest.ts` 的 `loadBundleManifest()`（`:336`）、`detectBundleManifestFormat()`（`:427`），相对清单路径 `.codex-plugin/plugin.json` / `.claude-plugin/plugin.json` / `.cursor-plugin/plugin.json`（`:22-24`），归一化为 `BundlePluginManifest`（`:27`）。

### 3.2 canonical 查表 `manifest-registry.ts`

`loadPluginManifestRegistry()`（`:933`）是控制面的中枢构建器，返回 `PluginManifestRegistry = { plugins, diagnostics }`（`:200`/`:277`）：

- 从发现拉候选（`:958`），懒加载安装记录（`getInstallRecords:950`）。
- 建记录：`buildRecord`（`:444`，普通插件）/ `buildBundleRecord`（`:586`，bundle），合并官方 catalog 契约（`mergeManifestContracts:354`）与 channel 配置。
- 非 bundled 的 host 版本 / plugin-API 门（`checkMinHostVersion` / `satisfiesPluginApiRange`，`:1025-1066`）。
- **重名裁决**（按 origin）：`PLUGIN_ORIGIN_RANK`（`:193`）+ `resolveDuplicatePrecedenceRank`（`:844`）+ `isTrustedOfficialPluginInstall`（`:789`）。优先级 **config > installed-global > bundled > workspace**，并特判"有意 installed 覆盖 bundled"（`:885`）。

### 3.3 已安装索引（SQLite 支撑）

- `installed-plugin-index.ts`：`loadInstalledPluginIndex`（`:91`）、`listInstalledPluginRecords`（`:109`）、`isInstalledPluginEnabled`（`:132`）。
- `installed-plugin-index-store.ts`：经 `../state/openclaw-state-db.js`（**共享 SQLite 状态库**，符合仓库存储规则）持久化；`readPersistedInstalledPluginIndexSync`（`:373`）/ `writePersistedInstalledPluginIndexSync`（`:390`）。
- `clawhub-install-records.ts`：`buildClawHubPluginInstallRecordFields()`（`:36`）把 ClawHub 包元数据映射为安装记录字段（含 trust/scan 状态）。

> 与 phase7 的关系：安装索引是**运行时状态**，落在共享 SQLite（`state/openclaw.sqlite`），不是 JSON sidecar。

---

## 4. 激活：先规划，再决策

### 4.1 激活规划器 `activation-planner.ts`

`resolveManifestActivationPlan(params)`（`:74`）**不 import 插件运行时**即算出确定性的 `PluginActivationPlan`（`:54`）。触发器 `PluginActivationPlannerTrigger`（`:20`）：`command | provider | agentHarness | channel | route | capability`。原因分 hint 原因（`activation-*-hint`）与 manifest-owner 原因（`manifest-channel-owner` 等）。所有权信任门经 `manifest-owner-policy.ts`。

即"**触发 X（如某个 provider 被选中、某条路由被命中）需要激活哪些插件**"，用于**按需懒激活**而非全量加载。

### 4.2 enable/disable 决策机 `config-activation-shared.ts`

`resolvePluginActivationDecisionShared()`（`:128`）是共享决策引擎，返回 `PluginActivationDecision`（`:38`）。**有序优先级（早返回）**：

```
plugins-disabled → denylist → disabled-in-config → workspace-disabled-by-default
  → memory/context-engine 槽位选择 → bundled-channel 显式 bypass
    → allowlist 门 → 显式 enable → auto-enable 原因
      → effective-config enable → bundled channel 已配置
        → bundled 默认启用 → bundled 默认禁用
```

`PluginActivationSource`（`:9`）= `disabled|explicit|auto|default`；原因枚举 `PluginActivationCause`（`:18`）+ 人类可读串 `PLUGIN_ACTIVATION_REASON_BY_CAUSE`（`:58`）。记忆槽位逻辑 `resolveMemorySlotDecisionShared`（`:342`）。

### 4.3 激活输入装配 `activation-context.ts`

`resolvePluginActivationInputs()`（`:223`）/ `resolvePluginActivationSnapshot()`（`:186`）产出 `PluginActivationInputs`（`:27`，含 raw/resolved 配置、归一化 plugins 配置、`activationSource`、`autoEnabledReasons`）。`withActivatedPluginIds()`（`:73`）强制某些 id 开启（用于懒激活）。`activation-source-config.ts` 的 `resolvePluginActivationSourceConfig()`（`:9`）选取激活策略所用的 source 配置快照。

**四类激活策略：**(a) manifest `activation.onStartup` → 启动即加载；(b) 更窄的 `activation.on*` 触发 + manifest 所有权 → 经规划器懒激活；(c) config allow/deny/slots → 决策引擎；(d) bundled 默认启用 / channel 已配置的 auto-enable。

---

## 5. 加载与注册

### 5.1 加载器 `loader.ts`（约 3000 LOC）

公共 API：`loadOpenClawPlugins(options)`（`:1824`），CLI 变体 `loadOpenClawPluginCliRegistry`（`:2984`）；`PluginLoadResult = PluginRegistry`（`:181`）；失败 `PluginLoadFailureError`（`:351`）。缓存：`resolveRuntimePluginRegistry`（`:1609`）/ `resolveCompatibleRuntimePluginRegistry`（`:1642`）/ `clearPluginLoaderCache`（`:424`），两个 `PluginLoaderCacheState`（最多 128 条）。

**模块 import**：`createPluginModuleLoader()`（`:645`）装 plugin-SDK 原生解析器（`installOpenClawPluginSdkNativeResolver`）并返回 jiti 支撑的缓存 loader，带 alias 表让插件解析 `openclaw/plugin-sdk/*`。源路径经 `openRootFileSync`（`:2452`）边界检查后才 import；`resolveCanonicalDistRuntimeSource`（`:678`）优先 `dist` 而非 `dist-runtime`。

**注册调用**（核心）：插件模块导出的入口有 `register(api)`（由 `define*` helper 生成）。加载器：

1. 载模块（`loadPluginModule(safeSource)`，`:2479`）；
2. 建 API：`createApi(record, {...registrationMode})`（`:2843`）；
3. 快照全局运行时注册表以便回滚（harness / embedding / memory providers，`:2849-2857`）；
4. 调 `runPluginRegisterSync(register, api)`（`:2865` → 定义 `:629`）—— 用**守卫代理**包 API（`createGuardedPluginRegistrationApi`，register 后除 late-callable 方法外关闭），并**强制同步 register**（`:638`）；
5. 成功 push `record`；失败 `rollbackPluginGlobalSideEffects` + `restorePluginRegistry`（`:2883`）。

`registrationMode`（`:2295`）∈ `full | setup-runtime | discovery | cli-metadata | tool-discovery | validate`，控制入口注册多少（见 §7 热/冷路径）。

### 5.2 捕获式注册（校验/快照）

`captured-registration.ts` 的 `createCapturedPluginRegistration()`（`:89`）/ `capturePluginRegistration()`（`:324`）建一个假 `OpenClawPluginApi`，其 handler 把注册推进数组（`CapturedPluginRegistration`，`:55`），用于**无活跃注册表**时收集注册（如校验）。

### 5.3 API 构造与生命周期

- `api-builder.ts` 的 `buildPluginApi(params)`：装配扁平 `OpenClawPluginApi`（全部 `register*` handler 列于 `:20-88`）+ 默认 no-op（`:91+`），再挂 facade。
- `api-facades.ts` 的 `attachPluginApiFacades()`（`:29`）在扁平方法上加 `api.session` / `api.agent` / `api.runContext` / `api.lifecycle` 命名空间（`:32-61`）。
- `api-lifecycle.ts` 的 `PLUGIN_API_METHOD_POLICIES`（`:20`）标注 register 后仍可调的方法（`emitAgentEvent` / `sendSessionAttachment` / `scheduleSessionTurn` / `unscheduleSessionTurnsByTag` 为 `runtime`/`lateCallable`）；`isLateCallablePluginApiMethod`（`:35`）供加载器守卫代理用（`loader.ts:607`）。

### 5.4 活跃注册表 `runtime.ts`

- `registry-types.ts` 的 `PluginRegistry`（`:442`）含每个能力桶：`tools` / `hooks` / `channels` / `channelSetups` / `providers` / 各 capability provider 数组 / `agentHarnesses` / `gatewayHandlers` / `gatewayMethodDescriptors` / `httpRoutes` / `cliRegistrars` / `services` / `commands` + `diagnostics`。
- `runtime.ts`：`setActivePluginRegistry()`（`:198`，bump 版本、同步 http-route/channel/session-extension 面、退休旧注册表）、`getActivePluginRegistry()`（`:224`）、`getActivePluginChannelRegistry()`（`:322`）、`getActivePluginHttpRouteRegistry()`（`:266`）、`collectLivePluginRegistries()`（`:134`）。
- `active-runtime-registry.ts`：读 helper `getActiveRuntimePluginRegistry()`（`:15`）、`getLoadedRuntimePluginRegistry()`（`:101`，校验必需 id 已加载）、`listLoadedRuntimePluginIdsAcrossSurfaces()`（`:25`）。

### 5.5 Gateway 侧装载入口

`src/gateway/server-startup-plugins.ts`（承接 phase5 §1）：import `setActivePluginRegistry`/`getActivePluginRegistry`（`:14`），**两遍**调 `loadGatewayStartupPluginRuntime(...)`（deferred-setup 遍 `:133`，full 遍 `:150`），再 `setActivePluginRegistry(pluginRegistry)`（`:170`）装入进程全局。

---

## 6. 运行时读取：capability / HTTP / gateway-method

装入后，各子系统**读活跃注册表**取自己那桶：

- **capability provider**：`capability-provider-runtime.ts` 解析 embedding / memory-embedding / speech / realtime / media / image / video / music 提供者 —— 合并 manifest 契约、活跃运行时注册表、bundled compat（config-scoped `WeakMap` 缓存 `:61`）。bundled 能力经 `bundled-capability-runtime.ts` 的 `loadBundledCapabilityRuntimeRegistry`（`:199`）。
- **provider（模型）**：`provider-runtime.ts` 的 `*WithPlugin` 钩子让激活的 provider 插件参与核心循环（`augmentModelCatalogWithProviderPlugins:1004`、`resolveProviderStreamFn:577`、`prepareProviderRuntimeAuth:618` 等，约 45 个导出）。
- **embedding**：`embedding-provider-runtime.ts` 的 `listEmbeddingProviders()`（`:23`）、`getEmbeddingProvider()`（`:47`）。
- **channel catalog**：`channel-catalog-registry.ts` 的 `listChannelCatalogEntries()`（`:19`，manifest 驱动，控制面）。
- **HTTP 路由**：`http-registry.ts` 的 `registerPluginHttpRoute(params)`（`:20`）把 `PluginHttpRouteRegistration` 推进 `registry.httpRoutes`（强制重叠/冲突/所有权规则）；`withPluginHttpRouteRegistry()`（`:16`）用 `AsyncLocalStorage` 限定目标注册表。
- **gateway 方法合并**：`createPluginGatewayMethodDescriptors(registry)`（`gateway/methods/registry.ts:121`，单方法 `:105`）优先 `registry.gatewayMethodDescriptors`，否则回退旧 `gatewayHandlers`（admin scope，`:125-135`）。在两处 spread 进方法列表：`server-methods.ts:636`、`server.impl.ts:1249`（呼应 phase5 §4.2）。

插件经 `api.registerChannel` / `api.registerProvider` / `api.register<Capability>Provider` / `api.registerGatewayMethod` / `api.registerHttpRoute`（均在 `api-builder.ts` handler 列表）落入对应桶。

---

## 7. SDK 边界与热/冷路径

### 7.1 SDK 边界（`src/plugin-sdk/`）

- 规则（`src/plugin-sdk/AGENTS.md`）：插件**只** import `openclaw/plugin-sdk/*`；host 加载插件，插件不得反向触达 host 内部；优先窄子路径而非宽桶；热入口保持轻。
- 入口 allowlist：`scripts/lib/plugin-sdk-entrypoints.json`（约 340 子路径，如 `index`/`core`/`plugin-entry`/`provider-entry`/`channel-core`/`agent-runtime`/`webhook-ingress`/`zod`/`testing`…），须与 `src/plugin-sdk/entrypoints.ts`、`package.json` exports、`src/plugin-sdk/api-baseline.ts` 对齐。
- 边界强制在加载器侧：`installOpenClawPluginSdkNativeResolver` + `buildPluginLoaderAliasMap`（`loader.ts:664`），配套 guardrail 测试（`loader-sdk-import-guardrails.test.ts`、`contracts/plugin-sdk-subpaths.test.ts`）。

### 7.2 热/冷路径（setup-entry vs full entry）

`define*` helper 靠 `api.registrationMode` 分支实现分裂：

`src/plugin-sdk/core.ts` 的 `defineChannelPluginEntry({...})`（`:548`），其 `register(api)`（`:567`）：

- `cli-metadata` → 仅 `registerCliMetadata(api)`（冷、便宜）；
- `tool-discovery` → 仅 `registerFull(api)`；
- 否则 → `api.registerChannel({plugin})` + `setRuntime(api.runtime)`；
- `discovery` 模式返回 CLI 元数据后即止；
- **仅 `full` 模式**才同时调 `registerCliMetadata` **和** `registerFull`（`:585-586`）。

这让 Gateway 启动时可做**便宜的 channel/setup 注册**，把重的 `registerFull` 推后。`defineSetupPluginEntry(plugin)`（`:602`）是最小 setup 入口（只导 `{ plugin }`），加载器在 `registrationPlan.loadSetupEntry` 时载它（`loader.ts:2442`、`resolveSetupChannelRegistration:2505`）。

`plugin-entry.ts` 的 `definePluginEntry({...})`（`:255`）：`configSchema` 用 `createCachedLazyValueGetter`（`:266`）+ getter（`:275`）—— schema 仅在访问时计算（冷路径懒）。`provider-entry.ts` 的 `defineSingleProviderPluginEntry(options)`（`:221`）委托 `definePluginEntry`，在 register 内懒建 provider auth/catalog。

> 与 phase3 §8.4「热路径导入纪律」一致：channel 入口是热导入路径，重运行时模块放进 `registerFull`/runtime setter/lazy 适配器。

---

## 8. 关键源码索引

| 主题                   | 路径                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| 根解析                 | `src/plugins/roots.ts:18`                                                                  |
| 发现                   | `src/plugins/discovery.ts:1432`                                                            |
| bundled 目录/元数据/源 | `src/plugins/{bundled-dir,bundled-plugin-metadata,bundled-plugin-scan,bundled-sources}.ts` |
| 清单解析               | `src/plugins/manifest.ts:1689`、`bundle-manifest.ts:336`                                   |
| 清单注册表             | `src/plugins/manifest-registry.ts:933`                                                     |
| 安装索引               | `src/plugins/installed-plugin-index*.ts`、`clawhub-install-records.ts`                     |
| 激活规划               | `src/plugins/activation-planner.ts:74`                                                     |
| 激活决策               | `src/plugins/config-activation-shared.ts:128`                                              |
| 激活输入               | `src/plugins/activation-context.ts:223`、`activation-source-config.ts:9`                   |
| 加载器                 | `src/plugins/loader.ts:1824`、`:2865`                                                      |
| 捕获式注册             | `src/plugins/captured-registration.ts:89`                                                  |
| API 构造/生命周期      | `src/plugins/{api-builder,api-facades,api-lifecycle}.ts`                                   |
| 注册表类型/活跃态      | `src/plugins/registry-types.ts:442`、`runtime.ts:198`、`active-runtime-registry.ts:15`     |
| Gateway 装载入口       | `src/gateway/server-startup-plugins.ts:170`                                                |
| capability 运行时      | `src/plugins/capability-provider-runtime.ts`、`bundled-capability-runtime.ts:199`          |
| provider 运行时        | `src/plugins/provider-runtime.ts`、`embedding-provider-runtime.ts:23`                      |
| HTTP 注册              | `src/plugins/http-registry.ts:20`                                                          |
| gateway 方法合并       | `src/gateway/methods/registry.ts:121`                                                      |
| SDK 边界               | `src/plugin-sdk/AGENTS.md`、`scripts/lib/plugin-sdk-entrypoints.json`                      |
| define\* 入口          | `src/plugin-sdk/{core.ts:548,plugin-entry.ts:255,provider-entry.ts:221}`                   |

---

## 9. 结论

1. **控制面先行**：发现/清单/激活只凭元数据，**不 import 运行时**（`AGENTS.md:22`）——保证冷路径便宜、bundled 元数据进程稳定。
2. **canonical 单一真相**：`manifest-registry.ts` 建 canonical 记录并按 origin 裁决重名（config > installed > bundled > workspace）。
3. **激活两段式**：规划器算"触发 X 需要谁"（懒激活），决策引擎按有序优先级定 enable/disable。
4. **加载守卫**：`loader.ts` import 模块 → 守卫代理 API → **同步 `register`** → 失败可回滚，最终 `setActivePluginRegistry` 装入进程全局。
5. **运行时读桶**：capability / provider / embedding / channel / HTTP / gateway-method 各自读活跃注册表；插件方法与路由由此融入 phase5 的控制面。
6. **SDK 是唯一边界**：插件只 import `openclaw/plugin-sdk/*`（闭集 allowlist）；`define*` helper 用 `registrationMode` 实现热/冷分裂，热入口保持轻。

_文档版本：Phase 6 — 插件系统装载脊柱专题；连接 phase3（写 Channel）/phase4 §2（写 Provider）与 phase5（控制面消费方法/路由），属五层脊柱 ③↔④ 的接缝。_
