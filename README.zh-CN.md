[English](./README.md) | 简体中文

# Orca Workspace Hygiene

> **0 Token · 纯 TypeScript · 本地优先**的 Orca 侧栏插件，面向多工作区与多 Agent 并行开发场景，提供 Worktree 四态分桶体检、智能预选安全批量回收、每日一次无打扰提醒与状态栏自动静默联动、多会话占用冲突雷达、异步存储体检与跨机远端环境切换。

![Workspace Hygiene Cover](./assets/cover.png)

## 核心亮点（`v0.3.0`）

1. **单卡可解释分类依据与幽灵 Worktree 安全清理（`v0.3.0`）**
   - 每张工作区卡片内展示紧凑的单行确定性判定依据，清晰说明为何归入「可回收 / Dirty 僵尸 / 挂起分支 / 活跃占用 / 主仓 Root / 远端」。
   - 本机扫描通过只读 `git worktree list --porcelain`（有界并发）探测 `prunable` 失效幽灵元数据，存在时呈现紧凑展开提示条与二次确认 `git worktree prune`（无幽灵时占 0 像素，远端自动跳过）。

2. **智能预选安全批量一键回收与文件锁退避重试**
   - 严格限定本机「可回收」（Clean、无未推送、非活跃、非主仓 Root）工作区。
   - 智能预选自动跳过今日新建（`0 天`）工作区防误删，支持「仅选闲置≥1天」「全选」「清空」与单条勾选。
   - 二次确认清单（可选 `--delete-branch`）、逐项流式进度反馈（`hygiene.batchDeleteProgress`）、Worker 侧删除前实时安全复核，并在遇到瞬态文件句柄占用（`EBUSY`/`EPERM`/`EACCES`）时自动短退避重试一次并给出可执行排查提示。

3. **0 Token 每日一次提醒与状态栏自动静默联动**
   - 纯本地规则评估，零 LLM Token 消耗、零后台高频轮询（按本机 `reminderHour` 与本地日期键每日最多轻量体检 1 次）。
   - 面板内紧凑提醒条一键跳转「可回收 / Dirty 僵尸 / 存储体检」，支持「今日不再提醒」。
   - 底部状态栏动态联动（`Hygiene` / `Hygiene · N 待清` / `Hygiene · N 冲突`，冲突红灯始终置顶）；单删或批量回收清完后自动静默当日提醒（`dismissReason: cleared`）并复位状态栏为中性态。

4. **占用冲突雷达与脏改动护栏**
   - 整合 `orca worktree list`、`orca worktree ps --since 30d` 与有界并发 `git status --porcelain --branch`，精准划分「可回收 / Dirty 僵尸（闲置 ≥ 3 天）/ 挂起分支 / 活跃占用」四态（主仓 Root 默认排除在回收统计之外）。
   - 高亮多会话并行占用冲突（`≥ 2` 活跃会话或带脏改动交叉占用），活跃工作区强制锁删。
   - 按需展开脏文件清单与精简 Diff 预览，默认支持「先导出 `.patch` 备份再删除」，防止未提交改动静默丢失。

5. **异步本地存储体检、只读 SQLite 观测与低可用空间预警（`v0.3.0`）**
   - 后台基于 `mtime` 的本地缓存渐进算体积，首屏秒开不阻塞交互。
   - 汇总 `workspaces` 按仓体积与 `%APPDATA%/orca`（macOS / Linux 自动回退对应配置目录）Top 目录，严格区分白名单可清缓存与永久保护核心目录。
   - 仅通过只读 `fs.stat` 展示 Orca 数据目录顶层 SQLite 文件（`agent-session-domain.db`、`agent-session-journal.db`、`*.db*`）体积与陈旧提示（绝不打开、压缩或删除数据库），并结合跨平台 `statfs` 提供所在卷可用空间与可选 `lowDiskWarningGB` 低空间预警条。

