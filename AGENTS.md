# Repository Guidelines

## Private operator data (hard boundary)

- `datos-reales/` is denied to all agents and subagents: never read, list, search, copy, attach, log, edit, or inspect it indirectly via backend/frontend responses, browser, REA, MCP, caches, or logs. Never start a server with private `MATRICULA_SNAPSHOT_DIR` or run generators over private inputs.
- Scripts may be authored for the operator to run outside the agent sandbox; request synthetic reproductions or sanitized paths when debugging operator data.
- Config and runtime exclusions (`.gitignore`, `codegraph.json`, source scan) are enforced by [scripts/repo-guardrails.test.mjs](scripts/repo-guardrails.test.mjs); that test cannot block an unrestricted read tool call, so this rule remains mandatory.

## Reference sources and production SUM gate

Classify the source before using REA, Playwright, browser, or network inspection:

1. **Local synthetic**: confirm synthetic provenance before inspecting (`localhost` alone is not proof).
2. **Operator-provided artifacts**: require the operator to sanitize personal/auth data beforehand; never open private data to sanitize it yourself.
3. **Production SUM**: inspect only when the requester explicitly states that the target/account is authorized and delimits screens and actions (no separate institutional document required). Stay strictly read-only—never mutate SUM state, bypass controls, enumerate accounts, inspect private internals, or retain credentials/cookies/PII.
4. **No collateral blocking**: a production-inspection block stops only that inspection; continue local synthetic work and mark unobserved behavior `unverified`. Only one worker owns a shared browser session at a time (never run REA and Playwright concurrently on the same session).

## Evidence honesty and domain scope

- Classify claims independently of confidence: `normative` (regulation, not proof of SUM enforcement), `observed` (sanitized capture/trace with route, viewport, state, date), `testimony` (uncorroborated report), `inferred` (hypothesis), plus `unverified` and `local-only`. Never promote assumptions or passing local tests to verified SUM behavior.
- **SUM student UI fidelity (explicit user preference)**: preserve replicated SUM screens, structure, styles (`DESIGN.md`, `--sum-*`), texts, and navigation; adapt data/contracts to them and ask before inventing unobserved SUM UI.
- **Internal academic planning product (explicit user exception)**: `/local/programacion-academica` (excluding `/` and `/local/modulos`) does not replicate SUM and follows [docs/design-direction.md](docs/design-direction.md) and [GLOSSARY.md](GLOSSARY.md). Spanish is the priority language for UNMSM operators.
- **Reuse first**: extend existing `shared/` contracts, runtime boundary validators, UI components, and backend modules before introducing replacements. Keep academic rules configurable per faculty/period with explicit gaps rather than silent fallbacks.

## Folder ownership, skills, and delegation

- Folder rules: [client/AGENTS.md](client/AGENTS.md) (`client/`), [backend/AGENTS.md](backend/AGENTS.md) (`backend/`). Assistant architecture: [planning-engine/docs/assistant-architecture.md](planning-engine/docs/assistant-architecture.md).
- **`sum-*` skills are reserved for SUM reverse engineering only** (explicit user decision, 2026-11-08). Ordinary development on the internal planning product uses other installed frontend/backend/testing skills.
- **Delegation (user preference, 2026-11-08)**: prefer Codex subagents when quota is available; verify live availability via `orchestrator_capabilities` before delegating. Workers do not delegate further. Repeat the `datos-reales/` boundary and UI fidelity/design-direction rule in every worker brief.
- Issues live in GitHub Issues for `jeanpzh/SUM-reverse` (`gh` CLI).

## Verification and reporting

- Read each workspace's `package.json` for scripts; Python tests run via `planning-engine/.venv/bin/pytest`, repo invariants via `node --test scripts/repo-guardrails.test.mjs`.
- Cover affected success, empty, error, and boundary cases in tests, and verify the full affected suite passes without breaking existing strategy/contract priorities.
- Never report an unexecuted check as passed. Report build/lint, unit tests, real local React → NestJS integration, and reference fidelity separately. During Spec Kit `specify`/`clarify`, edit documentation only.
