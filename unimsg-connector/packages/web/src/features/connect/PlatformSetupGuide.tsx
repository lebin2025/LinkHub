/** 与连接卡片共用真实状态和操作。链接绝不携带用户输入、授权码或凭据。 */
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { Button, Input, Typography } from 'antd';
import { ExportOutlined, ReloadOutlined, SettingOutlined } from '@ant-design/icons';
import { Platform } from '@unimsg/shared';
import type { OnboardingStep } from '../../services/api';
import { services } from '../../store';
import { FeishuCheck } from './FeishuCheck';
import { FeishuSetupGuide } from './FeishuSetupGuide';
import { findMailProvider } from './mailProviders';

interface GuideProps {
  step: OnboardingStep;
  isolated: boolean;
  dwsAvailable: boolean;
  checkFeishu?: ComponentProps<typeof FeishuCheck>['check'];
  mailActions?: ReactNode;
  children?: ReactNode;
  advanced?: ReactNode;
  onRefresh?: () => void | Promise<void>;
}

export interface MailReceiveView {
  key: string;
  canSend?: boolean;
  canReceive?: boolean;
  receiveState?: 'not_linked' | 'disabled' | 'pending' | 'ready' | 'failed';
  receiveHint?: string;
}

export function mailReceiveViews(step?: OnboardingStep): MailReceiveView[] {
  const accounts = step?.detail?.accounts;
  return Array.isArray(accounts) ? accounts.filter((row): row is MailReceiveView =>
    Boolean(row && typeof row === 'object' && typeof row.key === 'string')) : [];
}

const mailShortcuts = [
  { id: 'qq', label: 'QQ 邮箱去授权 →' },
  { id: '163', label: '163 邮箱去授权 →' },
];

// 正常状态只展示按钮。需要处理时，原因和下一步显示在操作栏下面。
function connectionIssue(step: OnboardingStep, isolated: boolean, dwsAvailable: boolean): string | undefined {
  const { id, state, detail, actions } = step;
  if (detail?.readOnly) return '当前账号只能查看连接。请机主完成设置。';
  if (detail?.personalBlocked) {
    if (actions.some((a) => a.id === 'dingtalk-enable-personal-only')) {
      return '钉钉已登录，但还不能发送。请点「启用我的钉钉账号」。';
    }
    if (actions.some((a) => a.id === 'feishu-oauth')) {
      return '飞书收信失败。请管理员检查消息读取权限并发布应用，再点「重新授权飞书」。';
    }
    if (detail.canSend === false) return step.label + '暂时无法发送。请管理员开启发送权限后再检查。';
    if (state === 'error') return step.label + '暂时收不到消息。请重新检查，仍失败时请管理员检查收信权限。';
    return step.label + '收信未开启。请管理员开启后再检查。';
  }
  if (state === 'error') {
    return (step.summary || step.label + '连接失败。') + ' 请重新检查，仍失败时请联系管理员。';
  }
  if (state === 'ready') return;
  if (id === 'dingtalk') {
    if (isolated && (state === 'needs_admin' || !dwsAvailable)) {
      return '当前服务未开放钉钉登录。请管理员检查钉钉登录工具，你的电脑不用安装。';
    }
    if (state === 'needs_install' || (!dwsAvailable && state !== 'mock')) {
      return '未检测到钉钉登录工具。请安装后重新打开 LinkHub，再检查连接。';
    }
    if (detail?.receiveEnabled === false) return '当前只能发送消息。请管理员开启收信权限。';
    if (actions.some((a) => a.id === 'dingtalk-enable-personal-only')) {
      return '钉钉已登录，但还没启用。请点「启用我的钉钉账号」。';
    }
  }
  if (id === 'feishu') {
    if (actions.some((a) => a.id === 'feishu-mode-real')) {
      return '飞书正在演示，无法收发真实消息。请点「改为真实模式」后重新打开 LinkHub。';
    }
    if (isolated && state === 'needs_admin') return '飞书连接未开通。请联系管理员开通后再检查。';
    if (detail?.configured === false || state === 'needs_admin') {
      return actions.some((a) => a.id === 'feishu-admin-checklist')
        ? '飞书应用尚未开通。请点「复制开通清单」，发给飞书管理员。'
        : '飞书应用尚未配置。请管理员填写应用信息，再连接飞书。';
    }
  }
  if (id === 'wechat') {
    const bridge = detail?.bridge as { reachable?: boolean; mode?: string; canReceive?: boolean } | undefined;
    if (bridge?.reachable === false) return '未连上微信助手。请登录电脑版微信，再点「连接微信」。';
    if (bridge?.mode === 'mock') return '微信助手正在演示。请关闭演示助手，再点「连接微信」。';
    if (bridge?.canReceive === false) return '微信暂时收不到消息。请打开微信聊天列表，再检查连接。';
    if (state === 'needs_admin') return '微信连接未开通。请管理员检查微信连接设置。';
  }
  if (state === 'mock') return '当前是演示模式，无法收发真实消息。请连接真实账号。';
}

