/**
 * [INPUT]: 依赖 commands 目录下各子命令模块的相对路径映射，以及 ./meta.mjs 的零依赖命令元数据快表 COMMAND_META。
 * [OUTPUT]: 对外提供 registry（命令名 → 模块路径）、COMMAND_META、getCommandMeta(name)、listCommandMeta() 与 loadCommand(name) 动态加载器。
 * [POS]: commands 的唯一命令注册表（含桌面 ui.control），被 src/cli.mjs、core/help 与 mcp/tools 消费。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { COMMAND_META } from './meta.mjs';

export { COMMAND_META };

export const registry = {
  parts: './parts.mjs',
  rules: './rules.mjs',
  init: './init.mjs',
  setup: './setup.mjs',
  create: './create.mjs',
  check: './check.mjs',
  project: './project.mjs',
  netlist: './netlist.mjs',
  sync: './sync.mjs',
  status: './status.mjs',
  toolchain: './toolchain.mjs',
  doctor: './doctor.mjs',
  build: './build.mjs',
  devices: './devices.mjs',
  flash: './flash.mjs',
  monitor: './monitor.mjs',
  sim: './sim.mjs',
  verify: './verify.mjs',
  'dev-verify': './dev-verify.mjs',
  preview: './preview.mjs',
  runtime: './runtime.mjs',
  render: './render.mjs',
  board: './board.mjs',
  assembly: './assembly.mjs',
  deliver: './deliver.mjs',
  publish: './publish.mjs',
  pull: './pull.mjs',
  work: './work.mjs',
  feedback: './feedback.mjs',
  open: './open.mjs',
  record: './record.mjs',
  ui: './ui.mjs',
  bridge: './bridge.mjs',
  tool: './tool.mjs',
  mcp: './mcp.mjs',
  login: './login.mjs',
  logout: './logout.mjs',
  whoami: './whoami.mjs',
};
export function getCommandMeta(name) {
  return COMMAND_META[name] ?? null;
}

export function listCommandMeta() {
  return Object.keys(registry).map((n) => {
    const m = COMMAND_META[n];
    return { name: n, summary: m?.summary ?? '', usage: m?.usage ?? '' };
  });
}

export async function loadCommand(name) {
  const p = registry[name];
  if (!p) return null;
  return import(p);
}
