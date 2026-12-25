/**
 * [INPUT]: 依赖 cli-core 的 readAuthoredJson、readAuthoredStructure、placeName、problemText。
 * [OUTPUT]: readAuthored / readAuthoredAssembly 读人和 AI 会手写的工程文件：不认识的字段给提醒、照常核对，像写错的字段和其他错误不通过；
 *           problemsText 把逐处问题写成一段话；unknownFieldWarnings 把提醒换成信封 warnings（diagnostic 是桌面端同一种 lint 结构）。
 * [POS]: project 里“读工程文件并核对格式”的唯一入口。桌面端回传的数据不走这里，用 toForwardCompatibleReadSchema。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { placeName, problemText, readAuthoredJson, readAuthoredStructure } from '../generated/cli-core.generated.js';

const READER = 'iterx-cli';

export const readAuthored = (schema, value, path) => readAuthoredJson(schema, value, { path, reader: READER });

export const readAuthoredAssembly = (text, readPart, sha256) => readAuthoredStructure(text, readPart, sha256, READER);

export const problemsText = (problems) => problems.map((problem) => `${placeName(problem.at)}：${problemText(problem)}`).join('；');

export const unknownFieldWarnings = (notices) => notices.map((diagnostic) => ({
  code: 'UNKNOWN_FIELD',
  message: `${placeName(diagnostic.at)}：${diagnostic.message}`,
  fix: diagnostic.fixes.join('；'),
  diagnostic,
}));
