import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { resetSessionForTest, setSession, switchSession } from '../../services/session';
import type { PlatformIdentityView } from '@unimsg/shared';
import type { OnboardingStep, OnboardingView } from '../../services/api';

const hoisted = vi.hoisted(() => {
  const state = {
    accounts: [] as unknown[],
    health: null as Record<string, unknown> | null,
    demoMode: false,
    error: null as string | null,
    connection: 'connected' as 'connected' | 'reconnecting' | 'offline',
    messages: [] as unknown[],
    onboarding: null as unknown,
    appConfig: null as Record<string, unknown> | null,
  };
  const store = {
    refreshOnboarding: vi.fn(),
    mailAccounts: vi.fn(async () => [] as unknown[]),
    mailAccountTest: vi.fn(),
    mailAccountCreate: vi.fn(async () => {}),
    mailAccountDelete: vi.fn(async () => {}),
    refreshAccounts: vi.fn(async () => {}),
    getSnapshot: vi.fn(() => ({ accounts: [] as unknown[] })),
    feishuOAuthStart: vi.fn(async () => ({ url: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=demo' })),
    dingtalkPersonalLogin: vi.fn(),
    dingtalkPersonalStatus: vi.fn(),
    dingtalkPersonalLogout: vi.fn(),
    refreshAppConfig: vi.fn(),
    loadAppConfig: vi.fn(),
    saveAppConfig: vi.fn(),
    wechatBridgeStatus: vi.fn(async () => ({ bridge: { reachable: false } })),
    mailAccountVerify: vi.fn(),
  };
  return {
    state, store, authStatus: vi.fn(),
    feishuReadiness: vi.fn(),
    feishuHistoryImport: vi.fn(),
    dingtalkHistoryImport: vi.fn(),
  };
});

vi.mock('../../hooks/useAppState', () => ({
  useAppState: () => hoisted.state,
}));
vi.mock('../../store', () => ({
  store: hoisted.store,
  services: {
    api: {
      authStatus: hoisted.authStatus,
      feishuReadiness: hoisted.feishuReadiness,
      feishuHistoryImport: hoisted.feishuHistoryImport,
      dingtalkHistoryImport: hoisted.dingtalkHistoryImport,
    },
  },
}));

import { ConnectPage } from './ConnectPage';
import {
  FEISHU_OAUTH_UNFINISHED_TITLE,
  markFeishuOAuthPending,
  saveFeishuOAuthRedirectUri,
} from '../accounts/feishuOAuthFeedback';

function identityView(patch: Partial<PlatformIdentityView> = {}): PlatformIdentityView {
  return {
    policy: 'auto',
    effectiveSend: 'user',
    effectiveReceive: 'user',
    user: {
      state: 'linked',
      linked: true,
      displayName: '陈晓',
      hint: '已连接',
      canLink: true,
      linkMethod: 'cli',
    },
    botAvailable: true,
    botHint: '机器人通道可用',
    receiveHint: '个人事件',
    sendHint: '本人发送',
    ...patch,
  };
}

function step(
  id: OnboardingStep['id'],
  state: OnboardingStep['state'],
  patch: Partial<OnboardingStep> = {},
): OnboardingStep {
  return {
    id,
    label: { mail: '邮箱', dingtalk: '钉钉', feishu: '飞书', wechat: '微信' }[id],
    state,
    summary: `${id} 的现状说明`,
    hints: [],
    actions: [],
    ...patch,
  };
}

function onboardingView(patch: Partial<OnboardingView> = {}): OnboardingView {
  return {
    firstRun: true,
    dws: { available: true, version: 'v1.0.68', source: 'tools' },
    overall: { ready: 1, total: 4, needsAction: 3 },
    steps: [
      step('wechat', 'ready', {
        summary: '微信 RPA 通道已就绪',
        hints: ['RPA 桥已就绪'],
        actions: [
          { id: 'wc-link', kind: 'link', label: '打开微信 RPA 说明', url: 'https://weixin.qq.com/help' },
          { id: 'wc-copy', kind: 'copy', label: '复制 RPA 启动说明', text: '启动 scripts/wechat-rpa/rpa_bridge.py 并登录微信桌面端。' },
        ],
      }),
      step('feishu', 'needs_user_auth', {
        summary: '飞书应用已配置，需要你本人扫码授权',
        actions: [
          { id: 'fs-login', kind: 'api', label: '连接飞书账号' },
          { id: 'fs-admin', kind: 'copy', label: '复制管理员清单', text: '1. 开通用户身份权限 im:message.send_as_user' },
        ],
      }),
      step('dingtalk', 'needs_install', {
        summary: '本机还没有 dws，先安装再登录',
        detail: { identity: identityView() },
        actions: [
          { id: 'dt-install', kind: 'command', label: '安装 dws', command: 'pnpm run fetch:dws' },
          { id: 'dt-login', kind: 'api', label: '去登录钉钉' },
        ],
      }),
      step('mail', 'needs_user_auth', {
        summary: '还没有添加邮箱账号',
        actions: [{ id: 'mail-add', kind: 'form', label: '添加邮箱账号' }],
      }),
    ],
    ...patch,
  };
}

const EMPTY_APP_CONFIG = {
  identity: { dingtalk: 'auto' },
  platforms: {
    feishu: { fields: {}, missing: [] },
    dingtalk: { fields: {}, missing: [] },
    wechat: { fields: {}, missing: [] },
  },
  llm: {},
  restartRequired: false,
  envFile: null,
  settingsFile: null,
};

const MAIL_ACCOUNTS = [
  {
    key: 'local-1',
    maskedAddress: 'm***e@qq.com',
    provider: 'qq',
    source: 'file',
  },
  {
    key: 'env-1',
    address: 'z***n@163.com',
    provider: '163',
    source: 'env',
    removable: true,
  },
];

function makeState(patch: Partial<typeof hoisted.state> = {}) {
  hoisted.state = {
    accounts: [],
    health: { received: 0, deduped: 0, sent: 0, failed: 0, dlq: 0 },
    demoMode: false,
    error: null,
    connection: 'connected',
    messages: [],
    onboarding: null,
    appConfig: null,
    ...patch,
  };
}

function renderPage() {
  render(
    <MemoryRouter>
      <AntApp>
        <ConnectPage />
      </AntApp>
    </MemoryRouter>,
  );
}

async function showSetup(platform: OnboardingStep['id'], advanced = false) {
  const card = await screen.findByTestId(`connect-step-${platform}`);
  const toggle = within(card).queryByRole('button', { name: /开始设置|查看详情|查看处理方法/ });
  if (toggle) fireEvent.click(toggle);
  const dialog = await screen.findByRole('dialog');
  if (advanced) fireEvent.click(within(dialog).getByRole('button', { name: /机器人与诊断|更多设置/ }));
  return dialog;
}

beforeEach(() => {
  resetSessionForTest();
  hoisted.authStatus.mockReset();
  vi.clearAllMocks();
  makeState();
  window.sessionStorage.clear();
  hoisted.store.refreshOnboarding.mockResolvedValue(onboardingView());
  hoisted.store.mailAccounts.mockResolvedValue(MAIL_ACCOUNTS);
  hoisted.store.mailAccountTest.mockResolvedValue({ ok: true, message: 'ok' });
  hoisted.store.mailAccountCreate.mockResolvedValue(undefined);
  hoisted.store.mailAccountDelete.mockResolvedValue(undefined);
  hoisted.store.mailAccountVerify.mockResolvedValue({ ok: true, message: 'ok' });
  hoisted.store.refreshAppConfig.mockResolvedValue(EMPTY_APP_CONFIG);
  hoisted.store.loadAppConfig.mockResolvedValue(EMPTY_APP_CONFIG);
  hoisted.store.saveAppConfig.mockResolvedValue({ saved: true, restartRequired: false, hotApplied: true, changedKeys: ['identity.dingtalk'] });
});

afterEach(() => {
  cleanup();
  resetSessionForTest();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe('连接权限与部署能力', () => {
  const owner = { id: 'owner', username: 'one', displayName: '机主', createdAt: '2026-01-01' };
  const member = { ...owner, id: 'member', username: 'two', displayName: '成员' };

  it('本机成员先看到受限说明和返回/登录入口，不请求机主资源；切回机主重新验证', async () => {
    setSession({ token: 'one', user: owner });
    setSession({ token: 'two', user: member });
    hoisted.authStatus.mockResolvedValueOnce({ user: member, machineOwner: null })
      .mockResolvedValueOnce({ user: owner, machineOwner: owner });
    renderPage();
    expect(await screen.findByText(/请用主人账号连接平台/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '登录主人账号' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '返回收件箱' })).toBeInTheDocument();
    expect(screen.queryByText('高级配置')).toBeNull();
    expect(hoisted.store.mailAccounts).not.toHaveBeenCalled();
    expect(hoisted.store.refreshAppConfig).not.toHaveBeenCalled();
    act(() => { switchSession('one'); });
    expect(await screen.findByText(/所有 LinkHub 账号共用这些连接/)).toBeInTheDocument();
    expect(await screen.findByTestId('connect-step-wechat')).toBeInTheDocument();
    expect(hoisted.store.refreshAppConfig).toHaveBeenCalledTimes(1);
  });

  it('迟到的机主状态不让成员获得入口，未核实身份可重试', async () => {
    let resolve!: (status: unknown) => void;
    hoisted.authStatus.mockReturnValueOnce(new Promise((done) => { resolve = done; }))
      .mockResolvedValueOnce({ user: owner, machineOwner: owner })
      .mockResolvedValueOnce({ user: member, machineOwner: null });
    setSession({ token: 'one', user: owner });
    renderPage();
    expect(screen.getByText('正在确认连接权限…')).toBeInTheDocument();
    act(() => setSession({ token: 'two', user: member }));
    expect(await screen.findByText(/暂时无法确认当前账号/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新检测权限' }));
    expect(await screen.findByText(/请用主人账号连接平台/)).toBeInTheDocument();
    await act(async () => { resolve({ user: owner, machineOwner: owner }); });
    expect(screen.queryByText('高级配置')).toBeNull();
    expect(hoisted.store.refreshOnboarding).not.toHaveBeenCalled();
  });

  it('独立账号只可自助连接邮箱、钉钉和飞书，忽略旧返回中的额外平台和机器人入口', async () => {
    setSession({ token: 'two', user: member });
    makeState({ health: { accountIsolation: true } });
    const view = onboardingView();
    view.steps = view.steps.map((s) => s.id === 'mail' ? step('mail', 'needs_user_auth', {
      actions: [{ kind: 'form', id: 'mail-add-account', label: '添加邮箱账号' }],
    }) : s.id !== 'dingtalk' ? s : step('dingtalk', 'needs_user_auth', {
      actions: [{ kind: 'api', id: 'dingtalk-login', label: '本人授权' },
        { kind: 'api', id: 'dingtalk-configure', label: '设置机器人' }],
    }));
    hoisted.store.refreshOnboarding.mockResolvedValue(view);
    renderPage();
    const card = await showSetup('dingtalk');
    expect(screen.getByTestId('connect-step-feishu')).toBeInTheDocument();
    expect(screen.queryByTestId('connect-step-wechat')).toBeNull();
    expect(screen.getByRole('button', { name: /高级配置/ })).toBeInTheDocument();
    expect(screen.queryByText(/机器人|进阶设置与排查/)).toBeNull();
    expect(screen.queryByRole('link', { name: /开发者后台/ })).toBeNull();
    expect(within(card).getByRole('button', { name: /登录钉钉/ })).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: /重新检查/ }));
    await waitFor(() => expect(hoisted.store.refreshOnboarding).toHaveBeenCalledTimes(2));
    const feishuCard = await showSetup('feishu');
    expect(within(feishuCard).queryByRole('list')).toBeNull();
    // 旧返回里不带 feishu- 前缀的飞书动作不应变成隔离档主按钮。
    expect(within(feishuCard).queryByRole('button', { name: /连接飞书账号|复制管理员清单/ })).toBeNull();
    const mailCard = await showSetup('mail');
    expect(within(mailCard).getByRole('button', { name: /添加邮箱账号/ })).toBeInTheDocument();
    expect(hoisted.authStatus).not.toHaveBeenCalled();
    expect(hoisted.store.refreshAppConfig).not.toHaveBeenCalled();
  });

  it('服务器未开放邮箱或钉钉时不补造登录和添加按钮', async () => {
    makeState({ health: { accountIsolation: true } });
    hoisted.store.refreshOnboarding.mockResolvedValue(onboardingView({
      dws: { available: false, source: 'missing' },
      steps: [step('mail', 'needs_admin', { summary: '管理员尚未启用邮箱' }),
        step('dingtalk', 'needs_admin', { summary: '管理员尚未启用钉钉' })],
    }));
    renderPage();
    await showSetup('mail');
    expect(screen.getByText('管理员尚未启用邮箱')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /添加.*邮箱/ })).toBeNull();
    await showSetup('dingtalk');
    expect(screen.queryByRole('button', { name: /登录钉钉/ })).toBeNull();
    expect(screen.queryByText(/开发者后台|机器人/)).toBeNull();
  });

  it.each(['needs_admin', 'error'] as const)('隔离钉钉已授权但收信受阻（%s）仍能查看、退出或换号', async (state) => {
    setSession({ token: 'two', user: member });
    makeState({ health: { accountIsolation: true }, accounts: [{ platform: 'dingtalk', identity: identityView() }] });
    hoisted.store.refreshOnboarding.mockResolvedValue(onboardingView({
      steps: [step('dingtalk', state, {
        summary: '已授权，接收暂不可用',
        detail: { identity: { linked: true }, personalBlocked: true, canReceive: false },
        actions: [{ id: 'dingtalk-status', kind: 'api', label: '刷新连接状态' }],
      })],
    }));
    renderPage();
    const card = await showSetup('dingtalk');
    expect(within(card).queryByRole('button', { name: /登录钉钉|切回自动身份/ })).toBeNull();
    expect(within(card).getByRole('button', { name: /刷新连接状态/ })).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: /管理钉钉账号/ }));
    const modal = await screen.findByRole('dialog');
    expect(within(modal).getByRole('button', { name: /重新登录（换账号）/ })).toBeInTheDocument();
    expect(within(modal).getByRole('button', { name: /注\s*销/ })).toBeInTheDocument();
    expect(hoisted.store.dingtalkPersonalLogin).not.toHaveBeenCalled();
    expect(hoisted.store.dingtalkPersonalLogout).not.toHaveBeenCalled();
  });

  it('本人已授权但接收停用，不补造登录、切身份或应用配置', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(onboardingView({
      steps: [step('dingtalk', 'needs_admin', { summary: '管理员已关闭接收', detail: { personalBlocked: true } })],
    }));
    renderPage();
    const card = await showSetup('dingtalk');
    expect(within(card).getByRole('alert')).toHaveTextContent('钉钉收信未开启。请管理员开启后再检查。');
    expect(within(card).queryByRole('button', { name: /登录|启用本人身份|填写钉钉/ })).toBeNull();
  });
});

