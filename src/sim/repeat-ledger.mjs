/**
 * [INPUT]: 依赖 cli-core 的 createVerificationRepeatLedger（桌面 shared 同一账本）、node:crypto、core/fsx 的原子写。
 * [OUTPUT]: projectRepeatLedger(root, {simulationInput}) → { recordVerificationOutcome, verificationRepeatGate }，以及来源常量 SCENARIO_SOURCE。
 * [POS]: sim 的重复失败账本端口：CLI 本地 `sim run --plan` 与桌面 run_project_simulation_scenario 读写同一份
 *        <root>/.iterx/verification-repeat-failures.json、同一签名与 REPEATED_FAILURE_STOP_COUNT（2）次停止规则（规则只在 shared）。端口约定：
 *        - serialize 直接执行：调用方（iterx sim run）已持有 <root>/.iterx/project.lock，桌面写队列持有同一把锁，读-改-写因此互斥；
 *        - simulationInput 是本次运行的固件指纹 + 运行网表摘要（只用于“期间改过几次”的说明，不进签名与闸门）；
 *        - implementation 返回 null：CLI 证明不了与桌面同一的仿真实现身份（iterb 内容 + 翻译 + 判定规则），
 *          按 shared 合同不记录、也不按“不变重跑”拒绝；REPEATED_FAILURE_STOP_COUNT（2）次停止规则照常生效。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createVerificationRepeatLedger } from '../generated/cli-core.generated.js';
import { writeAtomic } from '../core/fsx.mjs';

export const SCENARIO_SOURCE = 'run_project_simulation_scenario';

const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');

/** @param {string} root @param {{ simulationInput?: () => Promise<string> }} [o] */
export function projectRepeatLedger(root, { simulationInput } = {}) {
  return createVerificationRepeatLedger({
    read: async (rel) => {
      try { return await readFile(path.join(root, rel), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    write: async (rel, text) => writeAtomic(path.join(root, rel), text),
    serialize: (action) => action(),
    sha256Hex,
    simulationInput: simulationInput ?? (async () => 'unknown'),
    implementation: async () => null,
  });
}

/** 运行输入版本：固件指纹 + 运行网表摘要。 */
export function runInputIdentity(firmwareFingerprint, netlist) {
  return `${firmwareFingerprint ?? 'no-firmware'}|netlist:sha256:${sha256Hex(JSON.stringify(netlist))}`;
}
