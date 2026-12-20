# Security Policy / 安全策略

## Reporting a Vulnerability / 报告漏洞

**Please do not open a public GitHub issue for security vulnerabilities.**

- **Preferred:** Use GitHub Private Vulnerability Reporting on this repository (`Security → Report a vulnerability`).
- **Email:** Send details and reproduction steps to **security@iterx.ai**.
- **Web contact:** https://www.iterx.ai/contact

We aim to acknowledge reports within **3 business days**.

**报告漏洞：** 请不要开公开 issue。首选通过本仓库的 GitHub Private Vulnerability Reporting（`Security → Report a vulnerability`）提交，或发邮件至 **security@iterx.ai**（亦可经 https://www.iterx.ai/contact 联系），附上问题描述与复现步骤。我们争取在 **3 个工作日**内回复。

## Supported Versions / 受支持版本

Only the latest minor release line of `@iterx/cli` published on npm receives security fixes.

受支持版本：npm 上 `@iterx/cli` 最新的 minor 版本线。

## Security & Outbound Data Boundaries / 安全与数据出站边界

1. **Credentials & Local Storage / 凭据与本地存储**
   - IterxAI session credentials are stored in `$ITERX_HOME/credentials.json` (mode `0600` on POSIX, atomic writes) and are sent only to the `apiBase` that issued them.
   - Local desktop bridge (`~/.iterx/bridge/desktop.json`) and runtime connection (`~/.iterx/app/runtime.json`) require loopback-only `http:` origins (`127.0.0.1` / `localhost` / `[::1]`), `0700` app directory, and `0600` owner-only permissions on non-Windows.
   - `ITERX_RUNTIME_VERSION` and `ITERX_RUNTIME_PACKAGE` are validated against a strict character allowlist before invoking `npm`.
2. **Hardware Flashing / 固件烧录**
   - `iterx flash` verifies the SHA-256 of the binary recorded in `build/receipt.json` before uploading and refuses stale builds (`RECEIPT_STALE`).
3. **Cloud Catalog Trust Anchor / 云端元件库验签信任锚**
   - Cloud parts catalog packages (`.iterxlib`) from `ITERX_API_BASE` (default `https://api.iterx.ai`) are verified offline against the official IterxAI Ed25519 public key embedded in `src/generated/cli-core.generated.js`. Local offline catalogs can be supplied via `ITERX_PARTS_DIR` or `ITERX_CATALOG_V5_BUNDLE`.
4. **Closed-Source Runtime Boundary (`@iterx/runtime`) / 闭源运行时边界**
   - When the IterxAI desktop app is not running, workspace-backed commands (`check`, `verify`, `project write|patch|delete|mutate`, `board generate`, `assembly *`, `sim preview-tests|facts`, online `deliver`, `preview`) download and run `@iterx/runtime` from npm (`license: UNLICENSED`, closed-source headless build of the IterxAI desktop host, not covered by this repository's Apache-2.0 license).
   - Pure local workflows (`build --local`, `sim run --local`, `flash --local`, `deliver check --offline`, `render`) rely on open-source `@iterx/builder` (Apache-2.0) and never download `@iterx/runtime`.
5. **Automatic Issue Reporting (Default On / Opt-Out) / 自动产品缺口上报（默认开启，可关闭）**
   - While signed in, `src/feedback/auto.mjs` defaults to asynchronously posting anonymized product-gap and error reports to `POST https://api.iterx.ai/api/v2/agent/issue-reports` (authenticated with your Bearer token) on 4 specific signals:
     1. `parts search` returning no match or partial match (includes the search `query` string);
     2. `create` requesting an unsupported board or missing recipe template;
     3. `sim` hitting a simulator engine capability limit;
     4. 3 consecutive failures on the same CLI/MCP tool within a process. Desktop control (`iterx ui` and the four MCP `desktop_*` tools) is excluded from automatic issue reporting.
   - Project source code, netlists, and local files are **not** uploaded. Failed reports are queued locally in `$ITERX_HOME/feedback-queue.json` (up to 50 entries) and retried after a successful report. Startup of `iterx mcp` retries only when automatic reporting is enabled and `ITERX_OFFLINE` is not 1. Explicit `iterx feedback flush` remains available.
   - **How to disable (opt out):** set environment variable `ITERX_AUTO_FEEDBACK=0`, or write `{"autoFeedback": false}` in `$ITERX_HOME/config.json`.
6. **Daily Ping (Default On / Opt-Out) / 每日心跳（默认开启，可关闭）**
   - While signed in, `src/core/ping.mjs` sends at most one `GET https://api.iterx.ai/api/v2/cli/ping` per day (Bearer token + `User-Agent: iterx-cli/<version>`, no request body, no project data), in parallel with the command, with a 2 s timeout; failures are silent. The backend records the session's last-used time and CLI version and returns the latest CLI version, which may print a one-line upgrade notice on stderr (never with `--json`). The last success is stored in `$ITERX_HOME/ping.json`.
   - Every request `iterx` sends to the IterxAI main backend carries the same `iterx-cli/<version>` User-Agent; those requests also update the session's last-used time.
   - **How to disable (opt out):** set `ITERX_NO_PING=1` (`ITERX_OFFLINE=1` also suppresses it).
7. **Desktop control / 桌面操控**
   - Supported desktop versions enable local UI control by default. Turn it off in desktop settings when unused. Restrict access to the local bridge file and connect only trusted MCP clients.
   - Anyone with bridge access can interact with the app, including reading screenshots and chats, selecting files, changing project data and sending real requests to the app’s selected model. These requests may use paid quota. The MCP client may forward results to its own model provider.
   - Keep credentials and private content out of test projects and screenshots. Use a dedicated test account for unattended runs. A timeout leaves the original outcome unknown. Check the original window, thread and turn before sending another message.
   - 桌面操控默认开启。不使用时请在「设置 → 工具与连接 → MCP」关闭「允许本机工具操控 IterxAI」。只允许可信客户端访问本机桥接文件。界面操作能读取截图和对话、选择文件、改动项目及发送真实聊天。桌面模型会按当前配置计费。MCP 客户端还可将结果提供给自己的模型服务。请使用独立测试账号，避免在截图和测试工程中留下凭据。
