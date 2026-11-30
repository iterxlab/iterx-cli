# feedback/
> L2 | 父级: ../../CLAUDE.md

成员清单
report.mjs: AI 留言板唯一实现。normalizeReport 把输入宽松整形成后端合同（未知分类→other、未知严重度→medium、超长截断，不硬拒绝）；submitReport 先试发 POST /api/v2/agent/issue-reports（Bearer，4 秒超时），断网/401/5xx 等写入 $ITERX_HOME/feedback-queue.json（锁内原子写，最多 50 条，超出丢最旧），400/413/422 视为永久拒绝丢弃；成功后顺带 flushQueue 补发最多 10 条。任何失败都只返回“已暂存”，绝不抛错。

auto.mjs: 已知信号上的自动留言（不靠模型自觉加载 report_issue）。detectSignal 认四类信号：parts search 无命中/PARTIAL_MATCH → missing_part；create 的 UNKNOWN_BOARD/RECIPE_BOARD_UNSUPPORTED → capability_gap；引擎能力限制（SIM_SCENARIO_REJECTED 的 firmware-cycle/engine-input 类、SIM_ENGINE_UNAVAILABLE）→ capability_gap，scenario-output-not-observable（兼容旧码 scenario-output-clock-unsupported）→ sim_bug；同一工具连续失败 3 次（只数环境/内部/不可用类，用法错误与校验未通过不数）→ tool_failure。observeOutcome 命中就经 submitReport 异步发送（同一 signature 每进程一次）并在回执 warnings 追加 AUTO_FEEDBACK（不改 status/退出码）；开关 ITERX_AUTO_FEEDBACK=0|false|off|no 或 $ITERX_HOME/config.json {"autoFeedback":false}，默认开，未登录/ITERX_OFFLINE=1 不发；CLI 退出前 drainAutoReports 最多等 1.5 s。report.mjs 的 CONTINUE_NOTE 是 report_issue 与 feedback report 回执后的“直接继续原任务”。

消费者：cli.mjs 与 mcp/tools.mjs callTool（observeOutcome）、commands/feedback.mjs（`iterx feedback report|flush`）、mcp/tools.mjs 的 report_issue（surface 填 mcp，最多等 600 ms 回执，其余后台完成）、mcp/server.mjs 启动时补发。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
