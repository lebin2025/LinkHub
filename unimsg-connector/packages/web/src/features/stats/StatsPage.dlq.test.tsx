/**
 * 看板死信队列区块：展示可读失败原因 + 原文预览，点「重试」调用重试接口并刷新列表。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { StatsOverview } from '../../types';

const hoisted = vi.hoisted(() => {
  const now = new Date().toISOString();
  const stats = {
    totals: { messages: 1, inbound: 0, outbound: 1, replied: 1, pending: 0, failed: 1, todos: 0, done: 0 },
    byPlatform: [],
    byStatus: {},
    delivery: { real: 0, mock: 0 },
    dlq: 1,
    avgHandleSeconds: null,
    rules: { total: 0, hits: 0 },
    generatedAt: now,
  } as unknown as StatsOverview;
  const dlqItems = [
    {
      id: 'trace-1',
      platform: 'feishu',
      reason: '飞书拒绝发送：目标会话不存在，或当前身份无权向该会话发消息（错误码 230001）。',
      at: now,
      preview: 'LinkHub 测试群 · 你好',
    },
  ];
  const api: Record<string, unknown> = {
    listDlq: vi.fn(async () => ({ items: dlqItems, total: dlqItems.length })),
    retryDlq: vi.fn(async () => ({ traceId: 'trace-1' })),
  };
  const store = { loadStats: vi.fn(async () => stats) };
  return { stats, api, store };
});

vi.mock('../../hooks/useAppState', () => ({ useAppState: () => ({ messages: [] }) }));
vi.mock('../../store', () => ({ store: hoisted.store, services: { api: hoisted.api } }));

import { StatsPage } from './StatsPage';

afterEach(() => vi.clearAllMocks());

describe('看板 · 死信队列区块', () => {
  it('展示失败消息的可读原因与原文预览；点重试调用接口并提示已重新入队', async () => {
    render(<StatsPage />);
    expect(await screen.findByText('发送失败待处理 · 死信队列')).toBeInTheDocument();
    expect(screen.getByText('LinkHub 测试群 · 你好')).toBeInTheDocument();
    expect(screen.getByText(/错误码 230001/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    await waitFor(() => expect(hoisted.api.retryDlq).toHaveBeenCalledWith('trace-1'));
    expect(await screen.findByText(/已重新加入发送队列/)).toBeInTheDocument();
    await waitFor(() => expect(hoisted.store.loadStats).toHaveBeenCalledTimes(2));
  });

  it('接口不支持死信（Mock 演示）时不渲染该区块', async () => {
    const saved = hoisted.api.listDlq;
    delete hoisted.api.listDlq;
    try {
      render(<StatsPage />);
      await waitFor(() => expect(hoisted.store.loadStats).toHaveBeenCalled());
      expect(screen.queryByText('发送失败待处理 · 死信队列')).toBeNull();
    } finally {
      hoisted.api.listDlq = saved;
    }
  });
});