describe('连接账号页（授权中心）渲染', () => {
  it('首屏先显示设置入口，不直接跳到外站；展开一个平台时收起另一个', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: '连接账号' })).toBeInTheDocument();
    await screen.findByTestId('connect-step-mail');
    expect(screen.queryByRole('link', { name: /打开飞书开发者后台/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /打开钉钉开发者后台/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /打开 QQ 邮箱/ })).toBeNull();
    expect(screen.queryByText('pnpm run fetch:dws')).toBeNull();

    const cards = Array.from(document.querySelectorAll('[data-testid^="connect-step-"]'));
    expect(cards.map((el) => el.getAttribute('data-testid'))).toEqual([
      'connect-step-mail',
      'connect-step-dingtalk',
      'connect-step-feishu',
      'connect-step-wechat',
    ]);
    expect(within(cards[0] as HTMLElement).getByText('待添加')).toBeInTheDocument();
    expect(within(cards[1] as HTMLElement).getByText('需安装')).toBeInTheDocument();
    expect(within(cards[2] as HTMLElement).getByText('待登录')).toBeInTheDocument();
    expect(within(cards[3] as HTMLElement).getByText('已连接')).toBeInTheDocument();
    // 未就绪的卡片直接展开动作；已就绪卡片默认折叠（详情按钮在卡片头，动作按钮在 body）
    expect(within(cards[3] as HTMLElement).getByRole('button', { name: /查看详情/ })).toBeInTheDocument();
    const dingtalk = await showSetup('dingtalk', true);
    expect(within(dingtalk).getByRole('link', { name: /打开钉钉开发者后台（仅配置机器人）/ }))
      .toHaveAttribute('href', 'https://open-dev.dingtalk.com/');
    expect(screen.getByText(/LinkHub 内置/)).toBeInTheDocument();
    await showSetup('feishu');
    expect(screen.queryByText('pnpm run fetch:dws')).toBeNull();
    expect(within(cards[3] as HTMLElement).queryByRole('button', { name: /打开微信 RPA 说明/ })).toBeNull();
  });

  it('已就绪卡片可折叠查看详情 + 刷新状态', async () => {
    renderPage();
    const wechat = await showSetup('wechat', true);
    expect(within(wechat).queryByText('RPA 桥已就绪')).toBeNull();
    expect(within(wechat).getByRole('button', { name: '管理微信' })).toBeInTheDocument();
    expect(within(wechat).queryByRole('link', { name: /下载电脑版微信/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /刷新状态/ }));
    await waitFor(() => expect(hoisted.store.refreshOnboarding).toHaveBeenCalledTimes(2));
  });

  it('已连接的飞书、钉钉卡片可自助导入最近 7 天 / 30 天历史记录', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(onboardingView({
      steps: [
        step('feishu', 'ready', { summary: '飞书已连接，消息以你本人身份收发。' }),
        step('dingtalk', 'ready', { summary: '钉钉已连接，消息以你本人身份收发。' }),
      ],
    }));
    hoisted.feishuHistoryImport.mockResolvedValue({
      days: 7, hours: 168, conversations: 2, fetchedMessages: 10, added: 4,
      duplicates: 3, skipped: 3, failedConversations: 0, durationMs: 80, errors: [],
    });
    hoisted.dingtalkHistoryImport.mockResolvedValue({
      hours: 720, conversations: 3, fetchedMessages: 20, added: 6,
      duplicates: 10, skipped: 4, failedConversations: 1, durationMs: 90, errors: ['读取会话失败'],
    });
    renderPage();

    const feishu = await showSetup('feishu');
    const feishuPanel = await within(feishu).findByTestId('history-import-feishu');
    expect(feishu).not.toHaveTextContent(/只导别人发来的|30 天可能|试着收发|进阶设置与排查/);
    expect(within(feishu).queryByRole('alert')).toBeNull();
    fireEvent.click(within(feishuPanel).getByRole('button', { name: '导入最近 7 天' }));
    await waitFor(() => expect(hoisted.feishuHistoryImport).toHaveBeenCalledWith({ days: 7 }));
    expect(await within(feishuPanel).findByRole('status'))
      .toHaveTextContent('最近 7 天新入库 4 条，重复 3 条，跳过 3 条');
    fireEvent.click(within(feishuPanel).getByRole('button', { name: '导入最近 30 天' }));
    await waitFor(() => expect(hoisted.feishuHistoryImport).toHaveBeenLastCalledWith({ days: 30 }));

    const dingtalk = await showSetup('dingtalk');
    const dingtalkPanel = await within(dingtalk).findByTestId('history-import-dingtalk');
    expect(dingtalk).not.toHaveTextContent(/试着给同事|30 天可能|进阶设置与排查|机器人设置/);
    expect(within(dingtalk).queryByRole('alert')).toBeNull();
    expect(within(dingtalk).getByRole('button', { name: '机器人与诊断' })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(within(dingtalkPanel).getByRole('button', { name: '导入最近 30 天' }));
    await waitFor(() => expect(hoisted.dingtalkHistoryImport).toHaveBeenCalledWith({ hours: 720 }));
    expect(await within(dingtalkPanel).findByRole('status'))
      .toHaveTextContent('最近 30 天新入库 6 条，重复 10 条，跳过 4 条，1 个会话没拉成功');
  });

  it('同一列表有正常邮箱和收信失败的邮箱时，指出需检查的邮箱，不让用户重复添加', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(onboardingView({
      steps: [step('mail', 'error', { detail: { accounts: [
        { key: 'env-1', receiveState: 'ready', canSend: true },
        { key: 'local-1', receiveState: 'failed', canSend: true, receiveHint: 'IMAP 检查失败' },
      ] } })],
    }));
    renderPage();
    const dialog = await showSetup('mail');
    const card = screen.getByTestId('connect-step-mail');
    expect(within(card).getByText('收信异常')).toBeVisible();
    expect(card.querySelector('header')).toHaveTextContent('当前连接账号：m***e@qq.com、z***n@163.com');
    expect(card.querySelector('header')).not.toHaveTextContent('收信检查失败');
    expect(within(dialog).getByRole('group', { name: '邮箱操作' })).toBeInTheDocument();
    expect(within(dialog).getByText('可收信')).toBeInTheDocument();
    const failed = within(dialog).getByText('m***e@qq.com').closest('li')!;
    expect(within(failed).getByText('IMAP 检查失败')).toBeInTheDocument();
    expect(within(dialog).getByText('z***n@163.com').closest('li')).not.toHaveTextContent('IMAP 检查失败');
    expect(within(dialog).queryByText(/先检查收信失败的邮箱|三步连上你的邮箱|进阶设置与排查/)).toBeNull();
    expect(within(dialog).getByRole('button', { name: /添加邮箱账号$/ })).toBeInTheDocument();
  });

  it('平台卡片显示当前账号，未连接不沿用旧名称；钉钉无显示名时使用本人登录名', async () => {
    hoisted.store.dingtalkPersonalStatus.mockResolvedValueOnce({ authenticated: true, userName: '陈晓' });
    hoisted.store.refreshOnboarding.mockResolvedValue(onboardingView({
      steps: [
        step('dingtalk', 'error', { detail: { identity: { linked: true }, personalBlocked: true, canSend: true, canReceive: false } }),
        step('feishu', 'ready', { detail: { identity: { linked: true, displayName: '测试同事' } } }),
        step('wechat', 'needs_install', { detail: { identity: { linked: false, displayName: '旧账号' } } }),
      ],
    }));
    renderPage();
    const ding = await screen.findByTestId('connect-step-dingtalk');
    expect(ding).toHaveTextContent('仅可发送');
    expect(await within(ding).findByText('当前连接账号：陈晓')).toBeVisible();
    expect(screen.getByTestId('connect-step-feishu').querySelector('p')?.textContent).toBe('当前连接账号：测试同事');
    expect(screen.getByTestId('connect-step-wechat').querySelector('p')).toBeNull();
  });

  it('邮箱账号列表：可确认删除管理员添加的账号，成功后该行消失', async () => {
    renderPage();
    await showSetup('mail');
    const list = await screen.findByTestId('mail-accounts');
    expect(within(list).getByText('m***e@qq.com')).toBeInTheDocument();
    expect(within(list).getByText('z***n@163.com')).toBeInTheDocument();
    expect(within(list).getByText('手动添加')).toBeInTheDocument();
    expect(within(list).getByText('管理员添加')).toBeInTheDocument();
    const row = within(list).getByText('z***n@163.com').closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: /删\s*除/ }));
    await screen.findByText('删除这个邮箱账号？');
    const confirm = document.querySelector('.ant-popconfirm') as HTMLElement;
    hoisted.store.mailAccounts.mockResolvedValue([MAIL_ACCOUNTS[0]]);
    fireEvent.click(within(confirm).getByRole('button', { name: /删\s*除/ }));
    await waitFor(() => expect(hoisted.store.mailAccountDelete).toHaveBeenCalledWith('env-1'));
    await waitFor(() => expect(within(list).queryByText('z***n@163.com')).not.toBeInTheDocument());
    expect(within(list).getByText('m***e@qq.com')).toBeVisible();
  });

  it('邮箱卡片的 form 动作展开新增表单', async () => {
    renderPage();
    await showSetup('mail');
    fireEvent.click(screen.getByRole('button', { name: /添加邮箱账号/ }));
    expect(await screen.findByTestId('mail-account-form')).toBeInTheDocument();
  }, 15000);

  it('飞书卡片直接运行连接检查并就地显示问题', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(onboardingView({
      steps: [step('feishu', 'ready', {
        actions: [
          { id: 'feishu-status', kind: 'api', label: '刷新连接状态' },
          { id: 'feishu-doctor', kind: 'command', label: '命令行自检', command: 'pnpm run doctor --platform=feishu' },
        ],
      })],
    }));
    hoisted.feishuReadiness.mockResolvedValueOnce({
      mode: 'real',
      checks: [{ id: 'list', title: '会话读取', status: 'fix', detail: '请开通会话读取权限' }],
    });
    renderPage();
    const card = await showSetup('feishu');
    fireEvent.click(within(card).getByRole('button', { name: '检查连接状态' }));
    const result = await within(card).findByRole('region', { name: '飞书接入检查结果' });
    expect(result).toHaveTextContent('请开通会话读取权限');
    expect(hoisted.feishuReadiness).toHaveBeenCalledTimes(1);
    expect(within(card).queryByRole('button', { name: '刷新连接状态' })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: '更多设置' }));
    expect(within(card).queryByText(/pnpm run doctor/)).toBeNull();
  });

  it('演示模式如实标注，不伪造已连接', async () => {
    makeState({ demoMode: true });
    hoisted.store.refreshOnboarding.mockResolvedValue(
      onboardingView({
        overall: { ready: 0, total: 4, needsAction: 0 },
        steps: (['mail', 'dingtalk', 'feishu', 'wechat'] as const).map((id) =>
          step(id, 'mock', { summary: '演示模式：不会连接真实账号' }),
        ),
      }),
    );
    renderPage();
    expect(await screen.findByText(/演示模式下不会连接真实账号/)).toBeInTheDocument();
    expect(screen.getAllByText('演示模式').length).toBe(4);
  });

  it('后端未提供 /api/onboarding：给中文升级提示与重试，不白屏', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(null);
    renderPage();
    expect(await screen.findByText('暂时无法检查账号连接')).toBeInTheDocument();
    expect(screen.getByText(/暂时读不到连接状态/)).toBeInTheDocument();
    const preparation = screen.getByRole('region', { name: '连接前可以准备' });
    expect(within(preparation).getByText(/选择|选服务商/)).toBeInTheDocument();
    expect(within(preparation).queryAllByRole('link')).toHaveLength(0);
    expect(screen.getByRole('button', { name: /重\s*试/ })).toBeInTheDocument();
  });
});