function IsolatedFeishuAppForm({ redirectUri, initialAppId = '', edit = false }: {
  redirectUri?: string;
  initialAppId?: string;
  edit?: boolean;
}) {
  const [appId, setAppId] = useState(initialAppId);
  const [appSecret, setAppSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    if (!appId.trim()) { setErr('请填写 App ID。'); return; }
    if (!appSecret.trim()) { setErr('请填写 App Secret。'); return; }
    setBusy(true); setErr('');
    try {
      await services.api.feishuAppSave?.({ appId: appId.trim(), appSecret: appSecret.trim() });
      window.location.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存失败，请稍后再试');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{ marginTop: 8, maxWidth: 420 }}>
      {edit && <div style={{ fontSize: '0.8125rem', color: 'var(--text-2)', marginBottom: 6 }}>请重新填写 App Secret。已保存的密钥不会显示。</div>}
      <Input placeholder="App ID" value={appId} onChange={(e) => setAppId(e.target.value)} style={{ marginBottom: 6 }} />
      <Input.Password placeholder="App Secret" value={appSecret} onChange={(e) => setAppSecret(e.target.value)} style={{ marginBottom: 6 }} />
      <Button type="primary" size="small" loading={busy} onClick={() => void save()}>保存</Button>
      {redirectUri && (
        <div style={{ marginTop: 8, fontSize: '0.8125rem', lineHeight: 1.6 }}>
          请管理员在飞书「安全设置 → 重定向 URL」中添加此地址。
          <div style={{ wordBreak: 'break-all' }}>
            <Typography.Text code copyable={{ text: redirectUri }}>{redirectUri}</Typography.Text>
          </div>
        </div>
      )}
      {err && <div role="alert" style={{ marginTop: 6, color: 'var(--danger)' }}>{err}</div>}
    </div>
  );
}

/** 已配置后仍可改：点开时读取当前 App ID 预填，App Secret 必须重新填写。 */
function IsolatedFeishuAppEditor({ redirectUri }: { redirectUri?: string }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [appId, setAppId] = useState('');
  const [loadError, setLoadError] = useState('');
  const startEdit = async () => {
    setOpen(true);
    setLoadError('');
    if (!services.api.feishuAppStatus) return;
    setLoading(true);
    try {
      const current = await services.api.feishuAppStatus();
      setAppId(current.appId ?? '');
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : '读取当前 App ID 失败，请直接填写。');
    } finally {
      setLoading(false);
    }
  };
  if (!open) return <Button size="small" onClick={() => void startEdit()}>修改应用信息</Button>;
  return (
    <div style={{ flexBasis: '100%', order: 1 }}>
      {loading
        ? <span>正在读取当前 App ID…</span>
        : <IsolatedFeishuAppForm redirectUri={redirectUri} initialAppId={appId} edit />}
      {loadError && <div role="alert" style={{ marginTop: 6, color: 'var(--danger)' }}>{loadError}</div>}
    </div>
  );
}

