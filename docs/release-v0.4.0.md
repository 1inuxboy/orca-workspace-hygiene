# Release Notes — Orca Workspace Hygiene `v0.4.0`

**Zero-Token · Zero-External-Network · Zero-Silent-Deletion · Zero Re-Consent on Upgrade**

`v0.4.0` evolves Workspace Hygiene into a complete foreground multi-worktree safety workbench addressing **8 verified upstream `stablyai/orca` issues** while keeping **zero new plugin capabilities** (`storage:own` and `settings:own` unchanged) and **zero Orca private SQLite or native sidebar mutations**.

## Upstream `stablyai/orca` Issue Mapping & Honest Scope Notes

| Upstream Issue | Feature in `v0.4.0` | Honest Scope & Boundaries |
| --- | --- | --- |
| [`stablyai/orca#12444`](https://github.com/stablyai/orca/issues/12444) | **Child-to-Parent Safe Reintegration Preview & Execution** (`src/reintegrate.ts`) | Resolves child-to-parent lineage via Orca `parentWorktreeId` (or repo-isolated main worktree fallback), runs non-mutating `git merge-tree --write-tree` conflict dry-run (with legacy fallback), enforces clean-tree & active-session guards on both child and parent, and executes explicit `ff-only`, `merge`, or `squash` with optional post-merge `orca worktree rm`. **Boundary**: Refuses dirty, locked, or conflicting trees with exact file paths rather than implementing an interactive conflict resolver or rebase GUI. |
| [`stablyai/orca#19673`](https://github.com/stablyai/orca/issues/19673) & [`stablyai/orca#28144`](https://github.com/stablyai/orca/issues/28144) | **Plugin-Managed Soft Workspace Archive Box** (`src/archive-store.ts`, **Archive** tab) | Stores archived workspace metadata exclusively in `storage:own` (serialized with pre-persist pending records and explicit capacity limit without silent eviction), exports a byte-for-byte replay-verified `.patch` backup (refusing deletion on partial staged+unstaged `XY` edits, unreplayable/oversized files, or verification mismatch), removes the local checkout via `orca worktree rm --environment local` **without ever passing `--delete-branch`**, and provides 1-click **Restore** that restores on the preserved branch via `orca worktree create --branch <branch>` (applying `.patch` bytes via stdin `git apply --check -` for host/WSL compatibility and retaining the archive record if restore or patch apply fails). **Boundary**: Lives in the plugin's own Archive tab and never mutates Orca's native sidebar tree or private SQLite databases; Orca CLI may append a numeric suffix if that branch is already checked out elsewhere. |
| [`stablyai/orca#72303`](https://github.com/stablyai/orca/issues/72303) | **Remote Environment Cleanup Evaluation & Safe Reclaim** (`src/remote-hygiene.ts`) | Evaluates paired `--environment <env>` hosts via public `orca` CLI (`worktree list`, `worktree ps`, and `workspace cleanup preview --environment <env> --json` with graceful occupancy-only fallback) and enables two-step confirmed remote reclaim via `orca worktree rm --environment <env>`. **Boundary**: Never uses custom SSH transport, never probes remote disks directly, and never fabricates local Git/FS metrics. |
| [`stablyai/orca#94166`](https://github.com/stablyai/orca/issues/94166) | **Pure-Local Squash-Merged Detection** (`src/squash-detect.ts`) | Uses offline, non-branch-mutating local Git plumbing (`git merge-base` -> `git commit-tree` -> `git cherry`) against local default and remote-tracking refs (creates only an unreferenced loose object, leaving refs, index, and working tree untouched), surfacing transparent `squash-merged (local patch match)` labels. **Boundary**: Zero GitHub/GitLab API or `gh` CLI calls; requires the squashed commit to exist in local refs (e.g. after `git fetch`). |
| [`stablyai/orca#80453`](https://github.com/stablyai/orca/issues/80453) | **WSL Git Compatibility** (`src/wsl-git.ts`) | Detects WSL worktrees via Orca `wslDistro` metadata or Windows UNC paths (`\\wsl.localhost\<distro>\...`, `\\wsl$\<distro>\...`), validates distro names strictly, and invokes `wsl.exe -d <distro> -- git -C <linuxPath> ...` (`shell: false`). **Boundary**: Applies to Git inspection/reintegration commands; does not install or manage WSL distributions. |
| [`stablyai/orca#22803`](https://github.com/stablyai/orca/issues/22803) | **Cross-Repo Workspace Tags & Pin/Protect** (`src/tags-store.ts`) | Persists per-worktree custom tags (cross-repo filter chips, search, inline add/remove) and explicit **Pin / Protect** toggles in `storage:own`. Pinned worktrees are excluded from smart batch reclaim preselection, blocked at the Worker guard, and show a 1-line Explain reason. **Boundary**: Plugin-scoped metadata in `storage:own`; does not modify Orca native sidebar groups. |
| [`stablyai/orca#86003`](https://github.com/stablyai/orca/issues/86003) | **Configurable Low-Disk Guard** (`src/disk-guard.ts`) | Reuses `lowDiskWarningGB` (`0` disables) with structured `ok / warning / critical` evaluation powering the top warning banner, Storage tab, and non-blocking pre-restore / pre-reintegrate disk space warnings. **Boundary**: Advisory foreground guardrails using `fs.statfs` only; zero background hooks or new OS permissions. |

## Upgrade & Security Guarantees

- **Zero Re-Consent**: `orca-plugin.json` capabilities remain strictly `["storage:own", "settings:own"]`. Existing multi-machine installs upgrade cleanly without new permission prompts.
- **Process Safety**: Every `orca`, `git`, and `wsl.exe` invocation uses argument arrays with explicit `shell: false` and strict distro/ref validation.
- **Five Red Lines Preserved**: 0 LLM tokens, 0 external network calls, 0 silent deletions, 320-480px narrow-sidebar readability, and 0 writes to Orca private SQLite databases.

## Install or Upgrade

```sh
orca plugin install 1inuxboy/orca-workspace-hygiene
```
