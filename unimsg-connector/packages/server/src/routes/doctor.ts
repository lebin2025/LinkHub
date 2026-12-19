/**
 * GET /api/doctor：把 `pnpm run doctor` 的自检能力暴露为只读 HTTP 接口（UX 评审 P1-9）。
 * 供账号页「一键自检」调用，让用户不进终端也能拿到与 CLI 同口径的 PASS/FAIL/SKIP 结论。
 *
 * 与既有两个入口的分工（三者共用 doctor/probes.ts 同一套探针，绝不另起第二套逻辑）：
 *  - CLI `pnpm run doctor`（src/doctor.ts）：证据最硬，支持 --platform 过滤与 --out 落盘取证；
 *  - GET /api/doctor/summary（routes/diagnostics.ts）：只读进程内状态，秒回、绝不出网；
 *  - 本接口：实时跑一轮探针（换 token / IMAP SEARCH 基线 / SMTP 登录自检，全部只读，
 *    绝不发送业务消息），真实模式下最慢可到 25s+（邮箱探针），前端要按慢接口处理。
 *
 * 安全约定：
 *  - 鉴权与其它 /api 业务路由一致：挂载点统一加 apiAuth（见 index.ts / 单测里的挂载方式）；
 *  - 探针输入 ProbeInput 里的密钥只在服务端内存中流转，绝不进响应；
 *    detail/hint 走与 CLI JSON 报告同一套邮箱脱敏（redactEmails）；
 *  - 单个探针抛错【不是 500】：FAIL / SKIP 都是合法自检结论（与 CLI 退出码语义一致），
 *    只有路由自身异常（输入装配 / 序列化挂了）才回 500。
 */
import { Router } from 'express';
import { Platform } from '@unimsg/shared';
import { config } from '../config';
import { accountIsolationEnabled, platformAccountOwner } from '../services/platformAccountIsolation';
import { getFeishuReceiveError, receiveEnabled, resolveIdentity } from '../services/identity';
import { usableIsolatedMail } from '../services/isolatedMailAccounts';
import { agentOnline, agentTokenFor } from '../services/wechatAgent';
import { dingtalkReceiveStatus } from '../services/dingtalkAccounts';
import { feishuAccountPollStatus } from '../services/feishuAccounts';
import { platformAccountScope } from '../services/platformAccountIsolation';
import { feishuPollerSnapshot } from '../stream/feishuUserPoller';
import { feishuUserAuth } from '../connectors/feishuUserAuth';
import { fetchUserChats, feishuChatTypesEnabled } from '../connectors/feishuUserReceive';
import {
  PROBE_TIMEOUT_MS,
  runProbes,
  type ProbeInput,
} from '../doctor/probes';
import { redactEmails, type CheckResult } from '../doctor/report';

/**
 * 组装探针输入 —— 与 CLI doctor.ts 的私有 collectProbeInput 保持同一口径。
 *
 * 为什么不直接 import：src/doctor.ts 是 CLI 入口，import 即执行 main()（会真跑一轮自检），
 * 且 collectProbeInput 未导出、该文件也不在本次改动白名单内。这里镜像的只是
 * 「从 config 拼 ProbeInput」这几行胶水，探针本体全部复用 runProbes；
 * 若 CLI 侧增改探针输入字段，这里必须同步。
 */
