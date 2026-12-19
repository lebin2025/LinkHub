/**
 * 本地应用配置 HTTP 接口（白号 P0：不手改 .env 也能填平台凭据 / 切身份模式 / 切运行模式）。
 *
 *  - GET /api/app-config：脱敏视图（密钥只给 configured + 末 4 位；缺的给环境变量名；标来源 env/local/none）
 *  - PUT /api/app-config：部分更新 → 写 DATA_DIR/linkhub-config.json（原子写、chmod 600）
 *
 * 安全：
 *  - 绝不返回任何密钥明文（secret 只回末 4 位）；
 *  - 显式 .env 值优先：GUI 不能覆盖运维已写的 env，这些键会在响应里列入 ignoredByEnv；
 *  - 身份策略和微信模式即时生效，应用凭据等静态设置按启动基线判断是否需要重启。
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { basename } from 'node:path';
import { Platform } from '@unimsg/shared';
import { config, envFileSnapshot, monorepoRoot, refreshRuntime } from '../config';
import { reconcileIdentityChannels } from '../services/identityChannels';
import { refreshDingtalkGroupWatch } from '../services/dingtalkAccounts';
import {
  applyConfigPatch,
  applyLocalWechatMode,
  buildAppConfigView,
  computeRestartRequired,
  isLocalAppliedEnvValue,
  localConfigFilePath,
  readLocalConfig,
  updateWechatModeBaseline,
  writeLocalConfigFile,
  type LocalConfig,
} from '../services/localConfig';
import { resolveLlmRuntime } from '../config/runtime';

function sendError(res: Response, status: number, message: string): void {
  res.status(status).json({ ok: false, error: message });
}

/**
 * 身份策略「热应用」（白号最顺路径）：登录前把 identity.dingtalk='user' 直接写入运行中的 config，
 * 使 identityChannelsReal / resolveIdentity 立刻按「仅本人身份」工作（无需重启）。
 * 返回已生效的身份策略键。
 */
function hotApplyIdentity(local: LocalConfig, changedKeys: string[]): string[] {
  const applied: string[] = [];
  const identityKeys = changedKeys.filter((key) => key.startsWith('identity.'));
  for (const key of identityKeys) {
    if (key === 'identity.feishu') {
      if ((process.env.FEISHU_IDENTITY ?? '').trim()) continue; // env 显式优先
      const value = local.identity?.feishu;
      if (value) {
        config.identity.feishu.policy = value;
        applied.push(key);
      }
    } else if (key === 'identity.dingtalk') {
      if ((process.env.DINGTALK_IDENTITY ?? '').trim()) continue;
      const value = local.identity?.dingtalk;
      if (value) {
        config.identity.dingtalk.policy = value;
        applied.push(key);
      }
    } else if (key === 'identity.userReceive') {
      const value = local.identity?.userReceive;
      if (typeof value !== 'boolean') continue;
      const feishuEnv = (process.env.FEISHU_USER_RECEIVE ?? '').trim();
      const dingtalkEnv = (process.env.DINGTALK_USER_RECEIVE ?? '').trim();
      if (feishuEnv) config.identity.feishu.receive = feishuEnv === 'true' || feishuEnv === '1';
      else config.identity.feishu.receive = value;
      if (dingtalkEnv) config.identity.dingtalk.receive = dingtalkEnv === 'true' || dingtalkEnv === '1';
      else config.identity.dingtalk.receive = value;
      applied.push(key);
    }
  }
  if (applied.length > 0) {
    // 立刻让接收通道协调器按新身份对齐（无需等重启/兜底定时器）
    reconcileIdentityChannels('身份设置热应用');
  }
  return applied;
}

/**
 * 「接收普通发言的群」热应用（个人身份收信筛选，改完不用重启）：
 *  - 飞书：轮询器每轮直接读 config.identity.feishu.groupIds，更新即生效；
 *  - 钉钉：更新 config 后让已启动的订阅按新群列表重建（未登录的账号下次登录自然使用新列表）。
 */
function hotApplyGroupWatch(local: LocalConfig, changedKeys: string[]): string[] {
  const applied: string[] = [];
  if (changedKeys.includes('platforms.feishu.watchGroups')) {
    config.identity.feishu.groupIds = (local.platforms?.feishu?.watchGroups ?? '')
      .split(/[,，\s]+/u).map((v) => v.trim()).filter((v) => /^oc_[\w-]+$/.test(v));
    applied.push('platforms.feishu.watchGroups');
  }
  if (changedKeys.includes('platforms.dingtalk.watchGroups')) {
    config.identity.dingtalk.groupIds = [...new Set((local.platforms?.dingtalk?.watchGroups ?? '')
      .split(/[,，\s]+/u).filter((id) => /^[a-zA-Z0-9_][a-zA-Z0-9_+./=-]{2,255}$/.test(id)))].slice(0, 5);
    refreshDingtalkGroupWatch();
    applied.push('platforms.dingtalk.watchGroups');
  }
  return applied;
}

/**
 * 「AI 模型（可选）」热应用：把本地配置里的 llm.* 合并进解析用的 env（显式 env 优先），
 * 重新计算 config.llm —— LlmService 每次调用读最新 config.llm，所以保存后不用重启即可生效。
 */
