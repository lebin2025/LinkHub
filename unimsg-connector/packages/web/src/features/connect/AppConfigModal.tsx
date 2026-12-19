/**
 * 「平台应用配置」弹窗（白号 P0-1）：
 *
 * 零凭据客户第一次使用时，唯一能走通的路是「在界面填应用凭据」——
 * 本弹窗把飞书 / 钉钉 / 微信 / AI 的凭据收在一处：
 *  - 已有值只显示脱敏信息 + 来源（.env / 本地配置），.env 显式配置不可覆盖；
 *  - secret 用 password 输入，保存后不回显；
 *  - 保存应用凭据 → 明确提示「需要重启」+ 重载命令 +「我已重启，重新检测」；
 *  - 钉钉「仅用本人身份」是身份模式切换：后端热应用，不需要重启。
 */
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Input,
  Modal,
  Select,
  Spin,
  Switch,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import { LockOutlined, SettingOutlined } from '@ant-design/icons';
import type {
  AppConfigField,
  AppConfigPlatformId,
  AppConfigSaveResult,
  AppConfigUpdate,
  AppConfigView,
  WechatBridgeInfo,
} from '../../services/api';
import { useAppState } from '../../hooks/useAppState';
import { store, services } from '../../store';
import { Platform } from '../../types';
import { RestartNotice } from './RestartNotice';
import { interpretAppConfigSave } from './appConfigResult';
import {
  appConfigGroupsFor,
  humanizeMissingKeys,
  maxLengthOf,
  type AppConfigFieldDef,
  type AppConfigGroup,
  type AppConfigGroupDef,
} from './appConfigFields';

/** 表单里每个字段的路径：`<group>.<field>`，避免不同分组同名字段冲突 */
function fieldPath(group: AppConfigGroup, field: string): string {
  return `${group}.${field}`;
}