function collectProbeInput(): ProbeInput {
  const robotCodeRaw = (process.env.DINGTALK_ROBOT_CODE ?? '').trim();
  return {
    feishu: {
      appId: config.platforms.feishu.appId,
      appSecret: config.platforms.feishu.appSecret,
      baseUrl: config.platforms.feishu.baseUrl,
    },
    dingtalk: {
      appKey: config.platforms.dingtalk.appKey,
      appSecret: config.platforms.dingtalk.appSecret,
      robotCode: config.platforms.dingtalk.robotCode,
      robotCodeExplicit: robotCodeRaw.length > 0,
      aesToken: config.platforms.dingtalk.aesToken,
      aesKey: config.platforms.dingtalk.aesKey,
      stream: config.dingtalkStream,
      baseUrl: config.platforms.dingtalk.baseUrl,
    },
    mail: {
      accounts: config.mail.accounts,
      enabled: config.mail.enabled,
    },
    llm: {
      ready: config.llm.ready,
      provider: config.llm.provider,
      model: config.llm.model,
      endpoint: config.llm.endpoint,
      apiKey: config.llm.apiKey,
      minConfidence: config.llm.minConfidence,
      reason: config.llm.reason,
    },
    // config.runtime 的条目天然满足 PlatformProbeRuntime（多出的字段不会进探针结果）
    runtime: config.runtime,
    // 微信 RPA 桥：与 CLI 相同，doctor 会真的请求它的 /health（只读），确认模式与接收能力
    wechat: { bridgeUrl: config.platforms.wechat.bridgeUrl },
    // 本人身份策略：与 CLI 相同，只做只读探测（飞书 user token 读会话 / 钉钉 dws 版本与登录态）
    identity: {
      feishu: {
        policy: config.identity.feishu.policy,
        receiveEnabled: receiveEnabled(config.identity.feishu.policy, config.identity.feishu.receive),
      },
      dingtalk: {
        policy: config.identity.dingtalk.policy,
        receiveEnabled: receiveEnabled(config.identity.dingtalk.policy, config.identity.dingtalk.receive),
      },
    },
  };
}

/**
 * 与 doctor/report.ts 的 redactCheck 同一脱敏规则（该函数未导出、文件不在本次白名单内，
 * 故按同一逻辑在此复用导出的 redactEmails）：报告中绝不出现完整邮箱地址。
 */
function redactCheck(check: CheckResult): CheckResult {
  return {
    ...check,
    title: redactEmails(check.title),
    detail: redactEmails(check.detail),
    ...(check.hint !== undefined ? { hint: redactEmails(check.hint) } : {}),
  };
}

/** 探针编排意外抛错时压成的 FAIL 结论：自检失败是正常输出，绝不因此变成服务端 500 */
function internalFailCheck(e: unknown): CheckResult {
  const message = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim().slice(0, 200);
  return {
    group: 'env',
    id: 'doctor:internal',
    title: '自检执行异常',
    status: 'FAIL',
    detail: `探针编排抛错：${message || '未知错误'}`,
    hint: '先重试一次；若持续出现，把这条 detail 与后端日志提给维护者（单个探针应各自兜错，这里只兜编排层的意外）。',
  };
}

/**
 * 账号隔离档（线上分享版）的「一键自检」：只检查当前登录账号的个人收发链路，
 * 不跑桌面版机器人探针（线上没有机器人通道），也不发起任何出站请求。
 */
