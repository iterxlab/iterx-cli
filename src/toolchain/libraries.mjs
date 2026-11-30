/**
 * [INPUT]: 依赖 src/generated/cli-core.generated.js 的桌面端依赖闸门与 iterb 库规格（resolveFirmwareLibraryInstallSpecs / formatFirmwareDependencyIssue /
 *          FIRMWARE_DEPENDENCY_ERROR_CODE / extractFirmwareIncludes）、许可证提醒 firmwareLicenseNotice 与 FirmwareSpecSchema，
 *          core/boards 的 firmwareSpecOf、core/output 的 fail。
 * [OUTPUT]: CLI_FIRMWARE_DEPENDENCY_HINTS（闸门修复提示里的 CLI 命令）、projectFirmware（iterx.json firmware → 闸门用的 FirmwareSpec）、
 *           stripLocalQuotedIncludes（剥离指向 src/ 已存在本地头文件的双引号 #include "..."，避免误触外部库/不可用头闸门，CLI-058）、
 *           dependencyFix（问题 → 下一步命令）、resolveProjectDependencies（shared resolveFirmwareLibraryInstallSpecs → 精确库闭包与 iterb lockedLibraries 规格，或结构化问题）、
 *           dependencyFailure（问题 → DEPENDENCY_UNDECLARED 信封）、missingHeaders（gcc 缺头文件诊断）与 missingHeaderIssue（编译器证明缺失的头 → 闸门问题）、
 *           buildLicenses / licenseLine（iterb 实际链接的用户库 + 板卡核心 → build 的 licenses 字段与一行人话提示；只提醒，不拦截）。
 * [POS]: toolchain 的固件库规则接缝：规则只在桌面端 shared 依赖闸门（cli-core 生成包），这里只把它包成 CLI 信封与 iterb 参数；
 *        不再手写头文件 → 库名表。编译期不认识的头由 iterb 编译证明（lockedLibraries 隐藏全局库，与桌面在受管工具链里证明头文件等价）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import {
  FIRMWARE_DEPENDENCY_ERROR_CODE,
  FirmwareSpecSchema,
  extractFirmwareIncludes,
  firmwareLicenseNotice,
  formatFirmwareDependencyIssue,
  resolveFirmwareLibraryInstallSpecs,
} from '../generated/cli-core.generated.js';
import { firmwareSpecOf } from '../core/boards.mjs';
import { fail, EXIT } from '../core/output.mjs';

/** 闸门问题里“去哪里找替代”的 CLI 写法（桌面写 get_catalog_part(...)；规则文本只有 shared 一份）。 */
export const CLI_FIRMWARE_DEPENDENCY_HINTS = Object.freeze({
  directDriver: '`iterx rules firmware` (data.directDrivers)',
  directDriverForMissingHeader: '`iterx rules firmware` (data.directDrivers) or `iterx parts get <part-id> --facts lib`',
  recommendedLibraries: '`iterx rules firmware` (data.libraries) or `iterx parts get <part-id> --facts lib`',
});

/** 每类问题的下一步：锁不全由 `iterx sync` 按 registry 补齐；其余是源码或选库问题，按消息改 src/main.ino。 */
const ISSUE_FIX = {
  LOCK_MISMATCH: 'run `iterx sync` (rewrites iterx.json firmware.dependencies as exact registry locks), then rerun',
  LIBRARY_NOT_LOCKED: 'run `iterx sync` (locks registry libraries named by #include, with their dependency closure), then rerun',
  CLOSURE_NOT_LOCKED: 'run `iterx sync` (adds the missing dependency locks), then rerun',
  UNSAFE_INCLUDE: 'use a plain toolchain-relative #include <Name.h> in src/main.ino',
  BUILTIN_UNAVAILABLE: 'edit src/main.ino as the message says (see `iterx rules firmware`), then rerun',
  LIBRARY_EXCLUDED: 'edit src/main.ino as the message says (see `iterx rules firmware`), then rerun',
  HEADER_UNAVAILABLE: 'remove the #include or switch to a registry library / direct driver listed by `iterx rules firmware`, then rerun',
  ARCHITECTURE_UNSUPPORTED: 'pick a library whose architectures include this board (`iterx rules firmware`), then `iterx sync`',
};

/**
 * iterx.json firmware → 闸门用的 FirmwareSpec。目标字段（boardId/backend/fqbn/transport）以 registry 为准，由已解析的板卡给出
 * （清单里缺的或漂移的目标字段由 `iterx check` 报、`iterx sync` 改，不影响依赖判定）；依赖锁只取清单 firmware.dependencies，
 * 按桌面 FirmwareSpecSchema 校验——锁写错（不是 registry 精确锁的形状）是 FIRMWARE_SPEC_INVALID，不猜。缺 firmware 时依赖为空。
 * @returns {{ firmware: any } | { error: any }}
 */
