# AI Coding Agent Guidelines

This document defines mandatory repository rules for any AI coding agent (Claude Code, Codex, Cursor, Antigravity, etc.) contributing to `1inuxboy/orca-workspace-hygiene`.

## 1. Mandatory Pre-Work Check

Before designing or modifying code, read:
- [docs/PRODUCT_SCOPE.md](./docs/PRODUCT_SCOPE.md) — North Star, 5 Red Lines, Non-Goals, and the 4-Question Scope Gate.
- [docs/adr/](./docs/adr/) — Active architectural and roadmap decisions (`0001`–`0003`).

If a proposed change violates any Red Line or fails the 4-Question Scope Gate, stop and explain the boundary conflict before writing code.

## 2. Hard Guardrails

- **Five Red Lines**:
  1. **Zero Token**: Pure deterministic TypeScript and local CLI (`orca`, `git` with `shell: false`). Never add LLM calls.
  2. **Zero External Network**: No outbound HTTP/HTTPS requests, telemetry, or remote update checks.
  3. **Zero Silent Deletion**: All destructive actions require explicit preview, live Worker-side safety re-verification, and two-step human confirmation.
  4. **320-480px Narrow-Sidebar Fit**: Keep UI views compact, scannable, and free of overflow or clipping at narrow sidebar widths.
  5. **Public Orca API/CLI & Read-Only Local Diagnostics Only**: Never mutate Orca private SQLite DBs (`agent-session-*.db`), session stores, vault/account files, or internal state.
- **Respect Permanent Non-Goals**: Never implement unattended background auto-deletion, `orca.yaml` rule engines, SQLite write/vacuum operations, bulk chat session cleanup, native sidebar tree mutation, full Git GUI workflows, or remote SSH disk probing.
- **Flat Lightweight `src/` Convention**: Keep TypeScript modules flat under `src/` with minimal dependencies. Do not introduce heavy frameworks or doc-site generators. Keep `assets/` strictly `< 2.5 MB`.
- **Language & Cross-Platform Copy**:
  - Storefront metadata (`orca-plugin.json`), `README.md`, `CONTRIBUTING.md`, `AGENTS.md`, `docs/**`, and `.github/ISSUE_TEMPLATE/**` must be **100% pure English** (zero CJK characters).
  - Runtime UI (`src/i18n.ts`) supports bilingual `en` / `zh-CN` following Orca `env.locale`, with cross-platform wording (never hardcode OS-specific drive letters or user paths).
- **Zero Private Data**: Never commit personal usernames, local absolute paths, private host aliases, internal bot names, secrets, or unrelated/company repository names.

## 3. Mandatory Verification Gates

Run all five plugin verification gates before finishing any change (all must exit `0`):

```sh
npx tsc --noEmit
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin release-entry .
```

*(If TypeScript is not installed globally in the environment, run `npx --yes --package=typescript@5.8.3 tsc --noEmit`.)*

## 4. Documentation Sync

When user-visible behavior, settings, capabilities, or governance links change, keep [README.md](./README.md) (pure English) and [README.zh-CN.md](./README.zh-CN.md) (Simplified Chinese) in sync, and record major architectural shifts as a new ADR using [docs/adr/TEMPLATE.md](./docs/adr/TEMPLATE.md).
