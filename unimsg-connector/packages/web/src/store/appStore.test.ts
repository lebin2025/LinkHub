import { describe, expect, it, vi } from 'vitest';
import { AppStore, PAGE_SIZE, filterMessages } from './appStore';
import { EmitterRealtime } from '../services/realtime';
import { MockApi } from '../services/mock/mockApi';
import { MsgStatus, Platform } from '../types';
import type { UnifiedMessage } from '../types';
import type { MessageApi } from '../services/api';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeStore() {
  const realtime = new EmitterRealtime();
  const api = new MockApi(realtime, { latency: 0, sendDelay: 5, syncDelay: 5, enrichDelay: 5 });
  return { store: new AppStore(api, realtime), api, realtime };
}

describe('回复身份：选了就要一路传到服务端', () => {
  it('store.reply 把 identity 透传给 api.reply（前端不吞掉「本人/机器人」）', async () => {
    const api = { reply: vi.fn(async () => ({ message: {} as never, taskId: 't1' })) };
    const store = new AppStore(api as unknown as MessageApi, new EmitterRealtime());
    vi.spyOn(store, 'refreshHealth').mockResolvedValue(undefined);

    await store.reply('t1', '收到', undefined, 'user');
    expect(api.reply).toHaveBeenCalledWith('t1', '收到', undefined, 'user');

    // 不传 = 跟随后端平台策略（参数必须是 undefined，而不是被塞成默认值）
    await store.reply('t1', '收到');
    expect(api.reply).toHaveBeenLastCalledWith('t1', '收到', undefined, undefined);
  });
});

