/**
 * 「连接账号」授权中心（个人版首启向导）。
 *
 * 列出各平台的官方开通入口，只展开用户正在设置的平台。
 *
 * 复用边界（不在本页重复实现）：
 *  - 钉钉本人身份 → 现有 PersonalIdentityModal（浏览器登录 / 设备码 + 倒计时）；
 *  - 飞书 OAuth → 现有 useFeishuOAuth（回跳反馈 / 弹窗被拦截兜底）；
 *  - .env 改动需重启 → 现有 checkEnvRestart 判定；
 *  - 管理员清单 / 命令 → 后端 onboarding.actions 下发，前端只负责复制或打开展示。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { App as AntApp, Alert, Button, Modal, Popconfirm, Skeleton, Tag, Typography } from 'antd';
import {
  CheckCircleOutlined,
  CopyOutlined,
  DingdingOutlined,
  ExportOutlined,
  GlobalOutlined,
  LinkOutlined,
  MailOutlined,
  ReloadOutlined,
  RocketOutlined,
  DownloadOutlined,
  SettingOutlined,
  WechatOutlined,
} from '@ant-design/icons';
import { useConnectionAccess } from '../../hooks/useConnectionAccess';
import { getSession, useSession } from '../../services/session';
import { mailReceiveViews, PlatformSetupGuide } from './PlatformSetupGuide';
import { useAppState } from '../../hooks/useAppState';
import { Platform } from '../../types';
import type {
  AppConfigSaveResult,
  MailAccountView,
  OnboardingAction,
  OnboardingStep,
  OnboardingView,
} from '../../services/api';
import { services, store } from '../../store';
import { checkEnvRestart } from '../../utils/envRestart';
import {
  displayMailAddress,
  dwsSourceLabel,
  ONBOARDING_STATE_META,
  CONNECT_STEP_ORDER,
  sortOnboardingSteps,
} from '../../utils/onboarding';
import { PersonalIdentityModal } from '../accounts/PersonalIdentityModal';
import { FeishuOAuthHelp } from '../accounts/FeishuOAuthHelp';
import { useFeishuOAuth } from '../accounts/useFeishuOAuth';
import { MailAccountForm } from './MailAccountForm';
import { HistoryImportPanel } from './HistoryImportPanel';
import { mailProviderLabel } from './mailProviders';
import { AppConfigModal } from './AppConfigModal';
import { RestartNotice } from './RestartNotice';
import { ConnectionDiagnostics } from './ConnectionDiagnostics';
import { interpretAppConfigSave } from './appConfigResult';
import {
  humanizeMissingKeys,
  type AppConfigGroup,
} from './appConfigFields';
import './connect-apple.css';

const STEP_ICON: Record<string, ReactNode> = {
  mail: <MailOutlined />,
  dingtalk: <DingdingOutlined />,
  feishu: <RocketOutlined />,
  wechat: <WechatOutlined />,
};

const PLATFORM_SETUP = {
  mail: { entry: { label: '打开 QQ 邮箱', url: 'https://mail.qq.com/' } },
  dingtalk: {
    entry: { label: '打开钉钉开发者后台', url: 'https://open-dev.dingtalk.com/' },
  },
  feishu: { entry: { label: '打开飞书开发者后台', url: 'https://open.feishu.cn/app' } },
  wechat: { entry: { label: '下载 Windows 微信', url: 'https://pc.weixin.qq.com/' } },
};

/** 后端 managers 清单里的「管理员项」：前端只展示/复制，不引导普通用户去改企业后台 */
function stepOwnerNote(step: OnboardingStep): string | undefined {
  if (step.state === 'needs_admin') return '请管理员按下方说明开通。';
  if (step.state === 'needs_install') return '在使用 LinkHub 的电脑上完成设置后，点「刷新状态」。';
  return undefined;
}

export function ConnectPage() {
  const session = useSession();
  const { role, canConfigure, retry } = useConnectionAccess();
  const navigate = useNavigate();
  // 权限复核时不要整页清空（否则页面会闪一下变空白）：保留上一次已知角色
  const lastRoleRef = useRef(role);
  if (role !== 'pending') lastRoleRef.current = role;
  const shownRole = role === 'pending' ? lastRoleRef.current : role;
  if (shownRole === 'review') return (
    <div className="page connect-page">
      <header className="page__head connect-page__head"><h1 className="page__title">体验消息收发</h1></header>
      <Alert type="info" showIcon message="这里只能收发模拟消息"
        description="请用示例内容练习。不要填写真实账号或密钥。" />
      <div className="connect-card">
        <h3>用两台设备试一试</h3><p>两台设备登录同一评审账号。在一台上点「模拟来信」并填个编号，在另一台的收件箱里找到它，回复并加入待办。</p>
        <h3>想用真实账号？</h3><p>请在正式版连接测试账号，按使用说明核对双方收到的消息。</p>
      </div>
    </div>
  );
  if (shownRole === 'pending') return <div className="page connect-page" role="status">正在确认连接权限…</div>;
  if (!canConfigure) return (
    <div className="page connect-page">
      <header className="page__head connect-page__head"><h1 className="page__title">连接账号</h1></header>
      <Alert
        type="info" showIcon
        message={shownRole === 'member' ? '请用主人账号连接平台' : '暂时无法确认当前账号的连接权限'}
        description={shownRole === 'member'
          ? '你是本机成员。点左下角头像切换到主人账号，或请机主帮你连接。'
          : '先点「重新检测权限」。如果登录已过期，请重新登录。'}
      />
      <div className="connect-card__actions">
        <Button type="primary" onClick={() => navigate('/inbox')}>返回收件箱</Button>
        <Button onClick={() => navigate('/login?add=1')}>{shownRole === 'member' ? '登录主人账号' : '重新登录'}</Button>
        <Button onClick={retry}>重新检测权限</Button>
      </div>
    </div>
  );
  return <ConnectSetup key={JSON.stringify([session?.user.id, role])} owner={shownRole === 'owner'} />;
}

