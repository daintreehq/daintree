---
paths:
  - ".gitignore"
  - ".daintree/**"
  - ".husky/**"
  - "AGENTS.md"
  - "GEMINI.md"
  - "CLAUDE.md"
  - ".claude/rules/**"
---

# Repo housekeeping

- `AGENTS.md` and `GEMINI.md` point to `CLAUDE.md`. Update `CLAUDE.md`, not those.
- `CLAUDE.md` holds only what every session needs; anything tied to a file area goes in a path-scoped rule here.
- oxfmt reads the root `.gitignore` and `.prettierignore`, so editing either changes which files `format:check` covers. Its matching is case-sensitive, like git on Linux.