describe('AppStore', () => {
  it('兜底对账：页面可见时定期静默重拉，WS 断链也不会让界面停住', async () => {
    vi.useFakeTimers();
    try {
      const { store, api } = makeStore();
      const listSpy = vi.spyOn(api, 'list');
      await store.init();
      const before = listSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(listSpy.mock.calls.length).toBe(before + 1);
      store.dispose();
      // dispose 之后定时器要停：再走 15 秒不会多拉一次
      await vi.advanceTimersByTimeAsync(15_000);
      expect(listSpy.mock.calls.length).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('初始化后加载消息、账号与健康指标', async () => {
    const { store } = makeStore();
    await store.init();
    const state = store.getSnapshot();
    expect(state.loading).toBe(false);
    expect(state.messages.length).toBeGreaterThanOrEqual(12);
    // 四类数据源：飞书 / 钉钉 / 微信 / 邮箱
    expect(state.accounts).toHaveLength(4);
    expect(state.accounts.find((a) => a.platform === Platform.MAIL)?.accounts?.length).toBeGreaterThan(0);
    expect(state.health?.received).toBeGreaterThan(0);
    expect(state.health?.sentMock).toBeGreaterThanOrEqual(0);
  });

  it('筛选条件生效且不改变原始消息', () => {
    const { store } = makeStore();
    store.setFilters({ platform: Platform.DINGTALK, keyword: '周报' });
    const state = store.getSnapshot();
    const visible = filterMessages(state.messages, state.filters);
    expect(visible.every((m) => m.platform === Platform.DINGTALK)).toBe(true);
    expect(state.messages.length).toBeGreaterThanOrEqual(visible.length);
  });

  it('实时事件驱动列表更新（不重新拉取列表）', async () => {
    const { store } = makeStore();
    await store.init();
    const before = store.getSnapshot().messages.length;
    await store.simulateIncoming();
    await wait(10);
    expect(store.getSnapshot().messages.length).toBe(before + 1);
  });

  it('回复后状态随实时事件推进', async () => {
    const { store } = makeStore();
    await store.init();
    const target = store.getSnapshot().messages.find((m) => m.status === MsgStatus.RECEIVED);
    expect(target).toBeTruthy();
    await store.reply(target!.traceId, '收到');
    await wait(40);
    const updated = store.getSnapshot().messages.find((m) => m.traceId === target!.traceId);
    expect(updated?.status).toBe(MsgStatus.SYNCED);
  });

  it('标记完成后本地状态同步', async () => {
    const { store } = makeStore();
    await store.init();
    const todo = store.getSnapshot().messages.find((m) => m.type === 'todo' && !m.done);
    expect(todo).toBeTruthy();
    await store.markDone(todo!.traceId);
    const updated = store.getSnapshot().messages.find((m) => m.traceId === todo!.traceId);
    expect(updated?.done).toBe(true);
  });

  it('demoMode 由数据源派生：MockApi 为 true，非演示 API 为 false', async () => {
    const { store: mockStore } = makeStore();
    expect(mockStore.getSnapshot().demoMode).toBe(true);

    const realtime = new EmitterRealtime();
    const httpLikeApi: MessageApi = {
      register: async () => Promise.reject(new Error('unused')),
      login: async () => Promise.reject(new Error('unused')),
      logout: async () => Promise.resolve(),
      me: async () => undefined,
      authStatus: async () => ({ requireLogin: true, hasUsers: false, machineOwner: null, user: null }),
      changePassword: async () => Promise.reject(new Error('unused')),
      logoutAll: async () => Promise.reject(new Error('unused')),
      claimMessages: async () => ({ claimed: 0 }),
      resetPassword: async () => Promise.reject(new Error('unused')),
      list: async () => [],
      get: async () => undefined,
      reply: async () => Promise.reject(new Error('unused')),
      compose: async () => Promise.reject(new Error('unused')),
      reanalyze: async () => Promise.reject(new Error('unused')),
      wechatPull: async () => Promise.reject(new Error('unused')),
      wechatBridgeStatus: async () => Promise.reject(new Error('unused')),
      startWechatBridge: async () => Promise.reject(new Error('unused')),
      stopWechatBridge: async () => Promise.reject(new Error('unused')),
      contacts: async (platform) => ({ platform, available: false, items: [] }),
      contactsPeople: async (platform) => ({ platform, available: false, items: [] }),
      capabilities: async () => [],
      feishuOAuthStart: async () => ({ url: '' }),
      dingtalkPersonalLogin: async () => Promise.reject(new Error('unused')),
      dingtalkPersonalStatus: async () => ({
        available: false,
        authenticated: false,
        hint: 'unused',
      }),
      dingtalkPersonalLogout: async () => Promise.resolve(),
      markDone: async () => Promise.reject(new Error('unused')),
      snooze: async () => Promise.reject(new Error('unused')),
markTodo: async () => Promise.reject(new Error('unused')),
      markRead: async () => Promise.reject(new Error('unused')),
      markAllRead: async () => 0,
      downloadAttachment: async () => Promise.reject(new Error('unused')),
      trace: async () => ({ data: [], log: [] }),
      accounts: async () => [],
      health: async () => ({ received: 0, deduped: 0, sent: 0, failed: 0, dlq: 0 }),
      onboarding: async () => ({
        firstRun: false,
        dws: { available: false, source: 'missing' },
        overall: { ready: 0, total: 4, needsAction: 4 },
        steps: [],
      }),
      mailAccounts: async () => [],
      mailAccountTest: async () => ({ ok: false, message: 'unused' }),
      mailAccountCreate: async () => Promise.resolve(),
      mailAccountDelete: async () => Promise.resolve(),
      mailAccountVerify: async () => ({ ok: false, message: 'unused' }),
      getAppConfig: async () => ({
        identity: {},
        platforms: {
          feishu: { fields: {}, missing: [] },
          dingtalk: { fields: {}, missing: [] },
          wechat: { fields: {}, missing: [] },
        },
        llm: {},
        restartRequired: false,
      }),
      updateAppConfig: async () => ({ saved: true, restartRequired: false, changedKeys: [] }),
    };
    const realStore = new AppStore(httpLikeApi, realtime);
    await realStore.init();
    expect(realStore.getSnapshot().demoMode).toBe(false);
  });

  it('连接从 reconnecting 恢复 connected 时自动重拉列表', async () => {
    const { store, api, realtime } = makeStore();
    await store.init();
    const listSpy = vi.spyOn(api, 'list');
    listSpy.mockClear();

    realtime.setStatus('reconnecting');
    realtime.setStatus('connected');
    await wait(10);

    expect(listSpy).toHaveBeenCalled();
  });

  it('202 回执合并不丢回复历史（否则刚发的气泡会消失）', async () => {
    const { store, api, realtime } = makeStore();
    await store.init();
    const target = store.getSnapshot().messages.find((m) => m.status === MsgStatus.RECEIVED)!;

    // WS 先推来一条带历史的消息
    realtime.emit({
      type: 'message.updated',
      data: {
        ...target,
        reply: '第二条',
        replies: [
          { text: '第一条', at: '2026-11-19T01:00:00.000Z' },
          { text: '第二条', at: '2026-11-19T01:00:30.000Z' },
        ],
      },
    });

    // 202 回执只带当前回复、不带历史
    vi.spyOn(api, 'reply').mockResolvedValueOnce({
      message: { ...target, status: MsgStatus.REPLIED, reply: '第二条' },
      taskId: target.traceId,
    });
    await store.reply(target.traceId, '第二条');

    const cur = store.getSnapshot().messages.find((m) => m.traceId === target.traceId);
    expect(cur?.replies?.map((r) => r.text)).toEqual(['第一条', '第二条']);
  });

  it('202 回执晚于 WS 推送时不会把 synced 状态回退', async () => {
    const { store, api, realtime } = makeStore();
    await store.init();
    const target = store.getSnapshot().messages.find((m) => m.status === MsgStatus.RECEIVED)!;

    // WS 先把状态推进到 synced
    realtime.emit({ type: 'message.updated', data: { ...target, status: MsgStatus.SYNCED } });
    // HTTP 202 后到，只返回 replied 回执且不发事件
    vi.spyOn(api, 'reply').mockResolvedValueOnce({
      message: { ...target, status: MsgStatus.REPLIED, reply: '收到' },
      taskId: target.traceId,
    });

    await store.reply(target.traceId, '收到');

    const cur = store.getSnapshot().messages.find((m) => m.traceId === target.traceId);
    expect(cur?.status).toBe(MsgStatus.SYNCED); // 未被拽回 replied
    expect(cur?.reply).toBe('收到'); // 回复内容仍然落地
  });

  it('dispose 后可再次 init 重新订阅', async () => {
    const { store } = makeStore();
    await store.init();
    expect(store.getSnapshot().initialized).toBe(true);

    store.dispose();
    expect(store.getSnapshot().initialized).toBe(false);

    await store.init();
    expect(store.getSnapshot().initialized).toBe(true);
    expect(store.getSnapshot().messages.length).toBeGreaterThan(0);
  });

  it('实时失败事件写入 sendFailure 供全局 toast；加载历史失败消息不触发', async () => {
    const { store, realtime } = makeStore();
    await store.init();
    // 种子里本来就有 failed 消息：初始化加载不产生「刚失败」提示
    expect(store.getSnapshot().sendFailure).toBeNull();

    const target = store.getSnapshot().messages[0];
    realtime.emit({
      type: 'message.failed',
      data: { ...target, status: MsgStatus.FAILED, failureReason: 'platform 500：重试 3 次仍失败' },
    });

    const failure = store.getSnapshot().sendFailure;
    expect(failure?.traceId).toBe(target.traceId);
    expect(failure?.reason).toBe('platform 500：重试 3 次仍失败');

    store.dismissSendFailure();
    expect(store.getSnapshot().sendFailure).toBeNull();
  });
});

/** 生成降序消息：index 越大越早（模拟服务端「最新在前」的返回） */
function bulkMessages(count: number, offset = 0): UnifiedMessage[] {
  return Array.from({ length: count }, (_, i) => {
    const n = offset + i;
    const iso = new Date(Date.UTC(2026, 10, 23, 12, 0, 0) - n * 60_000).toISOString();
    return {
      traceId: `t-bulk-${n}`,
      platform: Platform.FEISHU,
      externalId: `e-bulk-${n}`,
      sender: { id: `u-${n}`, name: `发送人${n}` },
      type: 'text' as const,
      body: `消息 ${n}`,
      status: MsgStatus.RECEIVED,
      createdAt: iso,
      updatedAt: iso,
    };
  });
}

describe('消息分页（评审 P0-3 / 问题⑤）', () => {
  it('首屏只请求 PAGE_SIZE+1 条判断 hasOlder，列表只保留 PAGE_SIZE 条', async () => {
    const { store, api } = makeStore();
    const listSpy = vi.spyOn(api, 'list').mockResolvedValue(bulkMessages(PAGE_SIZE + 1));

    await store.init();

    // 多取 1 条只用于探测「还有更早的」，不能把第 201 条也留在首屏
    expect(listSpy).toHaveBeenCalledWith({ limit: PAGE_SIZE + 1 });
    const state = store.getSnapshot();
    expect(state.messages).toHaveLength(PAGE_SIZE);
    expect(state.hasOlder).toBe(true);
  });

  it('loadOlder：用最老一条的 createdAt 做 before，合并去重后仍按最新在前排序', async () => {
    const { store, api } = makeStore();
    const first = bulkMessages(PAGE_SIZE + 1);
    const older = bulkMessages(5, PAGE_SIZE + 1);
    const listSpy = vi
      .spyOn(api, 'list')
      .mockImplementation(async (filter) => (filter?.before ? older : first));

    await store.init();
    await store.loadOlder();

    expect(listSpy).toHaveBeenLastCalledWith({
      before: first[PAGE_SIZE - 1].createdAt,
      limit: PAGE_SIZE + 1,
    });
    const state = store.getSnapshot();
    expect(state.messages).toHaveLength(PAGE_SIZE + 5);
    expect(state.hasOlder).toBe(false);
    expect(state.loadingOlder).toBe(false);
    expect(state.messages[0].traceId).toBe('t-bulk-0');
    expect(state.messages[state.messages.length - 1].traceId).toBe('t-bulk-205');
  });

  it('reload（刷新/重连）后回到第一页，分页状态被重置', async () => {
    const { store, api } = makeStore();
    const first = bulkMessages(PAGE_SIZE + 1);
    const older = bulkMessages(5, PAGE_SIZE + 1);
    vi.spyOn(api, 'list').mockImplementation(async (filter) => (filter?.before ? older : first));

    await store.init();
    await store.loadOlder();
    expect(store.getSnapshot().messages).toHaveLength(PAGE_SIZE + 5);

    await store.refresh();
    const state = store.getSnapshot();
    expect(state.messages).toHaveLength(PAGE_SIZE);
    expect(state.hasOlder).toBe(true);
    expect(state.loadingOlder).toBe(false);
  });

  it('旧服务忽略 limit/before 返回全量：消息一条不丢、hasOlder=false、不报错', async () => {
    const { store, api } = makeStore();
    const all = bulkMessages(500);
    const listSpy = vi.spyOn(api, 'list').mockResolvedValue(all);

    await store.init();
    const state = store.getSnapshot();
    expect(state.messages).toHaveLength(500);
    expect(state.hasOlder).toBe(false);
    expect(state.error).toBeNull();

    // 没有更早的：不会再多发一次请求，也不会报错
    await store.loadOlder();
    expect(listSpy).toHaveBeenCalledTimes(1);
  });
});

describe('示例消息注入（问题②）', () => {
  it('injectDemo：走登录态的示例接口，成功后重拉列表并返回 traceId/duplicate', async () => {
    const list = vi.fn(async () => bulkMessages(1));
    const api = {
      injectDemo: vi.fn(async () => ({ traceId: 't-demo', duplicate: false })),
      list,
      accounts: vi.fn(async () => []),
      health: vi.fn(async () => ({ received: 0, deduped: 0, sent: 0, failed: 0, dlq: 0 })),
    } as unknown as MessageApi;
    const store = new AppStore(api, new EmitterRealtime());

    const result = await store.injectDemo(Platform.FEISHU);

    expect(result).toEqual({ traceId: 't-demo', duplicate: false });
    expect(api.injectDemo).toHaveBeenCalledWith(Platform.FEISHU);
    // 注入后要重拉：消息已经归到当前账号名下，列表里能直接看到
    expect(list).toHaveBeenCalledWith({ limit: PAGE_SIZE + 1 });
    expect(store.getSnapshot().messages).toHaveLength(1);
  });

  it('injectDemo：数据源不支持该能力时报中文错误，不静默假装成功', async () => {
    const { store } = makeStore();
    await expect(store.injectDemo(Platform.FEISHU)).rejects.toThrow(/当前版本不支持注入示例消息/);
  });
});