describe('连接账号页动作分发', () => {
  it('link 动作：打开官方后台；被浏览器拦截时展示可点击链接与复制', async () => {
    renderPage();
    const wechat = await showSetup('wechat', true);

    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(within(wechat).getByRole('button', { name: /打开微信 RPA 说明/ }));
    expect(openSpy).toHaveBeenCalledWith('https://weixin.qq.com/help', '_blank', 'noopener');
    expect(await screen.findByText('浏览器拦截了新窗口')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /weixin\.qq\.com/ })).toHaveAttribute(
      'href',
      'https://weixin.qq.com/help',
    );
  }, 15000);

  it('copy 动作：复制管理员清单到剪贴板', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderPage();
    await showSetup('feishu', true);
    fireEvent.click(await screen.findByRole('button', { name: /复制管理员清单/ }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('1. 开通用户身份权限 im:message.send_as_user'),
    );
  });

  it('command 动作：直接展示可复制命令（如内置 dws 下载）', async () => {
    renderPage();
    await showSetup('dingtalk', true);
    expect(await screen.findByText('pnpm run fetch:dws')).toBeInTheDocument();
    expect(screen.getByText('命令')).toBeInTheDocument();
  });

  it('api 动作（钉钉）：只打开「连接钉钉」弹窗，不预写 identity', async () => {
    renderPage();
    await showSetup('dingtalk');
    fireEvent.click(await screen.findByRole('button', { name: /^(?:global )?登录钉钉$/ }));
    expect(await screen.findByText('连接钉钉')).toBeInTheDocument();
    // 二轮 UI 复验 P1：登录前不得 PUT identity（取消/关闭必须无副作用）
    expect(hoisted.store.saveAppConfig).not.toHaveBeenCalled();
  });

  it('api 动作（飞书）：复用现有 OAuth 流程（开空白页后跳授权 URL）', async () => {
    const tab = { opener: null as unknown, location: { href: '' } };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    renderPage();
    await showSetup('feishu');
    fireEvent.click(await screen.findByRole('button', { name: /连接飞书账号/ }));

    await waitFor(() => expect(hoisted.store.feishuOAuthStart).toHaveBeenCalledTimes(1));
    expect(tab.location.href).toBe(
      'https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=demo',
    );
  });

  it('飞书授权未完成（20029）：飞书卡片动作里复用同一套帮助 + 本次真实回调地址', async () => {
    const redirectUri = 'http://localhost:3901/api/feishu/oauth/callback';
    markFeishuOAuthPending(window.sessionStorage);
    saveFeishuOAuthRedirectUri(window.sessionStorage, redirectUri);
    renderPage();

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(FEISHU_OAUTH_UNFINISHED_TITLE)).toBeInTheDocument();
    expect(within(dialog).getByTestId('feishu-oauth-redirect-uri')).toHaveTextContent(redirectUri);
    expect(within(dialog).getByRole('button', { name: /复制地址/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /重新授权/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /我知道了/ })).toBeInTheDocument();
  });
});




