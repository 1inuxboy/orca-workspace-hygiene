# Orca Workspace Hygiene

> **Zero-Token · Pure TypeScript · Local-First** Orca sidebar plugin for multi-worktree & multi-agent workflows: four-bucket worktree health check, safe batch reclaim, once-daily UI reminder with auto-silencing status bar, multi-session occupancy radar, async disk audit, and cross-machine remote host switching.
>
> **0 Token · 纯 TypeScript · 本地优先**的 Orca 侧栏插件，面向多工作区与多 Agent 并行开发场景，提供 Worktree 四态分桶体检、智能预选安全批量回收、每日一次无打扰提醒、占用冲突雷达、异步存储体检与跨机远端环境切换。

![Workspace Hygiene Cover](./assets/cover.png)

## Highlights / 核心亮点 (`v0.2.0`)

1. **Safe Batch Reclaim with Smart Preselection / 智能预选安全批量一键回收**
   - Strictly scoped to local **Reclaimable** (clean, merged/synced, non-working, non-root) worktrees.
   - Smart preselection automatically skips fresh `0-day` worktrees created today to avoid accidental cleanup; supports one-click `Select Idle ≥ 1d`, `Select All`, `Clear`, and individual toggles.
   - Two-step confirmation manifest (optional `--delete-branch`), real-time per-item streaming progress (`hygiene.batchDeleteProgress`), and live Worker-side safety re-verification before each deletion (any newly dirty, active, or root item is blocked and preserved).

2. **0-Token Once-Daily Reminder & Status Bar Linkage / 每日一次提醒与状态栏动态联动**
   - Pure local rule evaluation with zero LLM calls and zero background polling storm (single lightweight daily check gated by local `reminderHour` and persisted local date key).
   - Compact in-panel reminder bar with one-click jump to reclaim/dirty/storage views or `Dismiss Today`.
   - Dynamic bottom status bar (`Hygiene` / `Hygiene · N 可回收` / `Hygiene · N 冲突`, where active conflicts always take top priority); completing a single or batch reclaim automatically silences today's reminder (`dismissReason: cleared`) and resets the status bar to `neutral`.

3. **Multi-Session Occupancy Radar & Dirty Zombie Guardrails / 占用冲突雷达与脏改动护栏**
   - Combines `orca worktree list`, `orca worktree ps --since 30d`, and bounded-concurrency `git status --porcelain --branch` to bucket worktrees into **Reclaimable / Dirty Zombie (idle ≥ 3d) / Ahead Branch / Active** (main repo roots are excluded from reclaim stats by default).
   - Highlights multi-session occupancy conflicts (`≥ 2` active sessions or dirty cross-occupancy) and locks deletion while working.
   - On-demand dirty file list and compact diff preview, with default-on **Backup `.patch` before Delete** so uncommitted work is never silently lost.

4. **Async Disk Storage Audit / 异步 C 盘存储体检**
   - Background `mtime`-cached sizing keeps first paint instant without blocking the sidebar UI.
   - Summarizes `workspaces` usage by repository and `%APPDATA%/orca` (or macOS/Linux config dir) top directories, separating whitelisted cleanable caches from permanently protected core directories.

5. **Cross-Machine Remote Host Switching (`--environment`) / 跨机远端环境切换**
   - Auto-discovers paired remote Orca hosts via `orca host list --json` and switches seamlessly from the panel header.
   - **Honest degradation**: skips local Git/FS probes in remote mode (never fabricates `Clean` or `0 B`), never triggers local daily reminders or overwrites the local status bar, and requires strong confirmation before passing `--environment` to `orca worktree rm`.

## Installation / 安装

```sh
orca plugin install 1inuxboy/orca-workspace-hygiene
```

Confirm the permission fingerprint when prompted (`--approve <fingerprint>`), then click **Hygiene** in the Orca status bar or run the `Open Workspace Hygiene` command.

## Plugin Settings / 插件设置

| Setting Key | Default | Description / 说明 |
| --- | --- | --- |
| `dailyReminderEnabled` | `true` | Enable once-daily cleanup reminder / 开启每日清理提醒（每日最多 1 次） |
| `reminderHour` | `9` | Earliest local hour (`0–18`) to trigger automatic daily check / 每日最早触发提醒的本机整点 |
| `minReclaimableCount` | `1` | Minimum reclaimable + dirty zombie count to surface reminder / 触发提醒的最少可处理项数 |
| `minReclaimableMB` | `0` | Minimum safely reclaimable size in MB (`0` = unlimited) / 最低预计可释放体积（MB，0 为不限） |

## Privacy & Local Access Disclosure / 隐私与本地权限说明

- **Execution Model (`trusted-worker`)**: Runs locally in Orca's Node.js plugin worker using your OS user account.
- **CLI Invocation Only (`shell: false`)**: Invokes only local `orca` and `git` binaries via argument arrays with `shell: false` (no shell interpolation, no arbitrary script execution).
- **Zero External Network & Zero Telemetry**: Makes **no** outbound HTTP/HTTPS requests, sends **no** telemetry, analytics, repository names, paths, or git diffs anywhere, and consumes **0 LLM tokens**.
- **Zero Mutation of Orca Internal Data**: Never modifies Orca databases, session stores, or account files. AppData cleanup is strictly restricted to a hardcoded stateless cache whitelist (`logs`, `acp-temp`, `Cache`, `Code Cache`, `GPUCache`); core directories (`agy-sessions`, `ai-vault`, `bot-memory-history`, `antigravity-accounts`, `codex-accounts`, `Local Storage`, `IndexedDB`, `Session Storage`, etc.) are permanently protected.
- **Declared Capabilities**:
  - `storage:own`: Persists local `mtime` disk-size cache, daily reminder date state, and local operation audit logs in the plugin's own storage folder.
  - `settings:own`: Reads the four reminder preference settings listed above.
- **Deletion Guardrails**: Main repository roots and `working` worktrees are always blocked at the Worker layer; every single/batch deletion requires explicit two-step confirmation; dirty worktrees default to exporting a `.patch` backup before deletion.

## Local Development & Verification / 本地开发与验证

```sh
orca plugin types .
npx --yes --package=typescript@5.8.3 tsc --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin release-entry . --json
```

## License

[MIT](./LICENSE)
