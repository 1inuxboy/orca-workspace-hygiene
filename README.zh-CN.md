[English](./README.md) | 简体中文

# Orca Workspace Hygiene

> **0 Token · 纯 TypeScript · 本地优先**的 Orca 侧栏插件，面向多工作区与多 Agent 并行开发场景，提供 Worktree 四态分桶体检、子工作区安全合入父分支预检、插件独立软归档箱、纯本地 Squash 合并与 WSL Git 兼容、工作区标签与置顶保护、远端清理评估、可配置低空间预警与智能批量回收。

![Workspace Hygiene Cover](./assets/cover.png)

## 核心亮点（`v0.4.0`）

1. **子工作区安全合入父分支预检与执行（`v0.4.0`，`#12444`）**
   - 自动依据 Orca `parentWorktreeId`（或同仓主仓回退）解析父子血缘，点击卡片 **合入父分支** 展开无副作用冲突预检（`git merge-tree --write-tree` + 兼容回退），同时校验父/子目录干净与活跃锁状态并列出冲突文件。
   - 支持显式选择 `ff-only` / `merge` / `squash` 前台合入，遇到脏目录、活跃占用或冲突直接安全拒绝（不做交互式冲突解决 GUI），合入成功后按二次勾选可选安全清理子工作区。

2. **插件独立软归档箱（`v0.4.0`，`#19673`、`#28144`）**
   - 在插件私有存储（`storage:own`）维护独立 **归档箱** 页签，绝不修改 Orca 原生侧栏或内部 SQLite 数据库。
   - 软归档记录仓库、分支、HEAD SHA、备注与脏改动 `.patch` 备份，调用 `orca worktree rm` 释放本地检出目录时**绝不传递 `--delete-branch`**；支持一键调用 `orca worktree create` 在保留分支上恢复，并在恢复后先经 `git apply --check` 安全校验再应用补丁。

3. **纯本地 Squash 合并识别、WSL Git 路由与标签/置顶保护（`v0.4.0`，`#94166`、`#80453`、`#22803`）**
   - **纯本地零联网 Squash 合并检测（`#94166`）**：通过 `git merge-base` -> `git commit-tree` -> `git cherry` 零外网识别已 squash 合并分支（不改动任何 ref/工作树），透明标注本地补丁匹配依据。
   - **WSL Git 兼容（`#80453`）**：识别 Orca `wslDistro` 元数据及 Windows WSL UNC 路径，经严格校验后以 `wsl.exe -d <distro> -- git -C <linuxPath> ...`（`shell: false`）执行只读与合入命令。
   - **跨仓标签与置顶保护（`#22803`）**：支持为任意工作区添加/筛选自定义标签并开启 **保护（Pin）**，被保护工作区自动移出批量回收预选并在 Worker 护栏强制拦截。

4. **单卡可解释分类依据与幽灵 Worktree 安全清理（`v0.3.0`）**
   - 每张工作区卡片内展示紧凑的单行确定性判定依据，清晰说明为何归入「可回收 / Dirty 僵尸 / 挂起分支 / 活跃占用 / 主仓 Root / 远端」。
   - 本机扫描通过只读 `git worktree list --porcelain`（有界并发）探测 `prunable` 失效幽灵元数据，存在时呈现紧凑展开提示条与二次确认 `git worktree prune`（无幽灵时占 0 像素，远端自动跳过）。

5. **智能预选安全批量一键回收与文件锁退避重试**
   - 严格限定本机「可回收」（Clean、无未推送或已本地 squash 合并、未置顶保护、非活跃、非主仓 Root）工作区。
   - 智能预选自动跳过今日新建（`0 天`）工作区与已置顶保护工作区防误删，支持「仅选闲置≥1天」「全选」「清空」与单条勾选。
   - 二次确认清单（可选 `--delete-branch`）、逐项流式进度反馈（`hygiene.batchDeleteProgress`）、Worker 侧删除前实时安全复核，并在遇到瞬态文件句柄占用（`EBUSY`/`EPERM`/`EACCES`）时自动短退避重试一次并给出可执行排查提示。

6. **0 Token 每日一次提醒与状态栏自动静默联动**
   - 纯本地规则评估，零 LLM Token 消耗、零后台高频轮询（按本机 `reminderHour` 与本地日期键每日最多轻量体检 1 次）。
   - 面板内紧凑提醒条一键跳转「可回收 / Dirty 僵尸 / 存储体检」，支持「今日不再提醒」。
   - 底部状态栏动态联动（`Hygiene` / `Hygiene · N 待清` / `Hygiene · N 冲突`，冲突红灯始终置顶）；单删或批量回收清完后自动静默当日提醒（`dismissReason: cleared`）并复位状态栏为中性态。

7. **占用冲突雷达与脏改动护栏**
   - 整合 `orca worktree list`、`orca worktree ps --since 30d` 与有界并发 `git status --porcelain --branch`，精准划分「可回收 / Dirty 僵尸（闲置 ≥ 3 天）/ 挂起分支 / 活跃占用」四态（主仓 Root 默认排除在回收统计之外）。
   - 高亮多会话并行占用冲突（`≥ 2` 活跃会话或带脏改动交叉占用），活跃工作区强制锁删。
   - 按需展开脏文件清单与精简 Diff 预览，默认支持「先导出 `.patch` 备份再删除」，防止未提交改动静默丢失。

8. **异步本地存储体检、只读 SQLite 观测与可配置低空间预警（`v0.4.0`，`#86003`）**
   - 后台基于 `mtime` 的本地缓存渐进算体积，首屏秒开不阻塞交互。
   - 汇总 `workspaces` 按仓体积与 `%APPDATA%/orca`（macOS / Linux 自动回退对应配置目录）Top 目录，严格区分白名单可清缓存与永久保护核心目录。
   - 仅通过只读 `fs.stat` 展示 Orca 数据目录顶层 SQLite 文件（`agent-session-domain.db`、`agent-session-journal.db`、`*.db*`）体积与陈旧提示（绝不打开、压缩或删除数据库），并结合跨平台 `statfs` 在顶栏预警条、存储页以及恢复/合入前提供 `lowDiskWarningGB` 低空间守护。

9. **跨机远端环境切换与清理评估（`v0.4.0`，`#72303`）**
   - 自动发现 `orca host list --json` 中已配对的远端 Orca Server，顶栏一键切换，并通过公开 `orca workspace cleanup preview --environment <env> --json` 评估远端待清理候选（旧宿主不支持时优雅降级）。
   - **远端诚实降级**：不触碰本机 Git 或磁盘（绝不伪造 `Clean` 或 `0 B`），远端快照不触发本机每日提醒也不覆盖本机状态栏，远端删除透传 `--environment` 并提供强提醒二次确认。

10. **原生双语自适应（跟随 Orca UI 语言）**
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
- [架构决策记录（ADRs）](./docs/adr/) — 边界与非目标（`0001`）、0 Token 与安全护栏（`0002`）、上游 Orca Issue 路线图（`0003`）与 `v0.4.0` 能力演进（`0004`）（英文）。
- [更新日志（CHANGELOG）](./CHANGELOG.md) 与 [v0.4.0 发布说明](./docs/release-v0.4.0.md) — 完整版本记录与 8 个上游 Issue 逐项映射（英文）。
- [贡献指南（Contributing）](./CONTRIBUTING.md) — 轻量设计理念、提 PR 前四问自检与本地验证清单（英文）。
- [AI 编程代理规范（AGENTS.md）](./AGENTS.md) — 面向通用 AI Coding Agent 的仓库红线与必跑验证门禁（英文）。

## License

[MIT](./LICENSE)
