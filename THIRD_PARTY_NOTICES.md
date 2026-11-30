# Third-party notices

`@iterx/cli` is licensed under the Apache License 2.0 (see `LICENSE` and `NOTICE`).
This file lists third-party software that is bundled in the package, installed
alongside it by npm, or downloaded by the CLI at runtime.

## 1. Bundled code

### zod 3.25.76

- Location: bundled (minified) into `src/generated/cli-core.generated.js` (the shared rules exported from the IterxAI desktop repository by `scripts/export-contracts.mjs`)
- Source: https://github.com/colinhacks/zod
- License: MIT

```
MIT License

Copyright (c) 2025 Colin McDonnell

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 2. npm dependencies

Installed separately by npm; not contained in this package. Each ships its
own license file.

| Package | Version | License | Copyright | Source |
| --- | --- | --- | --- | --- |
| `@iterx/builder` | 0.2.5 | Apache-2.0 | Copyright 2026 iterxlab | https://github.com/iterxlab/iter-builder |
| `avr8js` | 0.21.1 (optional, via `@iterx/builder`) | MIT | Copyright (c) 2019-2025 Uri Shaked | https://github.com/wokwi/avr8js |
| `rp2040js` | 1.3.3 (optional, via `@iterx/builder`) | MIT | Copyright (c) 2021 Uri Shaked | https://github.com/wokwi/rp2040js |

## 3. Components downloaded at runtime

These are not part of the npm package and keep their own licenses.

### 3.1 Toolchains, board platforms, libraries and simulators

Compilers, Arduino board platforms, upload/serial tools, firmware libraries and
simulator engines (esp-emu, Espressif QEMU, Renode, …) are installed by
`@iterx/builder` (`iterb`) on demand into `$ITERB_HOME` (default
`$ITERX_HOME/runtime/iterb`) and keep their own licenses; see the
`THIRD_PARTY_NOTICES.md` shipped with `@iterx/builder`. Since 0.9 the CLI no
longer downloads simulator components or 7-Zip itself.

### 3.2 IterxAI Runtime (`@iterx/runtime`)

When the IterxAI desktop application is not running, workspace-backed commands
(`check`, `verify`, `project write|patch|delete|mutate`, `board generate`,
`assembly *`, `sim preview-tests|facts`, online `deliver`, and `preview`)
download and execute `@iterx/runtime` from npm into `$ITERX_HOME/app/versions/`.

- Package: `@iterx/runtime`
- License: **UNLICENSED (proprietary / closed-source)** — not covered by this
  repository's Apache-2.0 license.
- Scope: headless build of the IterxAI desktop host (main-process workspace IPC
  services and local web UI; excludes Electron window chrome, AI chat, and auto
  updater).
- Local-only workflows (`build --local`, `sim run --local`, `flash --local`,
  `deliver check --offline`, `render`) do not download or invoke `@iterx/runtime`.

### 3.3 Cloud parts catalog trust anchor

Cloud parts catalog packages (`.iterxlib`) downloaded from `ITERX_API_BASE`
(default `https://api.iterx.ai`) are verified offline against the official
IterxAI Ed25519 public key embedded in `src/generated/cli-core.generated.js`.
Users who prefer not to rely on the official cloud catalog can supply a local
catalog directory via `ITERX_PARTS_DIR` or a local bundle via
`ITERX_CATALOG_V5_BUNDLE`.

### 3.4 Preview images

`iterx render` embeds component SVGs only when `ITERX_SIM_ASSETS_DIR` points to a
local `simulation-assets` directory supplied by the user. No such images are
shipped or downloaded by this package.
