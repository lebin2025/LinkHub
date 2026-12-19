/**
 * 一个 LinkHub 用户一份钉钉授权、一个接收器。仅在账号隔离档启用。
 * 服务首次启动只恢复曾在该目录完成授权的用户；新用户在发起登录后加入。
 * 真实 token 始终由 dws 保管，不从机器档案导入、不写入 LinkHub 消息库。
 */
import { config } from '../config';
import { dingtalkPersonalClient, disposeDingtalkAccounts, scopedDingtalkReady } from '../connectors/dingtalkPersonal';
import { DingtalkPersonalStream } from '../stream/dingtalkPersonalStream';
import type { MessageService } from './message';
import { autoImportDingtalkHistory, dingtalkHistoryBackfillHours } from './dingtalkHistory';
import {
  dingtalkAccountAvailable, dingtalkAccountScope, dingtalkAccountsEnabled,
  currentDingtalkOwner, hasDingtalkBinding, requireDingtalkOwner,
} from './dingtalkAccountContext';

export { dingtalkAccountScope, dingtalkAccountsEnabled, currentDingtalkOwner } from './dingtalkAccountContext';
export { scopedDingtalkReady as dingtalkAccountReady } from '../connectors/dingtalkPersonal';

type Account = {
  ownerId: string;
  stream?: DingtalkPersonalStream;
  startFailed?: boolean;
  /** 本次登录周期是否已触发过历史回填（退出/失效后重置） */
  historyTriggered?: boolean;
  /** stream 创建时间：长时间 pending（订阅握手没完成）时自动重建 */
  streamStartedAt?: number;
  tail: Promise<void>;
};
const accounts = new Map<string, Account>();
let service: MessageService | undefined;
let healthTimer: NodeJS.Timeout | undefined;

export interface DingtalkReceiveStatus {
  state: 'disabled' | 'not_linked' | 'pending' | 'running' | 'failed';
  canReceive: boolean;
  hint: string;
}

/** 只对当前会话读取订阅证据；不因登录成功、进程已启动或其他账号有流量而报可收。 */
export function dingtalkReceiveStatus(): DingtalkReceiveStatus {
  const ownerId = currentDingtalkOwner();
  if (ownerId && (config.identity.dingtalk.receive === false || config.identity.dingtalk.eventKinds.length === 0)) {
    return { state: 'disabled', canReceive: false, hint: '此服务已关闭钉钉收信。请联系部署者开启本人消息接收，再刷新状态。' };
  }
  if (!ownerId || !scopedDingtalkReady()) {
    return { state: 'not_linked', canReceive: false, hint: '请先在「连接账号」中授权自己的钉钉账号。' };
  }

  const account = accounts.get(ownerId);
  const result = account?.startFailed ? 'exited' : account?.stream?.receiverState() ?? 'pending';
  const verify = config.identity.dingtalk.eventKinds.includes('all-direct')
    ? '可请同事发一条私聊，到收件箱查看。' : '可请同事在已订阅的会话里发消息验证。';
  if (result === 'running') {
    return { state: 'running', canReceive: true, hint: '本账号的钉钉消息订阅已就绪。' + verify };
  }
  if (result === 'pending') {
    return { state: 'pending', canReceive: false, hint: '已授权，正在等待钉钉确认收信。请稍后刷新状态。' + verify };
  }

  // 不拼接 CLI 的 stdout、stderr、路径、错误对象或订阅标识。
  const hints = {
    'permission': '钉钉拒绝了收信权限。请联系企业管理员确认已开放本人消息订阅和 CLI 访问，再刷新状态。',
    'not-logged-in': '钉钉订阅授权已失效。请在「连接账号」中重新授权自己的钉钉账号。',
    'not-installed': '钉钉接收工具不可用。请联系部署者检查官方工具的安装，再刷新状态。',
    'ingest-error': '收到钉钉事件，但未能存入收件箱。请联系部署者检查服务存储后再试。',
    'exited': '钉钉收信中断，系统会自动重试。请稍后刷新状态；若仍未恢复，请联系部署者检查网络和收信服务。',
  };
  return { state: 'failed', canReceive: false, hint: hints[result] };
}

function getAccount(): Account {
  const ownerId = requireDingtalkOwner();
  const existing = accounts.get(ownerId);
  if (existing) return existing;
  const account: Account = { ownerId, tail: Promise.resolve() };
  accounts.set(ownerId, account);
  dingtalkPersonalClient().setLoginFinishedHandler(() => {
    if (accounts.get(ownerId) === account) void reconcile(account, true);
  });
  return account;
}

function serialize<T>(account: Account, action: () => Promise<T>): Promise<T> {
  const next = account.tail.then(() => dingtalkAccountScope(account.ownerId, action));
  account.tail = next.then(() => undefined, () => undefined);
  return next;
}

async function stopStream(account: Account): Promise<void> {
  const stream = account.stream;
  account.stream = undefined;
  account.streamStartedAt = undefined;
  account.startFailed = false;
  if (stream) await stream.stop();
}

