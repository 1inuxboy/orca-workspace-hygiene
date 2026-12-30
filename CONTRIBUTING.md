# Contributing to Orca Workspace Hygiene

Thank you for your interest in contributing! This plugin is **lightweight by design**: pure TypeScript, zero LLM tokens, zero external network calls, and strict human-in-the-loop safety.

## Before Opening a Feature Request or PR

1. Read [docs/PRODUCT_SCOPE.md](./docs/PRODUCT_SCOPE.md) and the ADRs in [docs/adr/](./docs/adr/).
2. Verify your idea passes the **4-Question Scope Gate**:
   - **Zero-Token & Local-First?** Pure deterministic TS/CLI with zero network or LLM dependencies?
   - **Foreground Safety Gate?** Improves human visibility, explainability, or confirmed safety rather than background auto-deletion?
   - **Public Boundary Respected?** Uses only public Orca CLI/API and read-only local diagnostics without mutating Orca internal DBs/state?
   - **Sidebar & Lightness Fit?** Works cleanly at 320-480px width without adding heavy dependencies or bloating `src/` / `assets/`?
3. **Link upstream context**: If your request relates to a known Orca workflow friction, please link the relevant upstream `stablyai/orca` issue.

If you are using an AI coding agent to prepare a PR, please ensure it follows [AGENTS.md](./AGENTS.md).

## Local Development & Testing

Prerequisites: Orca CLI (`orca`) and Node.js 22+.

```sh
# 1. Generate local Orca plugin type definitions (if not already present)
orca plugin types .

# 2. Run all 5 required verification gates
npx --yes --package=typescript@5.8.3 tsc --noEmit
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin release-entry .
```

## Pull Request Checklist

- [ ] Change fits [docs/PRODUCT_SCOPE.md](./docs/PRODUCT_SCOPE.md) and respects all 5 Red Lines and Non-Goals.
- [ ] All 5 verification gates (`tsc --noEmit`, `validate`, `test`, `check`, `release-entry`) pass with exit code `0`.
- [ ] Storefront metadata (`orca-plugin.json`), `README.md`, `docs/**`, and issue templates remain 100% pure English; runtime UI changes update both `en` and `zh-CN` in `src/i18n.ts` and sync `README.md` / `README.zh-CN.md` when applicable.
- [ ] Zero private data: no local absolute paths, personal usernames, private host aliases, secrets, or internal org names.
- [ ] Visual assets under `assets/` remain `< 2.5 MB` total.
- [ ] Architectural or roadmap changes include a concise ADR based on [docs/adr/TEMPLATE.md](./docs/adr/TEMPLATE.md).
