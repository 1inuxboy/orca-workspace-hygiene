English | [Simplified Chinese](./README.zh-CN.md)

# Orca Workspace Hygiene

> **Zero-Token · Pure TypeScript · Local-First** Orca sidebar plugin for multi-worktree and multi-agent workflows: four-bucket worktree health check, safe batch reclaim with smart preselection, once-daily UI reminder with auto-silencing status bar, multi-session occupancy radar, async disk audit, and cross-machine remote host switching.

![Workspace Hygiene Cover](./assets/cover.png)

## Highlights (`v0.3.0`)

1. **Explainable Worktree Buckets & Ghost Worktree Prune (`v0.3.0`)**
   - Every worktree card displays a concise 1-line deterministic explanation for why it is classified as **Reclaimable**, **Dirty Zombie**, **Ahead Branch**, **Active**, **Main Root**, or **Remote**.
   - Local scans parse `git worktree list --porcelain` (read-only, bounded concurrency) to surface `prunable` ghost entries and offer a compact expandable notice bar with explicit two-step confirmation for safe `git worktree prune` (zero pixels when empty; skipped in remote mode).

2. **Safe Batch Reclaim with Smart Preselection & Windows Lock Backoff**
   - Strictly scoped to local **Reclaimable** (clean, synced, non-working, non-root) worktrees.
   - Smart preselection automatically skips fresh `0-day` worktrees created today to avoid accidental cleanup, while offering one-click `Idle >= 1d Only`, `Select All`, `Clear`, and per-item toggles.
   - Two-step confirmation manifest (optional `--delete-branch`), real-time streaming progress (`hygiene.batchDeleteProgress`), live Worker-side safety re-verification before every deletion, and automatic short backoff retry on transient Windows file-handle locks (`EBUSY`/`EPERM`/`EACCES`) with actionable lock-holder hints.

3. **0-Token Once-Daily Reminder & Auto-Silencing Status Bar**
   - Pure local rule evaluation with zero LLM calls and zero polling storms (a single lightweight daily check gated by local `reminderHour` and persisted local date key).
   - Compact in-panel reminder bar with one-click jump to reclaimable, dirty zombie, or storage views, plus `Dismiss Today`.
   - Dynamic status bar (`Hygiene` / `Hygiene · N cleanable` / `Hygiene · N conflicts`, where occupancy conflicts always take top priority). Completing single or batch cleanup automatically silences today's reminder (`dismissReason: cleared`) and resets the status bar to `neutral`.

4. **Multi-Session Occupancy Radar & Dirty Zombie Guardrails**
   - Combines `orca worktree list`, `orca worktree ps --since 30d`, and bounded-concurrency `git status --porcelain --branch` to bucket worktrees into **Reclaimable**, **Dirty Zombie** (idle >= 3d), **Ahead Branch**, and **Active** (main repo roots are excluded from reclaim stats by default).
   - Highlights multi-session occupancy conflicts (`>= 2` active sessions or dirty cross-occupancy) and locks deletion while working.
   - On-demand dirty file list and compact diff preview, paired with default-on **Backup `.patch` before Delete** so uncommitted work is never silently lost.

5. **Async Disk Storage Audit, Read-Only SQLite Visibility & Low-Disk Warning (`v0.3.0`)**
   - Background `mtime`-cached sizing keeps first paint instant without blocking the sidebar UI.
   - Summarizes `workspaces` disk usage by repository and `%APPDATA%/orca` (or macOS/Linux config directory) top directories, separating whitelisted cleanable caches from permanently protected core directories.
   - Inspects top-level Orca SQLite files (`agent-session-domain.db`, `agent-session-journal.db`, `*.db*`) via `fs.stat` **strictly read-only** (never opens, vacuums, or deletes DB files) with mild size/staleness badges, plus cross-platform `statfs` free-disk visibility and an optional `lowDiskWarningGB` warning strip.

