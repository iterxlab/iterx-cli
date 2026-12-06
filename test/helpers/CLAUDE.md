# test/helpers/

> L2 | 父级 ../CLAUDE.md

测试用适配器隔离工作区、凭据和宿主进程。使用共享输入可以直接比较多个调用入口的结论。

## 成员清单

auth.mjs: 测试登录、缓存和临时凭据目录。
catalog-v5.mjs: 元件库测试包和签名输入。
delivery-project.mjs: 可复用的离线交付工程、固件证据及 CLI 调用。
desktop-contract.mjs: 桌面合同读取与核对。
desktop-translation.mjs: 桌面接线与仿真转换对照。
fake-bridge.mjs: 本地回环桌面桥接服务。
fake-iterb-sim.mjs: 仿真工具调用和输出夹具。
fake-iterb.mjs: 编译、烧录与工具链响应夹具。
fake-release.mjs: 独立测试发布源和下载应答。
fake-runtime.mjs: 工作区 IPC 宿主与请求记录。
project-shape.mjs: 项目、元件及接线结构夹具。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
