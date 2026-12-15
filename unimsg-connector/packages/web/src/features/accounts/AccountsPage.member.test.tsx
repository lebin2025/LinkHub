/**
 * 普通成员视角：账号页不显示「一键自检」按钮（自检会真实探测机器主人名下的邮箱与平台凭据，
 * 后端也会 403）；机器主人登录时按钮仍正常可见。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { App as AntApp } from 'antd';
import type { PlatformIdentityView, UserIdentityStatus } from '@unimsg/shared';
import { ACCOUNTS } from '../../services/mock/fixtures';
import { Platform } from '../../types';
import { clearSession, setSession } from '../../services/session';

const hoisted = vi.hoisted(() => {
  const state = {
    accounts: [] as unknown[],
    health: { received: 0, deduped: 0, sent: 0, sentMock: 0, failed: 0, dlq: 0 },
    demoMode: false,
    error: null as string | null,
    connection: 'connected' as 'connected' | 'reconnecting' | 'offline',
    messages: [] as unknown[],
  };
  const api = {
    authStatus: vi.fn(),
    runDoctor: vi.fn(async () => ({ generatedAt: new Date().toISOString(), checks: [] })),
  };
  const store = {
    refreshAccounts: vi.fn(async () => {}),
    refreshHealth: vi.fn(async () => {}),
    dingtalkPersonalStatus: vi.fn(async () => undefined),
    feishuOAuthStart: vi.fn(),
  };
  return { state, api, store };
});

vi.mock('../../hooks/useAppState', () => ({ useAppState: () => hoisted.state }));
vi.mock('../../store', () => ({ store: hoisted.store, services: { api: hoisted.api } }));

import { AccountsPage } from './AccountsPage';

const FEISHU_ACCOUNT = ACCOUNTS.find((a) => a.platform === Platform.FEISHU)!;

function identityView(): PlatformIdentityView {
  const user: UserIdentityStatus = {
    state: 'linked',
    linked: true,
    hint: '已连接本人账号',
    canLink: true,
    linkMethod: 'oauth',
  };
  return {
    policy: 'auto',
    effectiveSend: 'user',
    effectiveReceive: 'user',
    user,
    botAvailable: true,
    botHint: '机器人可用',
    receiveHint: '本人身份',
    sendHint: '本人身份',
  };
}

function renderPage() {
  render(
    <MemoryRouter>
      <AntApp>
        <AccountsPage />
      </AntApp>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  hoisted.state.accounts = [{ ...FEISHU_ACCOUNT, identity: identityView(), mode: 'real' }];
  hoisted.api.authStatus.mockReset();
  vi.spyOn(hoisted.store, 'dingtalkPersonalStatus').mockResolvedValue(undefined as never);
});

afterEach(() => {
  clearSession();
  vi.restoreAllMocks();
});

describe('账号页自检按钮按角色显示', () => {
  it('普通成员：不显示「一键自检」按钮', async () => {
    hoisted.api.authStatus.mockResolvedValue({
      requireLogin: true,
      hasUsers: true,
      machineOwner: { id: 'owner-1', displayName: '主人' },
      user: { id: 'member-1', username: 'member', displayName: '成员', createdAt: '' },
    });
    setSession({
      token: 'member-token',
      user: { id: 'member-1', username: 'member', displayName: '成员', createdAt: '' },
    });
    renderPage();
    await waitFor(() => expect(hoisted.api.authStatus).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('run-doctor')).toBeNull());
  });

  it('机器主人：正常显示「一键自检」按钮且可点击', async () => {
    hoisted.api.authStatus.mockResolvedValue({
      requireLogin: true,
      hasUsers: true,
      machineOwner: { id: 'owner-1', displayName: '主人' },
      user: { id: 'owner-1', username: 'owner', displayName: '主人', createdAt: '' },
    });
    setSession({
      token: 'owner-token',
      user: { id: 'owner-1', username: 'owner', displayName: '主人', createdAt: '' },
    });
    renderPage();
    const btn = await screen.findByTestId('run-doctor');
    expect(btn).toBeInTheDocument();
    expect((btn as HTMLButtonElement).disabled).toBe(false);
  });
});