/** 管理员整机配置（隔离档）：填一次 App ID/Secret，写服务端 linkhub-config.json，全员免填。 */
function MachineFeishuConfigForm({ redirectUri }: { redirectUri?: string }) {
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [status, setStatus] = useState<{ configured: boolean; appId: string; managedByEnv: boolean } | null>(null);
  useEffect(() => {
    let alive = true;
    services.api.feishuMachineConfigStatus?.().then((s) => {
      if (alive) setStatus(s);
    }).catch(() => { /* 状态读取失败不阻断填写 */ });
    return () => { alive = false; };
  }, []);
  const save = async () => {
    if (!appId.trim()) { setErr('请填写 App ID。'); return; }
    if (!appSecret.trim()) { setErr('请填写 App Secret。'); return; }
    setBusy(true); setErr('');
    try {
      await services.api.feishuMachineConfigSave?.({ appId: appId.trim(), appSecret: appSecret.trim() });
      window.location.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存失败，请稍后再试');
    } finally {
      setBusy(false);
    }
  };
  const managedByEnv = status?.managedByEnv === true;
  return (
    <div style={{ marginTop: 8, maxWidth: 460, padding: 12, border: '1px solid var(--border)', borderRadius: 8 }}>
      <div style={{ fontSize: '0.8125rem', color: 'var(--text-2)', marginBottom: 8 }}>
        这是企业管理员配置：填一次，本企业所有成员共用，员工用各自飞书账号登录即可，不用分别填凭据。
      </div>
      {status?.configured && (
        <div style={{ fontSize: '0.8125rem', color: 'var(--text-2)', marginBottom: 8 }}>
          当前已配置：{status.appId}（App Secret 已保存，不回显）。如需更换，重新填写后保存。
        </div>
      )}
      {managedByEnv && (
        <div style={{ fontSize: '0.8125rem', color: 'var(--text-2)', marginBottom: 8 }}>
          凭据已由部署人员在服务器环境变量中配置，本页无法覆盖。请直接联系部署人员修改。
        </div>
      )}
      <Input placeholder="App ID" value={appId} onChange={(e) => setAppId(e.target.value)} style={{ marginBottom: 6 }} disabled={managedByEnv} />
      <Input.Password placeholder="App Secret" value={appSecret} onChange={(e) => setAppSecret(e.target.value)} style={{ marginBottom: 6 }} disabled={managedByEnv} />
      <Button type="primary" size="small" loading={busy} disabled={managedByEnv} onClick={() => void save()}>保存整机配置</Button>
      {redirectUri && (
        <div style={{ marginTop: 8, fontSize: '0.8125rem', lineHeight: 1.6 }}>
          请管理员在飞书「安全设置 → 重定向 URL」中添加此地址。
          <div style={{ wordBreak: 'break-all' }}>
            <Typography.Text code copyable={{ text: redirectUri }}>{redirectUri}</Typography.Text>
          </div>
        </div>
      )}
      {err && <div role="alert" style={{ marginTop: 6, color: 'var(--danger)' }}>{err}</div>}
    </div>
  );
}

