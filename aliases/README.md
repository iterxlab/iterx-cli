# IterxAI CLI

This package is an alias of **[`@iterx/cli` (`iterxlab/iterx-cli`)](https://github.com/iterxlab/iterx-cli)**, the official IterxAI hardware toolchain for AI agents (parts, check, build, flash, sim, preview, MCP).

It installs `@iterx/cli` and provides the same `iterx` command.

```bash
npm i -g github:iterxlab/iterx-cli#main   # canonical GitHub install (or #dev)
iterx --help
iterx mcp                                # stdio MCP server
```

Installing this alias works too, but do not install both globally — they both provide `iterx`.

Docs: https://github.com/iterxlab/iterx-cli#readme