function hotApplyLlm(local: LocalConfig, changedKeys: string[]): string[] {
  const keys = changedKeys.filter((key) => key.startsWith('llm.'));
  if (keys.length === 0) return [];
  const env: NodeJS.ProcessEnv = { ...process.env };
  const explicit = (key: string): string => {
    const value = (env[key] ?? '').trim();
    return value && !isLocalAppliedEnvValue(key, value) ? value : '';
  };
  const llm = local.llm ?? {};
  const pick = (envKey: string, localValue: string | undefined): string => explicit(envKey) || (localValue ?? '').trim();
  env.LLM_PROVIDER = pick('LLM_PROVIDER', llm.provider);
  env.LLM_API_KEY = pick('LLM_API_KEY', llm.apiKey);
  env.LLM_ENDPOINT = pick('LLM_ENDPOINT', llm.baseUrl);
  env.LLM_BASE_URL = explicit('LLM_BASE_URL');
  env.LLM_MODEL = pick('LLM_MODEL', llm.model);
  const next = resolveLlmRuntime(env);
  Object.assign(config.llm, next, { apiKey: (env.LLM_API_KEY ?? '').trim() });
  return keys;
}

export function appConfigRouter(guard?: RequestHandler) {
  const r = Router();

  r.get('/app-config', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const envFile = envFileSnapshot();
      const view = buildAppConfigView({
        monorepoRoot,
        env: process.env,
        // P3：认证接口只给 basename（与公开 health 一致）
        envFile: envFile ? { path: '.env', mtime: envFile.mtime } : null,
      });
      res.json({ ok: true, data: view });
    } catch (e) {
      sendError(res, 500, `读取本地配置失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });

  // 所有平台、身份和模型设置都影响整台机器。
  r.put('/app-config', ...(guard ? [guard] : []), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body;
    try {
      const local = readLocalConfig(monorepoRoot);
      if (local.error) {
        // 文件损坏：仍然允许写入（覆盖修复），但提示用户
        console.warn(`[unimsg] ${local.error}`);
      }
      const result = applyConfigPatch(local.config, body);
      // 用户显式修改身份策略 → 清掉「登录成功后自动启用」标记（注销时不再自动回退用户手写的 user）
      if (result.changedKeys.includes('identity.dingtalk') && result.config.identity) {
        delete result.config.identity.dingtalkAutoApplied;
      }
      if (result.errors.length > 0) {
        sendError(res, 400, result.errors.join('；'));
        return;
      }
      if (result.changedKeys.length === 0 && result.ignoredByEnv.length === 0) {
        sendError(res, 400, '没有需要保存的配置项（请提供 identity / platforms / modes / llm 下的字段）');
        return;
      }
      const file = localConfigFilePath(monorepoRoot);
      let mtime: string | undefined;
      if (result.changedKeys.length > 0) {
        mtime = writeLocalConfigFile(file, result.config).mtime;
      }
      const effective = result.changedKeys.length > 0;
      const warnings: string[] = [];
      if (result.ignoredByEnv.length > 0) {
        warnings.push(
          `以下配置已在 .env 显式设置，GUI 修改不会生效（如需改请直接改 .env 并重启）：${result.ignoredByEnv.join(' / ')}`,
        );
      }
      if (!effective && result.ignoredByEnv.length > 0) {
        res.json({
          ok: true,
          data: {
            saved: false,
            hotApplied: false,
            restartRequired: false,
            changedKeys: [],
            hotAppliedKeys: [],
            ignoredByEnv: [...new Set(result.ignoredByEnv)],
            warnings,
            message: '这些配置都来自 .env 显式设置，本次没有写入本地文件。',
            settingsFile: { path: basename(file), mtime: mtime ?? null },
          },
        });
        return;
      }
      const hotAppliedKeys = hotApplyIdentity(result.config, result.changedKeys);
      hotAppliedKeys.push(...hotApplyGroupWatch(result.config, result.changedKeys));
      hotAppliedKeys.push(...hotApplyLlm(result.config, result.changedKeys));
      const wechatMode = result.config.modes?.wechat;
      if (result.changedKeys.includes('modes.wechat') && applyLocalWechatMode(wechatMode)) {
        refreshRuntime(Platform.WECHAT);
        updateWechatModeBaseline(wechatMode);
        hotAppliedKeys.push('modes.wechat');
      }
      const staticKeys = result.changedKeys.filter((key) => !key.startsWith('identity.') && !hotAppliedKeys.includes(key));
      const restartRequired = staticKeys.length > 0 ? computeRestartRequired(monorepoRoot, process.env) : false;
      res.json({
        ok: true,
        data: {
          saved: true,
          hotApplied: hotAppliedKeys.length > 0,
          hotAppliedKeys,
          restartRequired,
          changedKeys: result.changedKeys,
          staticKeys,
          ignoredByEnv: [...new Set(result.ignoredByEnv)],
          warnings,
          message: restartRequired
            ? '已保存到本地配置。请重新打开 LinkHub 以应用需要重启的配置。'
            : hotAppliedKeys.length > 0
              ? '配置已保存并立即生效。'
              : '已保存到本地配置（与启动基线一致，无需重启）。',
          settingsFile: { path: basename(file), mtime: mtime ?? null },
          savedAt: new Date().toISOString(),
        },
      });
    } catch (e) {
      sendError(res, 500, `保存本地配置失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });

  return r;
}

/** 供其它路由/doctor 使用：当前进程实际使用的配置来源提示（不含密钥） */
export function configSourcesHint(): string {
  const file = localConfigFilePath(monorepoRoot);
  return `本地配置：${file}；.env 显式值优先（${config.port} 端口实例）`;
}