6. **跨机远端环境切换（`--environment`）**
   - 自动发现 `orca host list --json` 中已配对的远端 Orca Server，顶栏一键切换。
   - **远端诚实降级**：不触碰本机 Git 或磁盘（绝不伪造 `Clean` 或 `0 B`），远端快照不触发本机每日提醒也不覆盖本机状态栏，远端删除透传 `--environment` 并提供强提醒二次确认。

7. **原生双语自适应（跟随 Orca UI 语言）**
   - 默认自动跟随 Orca 宿主界面语言（`env.locale`），中文环境自动呈现简体中文，非中文环境呈现纯英文；亦可在插件设置中手动强制切换。

## 安装

```sh
orca plugin install 1inuxboy/orca-workspace-hygiene
```

安装时按提示确认权限指纹（`--approve <fingerprint>`），即可通过底部状态栏 **Hygiene** 或 `Open Workspace Hygiene` 命令打开面板。

## 插件设置

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `language` | `"auto"` | 自动跟随 Orca 界面语言，或手动强制英文 / 简体中文 |
| `dailyReminderEnabled` | `true` | 开启每日清理提醒（按本机日期每日最多 1 次） |
| `reminderHour` | `9` | 每日最早触发自动体检提醒的本机整点（`0–18`） |
| `minReclaimableCount` | `1` | 触发提醒的最少可处理项数（可回收 + Dirty 僵尸） |
| `minReclaimableMB` | `0` | 最低预计可释放体积（MB，`0` 表示不限） |
| `lowDiskWarningGB` | `15` | Orca 数据所在卷低可用磁盘空间预警阈值（GB，`0` 表示关闭） |

## 隐私与本地权限说明（Privacy & Local Access Disclosure）

- **执行模式（`trusted-worker`）**：在 Orca 本地 Node.js Worker 进程中运行。
- **仅调用本机 CLI（`shell: false`）**：仅以参数数组方式调用本机 `orca` 与 `git` 可执行文件，全程 `shell: false`，无 Shell 拼接执行。
- **零外网请求、零遥测、0 Token**：不发起任何外部 HTTP/HTTPS 请求，不上传任何仓库名、路径、Diff 或遥测数据，不消耗任何 LLM Token。
- **零修改 Orca 内部核心文件**：不触碰 Orca 数据库、会话存储与账号凭证；AppData 清理严格限定在无状态缓存白名单（`logs`、`acp-temp`、`Cache`、`Code Cache`、`GPUCache`），核心目录（`agy-sessions`、`ai-vault`、`bot-memory-history`、`antigravity-accounts`、`codex-accounts`、`Local Storage`、`IndexedDB`、`Session Storage` 等）永久受保护。
- **声明能力**：
  - `storage:own`：在插件私有目录持久化体积 `mtime` 缓存、每日提醒日期状态、宿主语言同步状态与操作审计日志。
  - `settings:own`：读取上述插件偏好设置。
- **删除护栏**：主仓 Root 与 `working` 活跃工作区在 Worker 层永久禁删；单删与批量回收均需显式二次确认；脏改动工作区默认先导出 `.patch` 备份再删除。

## 本地开发与验证

```sh
orca plugin types .
npx --yes --package=typescript@5.8.3 tsc --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin release-entry . --json
```

## 文档与治理

- [产品边界与五条红线（Product Scope）](./docs/PRODUCT_SCOPE.md) — 核心定位、五条不可逾越红线、核心域与永久非目标清单及四问准入门禁（英文）。
- [架构决策记录（ADRs）](./docs/adr/) — 边界与非目标（`0001`）、0 Token 与安全护栏（`0002`）以及基于上游 Orca Issue 的路线图（`0003`）（英文）。
- [贡献指南（Contributing）](./CONTRIBUTING.md) — 轻量设计理念、提 PR 前四问自检与本地验证清单（英文）。
- [AI 编程代理规范（AGENTS.md）](./AGENTS.md) — 面向通用 AI Coding Agent 的仓库红线与必跑验证门禁（英文）。

## License

[MIT](./LICENSE)