function ConnectSetup({ owner }: { owner: boolean }) {
  const session = useSession();
  const state = useAppState();
  const { message: toast } = AntApp.useApp();
  const feishu = useFeishuOAuth({ onLinked: () => { void load(true); } });

  const [onboarding, setOnboarding] = useState<OnboardingView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [mailAccounts, setMailAccounts] = useState<MailAccountView[]>([]);
  const [mailError, setMailError] = useState('');
  const [mailOpen, setMailOpen] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string>();
  const [verifyingKey, setVerifyingKey] = useState<string>();
  /** 平台设置弹窗：同一时刻只开一个；`explicit` 记录用户是否已手动开/关过（用于飞书未授权完成的自动弹出） */
  const [setupState, setSetupState] = useState<{ id: OnboardingStep['id'] | null; explicit: boolean }>({ id: null, explicit: false });
  const [dingtalkOpen, setDingtalkOpen] = useState(false);
  const [blockedLink, setBlockedLink] = useState<{ label: string; url: string } | null>(null);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const fromWechatInbox = searchParams.get('platform') === 'wechat';
  const [appConfigOpen, setAppConfigOpen] = useState(fromWechatInbox);
  const [appConfigGroup, setAppConfigGroup] = useState<AppConfigGroup>(fromWechatInbox ? 'wechat' : 'feishu');
  const [showRestart, setShowRestart] = useState(false);
  const [restartApplied, setRestartApplied] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  /** 保存结果未生效（如身份被 .env 锁定）：常驻在页面顶部，不能静默 */
  const [configWarning, setConfigWarning] = useState<string | null>(null);

  const isolated = state.health?.accountIsolation === true;
  const appConfig = isolated ? null : state.appConfig;
  const runDoctor = (state.demoMode || isolated) ? undefined : services.api.runDoctor?.bind(services.api);

  const load = useCallback(async (silent = false): Promise<boolean> => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    let ok = false;
    try {
      const view = await store.refreshOnboarding();
      if (getSession() !== session) return false;
      if (view) {
        setOnboarding(view);
        setError('');
        ok = true;
      } else {
        setError(
          '暂时读不到连接状态。请确认 LinkHub 正在运行，再点「重试」。',
        );
      }
      try {
        setMailAccounts(await store.mailAccounts());
        setMailError('');
      } catch (e) {
        setMailError(e instanceof Error ? e.message : '读取邮箱账号失败');
      }
      if (!isolated && getSession() === session) {
        const config = await store.refreshAppConfig();
        if (config?.restartRequired) setShowRestart(true);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
    return ok;
  }, [isolated, session]);

  useEffect(() => {
    void load();
  }, [load]);

  const steps = useMemo(
    () => sortOnboardingSteps((onboarding?.steps ?? []).filter((s) =>
      isolated ? s.id === 'mail' || s.id === 'dingtalk' || s.id === 'feishu' : (CONNECT_STEP_ORDER as string[]).includes(s.id))),
    [onboarding, isolated],
  );
  /** 当前打开的设置弹窗：用户没操作过时，飞书授权未完成会自动弹出帮助 */
  const activeSetupId: OnboardingStep['id'] | null = setupState.explicit
    ? setupState.id
    : (feishu.unfinished ? 'feishu' : null);
  const openSetup = (id: OnboardingStep['id']): void => setSetupState({ id, explicit: true });
  const closeSetup = (): void => setSetupState({ id: null, explicit: true });
  const dingtalkStep = steps.find((s) => s.id === 'dingtalk');

  const dingtalkAccount = state.accounts.find((a) => a.platform === Platform.DINGTALK);
  // 钉钉登录弹窗需要完整 PlatformIdentityView：只从 /api/accounts 取，不用 onboarding detail 的摘要
  const dingtalkIdentity = dingtalkAccount?.identity;
  const [dingName, setDingName] = useState<{ step: OnboardingStep; name: string }>();
  const dingUser = dingtalkIdentity?.user;

  // 部分钉钉版本只在登录状态中返回用户名。切换账号或刷新后不复用旧名称。
  useEffect(() => {
    if (!dingtalkStep || state.demoMode || dingtalkStep.detail?.readOnly) return;
    const identity = dingtalkStep.detail?.identity as { linked?: boolean; displayName?: string } | undefined;
    if (!(identity?.linked ?? (dingtalkStep.state === 'ready' || dingUser?.linked))
        || identity?.displayName || (dingUser?.linked && dingUser.displayName)) return;
    let active = true;
    void (async () => {
      try {
        const status = await store.dingtalkPersonalStatus();
        const name = status.userName?.trim() || status.displayName?.trim();
        if (active && status.authenticated && name) setDingName({ step: dingtalkStep, name });
      } catch { /* 名称不可用时仍显示连接状态 */ }
    })();
    return () => { active = false; };
  }, [dingtalkStep, dingUser?.linked, dingUser?.displayName, state.demoMode]);
  const dingtalkMocked = dingtalkStep?.state === 'mock'
    || (dingtalkIdentity
      ? dingtalkIdentity.effectiveSend === 'mock' && dingtalkIdentity.effectiveReceive === 'mock'
      : dingtalkAccount?.mode === 'mock');
  const dingtalkDetail = (dingtalkStep?.detail ?? {}) as Record<string, unknown>;
  const dingtalkEffectiveSend = typeof dingtalkDetail.effectiveSend === 'string'
    ? dingtalkDetail.effectiveSend
    : undefined;
  /** 后端是否已把钉钉身份策略切到「仅本人身份」（app-config / detail 都可作依据） */
  const dingtalkIdentityMode = typeof appConfig?.identity?.dingtalk === 'string'
    ? appConfig.identity.dingtalk
    : typeof dingtalkDetail.runtimePolicy === 'string'
      ? dingtalkDetail.runtimePolicy
      : undefined;
  /**
   * 「已启用本人身份但未登录」：例如用户登录后又注销/取消。
   * 此时必须显式提示重新登录；发送失败原因以后端 failureReason 为准，不能写成「模拟发送」。
   */
  const dingtalkUserUnlinked = Boolean(dingtalkStep)
    && dingtalkStep?.state !== 'ready'
    && !dingtalkIdentity?.user.linked
    && (dingtalkIdentityMode === 'user' || dingtalkEffectiveSend === 'user');

  useEffect(() => {
    if (appConfig?.restartRequired) setShowRestart(true);
  }, [appConfig?.restartRequired]);

  // .env 改了但后端没重启：复用账号页同一条判定与文案
  const envRestart = checkEnvRestart(state.health);

  async function refreshAll(): Promise<void> {
    const [ok] = await Promise.all([load(true).catch(() => false), store.refreshAccounts()]);
    if (session !== getSession()) return;
    if (ok) toast.success('已刷新各平台连接状态');
    else toast.error('请确认 LinkHub 正在运行，再点「刷新状态」');
  }

  /** 打开「平台应用配置」弹窗：定位到对应平台分组（同时收起平台设置弹窗，避免两层弹窗叠加） */
  function openAppConfig(group: AppConfigGroup): void {
    closeSetup();
    setAppConfigGroup(group);
    setAppConfigOpen(true);
  }

  /** 配置弹窗保存后的页面联动：需要重启时给出常驻提示 */
  function handleAppConfigSaved(result: AppConfigSaveResult): void {
    if (result.restartRequired) setShowRestart(true);
    void load(true);
    void store.refreshAccounts();
  }

  /** 「我已重启，重新检测」：health + app-config 都重新拉，restartRequired=false 才算生效 */
  async function recheckRestart(): Promise<void> {
    setRechecking(true);
    try {
      await store.refreshHealth();
      const config = await store.loadAppConfig();
      if (config.restartRequired) {
        toast.warning('还没生效：请确认 LinkHub 已重新打开（桌面版可用菜单「配置 → 重新加载」）');
      } else {
        setShowRestart(false);
        setRestartApplied(true);
        toast.success('重新检测完成：配置已生效');
        await load(true);
        await store.refreshAccounts();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '重新检测失败，请稍后重试');
    } finally {
      setRechecking(false);
    }
  }

  /**
 * 统一处理 PUT /api/app-config 的保存结果（白号二轮审计 P1-2）：
 *  - applied：真的热应用了 → 成功 toast；
 *  - restart：静态凭据已保存 → 现有重启常驻提示；
 *  - ignored/failed：绝不 toast 成功；把 .env 锁定键显示为页面常驻警告。
 * 返回 true 表示「已经生效」，调用方可以继续后续动作（如拉起登录）。
 */
  function applySaveOutcome(result: AppConfigSaveResult, identityOnly?: boolean): boolean {
    const outcome = interpretAppConfigSave(result, { identityOnly });
    if (outcome.status === 'applied') {
      setConfigWarning(null);
      toast.success(outcome.message);
      return true;
    }
    if (outcome.status === 'restart') {
      setConfigWarning(null);
      setShowRestart(true);
      toast.warning('已保存，需要重新打开 LinkHub 后生效');
      return false;
    }
    if (outcome.status === 'ignored') {
      setConfigWarning(outcome.message);
      toast.warning(outcome.message);
      return false;
    }
    setConfigWarning(outcome.message);
    toast.error(outcome.message);
    return false;
  }

  /**
   * 只切身份模式（钉钉「仅用本人身份」）：后端热应用，不需要重启。
   * 返回 true 表示已生效、可以继续登录；被 .env 锁定/需要重启时明确提示并返回 false。
   */
  async function enablePersonalOnly(): Promise<boolean> {
    try {
      const result = await store.saveAppConfig({ identity: { dingtalk: 'user' } });
      const applied = applySaveOutcome(result, true);
      await Promise.all([load(true), store.refreshAccounts()]);
      return applied;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '未能启用你的钉钉账号，请稍后再试');
      return false;
    }
  }

  /**
   * 先打开钉钉本人登录引导，由用户选择适合当前部署的授权方式。
   *
   * 关键时序（二轮 UI 复验 P1）：**登录前绝不预写 identity**。
   *  - 登录成功后由后端自动启用「仅本人身份」，前端只刷新状态；
   *  - 用户在弹窗里取消/关闭时，不做任何配置变更、不出现「需要重启」。
   */
  async function dingtalkPersonalLoginFlow(): Promise<void> {
    closeSetup();
    setDingtalkOpen(true);
  }

  /**
   * 邮箱「启用真实收信」（后端 modes.mail=real）。
   * modes.* 属于静态键：保存成功也需要重启；被 .env 锁定时不得提示成功。
   */
  async function enableMailReal(): Promise<void> {
    try {
      const result = await store.saveAppConfig({ modes: { mail: 'real' } });
      applySaveOutcome(result);
      await Promise.all([load(true), store.refreshAccounts()]);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '未能开启收信，请稍后再试');
    }
  }

  /** 验证已保存的邮箱账号：成功后标记「已验证」并刷新列表/授权中心 */
  async function verifyMailAccount(key: string): Promise<void> {
    setVerifyingKey(key);
    try {
      const result = await store.mailAccountVerify(key);
      if (result.ok) {
        toast.success('邮箱已验证。等账号旁显示「可收信」再发测试邮件。');
      } else {
        toast.error(result.message ?? '验证失败：请检查邮箱授权码与收信设置');
      }
      await load(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '验证失败，请稍后重试');
    } finally {
      setVerifyingKey(undefined);
    }
  }

  /** 切回「自动身份」：已启用仅本人但不想登录/登录失效时的退路（热应用） */
  async function switchDingtalkAuto(): Promise<void> {
    try {
      const result = await store.saveAppConfig({ identity: { dingtalk: 'auto' } });
      applySaveOutcome(result, true);
      await Promise.all([load(true), store.refreshAccounts()]);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '未能恢复自动选择，请稍后再试');
    }
  }

  /** 打开外部链接：优先 window.open；被浏览器拦截时展示可点击链接（绝不静默失败） */
  function openLink(label: string, url?: string): void {
    if (!url) {
      toast.warning('暂时没有这个入口的链接，请到对应平台官网手动打开');
      return;
    }
    let popup: Window | null = null;
    try {
      popup = window.open(url, '_blank', 'noopener');
    } catch {
      popup = null;
    }
    if (popup) {
      setBlockedLink(null);
    } else {
      setBlockedLink({ label, url });
      toast.warning('浏览器拦截了新窗口，请点页面上的链接继续');
    }
  }

  /** 复制文本：clipboard 不可用（http / 非安全上下文）时退化为 textarea + execCommand */
  async function copyText(text: string | undefined, what = '内容'): Promise<void> {
    const content = text?.trim();
    if (!content) {
      toast.warning(`暂时没有可复制的${what}`);
      return;
    }
    try {
      await navigator.clipboard.writeText(content);
      toast.success(`已复制${what}`);
      return;
    } catch {
      // 继续走兜底
    }
    try {
      const area = document.createElement('textarea');
      area.value = content;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      if (ok) toast.success(`已复制${what}`);
      else toast.info('自动复制被浏览器拒绝，请手动选择文本复制');
    } catch {
      toast.info('自动复制被浏览器拒绝，请手动选择文本复制');
    }
  }

  async function deleteMailAccount(key: string): Promise<void> {
    setDeletingKey(key);
    try {
      await store.mailAccountDelete(key);
      setMailAccounts((current) => current.filter((account) => account.key !== key));
      toast.success('已移除邮箱连接');
      await load(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除邮箱账号失败，请稍后重试');
    } finally {
      setDeletingKey(undefined);
    }
  }

  /** 执行已知的配置或授权操作。 */
  async function runApiAction(step: OnboardingStep, action: OnboardingAction): Promise<void> {
    // `*-configure`：打开「平台应用配置」弹窗对应分组（飞书/钉钉/微信）
    if (action.id.endsWith('-configure')) {
      openAppConfig(step.id as AppConfigGroup);
      return;
    }
    // 已连接平台的「刷新连接状态」是 GET 自检：刷新本页即可，别重新拉起登录
    if (action.id.endsWith('-status')) {
      await refreshAll();
      return;
    }
    // 钉钉：只打开现有登录弹窗（成功后由后端自动启用本人身份；取消/关闭无副作用）
    if (
      action.id === 'dingtalk-personal-login'
      || action.id === 'dingtalk-login'
      || action.id === 'dingtalk-login-recommended'
    ) {
      await dingtalkPersonalLoginFlow();
      return;
    }
    // 已登录但运行态仍是 mock：显式切「仅本人身份」（热应用，处理 saved/hotApplied/ignoredByEnv）
    if (action.id === 'dingtalk-enable-personal-only') {
      await enablePersonalOnly();
      return;
    }
    // 取消登录后的退路：切回自动身份（热应用）
    if (action.id === 'dingtalk-identity-auto') {
      await switchDingtalkAuto();
      return;
    }
    if (action.id === 'dingtalk-manage-personal') {
      await dingtalkPersonalLoginFlow();
      return;
    }
    // 邮箱：后端下发「启用真实收信」时切 modes.mail=real
    if (action.id === 'mail-enable-real') {
      await enableMailReal();
      return;
    }
    // 通用 app-config 动作（后端 payload 里带 identity/modes 等）：只白名单执行 app-config
    if (action.path === '/api/app-config' && action.payload) {
      try {
        const payload = action.payload as Parameters<typeof store.saveAppConfig>[0];
        const identityOnly = Boolean(payload.identity)
          && !payload.platforms && !payload.llm && !payload.modes;
        const result = await store.saveAppConfig(payload);
        applySaveOutcome(result, identityOnly);
        await Promise.all([load(true), store.refreshAccounts()]);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '保存配置失败，请稍后重试');
      }
      return;
    }
    if (step.id === 'dingtalk') {
      await dingtalkPersonalLoginFlow();
      return;
    }
    if (step.id === 'feishu') {
      await feishu.connect();
      return;
    }
    toast.info(`暂时无法执行「${action.label}」，请刷新连接状态后再试。`);
  }

  function runAction(step: OnboardingStep, action: OnboardingAction): void {
    // 后端可能把 configure 动作标成 form/api：统一拦截，不要让邮箱表单误开
    if (action.id.endsWith('-configure')) {
      openAppConfig(step.id as AppConfigGroup);
      return;
    }
    switch (action.kind) {
      case 'link':
        openLink(action.label, action.url);
        break;
      case 'copy':
        void copyText(action.text, '管理员清单');
        break;
      case 'command':
        void copyText(action.command, '命令');
        break;
      case 'form':
        closeSetup();
        setMailOpen(true);
        break;
      case 'api':
        void runApiAction(step, action);
        break;
      default:
        toast.info('暂时无法执行这个操作，请刷新连接状态后再试。');
    }
  }

  function renderMailList(): ReactNode {
    if (mailError) {
      return <Alert type="warning" showIcon message="读取邮箱账号失败" description={mailError} />;
    }
    if (mailAccounts.length === 0) return null;
    const statusByKey = new Map(mailReceiveViews(onboarding?.steps.find((step) => step.id === 'mail'))
      .map((row) => [row.key, row]));
    const receiveLabel = { pending: '正在检查收信', ready: '可收信', failed: '收信检查失败', disabled: '未开启收信' } as const;
    return (
      <ul className="mail-accounts" data-testid="mail-accounts">
        {mailAccounts.map((account) => {
          const view = statusByKey.get(account.key);
          const receive = view?.receiveState;
          return (
          <li className="mail-accounts__item" key={account.key}>
            <span className="mail-accounts__addr">{displayMailAddress(account)}</span>
            <span className="mail-accounts__meta">
              {(account.provider || account.label) && (
                <span>{account.provider ? mailProviderLabel(account.provider) : account.label}</span>
              )}
              <Tag color={account.source === 'file' ? 'blue' : 'default'}>
                {isolated ? '我的账号' : account.source === 'file' ? '手动添加' : '管理员添加'}
              </Tag>
              {account.verified === true && <Tag color="success">已验证</Tag>}
              {account.verified === false && <Tag color="warning">未验证</Tag>}
              {receive && receive !== 'not_linked' &&
                <Tag color={receive === 'ready' ? 'success' : 'warning'}>{receiveLabel[receive]}</Tag>}
              {view?.canSend && <Tag color="blue">可发信</Tag>}
            </span>
            {(account.removable ?? account.source === 'file') && (
              <Popconfirm
                title="删除这个邮箱账号？"
                description="移除后，LinkHub 将停止用该账号收发邮件。"
                okText="删除"
                cancelText="取消"
                onConfirm={() => void deleteMailAccount(account.key)}
              >
                <Button
                  size="small"
                  danger
                  type="text"
                  loading={deletingKey === account.key}
                  disabled={deletingKey !== undefined}
                >
                  删除
                </Button>
              </Popconfirm>
            )}
            {(receive === 'failed' || receive === 'disabled') && (
              <span className="mail-accounts__verify-hint">
                {view?.receiveHint?.trim() || (receive === 'disabled' ? '请管理员开启收信。'
                  : account.source === 'file' ? '请检查收信设置和授权码。'
                    : '请管理员检查收信设置和授权码。')}
              </span>
            )}
            {account.verified === false && (
              <span className="mail-accounts__verify-hint">
                {account.source === 'file' ? '点「验证邮箱」后才能收信。' : '请联系管理员验证这个邮箱。'}
              </span>
            )}
            {account.verified === false && account.source === 'file' && (
              <Button
                size="small"
                icon={<CheckCircleOutlined />}
                loading={verifyingKey === account.key}
                disabled={verifyingKey !== undefined || deletingKey !== undefined}
                onClick={() => void verifyMailAccount(account.key)}
              >
                验证邮箱
              </Button>
            )}
          </li>
          );
        })}
      </ul>
    );
  }

  function renderActions(step: OnboardingStep, actions: OnboardingAction[]): ReactNode {
    const commandActions = actions.filter((a) => a.kind === 'command');
    const buttonActions = actions.filter((a) => a.kind !== 'command');
    /** 客户视图按钮文案：不直接出现 .env 等内部词 */
    const actionLabel = (action: OnboardingAction): string => {
      if (action.id === 'feishu-oauth' || action.id === 'feishu-reauthorize') {
        return action.id === 'feishu-reauthorize' || step.detail?.personalBlocked || action.label.includes('重新')
          ? '重新授权飞书' : '连接飞书';
      }
      if (action.id === 'feishu-admin-checklist') return '复制开通清单';
      if (action.id === 'feishu-configure') return '填写飞书应用信息';
      if (action.id === 'feishu-mode-real') return '改为真实模式';
      return action.label.replace(/\.env 键名/g, '技术细节').replace(/\.env/g, '管理员设置');
    };
    const renderCommand = (action: OnboardingAction) => (
      <div className="connect-card__command" key={action.id}>
        <span className="connect-card__command-label">命令</span>
        <Typography.Text
          code
          copyable={{ text: action.command ?? '', tooltips: ['复制命令', '已复制'] }}
        >
          {action.command ?? action.label}
        </Typography.Text>
      </div>
    );
    return (
      <>
        {buttonActions.length > 0 && (
          <div className="connect-card__actions">
            {buttonActions.map((action, index) => (
              <Button
                key={action.id}
                type={index === 0 && step.state !== 'ready' ? 'primary' : 'default'}
                size="small"
                icon={actionIcon(action)}
                onClick={() => runAction(step, action)}
              >
                {actionLabel(action)}
              </Button>
            ))}
          </div>
        )}
        {buttonActions
          .filter((a) => a.kind === 'copy' && a.text)
          .map((action) => (
            <details className="connect-card__copy-preview" key={`${action.id}-preview`}>
              <summary>查看要复制的内容</summary>
              <pre>{action.text}</pre>
            </details>
          ))}
        {commandActions.map(renderCommand)}
      </>
    );
  }

  /**
   * 卡片动作：以后端 onboarding.actions 为准，同时保证「白号没有凭据」也有主 CTA：
   *  - 钉钉：主按钮固定为「用钉钉本人账号登录」（一登即用）；
   *  - 飞书：缺凭据时补「填写应用凭据」；
   *  - 邮箱：补「添加邮箱账号」。
   * 后端已下发的同名动作会去重，不重复出现两个登录/配置按钮。
   */
  function resolvedActions(step: OnboardingStep): OnboardingAction[] {
    if (step.detail?.readOnly === true) return [];
    const identity = step.detail?.identity as { linked?: boolean } | undefined;
    const bound = identity?.linked ?? dingtalkIdentity?.user.linked;
    // 能管理授权与能正常收发是两件事：接收关闭/订阅待确认时用户仍可退出或换号。
    if (step.id === 'dingtalk' && (isolated || step.detail?.personalBlocked === true)
      && (bound || step.state === 'ready')) {
      return [
        { id: 'dingtalk-manage-personal', kind: 'api', label: '管理钉钉账号' },
        ...step.actions.filter((a) => a.id !== 'dingtalk-manage-personal' &&
          (!isolated || a.id === 'dingtalk-status')),
      ];
    }
    if (isolated && (step.state === 'needs_admin' || step.state === 'error' || step.detail?.personalBlocked === true)) {
      return step.actions.filter((action) => action.id === 'dingtalk-status' || action.id.startsWith('feishu-'));
    }
    if (step.detail?.personalBlocked === true) return step.actions;
    if (step.id === 'wechat') return step.actions.filter((action) => !action.id.endsWith('-configure'));
    let actions = [...step.actions];
    const dingtalkLinked = Boolean(dingtalkIdentity?.user.linked);
    if (isolated && step.id === 'dingtalk') {
      if (!onboarding?.dws.available) return [];
      return actions.filter((a) => a.id === 'dingtalk-login').map((a) => ({ ...a, label: '登录钉钉' }));
    }
    if (step.id === 'dingtalk' && !onboarding?.dws.available) {
      return actions.filter((a) => a.id !== 'dingtalk-login' && a.id !== 'dingtalk-personal-login');
    }
    if (step.state === 'ready' && step.id === 'feishu') {
      actions.unshift({ id: 'feishu-reauthorize', kind: 'api', label: '重新授权飞书' });
    }
    if (step.state === 'ready' && step.id === 'dingtalk' && dingtalkLinked) {
      actions.unshift({ id: 'dingtalk-manage-personal', kind: 'api', label: '管理钉钉账号' });
    }
    if (step.id === 'dingtalk' && step.state !== 'ready') {
      actions = actions.filter(
        (action) => action.id !== 'dingtalk-login'
          && action.id !== 'dingtalk-enable-personal-only'
          && action.id !== 'dingtalk-login-recommended'
          && action.id !== 'dingtalk-personal-login',
      );
      if (dingtalkLinked) {
        // 已登录但运行态还是 mock：只切身份模式，不再重复登录
        actions.unshift({ id: 'dingtalk-enable-personal-only', kind: 'api', label: '启用我的钉钉账号' });
      } else {
        // 未登录 / 已切本人身份但登录失效：只打开登录弹窗，不预写配置
        actions.unshift({
          id: 'dingtalk-login',
          kind: 'api',
          label: dingtalkUserUnlinked
            ? '重新登录钉钉'
            : '登录钉钉',
        });
      }
      // 取消登录后的退路：仍保留「填写钉钉应用凭据（改用机器人）」入口
      if (!actions.some((action) => action.id.endsWith('-configure') || action.kind === 'form')) {
        actions.push({
          id: 'dingtalk-configure',
          kind: 'api',
          label: '设置钉钉机器人',
        });
      }
      // 已启用仅本人身份时，给「切回自动身份」小入口（热应用，无需重启）
      if (dingtalkIdentityMode === 'user') {
        actions.push({ id: 'dingtalk-identity-auto', kind: 'api', label: '切回自动身份' });
      }
    }
    if (step.id === 'mail' && !actions.some((action) => action.kind === 'form')) {
      actions.push({
        id: 'mail-add-fallback',
        kind: 'form',
        label: '添加邮箱账号',
      });
    }
    const hasConfigure = actions.some((action) => action.id.endsWith('-configure'));
    if (
      step.id !== 'mail'
      && step.id !== 'dingtalk'
      && !isolated
      && step.state !== 'ready'
      && !hasConfigure
      && !actions.some((action) => action.kind === 'form')
    ) {
      actions.unshift({
        id: `${step.id}-configure`,
        kind: 'api',
        label: step.id === 'feishu'
          ? '填写飞书应用信息'
          : '填写应用凭据',
      });
    }
    /**
     * 飞书的主 CTA 必须是「发给管理员」，不是「填写凭据」。
     *
     * 凭据只有企业管理员能拿到：让普通用户第一眼看到「填写 App ID / App Secret」，
     * 他点进去只会对着一堆空框卡住。把复制清单提到最前面，
     * 他唯一能立刻做完的事就是「把清单发给管理员」。
     */
    if (step.id === 'feishu') {
      const checklist = actions.findIndex((action) => action.id.endsWith('-admin-checklist'));
      if (checklist > 0) actions.unshift(...actions.splice(checklist, 1));
    }
    return actions;
  }

  /** 展开诊断时，沿用本页的按钮名称。 */
  function customerHint(step: OnboardingStep, hint: string): string {
    // 后端 hint 里的内部键名/命令收进「高级 / 开发者」，客户视图只留人话
    const sanitized = hint
      .replace(/进阶设置与排查/g, '机器人与诊断')
      .replace(/DINGTALK_IDENTITY=user/g, '身份策略：仅本人')
      .replace(/DINGTALK_IDENTITY=bot/g, '身份策略：仅机器人')
      .replace(/FEISHU_IDENTITY=user/g, '飞书身份策略：仅本人')
      .replace(/FEISHU_IDENTITY=bot/g, '飞书身份策略：仅机器人')
      .replace(/DINGTALK_IDENTITY/g, '钉钉身份策略')
      .replace(/FEISHU_IDENTITY/g, '飞书身份策略')
      .replace(/dws auth login[^\s；;。]*/g, '钉钉登录命令（见「高级 / 开发者」）')
      .replace(/\.env/g, '管理员设置')
      .replace(/「测试验证」/g, '「验证邮箱」')
      .replace(/「可接收」/g, '「可收信」')
      .replace(/「连接飞书本人账号」/g, '「连接飞书」')
      .replace(/「填写飞书应用凭据」/g, '「填写飞书应用信息」')
      .replace(/「用钉钉本人账号登录（推荐）」/g, '「登录钉钉」')
      .replace(/「启用本人身份模式」|「仅用本人身份」/g, '「启用我的钉钉账号」')
      .replace(/\bidentity=user\b/g, '本人身份');
    // 操作步骤先指向卡片上的登录入口。
    if (step.id === 'dingtalk') {
      return sanitized.replace(
        /点「用浏览器登录（推荐）」/g,
        '点下方「登录钉钉」',
      );
    }
    if (step.id === 'mail' && /MAIL_MODE/.test(sanitized)) {
      return '添加邮箱后点「测试连接」，通过后点「保存账号」。';
    }
    return sanitized;
  }

  function cardTag(step: OnboardingStep, blocked: boolean): string {
    const { id, state: status, detail } = step;
    if (detail?.readOnly) return status === 'ready' ? '已连接' : '仅可查看';
    if (id === 'mail') {
      const accounts = mailReceiveViews(step);
      if (accounts.some((a) => a.receiveState === 'failed')) return '收信异常';
      if (blocked || status === 'needs_admin' || accounts.some((a) => a.receiveState === 'disabled')) return '需管理员协助';
      if (accounts.some((a) => a.receiveState === 'pending')) return '正在检查';
      if (Number(detail?.unverifiedCount) > 0) return '待验证';
      if (status === 'needs_user_auth') return '待添加';
    }
    if (status === 'ready') return '已连接';
    if (blocked) {
      if (detail?.personalBlocked && step.actions.some((a) => a.id === 'feishu-oauth')) return '收信异常';
      if (detail?.personalBlocked && detail.canSend === true && detail.canReceive === false) return '仅可发送';
      if (detail?.personalBlocked && detail.canSend === false) return '无法发送';
      return status === 'needs_admin' ? '需管理员协助' : '待检查';
    }
    if (id === 'wechat') return status === 'mock' ? '演示模式' : '待连接';
    if (id === 'dingtalk') {
      if (status === 'needs_install' || (!onboarding?.dws.available && status !== 'mock')) {
        return isolated ? '需管理员协助' : '需安装';
      }
      if (!isolated && dingUser?.linked) return '待启用';
    }
    if (id === 'feishu') {
      if (step.actions.some((a) => a.id === 'feishu-mode-real')) return '演示模式';
      if (status === 'needs_admin' || detail?.configured === false) return '需管理员协助';
    }
    if (status === 'needs_user_auth') return '待登录';
    return status === 'mock' ? '演示模式' : '待检查';
  }

  function currentAccount(step: OnboardingStep): string {
    if (step.detail?.readOnly) return '仅机主可见';
    if (step.id === 'mail') {
      if (mailError) return '暂时无法读取';
      const addresses = mailAccounts.filter((a) => a.verified !== false).map(displayMailAddress);
      return addresses.join('、') || '未连接';
    }
    const identity = step.detail?.identity as { linked?: boolean; displayName?: string } | undefined;
    const user = state.accounts.find((a) => a.platform === step.id)?.identity?.user;
    const linked = identity?.linked ?? (step.state === 'ready' || user?.linked);
    if (!linked) return '未连接';
    const name = identity?.displayName?.trim() || (user?.linked && user.displayName?.trim());
    if (name) return name;
    if (step.id === 'dingtalk' && dingName?.step === step) return dingName.name;
    return step.id === 'wechat' ? '本机微信' : '已连接（未提供账号名）';
  }

  function renderCard(step: OnboardingStep): ReactNode {
    const meta = ONBOARDING_STATE_META[step.state];
    const ready = step.state === 'ready';
    const blocked = step.detail?.personalBlocked === true || step.detail?.readOnly === true ||
      (isolated && (step.state === 'needs_admin' || step.state === 'error'));
    const tag = cardTag(step, blocked);
    return (
      <section
        className={`connect-card connect-card--${meta.tone}${ready ? ' connect-card--ready' : ''}`}
        data-testid={`connect-step-${step.id}`}
        key={step.id}
      >
        <header className="connect-card__head">
          <span className={`connect-card__icon connect-card__icon--${step.id}`} aria-hidden="true">
            {STEP_ICON[step.id] ?? <LinkOutlined />}
          </span>
          <div className="connect-card__titles">
            <div className="connect-card__title-row">
              <span className="connect-card__label">{step.label}</span>
              <Tag color={meta.tagColor} className="connect-card__state">
                {tag}
              </Tag>
            </div>
            {(() => {
              const account = currentAccount(step);
              if (account === '未连接' || account === '仅机主可见') return null;
              return (
                <p className="connect-card__summary" style={{ overflowWrap: 'anywhere' }}>
                  当前连接账号：{account}
                </p>
              );
            })()}
          </div>
          <div className="connect-card__tools">
            <Button
              size="small"
              className="connect-toggle"
              aria-haspopup="dialog"
              onClick={() => openSetup(step.id)}
            >
              {ready ? '查看详情' : blocked || step.state === 'error' ? '查看处理方法' : '开始设置'}
              <span className="connect-toggle__chevron" aria-hidden="true" />
            </Button>
          </div>
        </header>
      </section>
    );
  }

  /** 平台设置弹窗内容：沿用原卡片展开区的全部动作、步骤与诊断。 */
  function renderSetupBody(step: OnboardingStep): ReactNode {
    const wechat = step.id === 'wechat';
    const mail = step.id === 'mail';
    const setup = PLATFORM_SETUP[step.id];
    const blocked = step.detail?.personalBlocked === true || step.detail?.readOnly === true ||
      (isolated && (step.state === 'needs_admin' || step.state === 'error'));
    const ownerNote = stepOwnerNote(step);
    const missingLabels = humanizeMissingKeys(step.detail?.missing);
    const checkFeishu = step.id === 'feishu' && !isolated && !state.demoMode && !step.detail?.readOnly
      ? services.api.feishuReadiness?.bind(services.api)
      : undefined;
    const actions = resolvedActions(step).filter((action) =>
      action.url?.replace(/\/$/, '') !== setup.entry.url.replace(/\/$/, '')
      && action.id !== 'feishu-doctor'
      && !(checkFeishu && action.id === 'feishu-status'),
    );
    const canLoginFeishu = step.id === 'feishu' && actions.some((a) => a.id === 'feishu-oauth');
    const mainActions = actions.filter((action) => {
      if (canLoginFeishu && action.id === 'feishu-configure') return false;
      if (isolated) {
        if (step.id === 'mail') return action.kind === 'form' && !action.id.endsWith('-configure');
        if (step.id === 'feishu') return action.kind === 'api' && action.id.startsWith('feishu-');
        return step.id === 'dingtalk' && action.kind === 'api'
          && ['dingtalk-login', 'dingtalk-manage-personal', 'dingtalk-status'].includes(action.id);
      }
      return (action.kind === 'form' || action.kind === 'api') && action.id !== 'dingtalk-identity-auto'
        && !(step.id === 'dingtalk' && (action.kind === 'form' || action.id.endsWith('-configure')));
    });
    /**
     * 飞书：「复制给企业管理者的开通清单」必须进主按钮区。
     *
     * 凭据只有管理员能拿到，普通用户唯一能立刻做完的事就是把清单发出去；
     * 清单入口保持在弹窗第一排。
     */
    if (step.id === 'feishu' && !isolated) {
      const checklist = actions.find((action) => action.id.endsWith('-admin-checklist'));
      if (checklist && !mainActions.includes(checklist)) mainActions.unshift(checklist);
    }
    const moreActions = actions.filter((action) => !mainActions.includes(action));
    const showProblem = step.state === 'error' || step.state === 'needs_admin' || step.state === 'needs_install' || blocked;
    const panelId = `connect-panel-${step.id}`;
    return (
      <div id={panelId} className="connect-card__body">
        <PlatformSetupGuide
          step={step}
          isolated={isolated}
          dwsAvailable={Boolean(onboarding?.dws.available)}
          checkFeishu={checkFeishu}
          mailActions={mail && renderActions(step, mainActions)}
          onRefresh={checkFeishu || mainActions.some((a) => a.id.endsWith('-status')) ? undefined : refreshAll}
          advanced={!mail && !isolated && (
            <div className="connect-card__advanced-content">
              {step.id === 'dingtalk' && (
                <>
                  <p className="connect-card__summary">钉钉登录工具：{dwsSourceLabel(onboarding?.dws.source)}</p>
                  <div className="connect-card__actions">
                    <Button size="small" icon={<ExportOutlined />} href={setup.entry.url} target="_blank" rel="noreferrer">
                      {setup.entry.label}（仅配置机器人）
                    </Button>
                  </div>
                </>
              )}
              {showProblem && missingLabels.length > 0 && (
                <div className="connect-card__missing" data-testid={`connect-missing-${step.id}`}>
                  还缺：{missingLabels.join('、')}
                </div>
              )}
              {showProblem && ownerNote && <div className="connect-card__owner">{ownerNote}</div>}
              {showProblem && step.hints.length > 0 && (
                <ul className="connect-card__hints">
                  {step.hints.map((hint) => <li key={hint}>{customerHint(step, hint)}</li>)}
                </ul>
              )}
              {renderActions(step, moreActions)}
            </div>
          )}
        >
          {!mail && renderActions(step, mainActions)}
          {wechat && !blocked && (
            <Button size="small" type="primary" onClick={() => openAppConfig('wechat')}>
              {step.state === 'ready' ? '管理微信' : '连接微信'}
            </Button>
          )}
          {(step.id === 'feishu' || step.id === 'dingtalk') && step.state === 'ready' && (
            <HistoryImportPanel platform={step.id} onDone={() => void load(true)} />
          )}
        </PlatformSetupGuide>
        {!isolated && !blocked && step.id === 'dingtalk' && dingtalkUserUnlinked && (
          <div className="connect-card__identity-warning" data-testid="dingtalk-identity-warning">
            请点「重新登录钉钉」。登录前无法发送消息。
          </div>
        )}
        {mail && blocked && <span className="mail-accounts__verify-hint">{step.summary}</span>}
        {mail && !blocked && (
          <div className="mail-section">
            {renderMailList()}
          </div>
        )}

        {/* 飞书授权未完成（常见 20029 重定向 URL 有误）：在弹窗动作旁就地给修复步骤与真实回调地址 */}
        {step.id === 'feishu' && isolated && feishu.unfinished && step.state !== 'ready' && (
          <Alert
            className="connect-alert"
            type="warning"
            showIcon
            message="飞书提示「重定向 URL 有误」？"
            description={
              <div>
                <div>1. 复制下方地址，发给飞书管理员。</div>
                <div>2. 请管理员在应用的「安全设置 → 重定向 URL」里添加并保存。</div>
                <div>3. 回来点「连接飞书」。</div>
                {feishu.redirectUri && (
                  <div style={{ marginTop: 6, wordBreak: 'break-all' }}>
                    <Typography.Text code copyable={{ text: feishu.redirectUri }}>{feishu.redirectUri}</Typography.Text>
                  </div>
                )}
              </div>
            }
          />
        )}
        {step.id === 'feishu' && !isolated && (
          <FeishuOAuthHelp
            className="connect-alert"
            unfinished={feishu.unfinished}
            fallbackUrl={feishu.fallbackUrl}
            redirectUri={feishu.redirectUri}
            connecting={feishu.connecting}
            onReconnect={() => void feishu.connect()}
            onDismiss={feishu.dismiss}
          />
        )}
      </div>
    );
  }

  const pendingSteps = steps.filter((s) => s.state !== 'ready');
  const readySteps = steps.filter((s) => s.state === 'ready');
  const activeSetupStep = activeSetupId ? steps.find((s) => s.id === activeSetupId) : undefined;

  return (
    <div className="page connect-page">
      <div className="connect-shell">
        <header className="connect-head">
          <div className="connect-head__titles">
            <h1 className="page__title">连接账号</h1>
            <p className="connect-page__sub">
              {isolated ? '这些设置只对你的账号生效。' : owner ? '这台电脑上的所有 LinkHub 账号共用这些连接。' : '选一个常用平台，点「开始设置」。'}
            </p>
          </div>
          {onboarding && runDoctor && (
            <div className="connect-head__side">
              <ConnectionDiagnostics runDoctor={runDoctor} />
            </div>
          )}
        </header>

        <div className="connect-alerts">

      {state.demoMode && (
        <Alert
          className="connect-alert"
          type="info"
          showIcon
          message="演示模式下不会连接真实账号"
          description="要接收真实消息，请先启动 LinkHub 服务，再刷新本页。"
        />
      )}

      {error && (
        <Alert
          className="connect-alert"
          type="warning"
          showIcon
          message="暂时无法检查账号连接"
          description={error}
          action={<Button size="small" onClick={() => void load()}>重试</Button>}
        />
      )}

      {/* 重启提示统一成一个常驻 Alert：避免「已保存」与「检测到配置已修改」两块黄条重复 */}
      {!isolated && !appConfigOpen && (envRestart.needed || showRestart || restartApplied) && (
        <RestartNotice
          applied={restartApplied}
          detected={envRestart.needed && !showRestart}
          rechecking={rechecking}
          onRecheck={() => void recheckRestart()}
          appliedText="配置已生效：平台状态已重新检测，无需重启。"
        />
      )}

      {!appConfigOpen && configWarning && (
        <Alert
          className="connect-alert"
          data-testid="connect-config-warning"
          type="warning"
          showIcon
          closable
          message="以下设置只能由管理员修改"
          description={configWarning}
          onClose={() => setConfigWarning(null)}
        />
      )}

      {blockedLink && (
        <Alert
          className="connect-alert"
          type="warning"
          showIcon
          message="浏览器拦截了新窗口"
          description={
            <div className="connect-alert__detail">
              <span>请点下面这个链接打开「{blockedLink.label}」：</span>
              <a href={blockedLink.url} target="_blank" rel="noreferrer">
                {blockedLink.url}
              </a>
              <Button
                size="small"
                icon={<CopyOutlined />}
                onClick={() => void copyText(blockedLink.url, '链接')}
              >
                复制链接
              </Button>
            </div>
          }
          action={
            <Button size="small" type="text" onClick={() => setBlockedLink(null)}>
              知道了
            </Button>
          }
        />
      )}
        </div>

        <div className="connect-body">
          <aside className="connect-aside">
            <div className="connect-page__head-actions">
              <Button
                type="primary"
                icon={<DownloadOutlined />}
                href={`/downloads/LinkHub-Lite-1.2.0-win-x64.zip${typeof window !== 'undefined' ? window.location.search : ''}`}
                target="_blank"
                rel="noreferrer"
              >
                下载 Windows 版
              </Button>
              <Button icon={<SettingOutlined />} onClick={() => openAppConfig('feishu')}>
                高级配置
              </Button>
              <Button
                type="text"
                icon={<ReloadOutlined />}
                loading={refreshing}
                onClick={() => void refreshAll()}
              >
                刷新状态
              </Button>
            </div>
          </aside>

          <div className="connect-main">
            {isolated && <WeChatAssistantCard />}

      {loading && !onboarding ? (
        <div className="connect-skeleton">
          <Skeleton active paragraph={{ rows: 10 }} />
        </div>
      ) : !onboarding && error ? (
        <section className="connect-card connect-card--warning" aria-label="连接前可以准备">
          <div className="connect-card__body">
            <strong>连接前可以准备</strong>
            <ol className="connect-card__steps">
              <li>邮箱：先登录网页版邮箱，选择要连接的账号。</li>
              <li>钉钉：在手机上登录，确认要用的组织。</li>
              {!isolated && <li>飞书：请管理员确认已开通应用。微信：先登录电脑版微信。</li>}
            </ol>
            <p>恢复连接后点「重试」，再继续设置。</p>
          </div>
        </section>
      ) : isolated && !onboarding ? null : (
        <>
          <div className="connect-groups">
            {pendingSteps.length > 0 && (
              <section className="connect-group" aria-label="未连接">
                <h2 className="connect-group__title">未连接</h2>
                <div className="connect-group__list">
                  {pendingSteps.map((step) => renderCard(step))}
                </div>
              </section>
            )}
            {readySteps.length > 0 && (
              <section className="connect-group" aria-label="已连接">
                <h2 className="connect-group__title">已连接</h2>
                <div className="connect-group__list">
                  {readySteps.map((step) => renderCard(step))}
                </div>
              </section>
            )}
          </div>

        </>
      )}
          </div>
        </div>
      </div>

      <Modal
        open={Boolean(activeSetupStep)}
        title={activeSetupStep ? `${activeSetupStep.label}设置` : ''}
        footer={null}
        width={620}
        className="connect-setup-modal"
        destroyOnHidden
        onCancel={closeSetup}
      >
        {activeSetupStep && renderSetupBody(activeSetupStep)}
      </Modal>

      <PersonalIdentityModal
        open={dingtalkOpen}
        identity={dingtalkIdentity}
        mockMode={!isolated && Boolean(dingtalkMocked)}
        deviceOnly={isolated}
        successToast="钉钉已登录。请查看钉钉卡片，确认能否收发。"
        onRefresh={() => {
          void load(true);
          void store.refreshAccounts();
        }}
        onClose={() => {
          setDingtalkOpen(false);
        }}
      />

      <AppConfigModal
        open={appConfigOpen}
        initialGroup={appConfigGroup}
        onClose={() => setAppConfigOpen(false)}
        onSaved={handleAppConfigSaved}
        onWechatChanged={() => {
          void load(true);
          void store.refreshAccounts();
        }}
        onWechatInbox={() => {
          setAppConfigOpen(false);
          store.setFilters({ platform: Platform.WECHAT });
          navigate('/inbox');
        }}
      />

      <Modal
        open={mailOpen}
        title="添加邮箱账号"
        footer={null}
        width={600}
        className="connect-mail-modal"
        onCancel={() => setMailOpen(false)}
        destroyOnHidden
      >
        <MailAccountForm
          isolated={isolated}
          onCancel={() => setMailOpen(false)}
          onSaved={() => {
            setMailOpen(false);
            openSetup('mail');
            void load(true);
          }}
        />
      </Modal>
    </div>
  );
}

