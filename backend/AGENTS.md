# Backend Instructions (`backend/`)

Inherits root [AGENTS.md](../AGENTS.md). Scope is `backend/` only unless assigned otherwise.

- **API & fixtures**: follow NestJS module/controller/service/repository separation and runtime-validate all HTTP boundaries against `shared/` contracts, returning exact status codes and error envelopes. Keep fixtures synthetic, read-only, and returned as defensive copies. Do not add auth, ORM, external persistence, or unrequested academic rules without an explicit requirement.
- **Skills**: product work uses installed NestJS/Node/TypeScript/Oxlint/Vitest skills in `backend/.agents/skills/`; SUM reverse engineering uses [sum-nestjs-implement](.agents/skills/sum-nestjs-implement/SKILL.md) and [sum-nestjs-verify](.agents/skills/sum-nestjs-verify/SKILL.md).
- **Checks**: see `backend/package.json` (`build`, `lint` via Oxlint, `test`). Static checks do not establish functional or fullstack integration.
