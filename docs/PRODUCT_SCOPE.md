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
| Four-bucket worktree health check (`Reclaimable`, `Dirty Zombie`, `Ahead Branch`, `Active`) with 1-line explainable reasons | Unattended background auto-deletion, cron/scheduled deletion, or `orca.yaml` rule engines |
| Safe single and batch reclaim with smart preselection, live Worker re-verification, and two-step confirmation | Silent deletion without human confirmation or bypassing active/root safety locks |
| Dirty worktree inspection (file list, compact diff preview) and default-on `.patch` backup before deletion | Full Git GUI (staging, committing, rebasing, interactive conflict resolution, branch graphs) |
| Multi-session occupancy conflict radar and Windows file-handle lock backoff hints | Bulk Bot/Agent chat session management or Orca conversation database cleanup |
| Async read-only local storage audit (workspace sizes, whitelisted stateless caches, read-only SQLite size visibility) | Writing to, vacuuming, compacting, or deleting Orca private SQLite DBs (`agent-session-*.db`) or account/vault dirs |
| Honest remote host switching via `orca --environment` (no fabricated local Git/FS data) | Remote SSH disk probing, custom SSH transport, or cross-machine file transfer |
| 0-token once-daily UI reminder with auto-silencing status bar | Native Orca sidebar tree mutation, workspace archiving, or disabling Orca auto-worktree creation |
| Bilingual runtime UI (`en` / `zh-CN`) with pure-English storefront and docs | LLM dependencies, external SaaS integrations, or user-private workflow scripts |

## 4-Question Scope Gate

Every new feature, ADR, or pull request must pass all four questions:

1. **Zero-Token & Local-First?** Does it work with pure deterministic TypeScript/CLI and zero external network or LLM calls?
2. **Foreground Safety Gate?** Does it improve human visibility, explainability, or explicit-confirmation safety rather than adding background auto-deletion?
3. **Public Boundary Respected?** Does it rely strictly on public Orca APIs/CLI and read-only local diagnostics without mutating Orca private state?
4. **Sidebar & Lightness Fit?** Does it render cleanly at 320-480px width without bloating code structure, dependencies, or bundle/asset budgets?

If any answer is **No**, the proposal belongs in Orca Core or a separate tool — not in this plugin.

## Repository Structure & Lightness Budget

- **Flat `src/` modules**: Keep TypeScript modules flat and cohesive under `src/` (`domain.ts`, `hygiene-service.ts`, `worker.ts`, `panel.tsx`, `i18n.ts`, `reminder.ts`, `disk-cache.ts`, `cli.ts`, `protocol.ts`, plus focused tests). Avoid deep abstraction layers and unnecessary runtime dependencies.
- **Lightweight documentation**: Keep governance in plain Markdown (`docs/PRODUCT_SCOPE.md` and concise ADRs under `docs/adr/`). Do not introduce static doc-site generators or heavy build toolchains.
- **Asset budget**: Total visual assets referenced by `orca-plugin.json` under `assets/` must stay strictly **< 2.5 MB** (enforced in CI).
- **Decisions**: Architectural and roadmap decisions are recorded in [docs/adr/](./adr/).