/** 动作按钮图标：让「打开后台 / 复制 / 登录 / 填表」一眼可区分 */
function actionIcon(action: OnboardingAction): ReactNode {
  switch (action.kind) {
    case 'link':
      return <ExportOutlined />;
    case 'copy':
      return <CopyOutlined />;
    case 'form':
      return <MailOutlined />;
    case 'api':
      return <GlobalOutlined />;
    default:
      return <LinkOutlined />;
  }
}




/** 微信助手：隔离档用。收起时只占一行；点「开始设置」展开三步说明、下载与连接码。 */
function WeChatAssistantCard() {
  const [info, setInfo] = useState<{ token: string; online: boolean; pending: number }>();
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => {
      services.api.wechatAgentMe?.()
        .then((d) => { if (alive) { setInfo(d); setFailed(false); } })
        .catch(() => { if (alive) { setInfo(undefined); setFailed(true); } });
    };
    load();
    const timer = setInterval(load, 5000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  const online = Boolean(info?.online);
  return (
    <section className="connect-group connect-wechat" aria-label="微信助手">
      <div className="connect-group__list">
        <div className="connect-card connect-wechat__row">
          <header className="connect-card__head">
            <span className="connect-card__icon connect-card__icon--wechat" aria-hidden="true">
              <WechatOutlined />
            </span>
            <div className="connect-card__titles">
              <div className="connect-card__title-row">
                <span className="connect-card__label">微信</span>
                <span className={`connect-wechat__state${online ? ' is-online' : ''}`}>
                  {online ? '已连接' : '未连接'}
                </span>
              </div>
            </div>
            <div className="connect-card__tools">
              <Button
                size="small"
                className="connect-toggle"
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen(true)}
              >
                {online ? '查看详情' : '开始设置'}
                <span className="connect-toggle__chevron" aria-hidden="true" />
              </Button>
            </div>
          </header>
          <Modal
            open={open}
            title="微信设置"
            footer={null}
            width={620}
            className="connect-setup-modal"
            destroyOnHidden
            onCancel={() => setOpen(false)}
          >
            <div id="connect-wechat-panel" className="connect-card__body">
              <ol className="connect-card__steps">
                <li>点「下载微信助手」，解压后双击打开。</li>
                <li>登录电脑版微信，把连接码粘贴到助手里，点「开始」。</li>
                <li>这里显示「已连接」后，保持微信和助手打开。</li>
              </ol>
              <div className="connect-wechat__actions">
                <Button
                  size="small"
                  type="primary"
                  icon={<DownloadOutlined />}
                  href={`/downloads/wechat-helper.zip${typeof window !== 'undefined' ? window.location.search : ''}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  下载微信助手
                </Button>
                {info?.token && (
                  <Typography.Text
                    className="connect-code"
                    copyable={{ text: info.token, tooltips: ['复制连接码', '已复制'] }}
                  >
                    连接码（请勿转发）
                  </Typography.Text>
                )}
              </div>
              {failed && (
                <div role="alert" className="connect-card__identity-warning">
                  读取微信连接失败。请检查网络，稍后会自动重试。
                </div>
              )}
            </div>
          </Modal>
        </div>
      </div>
    </section>
  );
}
