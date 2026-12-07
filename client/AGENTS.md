# Client Instructions (`client/`)

Inherits root [AGENTS.md](../AGENTS.md). Scope is `client/` only unless assigned otherwise.

- **Data boundary**: keep transport/adapters in `src/data/` and runtime-validate HTTP JSON before UI use. Do not silently fall back to mocks after a local API failure; keep `mock` as default mode and use only the same-origin `/api` proxy in `local` mode.
- **Visual scope**: internal planning (`/local/programacion-academica`) follows [docs/design-direction.md](../docs/design-direction.md); student SUM screens preserve replicated fidelity (`DESIGN.md`, `--sum-*`). Token isolation is enforced by [scripts/repo-guardrails.test.mjs](../scripts/repo-guardrails.test.mjs).
- **Skills**: product work uses installed React/testing skills; SUM reverse engineering uses [sum-react-implement](.agents/skills/sum-react-implement/SKILL.md) and [sum-react-verify](.agents/skills/sum-react-verify/SKILL.md).
- **Checks**: see `client/package.json`. Run `build` and `lint` on code changes; run `verify` (Playwright) only when authorized and with exclusive browser ownership.
