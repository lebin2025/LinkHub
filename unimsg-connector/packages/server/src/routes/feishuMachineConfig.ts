/**
 * 账号隔离档「管理员整机飞书配置」：管理员填一次 App ID/Secret，写入服务端
 * linkhub-config.json（重启后仍在）并即时刷新运行时，使全员账号 configured=true，
 * 员工只需本人 OAuth 授权、不用各自填凭据。
 *
 * - 仅账号隔离档可用；非隔离档请用「高级配置」弹窗。
 * - 需登录（由 app.ts 在 apiAuth 之后挂载）。隔离档所有账号平权，文案标注「管理员」由现场角色区分。
 * - 安全：.env 显式值优先——若 FEISHU_APP_ID/SECRET 已在部署环境设置，GUI 不覆盖其配置。
 * - 密钥绝不明文回显：appId 只给脱敏值，secret 只回是否配置。
 */
import { Router, type Request, type Response } from 'express';
import { Platform } from '@unimsg/shared';
import { config, monorepoRoot, refreshRuntime } from '../config';
import { accountIsolationEnabled } from '../services/platformAccountIsolation';
import {
  applyConfigPatch, isLocalAppliedEnvValue, localConfigFilePath, readLocalConfig, writeLocalConfigFile,
} from '../services/localConfig';

interface MachineConfigView {
  configured: boolean;
  appId: string;
  hasSecret: boolean;
  redirectUri: string;
  managedByEnv: boolean;
}

function maskAppId(value: string): string {
  if (!value) return '';
  if (value.length <= 8) return value.slice(0, 2) + '***';
  return value.slice(0, 6) + '***' + value.slice(-4);
}

/**
 * 部署环境里显式写的飞书凭据才算「环境变量托管」。
 * 注意：启动时本地 linkhub-config.json 会被合并进 process.env（见 applyLocalConfigToEnv），
 * 那种值不是运维写死的 env，重启后不能据此把管理员页面锁成只读，否则会自锁。
 */
function managedByEnv(): boolean {
  const envSet = (key: string): boolean => {
    const value = (process.env[key] ?? '').trim();
    return Boolean(value) && !isLocalAppliedEnvValue(key, value);
  };
  return envSet('FEISHU_APP_ID') || envSet('FEISHU_APP_SECRET');
}

function view(): MachineConfigView {
  const appId = config.platforms.feishu.appId;
  return {
    configured: Boolean(appId && config.platforms.feishu.appSecret),
    appId: maskAppId(appId),
    hasSecret: Boolean(config.platforms.feishu.appSecret),
    redirectUri: config.feishuAuth.redirectUri,
    managedByEnv: managedByEnv(),
  };
}

function notAvailable(res: Response): void {
  res.status(404).json({ ok: false, error: '这个版本不提供这项功能。' });
}

export function feishuMachineConfigRouter() {
  const r = Router();

  r.get('/feishu/machine-config', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!accountIsolationEnabled()) { notAvailable(res); return; }
    res.json({ ok: true, data: view() });
  });

  r.post('/feishu/machine-config', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!accountIsolationEnabled()) { notAvailable(res); return; }
    const user = (req as unknown as { user?: { id?: string } }).user;
    if (!user?.id) { res.status(401).json({ ok: false, error: '请先登录' }); return; }

    const appId = String((req.body as { appId?: unknown } | undefined)?.appId ?? '').trim();
    const appSecret = String((req.body as { appSecret?: unknown } | undefined)?.appSecret ?? '').trim();
    if (!appId || !appSecret) { res.status(400).json({ ok: false, error: 'App ID 和 App Secret 都要填。' }); return; }
    if (appId.length > 128 || appSecret.length > 512) {
      res.status(400).json({ ok: false, error: '内容太长了，请检查是否粘贴错。' });
      return;
    }

    // .env 显式值优先：GUI 不能覆盖运维在部署环境写的凭据。
    if (managedByEnv()) {
      res.status(400).json({
        ok: false,
        error: '飞书应用凭据已在服务器环境变量中配置，请直接联系部署人员修改 .env，本页无法覆盖。',
      });
      return;
    }

    try {
      const local = readLocalConfig(monorepoRoot);
      const result = applyConfigPatch(local.config, {
        platforms: { feishu: { appId, appSecret } },
      });
      if (result.errors.length > 0) {
        res.status(400).json({ ok: false, error: result.errors.join('；') });
        return;
      }
      writeLocalConfigFile(localConfigFilePath(monorepoRoot), result.config);

      // 即时生效：更新内存里的整机凭据并刷新运行时画像，无需重启。
      // feishuUserAuth() 每次都读 config.platforms.feishu，凭据变化会使其缓存 key 失效。
      config.platforms.feishu.appId = appId;
      config.platforms.feishu.appSecret = appSecret;
      refreshRuntime(Platform.FEISHU);

      res.json({ ok: true, data: view() });
    } catch (e) {
      res.status(500).json({ ok: false, error: `保存失败：${e instanceof Error ? e.message : String(e)}` });
    }
  });

  return r;
}
