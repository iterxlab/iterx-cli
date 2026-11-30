# 夹具来源

基于标准 Nano 双按键 + SSD1306 计数示例工程整理（只取项目输入：`iterx.json`、`docs/`、`board/netlist.json`、`design/constraints.json`、`src/`、`选型/`；不含 `simulation/` 派生物与验收记录）。

示例元件的静态资源 URL 已替换为 RFC 2606 占位域名 `https://assets.example.test/catalog-assets/...`，单元测试全程离线、不发起网络请求。

CLI 改动：`design/constraints.json` 增加两条 `digitalInputs`（按键 1.l 接主控、2.r 接 GND，低电平有效、内部上拉，与固件 `INPUT_PULLUP` 一致），
场景计划才能按 shared 规则按下 `button-increment` / `button-decrement`（缺少时 buildIterbScenario 以 semantic-control-missing 拒绝，这是正确行为）。