async function isolatedChecks(): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const push = (
    group: CheckResult['group'], id: string, title: string, status: CheckResult['status'], detail: string, hint?: string,
  ): void => {
    checks.push({ group, id, title, status, detail, ...(hint ? { hint } : {}) });
  };
  const owner = platformAccountOwner();
  push('env', 'account:login', '登录账号', owner ? 'PASS' : 'FAIL',
    owner ? '已登录：收件箱、授权与设置按本账号独立保存。' : '未识别到当前登录账号，请重新登录后再试。');

  let mails: Array<{ address?: string }> = [];
  try { mails = usableIsolatedMail(owner); } catch { mails = []; }
  if (mails.length > 0) {
    push(Platform.MAIL, 'mail:accounts', '邮箱账号', 'PASS',
      `本账号已绑定 ${mails.length} 个已验证邮箱（${mails.map((item) => item.address ?? '已绑定').join('、')}）。`);
  } else {
    push(Platform.MAIL, 'mail:accounts', '邮箱账号', 'SKIP', '本账号还没有绑定邮箱账号。',
      '到「连接账号 → 邮箱」添加并验证你的邮箱授权码。');
  }

  const identities: Array<[typeof Platform.FEISHU | typeof Platform.DINGTALK, string, string]> = [
    [Platform.FEISHU, '飞书本人身份（OAuth 授权）', '飞书'],
    [Platform.DINGTALK, '钉钉本人身份（设备码登录）', '钉钉'],
  ];
  for (const [platform, title, label] of identities) {
    let view: ReturnType<typeof resolveIdentity> | undefined;
    try { view = resolveIdentity(platform); } catch { view = undefined; }
    if (view?.user.linked) {
      push(platform, `${platform}:user-identity`, title, 'PASS', view.sendHint || `${label}本人账号已连接。`);
    } else {
      push(platform, `${platform}:user-identity`, title, 'SKIP', view?.user.hint || `${label}本人账号尚未连接。`,
        `到「连接账号 → ${label}」完成本人的${label}授权。`);
    }
  }

  // 收信通道运行态：授权成功 ≠ 正在收信（服务重启后轮询/订阅可能没恢复或握手失败）
  if (owner) {
    try {
      const feishuView = (() => { try { return resolveIdentity(Platform.FEISHU); } catch { return undefined; } })();
      if (feishuView?.user.linked) {
        const running = feishuAccountPollStatus(owner).running;
        const receiveError = getFeishuReceiveError();
        const snap = feishuPollerSnapshot(owner);
        const stats = snap?.lastResult
          ? `最近一轮：拉取 ${snap.lastResult.fetchedChats} 个会话 / ${snap.lastResult.fetchedMessages} 条消息，新入库 ${snap.lastResult.added} 条，跳过 ${snap.lastResult.skipped} 条${snap.lastError ? `；本轮报错：${snap.lastError}` : ''}`
          : '尚未完成过一轮轮询';
        const lastOk = snap?.lastOkAt ? `；上次成功 ${Math.max(0, Math.round((Date.now() - snap.lastOkAt) / 1000))} 秒前` : '';
        if (receiveError) {
          push(Platform.FEISHU, 'feishu:receive', '飞书收信通道', 'FAIL',
            `飞书收信轮询报错：${receiveError}（${stats}）`,
            '按上面报错处理：权限不足需在飞书开放平台开通对应「用户身份权限」并发布应用版本后重新授权；令牌失效请重新连接飞书本人账号。');
        } else if (running) {
          push(Platform.FEISHU, 'feishu:receive', '飞书收信通道', 'PASS',
            `本账号的飞书消息轮询正在运行${lastOk}；${stats}。`);
        } else {
          push(Platform.FEISHU, 'feishu:receive', '飞书收信通道', 'FAIL',
            `本账号已授权飞书，但收信轮询没有在运行（常见于服务重启后未恢复）；${stats}${lastOk}。`,
            '点「刷新状态」或重新授权一次；系统每 30 秒也会自动重试拉起。');
        }
        // 实时验证会话枚举：确认能否列出「单聊」和群（私聊收不到多半是单聊没被列出）
        try {
          const probe = await Promise.race([
            platformAccountScope(owner, async () => {
              const token = await feishuUserAuth().accessToken();
              const res = await fetchUserChats(token, { baseUrl: config.platforms.feishu.baseUrl, maxChats: 300 });
              return {
                total: res.chats.length,
                p2p: res.chats.filter((c) => c.chatMode === 'p2p').length,
                group: res.chats.filter((c) => c.chatMode && c.chatMode !== 'p2p').length,
                degraded: !feishuChatTypesEnabled(),
              };
            }),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('请求超时（8 秒）')), 8000)),
          ]);
          push(Platform.FEISHU, 'feishu:chat-list', '飞书会话枚举（实时）',
            probe.p2p > 0 ? 'PASS' : 'FAIL',
            `当前能列出 ${probe.total} 个会话（单聊 ${probe.p2p} / 群 ${probe.group}）`
              + `${probe.degraded ? '；已降级为不带 types 的群列表（单聊枚举不可用）' : ''}。`,
            probe.p2p === 0
              ? '没有列出任何单聊会话，所以别人私聊你时轮询抓不到。请把这条自检结果截图发给开发者。'
              : undefined);
        } catch (e) {
          push(Platform.FEISHU, 'feishu:chat-list', '飞书会话枚举（实时）', 'FAIL',
            `读取飞书会话列表失败：${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const ding = dingtalkReceiveStatus();
      if (ding.state !== 'not_linked') {
        push(Platform.DINGTALK, 'dingtalk:receive', '钉钉收信通道',
          ding.state === 'running' ? 'PASS' : ding.state === 'pending' ? 'SKIP' : 'FAIL',
          ding.hint);
      }
    } catch {
      // 读取通道状态失败不阻断其它自检项
    }
  }

  try {
    const token = owner ? agentTokenFor(owner) : '';
    if (token && agentOnline(token)) {
      push(Platform.WECHAT, 'wechat:agent', '微信助手', 'PASS', '本账号的微信助手在线，可收发个人微信消息。');
    } else {
      push(Platform.WECHAT, 'wechat:agent', '微信助手', 'SKIP', '本账号的微信助手当前不在线。',
        '到「连接账号 → 微信」按引导在你自己的电脑上启动微信助手。');
    }
  } catch {
    push(Platform.WECHAT, 'wechat:agent', '微信助手', 'SKIP', '暂时无法读取微信助手状态。');
  }

  if (config.llm.ready) {
    push('llm', 'llm:config', 'AI 模型（可选）', 'PASS',
      `已配置：${config.llm.provider || 'openai'} · ${config.llm.model || '默认模型'}（只检查配置存在，不发起外部请求）。`);
  } else {
    push('llm', 'llm:config', 'AI 模型（可选）', 'SKIP', '未配置 AI 模型，AI 辅助会走本地规则，不影响收发。',
      '需要 AI 草稿可到「连接账号 → 高级配置 → AI 模型（可选）」填写。');
  }

  const dataDir = (process.env.DATA_DIR ?? '').trim();
  push('env', 'storage:data-dir', '数据目录', dataDir ? 'PASS' : 'FAIL',
    dataDir ? '已配置独立数据目录，账号、消息与配置保存在服务器数据卷。' : '未配置独立数据目录（DATA_DIR），重启后数据可能丢失。');
  return checks;
}

/** 依赖注入点：生产默认用与 CLI 相同的 runProbes；单测传抛错桩验证「探针失败不 500」 */
export interface DoctorRouterDeps {
  runProbes?: typeof runProbes;
}

export function doctorRouter(deps: DoctorRouterDeps = {}): Router {
  const runProbesImpl = deps.runProbes ?? runProbes;
  const r = Router();

  r.get('/doctor', async (_req, res) => {
    try {
      const generatedAt = new Date().toISOString();
      let checks: CheckResult[];
      if (accountIsolationEnabled()) {
        // 账号隔离档：按当前登录账号检查个人收发链路（纯本地状态，不出网）
        try {
          checks = (await isolatedChecks()).map(redactCheck);
        } catch (e) {
          checks = [internalFailCheck(e)];
        }
      } else {
        try {
          // 与 CLI main() 同参：8s 通用超时；邮箱 25s / 大模型 20s 由 runProbes 内部默认值接管
          const { checks: probeChecks } = await runProbesImpl(collectProbeInput(), {
            timeoutMs: PROBE_TIMEOUT_MS,
          });
          checks = probeChecks.map(redactCheck);
        } catch (e) {
          // 关键语义：探针层抛错（个别探针没兜住）压成 FAIL 照常返回，绝不 500
          checks = [internalFailCheck(e)];
        }
      }
      // 环境画像类接口按敏感口径处理：不落任何中间缓存
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, data: { generatedAt, checks } });
    } catch (e) {
      // 走到这里才是「路由自身异常」（输入装配 / 响应序列化挂了），与其它路由一致回 500 JSON
      const message = e instanceof Error ? e.message : String(e);
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error: `自检接口异常：${message}` });
      }
    }
  });

  return r;
}
