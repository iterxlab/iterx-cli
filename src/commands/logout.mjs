/**
 * commands/logout：`iterx logout [--local]`。服务端撤销当前 CLI 会话（DELETE /api/v2/cli/sessions/:id，
 * 旧后端回退 POST /api/v2/auth/logout；只发往凭据里记录的签发后端），再删除本地凭据；实现与 `iterx login --logout` 共用 login.mjs 的 logout()。
 * 同时清除 auth-check.json 校验缓存；登出后除 help/login/whoami/doctor 外的命令都返回 LOGIN_REQUIRED，需重新 `iterx login`。
 */
import { parse } from '../bridge/args.mjs';
import { logout } from './login.mjs';

export const command = {
  name: 'logout',
  summary: 'Sign out: revoke the CLI session server-side and delete local credentials',
  usage: 'iterx logout [--local] [--json]',
};

export async function run(ctx) {
  const { values } = parse(ctx.argv, { local: { type: 'boolean' } });
  return logout(ctx, Boolean(values.local));
}