export function projectFirmware(manifest, board) {
  const raw = manifest?.firmware;
  const target = firmwareSpecOf(board);
  const candidate = { ...target, dependencies: raw && typeof raw === 'object' && raw.dependencies !== undefined ? raw.dependencies : [] };
  const parsed = FirmwareSpecSchema.safeParse(candidate);
  if (!parsed.success) {
    return { error: fail('FIRMWARE_SPEC_INVALID', `iterx.json firmware.dependencies does not match the desktop firmware contract: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'firmware'}: ${i.message}`).join('; ')}`, { fix: 'run `iterx sync` (rewrites firmware.dependencies as exact registry locks from #include and the selection), then `iterx check`', exit: EXIT.ERROR }) };
  }
  return { firmware: parsed.data };
}

/**
 * 按 C/C++ 预处理规则剥离指向 src/ 已存在本地头文件的双引号 `#include "..."`（CLI-058）：
 * 本地已存在的双引号头由当前工程自身满足，不交外部库闸门；尖括号 `#include <...>`、不存在的双引号头或路径逃逸仍交闸门与编译器严格检查。
 */
export function stripLocalQuotedIncludes(source, localHeaders) {
  if (!localHeaders?.size) return String(source ?? '');
  return String(source ?? '').replace(/^\s*#\s*include\s*"([^"]+)"/gm, (line, raw) => (
    localHeaders.has(raw.trim()) ? '' : line
  ));
}

/**
 * 依赖闸门：registry 规则判定固件源码的每个外部 #include。defer=true 时 registry 不认识的头留给编译器证明（构建与 sync 用）。
 * @returns {{ ok:true, includes:string[], locks:any[], specs:string[] } | { ok:false, issue:any, message:string }}
 */
export function resolveProjectDependencies(source, firmware, { defer = true, toolchainHeaders, localHeaders } = {}) {
  const externalSource = stripLocalQuotedIncludes(source, localHeaders);
  const r = resolveFirmwareLibraryInstallSpecs(externalSource, firmware, { deferUnknownToolchainHeaders: defer, ...(toolchainHeaders ? { toolchainHeaders } : {}) });
  if (!r.ok) return { ok: false, issue: r.issue, message: formatFirmwareDependencyIssue(r.issue, CLI_FIRMWARE_DEPENDENCY_HINTS) };
  return { ok: true, includes: r.includes, locks: r.externalLocks, specs: r.specs };
}

/** 闸门问题的下一步（CLI 命令）。 */
export const dependencyFix = (issue) => ISSUE_FIX[issue.code] ?? 'edit src/main.ino as the message says, then rerun';

/** 闸门问题 → 信封（与桌面同一错误码 DEPENDENCY_UNDECLARED）。 */
export function dependencyFailure(problem, board) {
  return fail(FIRMWARE_DEPENDENCY_ERROR_CODE, `${FIRMWARE_DEPENDENCY_ERROR_CODE}: ${problem.message}`, {
    fix: dependencyFix(problem.issue),
    details: { issue: problem.issue },
    data: board ? { boardId: board.id, fqbn: board.fqbn } : undefined,
    exit: EXIT.ERROR,
  });
}

/** 编译诊断中的缺头文件（去重，按出现顺序）。 */
export function missingHeaders(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/fatal error:\s*([\w./+-]+\.(?:h|hpp|hh))\s*: No such file or directory/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/**
 * 编译器证明了哪些头不存在：其余 #include 视为工具链已提供，再跑一次不延后的闸门，得到与桌面同一的结构化问题
 * （HEADER_UNAVAILABLE + 可替换的无库直接驱动等）。缺失的头若属于已锁定的库，闸门放行 → 返回 null（是构建问题，交给编译诊断）。
 */
export function missingHeaderIssue(source, firmware, missing, localHeaders) {
  const externalSource = stripLocalQuotedIncludes(source, localHeaders);
  const gone = new Set(missing);
  const present = new Set(extractFirmwareIncludes(externalSource).filter((include) => !gone.has(include)));
  const r = resolveProjectDependencies(externalSource, firmware, { defer: false, toolchainHeaders: present });
  return r.ok ? null : r;
}

/**
 * 构建结果的许可证提醒（桌面 shared firmwareLicenseNotice 同一份）：板卡核心 + iterb 报告的用户库（location=user；
 * 核心与平台自带的库随核心许可证，不单列）。GPL 库照常编译，这里只列义务，不拦截。
 * @param {string} boardId @param {{ name:string, version?:string|null, location?:string|null }[]} libraries
 */
export function buildLicenses(boardId, libraries) {
  const linked = (libraries ?? []).filter((l) => l?.location === 'user').map((l) => ({ name: l.name, version: l.version ?? null }));
  return firmwareLicenseNotice({ boardId, libraries: linked });
}

/** 人话一行：指向 JSON 的 licenses 字段。 */
export const licenseLine = (notice) => `用到 ${notice.libraryCount} 个开源库，其中 GPL ${notice.gplCount} 个，分发前请看 licenses`;