describe('白号改造：缺凭据 / 一登即用 / 邮箱验证', () => {
  function whiteAccountView(): OnboardingView {
    return onboardingView({
      overall: { ready: 0, total: 4, needsAction: 4 },
      steps: [
        step('mail', 'needs_user_auth', {
          summary: '还没有邮箱账号',
          actions: [{ id: 'mail-add', kind: 'form', label: '添加邮箱账号' }],
        }),
        step('dingtalk', 'needs_admin', {
          summary: '缺少机器人应用凭据；可改用仅本人身份',
          detail: { effectiveSend: 'mock', missing: ['DINGTALK_CLIENT_ID', 'DINGTALK_CLIENT_SECRET'] },
          actions: [
            { id: 'dingtalk-personal-login', kind: 'api', label: '用钉钉本人账号登录（推荐，无需机器人应用）' },
          ],
        }),
        step('feishu', 'needs_admin', {
          summary: '缺少飞书应用凭据',
          detail: { missing: ['FEISHU_APP_ID', 'FEISHU_APP_SECRET'] },
          actions: [{ id: 'feishu-configure', kind: 'form', label: '填写飞书应用凭据' }],
        }),
        step('wechat', 'needs_admin', {
          summary: '缺少微信 RPA 桥配置',
          detail: { missing: ['WECHAT_BRIDGE_URL'] },
          actions: [{ id: 'wechat-configure', kind: 'form', label: '填写微信 RPA 桥地址' }],
        }),
      ],
    });
  }

  it('进阶设置显示缺少的凭据，主操作打开对应平台的配置弹窗', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(whiteAccountView());
    renderPage();

    const card = await showSetup('feishu', true);
    const missing = await screen.findByTestId('connect-missing-feishu');
    expect(missing.textContent).toContain('飞书 App ID');
    expect(missing.textContent).toContain('飞书 App Secret');
    // 不把内部变量名直接铺给客户
    expect(missing.textContent).not.toContain('FEISHU_APP_ID');

    fireEvent.click(within(card).getByRole('button', { name: /填写飞书应用信息/ }));
    await waitFor(() =>
      expect(document.querySelector('.ant-modal-title')?.textContent).toContain('平台应用配置'),
    );
  });

  it('微信展开后可以直接下载或连接，设置弹窗仍然可用', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(whiteAccountView());
    renderPage();

    const card = await screen.findByTestId('connect-step-wechat');
    expect(within(card).queryByRole('button', { name: '连接微信' })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: '开始设置' }));
    const setupDialog = await screen.findByRole('dialog', { name: '微信设置' });
    expect(within(setupDialog).getByRole('link', { name: /下载电脑版微信/ })).toHaveAttribute('href', 'https://pc.weixin.qq.com/');
    fireEvent.click(within(setupDialog).getByRole('button', { name: '连接微信' }));
    const dialog = await screen.findByRole('dialog', { name: '微信连接设置' });
    expect(await within(dialog).findByRole('button', { name: '连接微信' })).toBeInTheDocument();
    expect(hoisted.store.saveAppConfig).not.toHaveBeenCalled();
  });

  it('钉钉「一登即用」：只打开登录弹窗，登录前不预写 identity', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(whiteAccountView());
    renderPage();

    await showSetup('dingtalk');
    fireEvent.click(await screen.findByRole('button', { name: /^(?:global )?登录钉钉$/ }));
    expect(await screen.findByText('连接钉钉')).toBeInTheDocument();
    expect(hoisted.store.saveAppConfig).not.toHaveBeenCalled();
  });

  it('不显示连接进度行，只保留平台卡片', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(
      onboardingView({ overall: { ready: 1, total: 4, needsAction: 0 } }),
    );
    renderPage();

    expect(await screen.findByRole('heading', { name: '连接账号' })).toBeInTheDocument();
    expect(screen.queryByText(/已连接 \d+ \/ \d+/)).toBeNull();
    expect(screen.queryByText(/个平台未完成设置/)).toBeNull();
    expect(screen.queryByText('平台已全部连接')).not.toBeInTheDocument();
  });

  it('未验证邮箱账号：显示「未验证」并可点「验证邮箱」调用 verify 接口', async () => {
    hoisted.store.mailAccounts.mockResolvedValue([
      { key: 'u1', maskedAddress: 'u***1@qq.com', provider: 'qq', source: 'file', verified: false },
    ]);
    renderPage();

    await showSetup('mail');
    expect(await screen.findByText('未验证')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /验证邮箱/ }));
    await waitFor(() => expect(hoisted.store.mailAccountVerify).toHaveBeenCalledWith('u1'));
  });

  it('mail-enable-real：保存 modes.mail=real，需要重启时显示常驻重启提示', async () => {
    hoisted.store.refreshOnboarding.mockResolvedValue(
      onboardingView({
        steps: [
          step('mail', 'needs_user_auth', {
            actions: [{ id: 'mail-enable-real', kind: 'api', label: '启用真实收信' }],
          }),
          step('dingtalk', 'mock', { actions: [] }),
          step('feishu', 'mock', { actions: [] }),
          step('wechat', 'mock', { actions: [] }),
        ],
      }),
    );
    hoisted.store.saveAppConfig.mockResolvedValue({
      saved: true,
      restartRequired: true,
      changedKeys: ['modes.mail'],
    });
    renderPage();

    await showSetup('mail');
    fireEvent.click(await screen.findByRole('button', { name: /启用真实收信/ }));
    await waitFor(() =>
      expect(hoisted.store.saveAppConfig).toHaveBeenCalledWith({ modes: { mail: 'real' } }),
    );
    expect(await screen.findByText(/需要重新打开 LinkHub 才生效/)).toBeInTheDocument();
  });
});

