# dsh-session-import

把本机 **agy**（Antigravity CLI）和 **pi**（pi coding agent）的历史会话一次性全量同步为 DeepSeek Harness 的普通 Session。导入后的会话出现在左侧栏的会话列表中，可以正常打开、继续对话、改名或归档。

插件完全独立实现：它直接读取两个 CLI 自己写下的会话文件，不依赖、不调用任何其他 agy 桥接插件。转换层复用了 MIT 许可的 [dsh-chat-import](https://github.com/Nwflower/dsh-chat-import) 0.26.10 的 agy / pi 转换器与公共核心（见 [src/vendor/dsh-chat-import/NOTICE.md](src/vendor/dsh-chat-import/NOTICE.md)），但**页面、交互、同步入口、映射表与状态机均保持本插件自己的实现**；不做导入历史页、不做任意文件导入。

## 同步行为

- **首次同步**：扫描两个来源的全部历史会话，逐个创建 DSH Session。
- **再次同步**：只处理源会话发生变化（标题、时间戳、内容指纹、transcript 大小/时间改变）的记录；未变化的记录跳过。
- **已删除会话检测与自动刷新**：如果 DSH 侧对应的会话已被删除（且宿主会话列表可读），映射表状态会标记为「已删除」并在面板收到 `api-session/removed` 通知时自动重扫，下一次同步会重新导入并切换映射（`dsh-session-missing`）；已归档会话不会自动复活。
- **存量旧形状自愈**：映射行记录 `shapeVersion` 校验戳；缺少戳的旧记录在跳过前会对目标 DSH 日志做一次只读校验，发现缺 protected `system/message` head、标题引用未重映射或 `tool-call` 后跟正文（`text-after-tool-call`）等旧形状时自动重导（未续聊的原地覆盖修复，已续聊的切换为干净副本 `legacy-shape`）。
- **源只新增了轮次且 DSH 会话未被改动**：只把新增轮次的事件追加到原会话（`appended`），不重写历史。
- **源在已有轮次内变化且 DSH 会话没有新消息**：原地覆盖同一个 DSH Session（旧日志先备份到 `$DSH_HOME/session-import/backups/`）。
- **源变化且 DSH 会话已有新消息 / 已有额外事件 / 仍在运行**：旧会话保留，新建一个 DSH Session，并把映射切换到新会话。这样本地继续过的对话不会被覆盖。
- **标题前缀**：导入标题统一加 `[agy]` / `[pi]` 前缀，例如 `[agy] Gateway 核心代码问题分析报告`。
- **上下文预算**：按 `contextBudget` > 环境变量 `DSH_IMPORT_CONTEXT_BUDGET` > 默认模型窗口解析，超过模型可用窗口时自动钳制并在同步提示中如实上报原值，超预算时做三层裁剪（单块裁剪 → 保留锚点与尾部 → 单条超半丢弃）。
- **参数指纹**：`fullHistory`、`cwdRemap`、`workspaceMode`、标题前缀、`storeImages`、`includePiToolCalls` 以及解析后的预算共同进入源指纹；改动任一配置后下一次同步会自动重转，不会被「源未变」跳过。
- **时间平移**：`restamp: true` 把最早事件平移到当前时刻，`restamp: 'end'` 把最晚事件平移到当前时刻（保持相对间隔、不产生未来事件）；默认 `false` 保留源时间戳。

映射表保存在 `$DSH_HOME/session-import/state.json`，记录来源、源会话 id、源指纹、当前 DSH 会话 id、导入的事件数、形状版本戳、导入时间以及已被切换的旧会话。

每次导入还会上报转换诊断：畸形行、疑似 secret 行位置、孤儿/重复工具结果、被降级的图片、原生压缩检查点、预算裁剪统计等。这些信息只出现在现有「上次同步」的问题列表里，不改变页面布局。

## 界面

左侧栏新增「会话导入」入口，页面内提供：

- 两个来源的可用状态、源会话数、待同步数、已导入数、已切换数；
- 勾选只同步 agy 或 pi；
- 「开始同步」按钮与进度条；
- 上次同步结果（新增 / 覆盖 / 切换 / 未变 / 失败）与问题列表；
- 当前映射表（来源、标题、DSH 会话、状态、导入时间）。

## 数据来源

| 来源 | 默认目录 | 形式 |
| --- | --- | --- |
| agy | `~/.gemini/antigravity-cli` | 优先 `brain/<id>/.system_generated/logs/transcript.jsonl` + `annotations/<id>.pbtxt` + 异步任务回执；回退 `conversations/<id>.db`（SQLite，steps 为 protobuf） |
| pi | `~/.pi/agent/sessions` | 每个会话一个 `.jsonl` 文件（v1 线性 / v2–v3 树形） |

- **agy transcript 路径**保留 `<USER_REQUEST>` 剥壳、thinking、工具调用与结果、`ERROR_MESSAGE`、后台任务缺失结果标注、`annotations` 权威标题、以及从 `tool_calls.Cwd` 推断的工作目录；annotations 与任务回执缺失时容错降级。DB-only 的老轨迹仍可读（用户/助手文本与 reasoning），但不含工具链。
- **pi** 沿 `id/parentId` 只重建活动分支，旁支丢弃；`compaction` / `branch_summary` 转成 DSH 原生压缩检查点，`context_edit` 生效，thinking、文本、toolCall/toolResult、图片、`session_info.name` 标题均保留。
- 转换产物经 `prepareHostMeta` / `prepareHostEvents` 归一到当前宿主会话代次（V4 工具结果形状、生产者 source kind、替换标记拼写），并在写盘前用零依赖校验器 `validateSessionLog`（[src/validate.js](src/validate.js)）及宿主写入校验检查。
- 写入路径适配 DSH `0.3.0`：优先通过 `ctx.sessionData.create` + 短生命周期 `ctx.agents.createFromData` 创建并由 `ctx.sessionProjectionCache.write` 持久化投影检查点（冷会话列表立即可见标题），旧版宿主或精简环境自动回退 `sessionPersistence.create` + `coldSnapshot`。
- 导入会话的 header 会写入部署的默认 `agentPreset`（通过 `ctx.agentPresets.resolve()` 解析），续聊时因此能挂载与原生会话一致的预设工具/提示词组合。
- 源指纹包含 `src/version.js` 里的 `CONVERTER_VERSION`：升级转换器后下一次同步会重新转换全部历史（未续聊的会话原地覆盖，已续聊的切换新副本），不会产出重复会话。
- `cwdRemap` 只做前缀改写（最长前缀优先）；余段含 `..` 时会拒绝改写并在同步结果里上报，避免源转录把会话挂到目标目录之外。用户主目录与一次性运行目录（时间戳或 `<日期>/<8 位 hex>` 目录）在 `workspaceMode: 'auto'` 下会自动归入 `fallbackWorkspace`，避免沙箱 ACL 错误或工作区碎片。`workspaceMode: 'dedicated'` 时全部导入会话统一归入 `workspaceDir`（必须配置绝对路径）。
- 源图片经可选的 `ctx.attachments.saveImage` 落成附件引用；服务缺席或关闭 `storeImages` 时降级为 `[image]` 占位，**base64 不会写进会话日志**。

## 安装

插件无运行时第三方依赖，直接添加目录即可：

```bash
dsh plugin --profile web add /绝对路径/dsh-plugins/session-import
```

## 配置

在 profile 的 `cordis.patch.yml` 中按 `id: session-import` 整体覆盖 `config`（未声明的字段回到默认值）：

```yaml
- id: session-import
  name: dsh-session-import
  config:
    enabled: true
    agyRoot: '~/.gemini/antigravity-cli'
    piRoot: '~/.pi/agent/sessions'
    statePath: '/Users/me/.dsh/session-import/state.json'
    backupDir: '/Users/me/.dsh/session-import/backups'
    fallbackWorkspace: '/Users/me/.dsh/session-import/workspace'
    maxTitleBytes: 120
    maxSessionsPerSource: 5000
    # 省略则按默认模型窗口动态解析
    # contextBudget: 550000
    storeImages: true
    # true = 不发射 pi 原生压缩检查点，导入完整历史
    fullHistory: false
    # false | true | 'end'
    restamp: false
    workspaceMode: 'auto'
    # workspaceDir: '/Users/me/.dsh/session-import/imports'
    # cwdRemap:
    #   - from: 'D:/work'
    #     to: '/Users/me/work'
    includePiToolCalls: true
    prefixes:
      agy: '[agy]'
      pi: '[pi]'
```

`statePath`、`backupDir`、`fallbackWorkspace` 必须是绝对路径。源目录可以指向 fixture 或非标准安装位置。

## 兼容性与限制

- 只处理顶层会话；agy 的 `nesting_depth > 0` 子会话和标记为 internal 的轨迹会跳过。
- agy 的 DB 回退路径不含工具执行行，只有用户/助手文本与 reasoning；transcript 路径完整保留工具链。
- pi 的 `context_edit` 由 vendored 转换器按活动分支生效；`fullHistory: true` 可关闭原生压缩检查点、导入完整历史。
- 单个源会话最多落地 500 张图片，超出降级为占位。
- 扫描与读取在整读文本前检查 Node.js 字符串字节上限（约 512 MiB），超限文件会报 `TRANSCRIPT_TOO_LARGE`（`pi` 在扫描诊断中跳过并上报、`agy` 在单会话同步中记录失败），不会让整次同步崩溃；无法读取的 pi 会话文件或缺失/空的 agy 会话库也会单独上报而不中断其余会话。
- DSH 持久化本身没有删除 API。原地覆盖依赖 JSONL 后端的 `location.path`：插件会把旧日志移到备份目录，再用同一 session id 重新创建并写入；如果后端不是 JSONL，自动降级为「新建会话 + 切换映射」。
- 源 cwd 不存在时会归入 `fallbackWorkspace`，并自动创建同名 Workspace 用于展示。
- 同步是手动触发的一次性全量扫描；没有定时任务。

## 路由

- `GET /api/plugin-session-import?action=status&scan=1`
- `POST /api/plugin-session-import`，body `{ "action": "sync", "sources": ["agy", "pi"] }`

路由挂在 Harness 已认证的 `/api` 通道上，只有本机 owner Peer 可以访问。

## 测试

```bash
npm test
```

包含离线行为测试（pi 分支 / 预算裁剪 / agy transcript 工具链 / 图片落地 / protobuf 回退 fixture）、同步状态机集成测试（创建 → 追加尾部 → 覆盖 → 切换）、前端文案完整性和 24 小时制检查。

## 本地数据位置

| 文件 | 说明 |
| --- | --- |
| `$DSH_HOME/session-import/state.json` | 映射表与上次同步结果（0600） |
| `$DSH_HOME/session-import/backups/` | 覆盖前移出的旧 Session 日志 |
| `$DSH_HOME/session-import/workspace/` | 源 cwd 不存在时的兜底工作区 |

## 许可证

MIT，详见仓库根目录 [LICENSE](../LICENSE)。vendored 子集同样为 MIT，许可证副本见 [src/vendor/dsh-chat-import/LICENSE](src/vendor/dsh-chat-import/LICENSE)。
