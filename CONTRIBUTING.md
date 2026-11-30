# 参与贡献 iterx CLI

iterx CLI 以 **Apache-2.0** 发布。提交贡献即表示你同意它按同一许可证发布（Apache-2.0 第 5 条，“入站 = 出站”）。

## 开发者原产地证书（DCO）

每个提交都要签名，声明遵守 [Developer Certificate of Origin 1.1](https://developercertificate.org/)：改动是你写的，或你有权按 Apache-2.0 提交它。规则与 [iter-builder](https://github.com/iterxlab/iter-builder) 一致。

```bash
git commit -s -m "你的提交说明"     # 追加一行：Signed-off-by: 你的名字 <you@example.com>
```

## 代码来源

- **不要提交从 GPL/LGPL/AGPL 或专有项目复制、翻译来的代码**（例如 arduino-cli、esptool、avrdude）。对齐别的工具的*行为或输出*没问题，复制它的*代码*不行；实现某个格式或协议时，在文件头写明依据的公开规范。
- iterx 自身不含任何 AI 功能，不调用大模型；不要加入大模型服务端点或调用（`npm run check:package` 会拦住）。
- `src/generated/` 与 `skills/iterx-hardware/references/generated/` 由 IterxAI 共享规则导出，不要直接手改生成物。外部贡献者**无需访问私有桌面端仓库**：如发现板卡/库 registry、依赖闸门、Schema 或仿真翻译规则有误，请在 [GitHub Issues](https://github.com/iterxlab/iterx-cli/issues) 提交复现输入、预期结果与实际输出，由维护者更新上游共享规则并同步重新导出。

## 提交 Pull Request 之前

```bash
npm test                 # 单元测试，默认离线，不往真实 ~/.iterx 下载，无需私有仓库或账号
npm run check:package    # 打包与公开内容检查（离线通过，无需 ITERX_DESKTOP_REPO）
```

维护者发版前另需设置 `ITERX_DESKTOP_REPO=<iterxAI 检出>` 执行 `npm run check:release` 与 `npm run check:contracts`；真编译、真仿真用例需 `ITERX_E2E=1`。

## 代码风格

纯 ESM `.mjs`、Node ≥ 22、JSDoc 类型、无构建步骤；每个源文件带 `[INPUT]/[OUTPUT]/[POS]/[PROTOCOL]` 头部；函数短小，命令返回统一信封 `{ ok, status, data, error, warnings }`，失败必须带可执行的 `error.fix`。新增命令见 [AGENTS.md](AGENTS.md)「开发」一节。
