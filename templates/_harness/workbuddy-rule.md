---
alwaysApply: true
---
# iterx rules (WorkBuddy / CodeBuddy)

Follow `AGENTS.md` in the project root. Summary:
parts search (any maturity; pick by function) → `iterx parts add <id> --ref <REF>` per part + `iterx netlist connect <REF.PIN> <REF.PIN> --name <NET>` (do not hand-write selection/netlist JSON) → `iterx sync` →
`iterx check` → `iterx build` → `iterx sim run --plan sim/smoke.plan.json` → `iterx flash`. Never invent pins: every pin must
come from `iterx parts get <id> --facts pins`. Always pass `--json` and act on `error.fix`.
Never run `iterx flash` without the user's explicit consent in this conversation; never buy anything.
iterx requires an IterxAI account (no desktop app): on `LOGIN_REQUIRED` ask the user to run `iterx login` (web register/sign in), then retry.
The `iterx` MCP server is configured in `.mcp.json` / `.workbuddy/mcp.json`.