describe('二轮 UI 复验：钉钉登录时序 / 未登录提示 / .env 锁定', () => {
  it('已启用本人身份但未登录：显式提示并给「重新登录」，不显示 Mock 已连接', async () => {
    const notLinked = identityView({ policy: 'auto', effectiveSend: 'user', effectiveReceive: 'user' });
    notLinked.user = { ...notLinked.user, state: 'not_linked', linked: false, hint: '本人身份未登录' };
    makeState({
      accounts: [
        {
          platform: 'dingtalk',
          label: '钉钉',
          mode: 'real',
          configured: true,
          identity: notLinked,
          missing: [],
          warnings: [],
          issues: [],
          canReceive: false,
          canSend: false,
        },
      ],
      appConfig: { identity: { dingtalk: 'user' } },
      onboarding: onboardingView({
        steps: [
          step('mail', 'needs_user_auth'),
          step('dingtalk', 'needs_user_auth', {
            detail: { effectiveSend: 'user', runtimePolicy: 'user', identity: { state: 'not_linked' } },
            actions: [
              { id: 'dingtalk-login', kind: 'api', label: '用钉钉本人账号登录（推荐，无需机器人应用）' },
            ],
          }),
          step('feishu', 'needs_admin'),
          step('wechat', 'needs_admin'),
        ],
      }),
    });
    renderPage();

    await showSetup('dingtalk');
    expect(await screen.findByTestId('dingtalk-identity-warning')).toHaveTextContent(
      /登录前无法发送消息/,
    );
    const relogin = await screen.findByRole('button', { name: /重新登录钉钉/ });
    hoisted.store.dingtalkPersonalStatus.mockResolvedValue({ available: true, authenticated: false });
    hoisted.store.dingtalkPersonalLogin.mockClear();
    fireEvent.click(relogin);
    expect(await screen.findByText('选择登录方式')).toBeInTheDocument();
    expect(screen.getByText(/用别人分享的网址，选「使用授权码登录」/)).toBeInTheDocument();
    expect(hoisted.store.dingtalkPersonalLogin).not.toHaveBeenCalled();
  });

  it('.env 锁定 identity：保存后显示常驻警告，不出现「已立即生效」', async () => {
    const linked = identityView({ effectiveSend: 'mock', effectiveReceive: 'mock' });
    hoisted.store.saveAppConfig.mockResolvedValue({
      saved: false,
      restartRequired: false,
      hotApplied: false,
      ignoredByEnv: ['DINGTALK_IDENTITY'],
      changedKeys: ['identity.dingtalk'],
    });
    makeState({
      accounts: [
        {
          platform: 'dingtalk',
          label: '钉钉',
          mode: 'mock',
          configured: true,
          identity: linked,
          missing: [],
          warnings: [],
          issues: [],
          canReceive: true,
          canSend: true,
        },
      ],
      onboarding: onboardingView({
        steps: [
          step('mail', 'needs_user_auth'),
          step('dingtalk', 'mock', {
            detail: { effectiveSend: 'mock' },
            actions: [{ id: 'dingtalk-enable-personal-only', kind: 'api', label: '启用本人身份模式' }],
          }),
          step('feishu', 'needs_admin'),
          step('wechat', 'needs_admin'),
        ],
      }),
    });
    renderPage();

    await showSetup('dingtalk');
    fireEvent.click(await screen.findByRole('button', { name: /启用我的钉钉账号/ }));
    expect(await screen.findByTestId('connect-config-warning')).toHaveTextContent(/钉钉身份策略/);
    expect(screen.queryByText(/已立即生效（无需重启）/)).not.toBeInTheDocument();
  });

  it('登录弹窗关闭后无副作用：不 PUT identity、不出现重启提示', async () => {
    makeState({ onboarding: onboardingView() });
    renderPage();
    await showSetup('dingtalk');
    fireEvent.click(await screen.findByRole('button', { name: /^(?:global )?登录钉钉$/ }));
    expect(await screen.findByText('连接钉钉')).toBeInTheDocument();
    const footerClose = document.querySelector('.ant-modal-footer button');
    expect(footerClose).not.toBeNull();
    fireEvent.click(footerClose as HTMLElement);
    expect(hoisted.store.saveAppConfig).not.toHaveBeenCalled();
    expect(screen.queryByText(/需要重新打开 LinkHub 才生效/)).not.toBeInTheDocument();
  });
});


