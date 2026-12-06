# community/
> L2 | 父级: ../../CLAUDE.md

成员清单
snapshot.mjs: 社区 iterx-project-v1 无压缩快照，并读出 docs/community-source.json 的直接来源版本 sourceVersionId（格式不符即 null，与桌面端 communitySourceVersionId 同判定）；筛选规则与桌面端 shared/ipc/community-project-snapshot.ts 同构（跳过隐藏目录、build/out/dist/node_modules、board/cam|gerber|jlc 与三维撤销备份 design/structure-previous，只收文本扩展名），缺核心文件或超 5000 个/64 MB 直接抛错。
client.mjs: 社区 API 客户端（upload 收内存字节、Blob 或每次重试重建 Blob 的工厂函数，超时按大小放宽到最慢 64 KB/s；读取、上传与显式幂等动作支持 502/503/504 和瞬断退避，普通写请求只按限流提示重试 5 次 2s/4s/8s/15s/25s、尊重 Retry-After、每次重试重建 FormData 防止流耗尽、连续上传 300ms 串行缓冲，可用 ITERX_COMMUNITY_RETRY_DELAYS_MS / ITERX_COMMUNITY_UPLOAD_PACING_MS 覆盖）；主后端 → 社区 API/网页映射（默认 https://api.iterx.ai → api.iterxmaker.com / iterxmaker.com，自定义后端用 ITERX_COMMUNITY_API_URL/WEB_URL 或兼容别名 *_BASE 覆盖），公开路由可省略 Bearer，写操作用 iterx login 的主账号会话，multipart 上传带 x-content-sha256，失败抛 CommunityError（401 → LOGIN_REQUIRED，解析 Retry-After 写入 details.retryAfter）；step 给失败标步骤名，enrichInvalidCategory 在 INVALID_CATEGORY 时拉取 GET /categories?kind=work 把合法分类名称与 slug 附进 error.details/fix，communityFailure 把 CommunityError 转成信封（登录/网络 exit 3，429/WRITE_RATE_LIMITED 给出等待重试说明不误导改字段，5xx 报卡住的步骤，其余按字段修）。
local.mjs: 本地输入；作品记录 <root>/.iterx/community.json（readRecord/recordedWorkId/rememberWork/forgetWork，按社区 API 分键；社区换域名后旧键 community-api.iterx.ai 仍认作 api.iterxmaker.com 的同一件作品，避免重复建作品，删除时一并清理）、MAX_GALLERY_IMAGES/MAX_IMAGE_BYTES/readImage（png/jpg/webp → {path,absPath,filename,type,bytes,sha256}，校验非空与 ≤10 MB）、scanMarkdownInlineImages（扫描 Markdown 中项目根内的相对路径 png/jpg/webp 图片，跳过围栏代码块、行内代码与外链/data:/已有资产路径，拦截越界/缺失文件并生成服务端正文重写器）、createImageUploader（按 SHA-256 去重上传封面/图库/正文内嵌图）与 readAttachments（publish --attach 清单：流式 SHA-256 不留内容在内存；本地拦住社区会拒收的——读不到、非文件、空、>100 MB、*.iterx-project.json、图片、同内容/同下载名、超过 9 个）。

import.mjs: 社区工程导入（桌面端 community-version-import.ts 的对等物）：parseSnapshot 整体校验快照（格式、≤5000 文件、安全路径、文本类型、核心文件，缺一整体拒收）、materializeProject 先写同级临时目录再改名（iterx.json 换新 id/创建时间，写 docs/community-source.json 来源记录，失败不留目录）。client.download 按停滞中止、带大小上限。

消费者三个：commands/pull.mjs 把作品的已发布版本（作品入口按 --version 标签或最新已发布，版本 id 入口精确）下载、核对 SHA-256、导入成新工程，之后 publish 据来源记录标注“源于”。另外，分工按“版本不可变、展示可变”：
commands/publish.mjs：本地前置（回执新鲜、正文、内嵌图、封面、至多 6 张 --images 图库、附件、快照；误传 --version 时明确引导 --label）全部通过才联网；草稿可编辑阶段按 SHA-256 去重上传封面、图库与正文内嵌图，提交给服务端的 body 自动重写相对图片路径为站内路径 /api/v1/assets/${id}（跨社区域名通用，不改本地与快照 README.md）；作品 id 一建好就写入 <root>/.iterx/community.json，重试不重复建作品。待审核作品社区不许改也不许加版本，publish 先撤回成草稿再更新、加版本、重新提审。发布成新作品时按来源记录查 GET /versions/:id，可访问才带 sourceVersionId（社区显示“源于”），不可访问告警 SOURCE_UNAVAILABLE 照常发布；追加版本不标注（同桌面端）。版本 = 工程快照 + 附件：快照之后逐个上传 --attach 附件（原文件名、规划时算好的摘要，边读边传），版本请求只发 files:[快照, ...附件]，不再发 assetId。
发布顺序依赖：files 需要支持版本多文件的社区服务端，旧服务端拒收 files（additionalProperties:false）。
commands/work.mjs：categories 调公开 GET /categories（work/topic/all）列出合法分类名与 slug；show 读作品的状态、封面、图库与版本；delete 调 DELETE /works/:id 软删除作品（需 --yes，--dry-run 只 GET 确认存在与标题）并经 forgetWork 清理当前工程 .iterx/community.json 记录；edit 改标题/正文（含项目内相对路径图片去重上传重写）/分类/标签/封面/图库，不碰版本。本地读图与上限检查、逐张上传（同一 SHA-256 只传一次）全部完成后才动作品：草稿直接 PUT，已提交作品与社区网站“撤回修改”同一流程 withdraw → PUT → submit；PUT 被拒也先原样 submit 再报错，作品不会因失败的编辑停在下线状态。
作者由社区服务端从会话判定，CLI 不上报 authorId；审核与公开状态以服务端返回为准。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
