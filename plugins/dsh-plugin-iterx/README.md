# IterxAI for DeepSeek Harness

在 DSH Web 中调用 IterxAI 的选型、接线、编译、仿真和桌面工具。
运行此插件需要在同一台机器上安装 DSH、pnpm 和可从 PATH 启动的 iterx。
已在 macOS 使用 DSH 0.3.0-rc.2、Node 24.24.0 验证。

在 iterx-cli 仓库根目录安装一次。

```sh
iterx login
dsh plugin --profile web add ./plugins/dsh-plugin-iterx
```

在目标硬件工程目录启动。若项目尚未配置助手，先运行第一行。

```sh
iterx setup deepseek
dsh web
```

在「插件 → 已安装插件」查看 @iterx/dsh-plugin。
试着输入「用 Iterx 搜索 ESP32 开发板，列出两款及其元件编号」。
桌面聊天需要用户同意并消耗桌面模型额度。烧录需单独确认。

DSH 直接链接本地插件目录。移动仓库前先卸载。
只用项目模式时，运行 setup 给出的带 --patch 的命令。
常驻插件和项目补丁只能选一个，二者都注册 iterx。
常驻服务从启动目录运行。切换工程时请指定工程绝对路径。

```sh
dsh plugin --profile web remove @iterx/dsh-plugin
```
