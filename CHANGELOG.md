# Changelog

All notable changes to **Orca Workspace Hygiene** are documented in this file.

## [0.4.0] - 2026-12-31

Zero new plugin capabilities (`storage:own` and `settings:own` unchanged — zero re-consent on upgrade). Pure deterministic TypeScript, zero tokens, zero external network calls, and `shell: false` on every spawned process.

### Added
- **Child-to-Parent Safe Reintegration (`stablyai/orca#12444`)**:
  - Added `src/reintegrate.ts` and inline sidebar **Merge** preview drawer resolving child-to-parent lineage via Orca `parentWorktreeId` (with safe repo-isolated main worktree fallback).
  - Runs non-branch-mutating pre-flight checks on both child and parent (clean working trees, active session locks, exact verified commit SHAs, ahead/behind counts, and conflict dry-run via `git merge-tree --write-tree` with legacy fallback — leaving refs, index, and working tree untouched) listing exact conflicting files if any.
  - Supports explicit foreground `ff-only`, `merge` (`--no-ff`), and `squash` modes executing against verified 40-char commit SHAs, refusing dirty, locked, detached, in-progress, or conflicting trees safely without attempting interactive conflict resolution. Optional post-merge child worktree cleanup via `orca worktree rm` requires explicit checkbox opt-in and fresh live occupancy confirmation.
- **Plugin-Managed Soft Workspace Archive Box (`stablyai/orca#19673`, `#28144`)**:
  - Added `src/archive-store.ts` and dedicated **Archive** tab persisted exclusively in `storage:own` (zero Orca native sidebar mutation and zero SQLite writes).
  - Soft-archiving captures repo, branch, HEAD SHA, parent, note, and a replay-verified `.patch` backup for supported tracked and untracked text edits (verified byte-for-byte in an isolated temp repo; refuses deletion on dual staged+unstaged `XY` edits, unmerged conflicts, binary/oversized/non-regular untracked files, unreadable host disk paths, or verification mismatch), pre-persists the archive record, re-verifies live occupancy/HEAD/fingerprint in-lock, and removes the local checkout via `orca worktree rm --environment local` **without ever passing `--delete-branch`**.
  - 1-click **Restore** restores on the preserved branch via `orca worktree create --branch <branch>` (Orca CLI may append a numeric suffix if that branch is already checked out elsewhere), feeds saved `.patch` bytes via stdin (`git apply --check -` -> `git apply -`) for host and WSL compatibility, and retains the archive entry if restore or patch re-application fails.
- **Remote Environment Cleanup Evaluation & Safe Reclaim (`stablyai/orca#72303`)**:
  - Added `src/remote-hygiene.ts` evaluating paired `--environment <env>` hosts strictly through public `orca` CLI commands (`worktree list`, `worktree ps`, and `workspace cleanup preview --environment <env> --json` with graceful occupancy-only fallback on older/unsupported hosts).
  - Surfaces transparent remote cleanup candidate badges/explanations and preserves two-step confirmed remote reclaim via `orca worktree rm --environment <env>`.
- **Pure-Local Squash-Merged Detection (`stablyai/orca#94166`)**:
  - Added `src/squash-detect.ts` using offline, non-branch-mutating local Git plumbing (`git merge-base` -> `git rev-parse <branch>^{tree}` -> `git commit-tree` -> `git cherry`) against local default and remote-tracking refs (creates only an unreferenced loose object, leaving refs, index, and working tree untouched).
  - Reclassifies clean local squash-merged branches as `Reclaimable` with transparent `squash-merged (local patch match)` badge and explanation.
- **WSL Git Compatibility (`stablyai/orca#80453`)**:
  - Added `src/wsl-git.ts` detecting WSL worktrees via Orca `wslDistro` metadata or Windows UNC paths (`\\wsl.localhost\<distro>\...`, `\\wsl$\<distro>\...`), validating distro names strictly, and routing Git reads through `wsl.exe -d <distro> -- git -C <linuxPath> ...` (`shell: false`).
- **Cross-Repo Workspace Tags & Pin/Protect (`stablyai/orca#22803`)**:
  - Added `src/tags-store.ts` persisted in `storage:own` for custom per-worktree tags (filter chips, search matching, inline add/remove) and explicit **Pin / Protect** toggles.
  - Pinned worktrees are automatically excluded from smart batch reclaim preselection, blocked at the Worker guard for batch reclaim, single delete, and soft archive until unpinned, and display a clear 1-line Explain reason.
- **Configurable Low-Disk Guard (`stablyai/orca#86003`)**:
  - Added `src/disk-guard.ts` with structured severity evaluation (`disabled | unknown | ok | warning | critical`) reusing existing `lowDiskWarningGB` (`0` disables) across the top warning banner, Storage tab, and non-blocking pre-restore / pre-reintegrate warnings with zero new hook permissions.
- **Governance & Release Docs**:
  - Added [ADR-0004](./docs/adr/0004-v0.4-reintegration-archive-remote-tags.md), updated [docs/PRODUCT_SCOPE.md](./docs/PRODUCT_SCOPE.md), and published [docs/release-v0.4.0.md](./docs/release-v0.4.0.md).

## [0.3.0] - 2026-12-30

### Added
- Deterministic 1-line explainable classification (`src/explain.ts`) for every worktree card (`stablyai/orca#86751`, `#92886`).
- Read-only `git worktree list --porcelain` ghost worktree detection and two-step confirmed `git worktree prune` (`stablyai/orca#27019`).
- Windows file-handle lock backoff retry (`EBUSY`/`EPERM`/`EACCES`) and actionable lock-holder hints (`stablyai/orca#92328`).
- Read-only `fs.stat` visibility for Orca SQLite database files and `statfs` free-disk threshold warning (`stablyai/orca#54579`, `#86003`).
- Bilingual `en` / `zh-CN` runtime UI following Orca `env.locale`, plus repository governance (`docs/PRODUCT_SCOPE.md`, ADRs `0001`–`0003`, `AGENTS.md`, `CONTRIBUTING.md`).