function GroupChooser({ platform, value, onChange, clearing }: {
  platform: Platform; value: string; onChange: (s: string) => void; clearing: boolean;
}) {
  const [choices, setChoices] = useState<{ label: string; value: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  async function show() {
    setBusy(true);
    try {
      const directory = await services.api.contacts(platform);
      const groups = directory.items.filter(c => c.type === 'group');
      setChoices(groups.map(row => ({ label: row.name + ' · ' + row.id.slice(-6), value: row.id })));
      setHint(groups.length ? '保存后只接收新选群的普通消息。请重启 LinkHub 让设置生效。' : directory.reason || '找不到群聊，请先连接自己的账号。');
    } catch { setHint('读不到群聊列表，请检查账号是否已连接。'); }
    finally { setBusy(false); }
  }
  return <div>
    <Button type="link" onClick={() => void show()} loading={busy}>从本人会话选群</Button>
    <Button type="text" onClick={() => onChange('')}>清除指定群</Button>
    {choices.length > 0 && <Select mode="multiple" showSearch optionFilterProp="label" placeholder="选择允许接收的群"
      maxCount={platform === Platform.DINGTALK ? 5 : 20}
      style={{ width: '100%' }} options={choices} value={value.split(/[,，\s]+/u).filter(Boolean)}
      onChange={(ids: string[]) => onChange(ids.join(','))} />}
    {(hint || clearing) && <div className="app-config-field__note">{clearing ? '保存后将取消指定群的普通消息接收。' : hint}</div>}
  </div>;
}

export function AppConfigModal({
  open,
  initialGroup = 'feishu',
  onClose,
  onSaved,
  onWechatChanged,
  onWechatInbox,
}: {
  open: boolean;
  /** 从某张平台卡打开时直接定位到对应分组 */
  initialGroup?: AppConfigGroup;
  onClose: () => void;
  /** 保存成功后通知页面刷新 onboarding / accounts */
  onSaved?: (result: AppConfigSaveResult) => void;
  onWechatChanged?: () => void;
  onWechatInbox?: () => void;
}) {
  const state = useAppState();
  const isolated = state.health?.accountIsolation === true;
  const groups = useMemo(() => appConfigGroupsFor(isolated), [isolated]);
  const { message: toast } = AntApp.useApp();
  const [config, setConfig] = useState<AppConfigView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [activeGroup, setActiveGroup] = useState<AppConfigGroup>(initialGroup);
  const [values, setValues] = useState<Record<string, string>>({});
  const [personalOnly, setPersonalOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<AppConfigSaveResult | null>(null);
  const [applied, setApplied] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [wechatMode, setWechatMode] = useState<'auto' | 'real' | 'mock'>('auto');
  const [wechatBridge, setWechatBridge] = useState<WechatBridgeInfo | null>(null);
  const [bridgeBusy, setBridgeBusy] = useState(false);
  const [bridgeError, setBridgeError] = useState('');

  useEffect(() => {
    if (!open) return;
    setValues({});
    setError('');
    setFormError('');
    setSaveResult(null);
    setApplied(false);
    const visible = appConfigGroupsFor(isolated);
    setActiveGroup(visible.some((g) => g.id === initialGroup) ? initialGroup : (visible[0]?.id ?? initialGroup));
    void loadConfig();
    // 只在打开时加载；initialGroup 变化由父组件通过重新打开传入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialGroup]);

  useEffect(() => {
    if (open && activeGroup === 'wechat' && !state.demoMode) void loadWechatBridge();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeGroup, state.demoMode]);

  async function loadWechatBridge(refreshPage = false): Promise<void> {
    setBridgeBusy(true);
    setBridgeError('');
    try {
      setWechatBridge(await store.wechatBridgeStatus());
      if (refreshPage) onWechatChanged?.();
    } catch (e) {
      setWechatBridge(null);
      setBridgeError(e instanceof Error ? e.message : '检测微信连接失败');
    } finally {
      setBridgeBusy(false);
    }
  }

  async function connectWechat(): Promise<void> {
    if (bridgeBusy || loading || saving || state.demoMode) return;
    setBridgeBusy(true);
    setBridgeError('');
    try {
      if (config?.modes?.wechat !== 'real') {
        const saved = await store.saveAppConfig({ modes: { wechat: 'real' } });
        const outcome = interpretAppConfigSave(saved);
        if (outcome.status === 'restart') {
          setSaveResult(saved);
          onSaved?.(saved);
          await loadConfig();
          return;
        }
        if (outcome.status !== 'applied') {
          setBridgeError(outcome.message);
          return;
        }
        setConfig((current) => current && { ...current, modes: { ...current.modes, wechat: 'real' } });
        setWechatMode('real');
      }
      const result = await store.startWechatBridge();
      setWechatBridge(result);
      if (result.error) setBridgeError(result.error);
    } catch (e) {
      setBridgeError(e instanceof Error ? e.message : '连接微信失败');
    } finally {
      setBridgeBusy(false);
      onWechatChanged?.();
    }
  }

  async function stopWechatBridge(): Promise<void> {
    setBridgeBusy(true);
    setBridgeError('');
    try {
      const result = await store.stopWechatBridge();
      setWechatBridge(result);
      if (result.error) setBridgeError(result.error);
    } catch (e) {
      setBridgeError(e instanceof Error ? e.message : '停止辅助程序失败');
    } finally {
      setBridgeBusy(false);
      onWechatChanged?.();
    }
  }

  async function loadConfig(): Promise<void> {
    setLoading(true);
    try {
      const view = await store.loadAppConfig();
      setConfig(view);
      setPersonalOnly(view.identity?.dingtalk === 'user');
      const mode = String(view.modes?.wechat ?? 'auto');
      setWechatMode(mode === 'real' || mode === 'mock' ? mode : 'auto');
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取平台应用配置失败，请确认 LinkHub 后台已启动');
    } finally {
      setLoading(false);
    }
  }

  function existingField(group: AppConfigGroup, field: string): AppConfigField | undefined {
    if (!config) return undefined;
    if (group === 'llm') return config.llm[field];
    return config.platforms[group as AppConfigPlatformId]?.fields[field];
  }

  function isLockedByEnv(group: AppConfigGroup, field: string): boolean {
    return existingField(group, field)?.source === 'env';
  }

  function setField(group: AppConfigGroup, field: string, value: string): void {
    setValues((prev) => ({ ...prev, [fieldPath(group, field)]: value }));
    setFormError('');
  }

  function fieldValue(group: AppConfigGroup, field: string): string {
    return values[fieldPath(group, field)] ?? '';
  }

  /** 布尔开关当前值：用户改过优先；否则用后端回传的真实 value / display */
  function switchValue(group: AppConfigGroup, field: string): boolean {
    const raw = values[fieldPath(group, field)];
    if (raw !== undefined) return raw === 'true';
    const existing = existingField(group, field);
    if (typeof existing?.value === 'boolean') return existing.value;
    if (existing?.display === 'true') return true;
    if (existing?.display === 'false') return false;
    // 后端默认：未显式配置长连接时 FEISHU_STREAM/DINGTALK_STREAM 视为 true
    return field === 'stream';
  }

  /** 校验 + 拼 PUT payload（只提交用户填写的字段；.env 锁定的字段不会出现在 payload） */
  function buildPatch(): { patch: AppConfigUpdate; errors: string[] } {
    const errors: string[] = [];
    const platforms: NonNullable<AppConfigUpdate['platforms']> = {};
    let llmConfig: Record<string, string> | undefined;

    for (const group of groups) {
      const typed: Record<string, string | boolean> = {};
      for (const def of group.fields) {
        const path = fieldPath(group.id, def.key);
        if (def.type === 'switch') {
          // 开关：只有用户显式切换过才提交；锁定的 .env 字段不覆盖
          if (values[path] === undefined || isLockedByEnv(group.id, def.key)) continue;
          typed[def.key] = values[path] === 'true';
          continue;
        }
        const raw = fieldValue(group.id, def.key).trim();
        if (def.key === 'watchGroups' && values[path] !== undefined && !raw && !isLockedByEnv(group.id, def.key)) {
          typed[def.key] = '';
          continue;
        }
        if (!raw || isLockedByEnv(group.id, def.key)) continue;
        const max = maxLengthOf(def.key);
        if (raw.length > max) {
          errors.push(`${group.label}「${def.label}」过长（最多 ${max} 个字符）`);
          continue;
        }
        typed[def.key] = raw;
      }
      if (group.id === 'llm') {
        const llmTyped = Object.fromEntries(
          Object.entries(typed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        );
        if (Object.keys(llmTyped).length > 0) llmConfig = llmTyped;
        continue;
      }
      if (Object.keys(typed).length === 0) continue;

      // 成对校验：新增一半、另一半既没填也没配 → 明确报错（已有配置可留空保持不变）
      const configured = (key: string): boolean =>
        Boolean(typed[key]) || Boolean(existingField(group.id, key)?.configured);
      if (group.id === 'feishu') {
        if ((typed.appId || typed.appSecret) && !(configured('appId') && configured('appSecret'))) {
          errors.push('飞书 App ID 与 App Secret 需要成对填写（已配置的一项可留空保持不变）。');
        }
      }
      if (group.id === 'dingtalk') {
        if ((typed.clientId || typed.clientSecret) && !(configured('clientId') && configured('clientSecret'))) {
          errors.push('钉钉 Client ID 与 Client Secret 需要成对填写（已配置的一项可留空保持不变）。');
        }
      }
      platforms[group.id] = typed;
    }

    const identity: Record<string, string> = {};
    // 隔离档只走本人账号收发（界面也不显示「只用我的钉钉账号」开关），不提交身份策略改动。
    if (!isolated) {
      const currentDingtalk = String(config?.identity?.dingtalk ?? 'auto');
      if (personalOnly && currentDingtalk !== 'user') identity.dingtalk = 'user';
      if (!personalOnly && currentDingtalk === 'user' && config?.identitySources?.dingtalk !== 'env') {
        identity.dingtalk = 'auto';
      }
    }

    const modes: Record<string, string> = {};
    const currentWechatMode = String(config?.modes?.wechat ?? 'auto');
    if (wechatMode !== currentWechatMode && config?.modeSources?.wechat !== 'env') modes.wechat = wechatMode;

    if (
      Object.keys(platforms).length === 0
      && Object.keys(identity).length === 0
      && Object.keys(modes).length === 0
      && !llmConfig
    ) {
      errors.push('请先填写要修改的内容，再点「保存配置」。');
    }
    return {
      patch: {
        ...(Object.keys(platforms).length > 0 ? { platforms } : {}),
        ...(llmConfig ? { llm: llmConfig } : {}),
        ...(Object.keys(identity).length > 0 ? { identity } : {}),
        ...(Object.keys(modes).length > 0 ? { modes } : {}),
      },
      errors,
    };
  }

  async function save(): Promise<void> {
    const { patch, errors } = buildPatch();
    if (errors.length > 0) {
      setFormError(errors[0]);
      toast.error(errors[0]);
      return;
    }
    setFormError('');
    setSaveResult(null);
    setApplied(false);
    setSaving(true);
    try {
      const identityOnly = Boolean(patch.identity) && !patch.platforms && !patch.llm && !patch.modes;
      const result = await store.saveAppConfig(patch);
      const outcome = interpretAppConfigSave(result, { identityOnly });
      setSaveResult(result);
      await loadConfig();
      onSaved?.(result);
      if (outcome.status === 'applied') {
        setApplied(true);
        toast.success(outcome.message);
      } else if (outcome.status === 'restart') {
        setApplied(false);
        toast.warning('已保存，需要重新打开 LinkHub 才生效');
      } else if (outcome.status === 'ignored') {
        // .env 锁定 / 未热应用：绝不提示成功；具体被忽略的键在页面 Alert 中可见
        setApplied(false);
        if (result.saved === false) setFormError(outcome.message);
        toast.warning(outcome.message);
      } else {
        setApplied(false);
        setFormError(outcome.message);
        toast.error(outcome.message);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : '保存平台应用配置失败，请稍后重试';
      setFormError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  async function recheck(): Promise<void> {
    setRechecking(true);
    try {
      await store.refreshHealth();
      const view = await store.loadAppConfig();
      setConfig(view);
      if (view.restartRequired) {
        toast.warning('还没生效：请确认 LinkHub 已重新打开（桌面版可用菜单「配置 → 重新加载」）');
      } else {
        setConfig(view);
        setApplied(true);
        setSaveResult({ saved: true, restartRequired: false, changedKeys: [] });
        toast.success('重新检测完成：配置已生效');
        onSaved?.({ saved: true, restartRequired: false, changedKeys: [] });
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '重新检测失败，请稍后重试');
    } finally {
      setRechecking(false);
    }
  }

  function renderField(group: AppConfigGroupDef, def: AppConfigFieldDef): ReactNode {
    const existing = existingField(group.id, def.key);
    const locked = existing?.source === 'env';
    const inputId = `app-config-${fieldPath(group.id, def.key)}`;
    const configured = Boolean(existing?.configured);
    const note = existing?.configured && existing.display ? `当前：${existing.display}` : '';
    return (
      <div className="app-config-field" key={inputId}>
        <div className="app-config-field__head">
          <label htmlFor={inputId} className="app-config-field__label">
            {def.label}
            {def.optional && <span className="app-config-field__optional">（可选）</span>}
          </label>
          {configured ? (
            <Tag color={locked ? 'default' : 'blue'}>
              {locked ? '仅管理员可改' : existing?.source === 'local' ? '本地配置' : '已配置'}
            </Tag>
          ) : (
            <span className="app-config-field__note">未配置</span>
          )}
        </div>
        {def.type === 'switch' ? (
          <div className="app-config-field__switch-row">
            <Switch
              id={inputId}
              checked={switchValue(group.id, def.key)}
              disabled={locked}
              aria-label={def.label}
              onChange={(checked) => setField(group.id, def.key, checked ? 'true' : 'false')}
            />
            <span className="app-config-field__note">
              {switchValue(group.id, def.key) ? '已开启' : '已关闭'}
              {def.key === 'stream' && existing?.source === 'none' ? '（默认开启长连接；关闭需保存后重新打开 LinkHub）' : ''}
            </span>
          </div>
        ) : def.secret ? (
          <Input.Password
            id={inputId}
            value={fieldValue(group.id, def.key)}
            disabled={locked}
            autoComplete="new-password"
            placeholder={configured ? '留空保留原设置' : def.placeholder ?? '粘贴凭据'}
            onChange={(e) => setField(group.id, def.key, e.target.value)}
          />
        ) : (
          <Input
            id={inputId}
            value={fieldValue(group.id, def.key)}
            disabled={locked}
            placeholder={configured ? '留空保留原设置' : def.placeholder ?? ''}
            onChange={(e) => setField(group.id, def.key, e.target.value)}
          />
        )}
        {def.key === 'watchGroups' && !locked && <GroupChooser
          platform={group.id === 'feishu' ? Platform.FEISHU : Platform.DINGTALK}
          value={fieldValue(group.id, def.key)}
          onChange={value => setField(group.id, def.key, value)}
          clearing={values[fieldPath(group.id, def.key)] === '' && configured}
        />}
        {(note || def.note) && (
          <div className="app-config-field__note">
            {note}
            {note && def.note ? ' · ' : ''}
            {def.note}
          </div>
        )}
      </div>
    );
  }

  function renderPersonalOnly(): ReactNode {
    const mode = String(config?.identity?.dingtalk ?? 'auto');
    const source = config?.identitySources?.dingtalk;
    const locked = source === 'env';
    return (
      <div className="app-config-personal" data-testid="app-config-personal-only">
        <div className="app-config-personal__head">
          <strong>用自己的钉钉账号收发</strong>
          <span>
            打开下方开关，点「保存配置」。
            回到「连接账号」点「登录钉钉」。<strong>无需重启。</strong>
          </span>
        </div>
        <div className="app-config-personal__row">
          <Switch
            checked={personalOnly}
            disabled={locked}
            data-testid="app-config-personal-switch"
            onChange={setPersonalOnly}
          />
          <span>只用我的钉钉账号</span>
          <Tag color={mode === 'user' ? 'success' : 'default'}>
            当前：{mode === 'user' ? '仅本人' : mode === 'bot' ? '仅机器人' : '自动'}
          </Tag>
          {locked && (
            <span className="app-config-field__note">
              <LockOutlined /> 请联系管理员更改发送账号
            </span>
          )}
        </div>
      </div>
    );
  }

  function renderWechat(group: AppConfigGroupDef): ReactNode {
    const bridge = wechatBridge?.bridge;
    const realMode = config?.modes?.wechat === 'real';
    const locked = config?.modeSources?.wechat === 'env';
    const running = bridge?.reachable && bridge.mode === 'rpa';
    const restartPending = saveResult?.restartRequired && !applied;
    const ready = realMode && !restartPending && running && bridge.receiveMode !== 'none';
    const waitingForWechat = realMode && !restartPending && running && !ready;
    const demo = state.demoMode || (locked && !realMode);
    const status = demo ? '演示模式' : ready ? '已连接' : waitingForWechat ? '等待微信就绪' : '未连接';
    let guidance = '看到聊天列表后，点下方「连接微信」。';
    if (demo) {
      guidance = state.demoMode
        ? '请在运行 LinkHub 的 Windows 电脑上登录微信。'
        : '请联系管理员开启真实微信连接。';
    } else if (restartPending) {
      guidance = '请重新打开 LinkHub，再点「检测连接」。';
    } else if (ready) {
      guidance = bridge.receiveMode === 'pull'
        ? '先打开要导入的微信聊天，再点收件箱顶部的「导入微信聊天」。看不到消息时选「手动粘贴」。'
        : '新消息会自动进入收件箱。同步时微信可能会切换聊天。';
    } else if (waitingForWechat) {
      guidance = '请保持微信聊天列表打开，点「重新检测」。';
    }
    let recovery = '请确认 LinkHub 和已登录的微信在同一台 Windows 电脑上，然后重试。';
    if (bridgeError.includes('找不到 Python') || bridgeError.includes('登录已过期')) recovery = bridgeError;
    else if (bridgeError.includes('缺少依赖')) recovery = '请让管理员安装微信连接组件。也可以点顶部「桌面会话」，手动选取文字。';
    else if (bridgeError.includes('主人账号')) recovery = '请用这台电脑的主人账号连接微信。';
    else if (bridge?.mode === 'mock') recovery = '演示辅助程序正在运行。请关闭它，再点「连接微信」。';

    return (
      <div className="app-config-wechat-rpa" data-testid="app-config-wechat-rpa">
        <div className="app-config-wechat-rpa__head">
          <strong>个人微信</strong>
          <Tag color={ready ? 'success' : waitingForWechat ? 'warning' : 'default'}>{status}</Tag>
        </div>
        {!demo && !ready && (
          <ol className="app-config-wechat-rpa__steps" data-testid="wechat-steps">
            <li>没装电脑版微信？<a href="https://pc.weixin.qq.com/" target="_blank" rel="noopener noreferrer">打开微信官方下载页</a>，下载并安装。</li>
            <li>打开这台电脑上的微信，用手机扫码确认。</li>
            <li>保持微信窗口打开，回到 LinkHub。</li>
          </ol>
        )}
        <p className="app-config-wechat-rpa__guidance">{guidance}</p>
        {bridgeError && <Alert type="warning" showIcon message="微信还没连上" description={recovery} />}
        {!demo && !restartPending && (
          <div className="app-config-wechat-rpa__row">
            {ready && onWechatInbox ? (
              <Button type="primary" onClick={onWechatInbox} disabled={bridgeBusy}>打开微信收件箱</Button>
            ) : waitingForWechat || ready ? (
              <Button type="primary" loading={bridgeBusy} onClick={() => void loadWechatBridge(true)}>重新检测</Button>
            ) : (
              <Button type="primary" loading={bridgeBusy} disabled={loading || saving} onClick={() => void connectWechat()}>
                连接微信
              </Button>
            )}
          </div>
        )}
        <details className="app-config-wechat-rpa__advanced">
          <summary>高级设置</summary>
          <div className="app-config-fields">
            <div className="app-config-wechat-rpa__row">
              <label htmlFor="app-config-wechat-mode">运行模式</label>
              <Select
                id="app-config-wechat-mode"
                value={wechatMode}
                disabled={locked || state.demoMode}
                style={{ width: 150 }}
                onChange={setWechatMode}
                options={[
                  { value: 'auto', label: '默认' },
                  { value: 'mock', label: '演示' },
                  { value: 'real', label: '真实微信' },
                ]}
              />
              {locked && <span className="app-config-field__note">仅管理员可改</span>}
            </div>
            {group.fields.map((def) => renderField(group, def))}
            <div className="app-config-wechat-rpa__row">
              <Button size="small" loading={saving} disabled={bridgeBusy || state.demoMode} onClick={() => void save()}>
                保存配置
              </Button>
              <Button size="small" disabled={bridgeBusy || state.demoMode} onClick={() => void loadWechatBridge(true)}>检测连接</Button>
              {wechatBridge?.managed && (
                <Button size="small" danger disabled={bridgeBusy} onClick={() => void stopWechatBridge()}>停止辅助程序</Button>
              )}
            </div>
            <div className="app-config-field__note">
              <strong>管理员安装微信连接组件</strong>
              <Typography.Text code copyable={{ tooltips: ['复制安装命令', '已复制'] }}>
                python -m pip install pyautogui pyperclip pywin32 uiautomation
              </Typography.Text>
            </div>
            {(bridgeError || bridge) && (
              <p className="app-config-wechat-rpa__status">{bridgeError || bridge?.receiveReason}</p>
            )}
          </div>
        </details>
      </div>
    );
  }

  function renderGroup(group: AppConfigGroupDef): ReactNode {
    if (group.id === 'wechat') return renderWechat(group);
    const missing = group.id === 'llm' ? [] : humanizeMissingKeys(config?.platforms[group.id]?.missing);
    return (
      <div className="app-config-group">
        <p className="app-config-group__hint">{group.hint}</p>
        {missing.length > 0 && (
          <div className="app-config-group__missing">
            请补填 {missing.join('、')}，保存后按提示重新打开 LinkHub。
          </div>
        )}
        {group.id === 'dingtalk' && !isolated && renderPersonalOnly()}
        <div className="app-config-fields">
          {group.fields.map((def) => renderField(group, def))}
        </div>
      </div>
    );
  }

  return (
    <Modal
      open={open}
      title={
        <span className="app-config-title">
          <SettingOutlined aria-hidden="true" /> {activeGroup === 'wechat' ? '微信连接设置' : '平台应用配置'}
        </span>
      }
      width={720}
      onCancel={() => { if (!(activeGroup === 'wechat' && bridgeBusy)) onClose(); }}
      destroyOnHidden
      footer={
        <div className="app-config-footer">
          <Button disabled={activeGroup === 'wechat' && bridgeBusy} onClick={onClose}>关闭</Button>
          {activeGroup !== 'wechat' && (
            <Button type="primary" loading={saving} onClick={() => void save()}>
              保存配置
            </Button>
          )}
        </div>
      }
    >
      {state.demoMode && (
        <Alert
          className="app-config-alert"
          type="info"
          showIcon
          message="正在使用演示模式"
          description="这里不会保存设置。请先连接 LinkHub 服务，再填写应用信息。"
        />
      )}

      {loading && !config ? (
        <div className="app-config-loading">
          <Spin />
          <span>正在读取平台应用配置…</span>
        </div>
      ) : error && !config ? (
        <Alert
          type="error"
          showIcon
          message="读取平台应用配置失败"
          description={error}
          action={
            <Button size="small" onClick={() => void loadConfig()}>
              重试
            </Button>
          }
        />
      ) : config ? (
        <>
          {formError && (
            <Alert
              className="app-config-alert"
              type="error"
              showIcon
              closable
              message={formError}
              onClose={() => setFormError('')}
            />
          )}

          {saveResult?.ignoredByEnv && saveResult.ignoredByEnv.length > 0 && (
            <Alert
              className="app-config-alert"
              type="warning"
              showIcon
              message="部分设置只能由管理员修改"
              description={`请联系管理员修改 ${humanizeMissingKeys(saveResult.ignoredByEnv).join('、')}，再重新打开 LinkHub。`}
            />
          )}

          {(saveResult?.restartRequired || applied) && (
            <RestartNotice
              applied={applied}
              rechecking={rechecking}
              onRecheck={() => void recheck()}
              appliedText="配置已生效：平台状态已重新检测，无需重启。"
            />
          )}

          {saveResult?.warnings && saveResult.warnings.length > 0 && (
            <Alert
              className="app-config-alert"
              type="warning"
              showIcon
              message="保存提示"
              description={
                <ul className="app-config-warnings">
                  {saveResult.warnings.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              }
            />
          )}

          <Tabs
            activeKey={activeGroup}
            onChange={(key) => setActiveGroup(key as AppConfigGroup)}
            items={groups.map((group) => ({
              key: group.id,
              label: group.label,
              children: renderGroup(group),
            }))}
          />

          {activeGroup !== 'wechat' && <p className="app-config-footnote">
            选择要设置的平台。已保存的密钥不会显示，留空即可保留。
          </p>}
        </>
      ) : null}
    </Modal>
  );
}