6. **Cross-Machine Remote Host Switching (`--environment`)**
   - Auto-discovers paired remote Orca hosts via `orca host list --json` and switches seamlessly from the panel header.
   - **Honest degradation**: skips local Git/FS probes in remote mode (never fabricates `Clean` or `0 B`), never triggers local daily reminders or overwrites the local status bar, and requires strong confirmation before passing `--environment` to `orca worktree rm`.

7. **Automatic Bilingual UI (`en` / `zh-CN`)**
   - Follows Orca's native UI language (`env.locale`) automatically by default, with an explicit `Display Language` override in plugin settings (`Follow Orca UI Language`, `English`, or Simplified Chinese).

## Installation

```sh
orca plugin install 1inuxboy/orca-workspace-hygiene
```

Confirm the permission fingerprint when prompted (`--approve <fingerprint>`), then click **Hygiene** in the Orca status bar or run the `Open Workspace Hygiene` command.

## Plugin Settings

| Setting Key | Default | Description |
| --- | --- | --- |
| `language` | `"auto"` | Follow Orca UI language automatically or force English / Simplified Chinese |
| `dailyReminderEnabled` | `true` | Enable once-daily cleanup reminder (at most once per local day) |
| `reminderHour` | `9` | Earliest local hour (`0-18`) to trigger the automatic daily check |
| `minReclaimableCount` | `1` | Minimum reclaimable + dirty zombie count to surface the reminder |
| `minReclaimableMB` | `0` | Minimum safely reclaimable size in MB (`0` = unlimited) |
| `lowDiskWarningGB` | `15` | Low free disk space warning threshold in GB on the Orca data volume (`0` = disabled) |

## Privacy & Local Access Disclosure

- **Execution Model (`trusted-worker`)**: Runs locally in Orca's Node.js plugin worker using your OS user account.
- **CLI Invocation Only (`shell: false`)**: Invokes only local `orca` and `git` binaries via argument arrays with `shell: false` (no shell interpolation, no arbitrary script execution).
- **Zero External Network & Zero Telemetry**: Makes **no** outbound HTTP/HTTPS requests, transmits **no** telemetry, analytics, repository names, paths, or git diffs anywhere, and consumes **0 LLM tokens**.
- **Zero Mutation of Orca Internal Data**: Never modifies Orca databases, session stores, or account files. AppData cleanup is strictly limited to a hardcoded stateless cache whitelist (`logs`, `acp-temp`, `Cache`, `Code Cache`, `GPUCache`); core directories (`agy-sessions`, `ai-vault`, `bot-memory-history`, `antigravity-accounts`, `codex-accounts`, `Local Storage`, `IndexedDB`, `Session Storage`, etc.) are permanently protected.
- **Declared Capabilities**:
  - `storage:own`: Persists local `mtime` disk-size cache, daily reminder date state, host locale sync, and local operation audit logs in the plugin's own storage folder.
  - `settings:own`: Reads the plugin preference settings listed above.
- **Deletion Guardrails**: Main repository roots and `working` worktrees are always blocked at the Worker layer; every single or batch deletion requires explicit two-step confirmation; dirty worktrees default to exporting a `.patch` backup before deletion.

## Local Development & Verification

```sh
orca plugin types .
npx --yes --package=typescript@5.8.3 tsc --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin release-entry . --json
```

## Documentation & Governance

- [Product Scope & Red Lines](./docs/PRODUCT_SCOPE.md) — North Star, 5 Non-Negotiable Red Lines, Do vs. Don't table, and 4-Question Scope Gate.
- [Architecture Decision Records](./docs/adr/) — Scope & non-goals (`0001`), zero-token safety guardrails (`0002`), and upstream Orca issue-driven roadmap (`0003`).
- [Contributing Guide](./CONTRIBUTING.md) — Scope Gate self-check, local verification steps, and PR checklist.
- [AI Coding Agent Guidelines](./AGENTS.md) — Repository guardrails and mandatory verification gates for AI coding agents.

## License

[MIT](./LICENSE)
