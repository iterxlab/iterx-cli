# src/parts/

> L2 | 父级: ../../CLAUDE.md

cache-meta.mjs: 零 cli-core 依赖的云端缓存元数据叶子（apiBase/catalogLane/apiCachePaths/fileStatSig/readSyncStatus/readSidecarHeader/readCacheSummaryFast），供 `parts sync --status`、cloud.mjs 与 doctor.mjs 秒读 sidecar 头部摘要。
get-sidecar.mjs: 零 cli-core 依赖的单件/批量查件叶子（extractSkuPitchMm/normalizeApiPart/resolveProcurement/buildRowLookup/readGetSidecar/tryOpenFastApiGet），含 `*.get-index.v8` V8 二进制索引缓存（免每次 1.3 MB JSON.parse），让 `parts get`/`batch-get`/`createPartLookup` 在本地缓存有效期内跳过 2 MB cli-core 加载，由 cloud.mjs 统一再导出。
catalog.mjs: 读取离线 canonical Part，生成索引与紧凑记录（含 defaultSku 与排针间距 pitchMm）；云端投影复用记录形状。
adopt.mjs: 目录采用接缝 openAdoptionCatalog；走 lazyEntries 字节偏移索引按需读取单行，默认自动绑定 Part 的默认 SKU（--no-sku 关闭），为主控板推导 firmwareBoardId，交 cli-core adoptCatalogPart 生成选型条目、网表成员事实与 选型/ 快照（采用结果原样返回；part_pins 只供换件映射与回执，网表不落盘 part_model/part_pins）。
bundle.mjs: 本地制作验证包（ITERX_CATALOG_V5_BUNDLE）数据源：来源判定（目录 / remote / 关闭）、目录核验、etag 与投影来自 cli-core（与桌面 catalog-sync 同一份），清单没变复用缓存投影行与紧凑 sidecar（searchOnly 读 `*.search-index.json`，lazyEntries 读字节偏移 `*.get-index.json` 按需 `pread` 单行，免全量解析 120MB JSON），核验失败 PARTS_BUNDLE_INVALID 不回退；service 在 auto/api 时先于云端使用，parts sync / doctor 按同一来源报告。
cloud.mjs: 下载签名目录并分块原子缓存（writeCacheWithRowOffsets 边写边记录逐行字节偏移）；提供 scanJsonRowsOffsets / writeGetSidecar / readGetSidecar / readCacheSummary（`*.get-index.json` 4 KB 头部快读摘要 + 字节偏移索引 + `fstatSync` 一致性校验 + `pread` 单行读取）及 `*.search-index.v8`（`IXS4` 分节懒加载 V8 预建选型索引：首节仅反序列化轻量检索文档并省略可派生 `info.all`，`raw`/`partIndex`/`records` 落尾节按偏移 `pread` 按需解包，按 cache/popularity/projectionRev/v8Version 校验）；extractSkuPitchMm 从默认 SKU 的 footprint.pin_pitch_mm、一致 pin_groups[].pitch_mm 或单列标准网格坐标提取排针间距；投影（projectBundle：shared projectCatalogV5Rows + 整包拒收 + 挂索引行）、indexOf、readPopularity 与 bundle.mjs 共用；读包与投影交给 ../generated/cli-core.generated.js（桌面 shared 生成，禁止手改），网络失败保留根因。
maturity.mjs: 根据针脚、板卡能力、仿真模型与采购事实推导连续成熟度，供目录记录和服务层消费（使用零 cli-core 的 `core/boards-meta.mjs` 登记表，彻底消除主控板查件对 cli-core 的依赖）。
search.mjs: 调用共享选型引擎（第二段复核窗口 nextCatalogRescoreBatch 与桌面同一规则，--kind/--board 是可用性过滤），同分次序在 shared catalogSelectionTieBreak（推荐档位 → 分级元件池×常用度）与池级完全相同时软优选标准 2.54mm 排针间距（pitchPreferenceRank：2.54mm > >=2.0mm > 未知 > <2.0mm 细间距），每行附 shared catalogRowRecommendation 推荐档位与 catalogRowPoolTier 池级（pool：tier/facts/missing/note，软偏好不过滤；compactHit 输出并带 pool_rule）；映射目录记录并按板型与种类过滤。
service.mjs: 统一云端和离线数据源，提供搜索、详情（search 与 get 均输出已知的 default_sku 与 pitch_mm）与同步预算，向命令层返回错误和恢复步骤（`getPart`/`batchGetParts`/`createPartLookup` 优先走 `get-sidecar.mjs` 零 cli-core 快路径，仅在搜索/下载/回退时按需懒加载 `cloud.mjs`/`bundle.mjs`/`search.mjs`/cli-core）。

生成入口：在本仓运行 `ITERX_DESKTOP_REPO=<桌面端仓> npm run check:contracts -- --write`（即桌面端 `node scripts/export-contracts.mjs --contracts=cli-core --out=<本仓>/src/generated --guidance-out=…`）。
核对入口：`npm run check:contracts`（--check 模式重跑导出器）。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
