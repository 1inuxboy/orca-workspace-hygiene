# Product Scope & Red Lines

## North Star

**Orca Workspace Hygiene** is a transparent, explainable, human-in-the-loop **foreground workbench and safety gate** for Orca worktree hygiene and local storage observability.

It deliberately **complements — and never duplicates — Orca's native background Auto-Cleanup**. While Orca core owns unattended lifecycle rules and internal state, Workspace Hygiene gives developers a fast, inspectable sidebar view to understand *why* a worktree is reclaimable, dirty, ahead, or locked, preview risk before acting, and reclaim space safely with explicit human confirmation.

## Five Non-Negotiable Red Lines

1. **Zero Token**: 100% deterministic TypeScript and local CLI inspection (`orca`, `git`). Never invoke LLMs, prompt chains, or AI scoring APIs.
2. **Zero External Network**: Offline-first with zero outbound HTTP/HTTPS requests, zero telemetry, and zero external analytics or update pings.
3. **Zero Silent Deletion**: Every destructive action requires explicit preview and two-step human confirmation. Never delete worktrees, branches, or files unattended in the background.
4. **320-480px Narrow-Sidebar Micro-Craft**: Every view must remain one-screen scannable, compact, and free of horizontal overflow or text clipping inside Orca's narrow sidebar.
5. **Public Orca CLI/API & Read-Only Local Diagnostics Only**: Interact with Orca exclusively through public plugin APIs and public `orca` CLI commands (`shell: false`). Never mutate Orca's private SQLite databases, session stores, or internal state files.

## Core Domain vs. Permanent Non-Goals

| In Scope (Core Domain) | Out of Scope (Permanent Non-Goals) |
| --- | --- |
| Four-bucket worktree health check (`Reclaimable`, `Dirty Zombie`, `Ahead Branch`, `Active`) with 1-line explainable reasons, WSL Git routing (`wsl.exe`), and pure-local squash-merged detection | Unattended background auto-deletion, cron/scheduled deletion, or `orca.yaml` rule engines |
| Safe single and batch reclaim with smart preselection, live Worker re-verification, Pin/Protect exclusion, and two-step confirmation | Silent deletion without human confirmation or bypassing active/root/pin safety locks |
| Safe child-to-parent reintegration preview (`git merge-tree` dry-run) and guarded `ff-only`/`merge`/`squash` execution (refusing dirty/locked/conflicting trees) | Full Git GUI (staging, committing, rebasing, interactive conflict resolution, branch graphs) |
| Plugin-managed Soft Archive Box in `storage:own` (checkout removal via `orca worktree rm` with guaranteed Git branch & optional `.patch` preservation, plus 1-click restore) | Native Orca sidebar tree mutation, native Orca workspace archive state, or disabling Orca auto-worktree creation |
| Dirty worktree inspection (file list, compact diff preview) and default-on `.patch` backup before deletion | Bulk Bot/Agent chat session management or Orca conversation database cleanup |
| Multi-session occupancy conflict radar, cross-repo workspace tags, and Windows file-handle lock backoff hints | Writing to, vacuuming, compacting, or deleting Orca private SQLite DBs (`agent-session-*.db`) or account/vault dirs |
| Async read-only local storage audit (workspace sizes, whitelisted stateless caches, read-only SQLite size visibility, configurable low-disk guard) | Remote SSH disk probing, custom SSH transport, or cross-machine file transfer |
| Honest remote host switching, remote cleanup preview evaluation, and confirmed remote reclaim via public `orca --environment` CLI (no fabricated local Git/FS data) | Outbound GitHub/GitLab API (`gh`) calls, LLM dependencies, external SaaS integrations, or user-private workflow scripts |
| 0-token once-daily UI reminder with auto-silencing status bar and bilingual runtime UI (`en` / `zh-CN`) | Heavy doc-site generators, extra plugin capabilities requiring re-consent, or non-English storefront docs |

## 4-Question Scope Gate

Every new feature, ADR, or pull request must pass all four questions:

1. **Zero-Token & Local-First?** Does it work with pure deterministic TypeScript/CLI and zero external network or LLM calls?
2. **Foreground Safety Gate?** Does it improve human visibility, explainability, or explicit-confirmation safety rather than adding background auto-deletion?
3. **Public Boundary Respected?** Does it rely strictly on public Orca APIs/CLI and read-only local diagnostics without mutating Orca private state?
4. **Sidebar & Lightness Fit?** Does it render cleanly at 320-480px width without bloating code structure, dependencies, or bundle/asset budgets?

If any answer is **No**, the proposal belongs in Orca Core or a separate tool — not in this plugin.

## Repository Structure & Lightness Budget

- **Flat `src/` modules**: Keep TypeScript modules flat and cohesive under `src/` (`domain.ts`, `hygiene-service.ts`, `worker.ts`, `panel.tsx`, `i18n.ts`, `reminder.ts`, `disk-cache.ts`, `disk-guard.ts`, `cli.ts`, `protocol.ts`, `explain.ts`, `reintegrate.ts`, `archive-store.ts`, `tags-store.ts`, `wsl-git.ts`, `squash-detect.ts`, `remote-hygiene.ts`, plus focused tests). Avoid deep abstraction layers and unnecessary runtime dependencies.
- **Lightweight documentation**: Keep governance in plain Markdown (`docs/PRODUCT_SCOPE.md` and concise ADRs under `docs/adr/`). Do not introduce static doc-site generators or heavy build toolchains.
- **Asset budget**: Total visual assets referenced by `orca-plugin.json` under `assets/` must stay strictly **< 2.5 MB** (enforced in CI).
- **Decisions**: Architectural and roadmap decisions are recorded in [docs/adr/](./adr/).