async function reconcile(account: Account, force = false): Promise<void> {
  await serialize(account, async () => {
    if (!service || accounts.get(account.ownerId) !== account
      || !dingtalkAccountAvailable() || !hasDingtalkBinding(account.ownerId)) {
      return stopStream(account);
    }
    const client = dingtalkPersonalClient();
    const status = await client.authStatus({ force });
    if (!status.authenticated || !scopedDingtalkReady()) {
      account.historyTriggered = false;
      return stopStream(account);
    }
    account.startFailed = false;
    if (config.identity.dingtalk.receive === false
      || config.identity.dingtalk.eventKinds.length === 0) return stopStream(account);
    // 登录成功/启动后自动补一次最近 N 小时历史（DINGTALK_HISTORY_BACKFILL_HOURS>0 时），
    // 与实时事件订阅相互独立；失败只记日志，不影响收信。收信关闭时不自动回填（可用接口手动导）。
    if (dingtalkHistoryBackfillHours() > 0 && !account.historyTriggered && service) {
      account.historyTriggered = true;
      void autoImportDingtalkHistory(service, account.ownerId);
    }
    if (account.stream) return;
    await client.getSelfOpenDingtalkId().catch(() => undefined);
    if (!service || accounts.get(account.ownerId) !== account || !scopedDingtalkReady()) return;
    // 「高级配置 → 钉钉 → 接收普通发言的群」：留空默认收所有群的普通发言（加 all-group 订阅）；
    // 填了则只给这些群开普通发言订阅（group），其他群仍只会收到 at-me（@我）。
    const watchGroups = config.identity.dingtalk.groupIds;
    const kinds = watchGroups.length > 0
      ? config.identity.dingtalk.eventKinds.filter((kind) => kind !== 'all-group')
      : [...new Set([...config.identity.dingtalk.eventKinds, 'all-group'])];
    const stream = new DingtalkPersonalStream(service, {
      profile: '', groupIds: watchGroups, kinds, ownerId: account.ownerId,
      log: () => {}, warn: () => console.warn('[dingtalk-user] 独立账号订阅异常，请检查钉钉连接状态'),
    });
    stream.start();
    account.stream = stream;
    account.streamStartedAt = Date.now();
  }).catch(() => {
    if (accounts.get(account.ownerId) === account) account.startFailed = true;
    console.warn('[dingtalk-user] 无法更新独立钉钉连接，稍后重试');
  });
}

/** 身份状态路由在登录成功后请求对齐；不靠浏览器轮询才能启动监听。 */
export function syncCurrentDingtalkAccount(): void {
  if (!dingtalkAccountsEnabled() || !service) return;
  const account = getAccount();
  if (account.stream !== undefined || hasDingtalkBinding(account.ownerId)) void reconcile(account);
}

export async function loginDingtalkAccount(force: boolean) {
  const account = getAccount();
  return serialize(account, async () => {
    await stopStream(account);
    return dingtalkPersonalClient().startLogin('device', { force });
  });
}

export async function logoutDingtalkAccount(): Promise<void> {
  const account = getAccount();
  await serialize(account, async () => {
    await stopStream(account);
    account.historyTriggered = false;
    await dingtalkPersonalClient().logout();
  });
}

export function startDingtalkAccounts(svc: MessageService, ownerIds: readonly string[]): void {
  if (!dingtalkAccountsEnabled() || !dingtalkAccountAvailable()) return;
  service = svc;
  for (const id of new Set(ownerIds)) {
    if (!id || !hasDingtalkBinding(id)) continue;
    dingtalkAccountScope(id, () => { void reconcile(getAccount(), true); });
  }
  if (healthTimer) return;
  healthTimer = setInterval(() => {
    for (const account of accounts.values()) {
      // 订阅长时间停在 pending（握手一直没完成）→ 主动重建，避免重启后收信卡死
      if (account.stream) {
        const state = account.stream.receiverState();
        if (state === 'pending' && Date.now() - (account.streamStartedAt ?? 0) > 90_000) {
          void stopStream(account).then(() => {
            if (accounts.get(account.ownerId) === account) return reconcile(account, true);
          }).catch(() => undefined);
        }
        continue;
      }
      if (hasDingtalkBinding(account.ownerId)) void reconcile(account, true);
    }
  }, 45_000);
  healthTimer.unref?.();
}

/** 高级配置里改了「接收普通发言的群」后热应用：按新群列表重建每个已启动的钉钉订阅。 */
export function refreshDingtalkGroupWatch(): void {
  for (const account of [...accounts.values()]) {
    if (!account.stream) continue;
    void stopStream(account)
      .then(() => { if (accounts.get(account.ownerId) === account) return reconcile(account, true); })
      .catch(() => console.warn('[dingtalk-user] 应用新的群筛选设置失败，稍后会自动重试'));
  }
}

export async function stopDingtalkAccounts(): Promise<void> {
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = undefined;
  service = undefined;
  const active = [...accounts.values()];
  accounts.clear();
  await Promise.all(active.map((account) => serialize(account, () => stopStream(account))));
  disposeDingtalkAccounts();
}