describe('二轮复验：身份热应用 / 飞书真实模式动作', () => {
  it('linked+mock 点「启用本人身份模式」：hotApplied:true 时提示立即生效，不出现重启提示', async () => {
    const linked = identityView({ effectiveSend: 'mock', effectiveReceive: 'mock' });
    hoisted.store.saveAppConfig.mockResolvedValue({
      saved: true,
      restartRequired: false,
      hotApplied: true,
      hotAppliedKeys: ['identity.dingtalk'],
      changedKeys: ['identity.dingtalk'],
    });
    makeState({
      accounts: [
        {
          platform: 'dingtalk',
          label: '钉钉',
          mode: 'mock',
          configured: true,
          identity: linked,
          missing: [],
          warnings: [],
          issues: [],
          canReceive: true,
          canSend: true,
        },
      ],
      onboarding: onboardingView({
        steps: [
          step('mail', 'needs_user_auth'),
          step('dingtalk', 'mock', { actions: [{ id: 'dingtalk-enable-personal-only', kind: 'api', label: '仅用本人身份（立即生效，无需重启）' }] }),
          step('feishu', 'needs_admin'),
          step('wechat', 'needs_admin'),
        ],
      }),
    });
    renderPage();

    await showSetup('dingtalk');
    fireEvent.click(await screen.findByRole('button', { name: /启用我的钉钉账号/ }));
    await waitFor(() =>
      expect(hoisted.store.saveAppConfig).toHaveBeenCalledWith({ identity: { dingtalk: 'user' } }),
    );
    expect(await screen.findByText(/已立即生效（无需重启）/)).toBeInTheDocument();
    expect(screen.queryByText(/需要重新打开 LinkHub 才生效/)).not.toBeInTheDocument();
  });

  it('feishu-mode-real：保存 modes.feishu=real 是静态键，走重启提示', async () => {
    hoisted.store.saveAppConfig.mockResolvedValue({
      saved: true,
      restartRequired: true,
      hotApplied: false,
      changedKeys: ['modes.feishu'],
    });
    const feishuView = onboardingView({
      steps: [
        step('mail', 'needs_user_auth'),
        step('dingtalk', 'needs_user_auth'),
        step('feishu', 'needs_admin', {
          actions: [
            {
              id: 'feishu-mode-real',
              kind: 'api',
              label: '改为真实模式（保存后需重启 LinkHub）',
              path: '/api/app-config',
              method: 'PUT',
              payload: { modes: { feishu: 'real' } },
            },
          ],
        }),
        step('wechat', 'needs_admin'),
      ],
    });
    hoisted.store.refreshOnboarding.mockResolvedValue(feishuView);
    makeState({ onboarding: feishuView });
    renderPage();

    await showSetup('feishu');
    fireEvent.click(await screen.findByRole('button', { name: /改为真实模式/ }));
    await waitFor(() =>
      expect(hoisted.store.saveAppConfig).toHaveBeenCalledWith({ modes: { feishu: 'real' } }),
    );
    expect(await screen.findByText(/需要重新打开 LinkHub 才生效/)).toBeInTheDocument();
  });
});

