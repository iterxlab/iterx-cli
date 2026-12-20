# create-iterx

`npm create iterx <dir> -- [--board <boardId>] [--recipe blink|dht-oled] [--harness codex,claude,trae,workbuddy,deepseek]`

Thin, non-interactive delegate to `iterx create` from [`iterxlab/iterx-cli`](https://github.com/iterxlab/iterx-cli). `<dir>` defaults to `iterx-project`. Requires Node.js ≥ 22 and a signed-in IterxAI account (`iterx login`).

Equivalent without this package:

```bash
npx -y github:iterxlab/iterx-cli create my-robot --board uno
```