export function PlatformSetupGuide({
  step, isolated, dwsAvailable, onRefresh, checkFeishu, mailActions, children, advanced,
}: GuideProps) {
  const [busy, setBusy] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [more, setMore] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [showMachineConfig, setShowMachineConfig] = useState(false);
  if (isolated && step.id !== 'dingtalk' && step.id !== 'mail' && step.id !== 'feishu') return null;
  const blocked = step.detail?.readOnly === true || step.detail?.personalBlocked === true ||
    (isolated && (step.state === 'error' || step.state === 'needs_admin'));
  async function refresh() {
    if (!onRefresh || busy) return;
    setBusy(true);
    setRefreshFailed(false);
    try { await onRefresh(); }
    catch { setRefreshFailed(true); }
    finally { setBusy(false); }
  }
  if (step.id === 'mail') {
    return (
      <div className="connect-card__actions" role="group" aria-label="邮箱操作">
        {!blocked && mailActions}
        {!blocked && mailShortcuts.map(({ id, label }) => {
          const provider = findMailProvider(id);
          return provider?.helpUrl && (
            <Button key={id} size="small" href={provider.helpUrl} target="_blank"
              rel="noopener noreferrer" title={provider.helpText}>{label}</Button>
          );
        })}
        {onRefresh && <Button size="small" loading={busy} icon={<ReloadOutlined />}
          onClick={() => void refresh()}>重新检查</Button>}
        {refreshFailed && <span role="alert">检查失败，请稍后再试。</span>}
      </div>
    );
  }
  const issue = connectionIssue(step, isolated, dwsAvailable);
  const feishu = step.id === 'feishu';
  const configureFeishu = isolated && feishu && !blocked && step.detail?.configured === false && step.state !== 'ready';
  const redirectUri = typeof step.detail?.redirectUri === 'string' ? step.detail.redirectUri : undefined;
  const needsTool = step.id === 'dingtalk' && !isolated && !blocked && (step.state === 'needs_install'
    || (!dwsAvailable && step.state !== 'ready' && step.state !== 'mock'));
  const moreLabel = step.id === 'dingtalk' ? '机器人与诊断' : '更多设置';
  const renderActions = (checkButton?: ReactNode) => (
    <div className="connect-card__actions" role="group" aria-label={step.label + '操作'}>
      {children}
      {needsTool && <Button size="small" href="https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/README_zh.md"
        target="_blank" rel="noopener noreferrer">钉钉官方安装说明 <ExportOutlined /></Button>}
      {step.id === 'wechat' && !blocked && step.state !== 'ready' && (
        <Button size="small" href="https://pc.weixin.qq.com/" target="_blank" rel="noopener noreferrer">
          下载电脑版微信 <ExportOutlined />
        </Button>
      )}
      {isolated && feishu && !blocked && <Button size="small" icon={<SettingOutlined />} aria-expanded={showMachineConfig}
        onClick={() => { setShowMachineConfig(!showMachineConfig); if (!showMachineConfig) setShowForm(false); }}>
        {showMachineConfig ? '收起管理员配置' : '管理员配置'}
      </Button>}
      {configureFeishu && <Button size="small" type="primary" aria-expanded={showForm}
        onClick={() => { setShowForm(!showForm); if (!showForm) setShowMachineConfig(false); }}>
        {showForm ? '收起应用信息' : '填写飞书应用信息'}
      </Button>}
      {isolated && feishu && !blocked && step.detail?.configured === true && (
        <IsolatedFeishuAppEditor redirectUri={redirectUri} />
      )}
      {onRefresh && <Button size="small" loading={busy} icon={<ReloadOutlined />}
        onClick={() => void refresh()}>重新检查</Button>}
      {checkButton}
      {!isolated && !step.detail?.readOnly && advanced && (
        <Button size="small" type="text" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? '收起设置' : moreLabel}
        </Button>
      )}
    </div>
  );
  return <>
    {checkFeishu
      ? <FeishuCheck check={checkFeishu} loadGroups={() => services.api.contacts(Platform.FEISHU)} renderActions={renderActions} />
      : renderActions()}
    {refreshFailed && <div role="alert" className="connect-card__identity-warning">检查失败，请稍后重试。</div>}
    {issue && !(configureFeishu && showForm) && !refreshFailed && <div role="alert" className="connect-card__identity-warning">{issue}</div>}
    {configureFeishu && showForm && <IsolatedFeishuAppForm redirectUri={redirectUri} />}
    {feishu && isolated && !blocked && showMachineConfig && (
      <>
        <div className="connect-card__identity-warning" style={{ color: 'var(--text-2)' }}>
          请企业管理员先去配置环境后才能开始使用：先在飞书开放平台建好自建应用、开权限并发布，再把 App ID 和 App Secret 填到下方保存到服务器。
        </div>
        <MachineFeishuConfigForm redirectUri={redirectUri} />
      </>
    )}
    {!isolated && more && !step.detail?.readOnly && <>
      {advanced}
      {feishu && !blocked && <FeishuSetupGuide step={step} canCheck={Boolean(checkFeishu)} />}
    </>}
  </>;
}
