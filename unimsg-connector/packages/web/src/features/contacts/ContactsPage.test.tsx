/**
 * 通讯录页（层次 3）单测：只测产品语义，不测样式。
 *
 * 两条必须成立的规则：
 *  1. 缺通讯录权限 ≠ 查无此人——前者要把「缺什么」原样展示出来，
 *     否则用户会以为公司通讯录里真的没这个人；
 *  2. 「发消息」必须带 targetUserId + p2p 发给后端，
 *     只带会话 ID 的话，从通讯录发起会退化成「发给已有会话」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import type { ContactPeople } from '../../services/api';

const hoisted = vi.hoisted(() => {
  const state = {
    contactsPeople: vi.fn(async (): Promise<ContactPeople> => ({
      platform: 'feishu' as never,
      available: true,
      items: [],
    })),
  };
  const store = {
    compose: vi.fn(async () => 'task-1'),
  };
  return { state, store };
});

vi.mock('../../store', () => ({
  services: { api: { contactsPeople: hoisted.state.contactsPeople } },
  store: hoisted.store,
}));

import { ContactsPage } from './ContactsPage';

function renderPage() {
  return render(
    <AntApp>
      <ContactsPage />
    </AntApp>,
  );
}

async function search(keyword: string) {
  const input = screen.getByPlaceholderText(/输入姓名后回车/);
  fireEvent.change(input, { target: { value: keyword } });
  // AntD Input.Search 的「回车」与「搜索按钮」走同一个 onSearch；回车更稳，
  // 不依赖按钮的可访问名（enterButton 里的文字在 jsdom 下不一定算进 name）
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
}

describe('通讯录页', () => {
  beforeEach(() => {
    hoisted.state.contactsPeople.mockClear();
    hoisted.store.compose.mockClear();
  });

  it('平台缺通讯录权限时，展示后端给的缺权限原因，而不是「没有匹配的人」', async () => {
    hoisted.state.contactsPeople.mockResolvedValue({
      platform: 'feishu' as never,
      available: false,
      reason: '飞书通讯录不可用：缺少 contact:user.base:readonly 权限',
      items: [],
    });
    renderPage();
    await search('杨老师');

    await waitFor(() => {
      expect(screen.getByText(/缺少 contact:user.base:readonly 权限/)).toBeTruthy();
    });
    expect(screen.queryByText('没有匹配的人')).toBeNull();
  });

  it('搜到人 → 发消息 → 请求里带 targetUserId 与 p2p，标题用联系人名字', async () => {
    hoisted.state.contactsPeople.mockResolvedValue({
      platform: 'feishu' as never,
      available: true,
      items: [{ id: 'ou_yang', name: '杨老师', detail: '教务部' }],
      source: '飞书通讯录搜索',
    });
    renderPage();
    await search('杨老师');

    await waitFor(() => expect(screen.getByText('杨老师')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /发消息/ }));

    // 弹窗里只有一个 textarea；页面顶部还有搜索框，所以按标签取
    const boxes = await screen.findAllByRole('textbox');
    const box = boxes.find((el) => el.tagName === 'TEXTAREA');
    expect(box).toBeTruthy();
    fireEvent.change(box!, { target: { value: '杨老师好，这是从通讯录发起的第一条消息' } });
    // AntD 会给两字按钮加字间空格（渲染成「发 送」），匹配时容忍空白
    const okBtn = screen.getByText(/发\s*送/).closest('button');
    expect(okBtn).toBeTruthy();
    fireEvent.click(okBtn!);

    await waitFor(() => expect(hoisted.store.compose).toHaveBeenCalledTimes(1));
    expect(hoisted.store.compose).toHaveBeenCalledWith({
      platform: 'feishu',
      targetUserId: 'ou_yang',
      conversationTitle: '杨老师',
      conversationType: 'p2p',
      text: '杨老师好，这是从通讯录发起的第一条消息',
    });
  });
});