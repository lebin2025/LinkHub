import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { OnboardingStep } from '../../services/api';
import { services } from '../../store';
import { PlatformSetupGuide } from './PlatformSetupGuide';

function step(id: OnboardingStep['id'], patch: Partial<OnboardingStep> = {}): OnboardingStep {
  return {
    id, label: { dingtalk: '钉钉', mail: '邮箱', feishu: '飞书', wechat: '微信' }[id],
    state: 'needs_user_auth', summary: '', hints: [], actions: [], ...patch,
  };
}

describe('平台开通指引：本人连接、恢复和权限边界', () => {
  it('正常连接只显示操作，检查失败后再提示重试', async () => {
    const onRefresh = vi.fn().mockRejectedValueOnce(new Error('private diagnostic')).mockResolvedValue(undefined);
    render(<PlatformSetupGuide step={step('dingtalk')} isolated dwsAvailable onRefresh={onRefresh}>
      <button>登录钉钉</button>
    </PlatformSetupGuide>);
    expect(screen.getByRole('button', { name: '登录钉钉' })).toBeVisible();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/机器人|用浏览器登录|dws.exe|本机工具/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /重新检查/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('检查失败，请稍后重试');
    expect(screen.queryByText('private diagnostic')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /重新检查/ }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('钉钉缺工具时本机可打开安装说明，远程用户只联系管理员', () => {
    const entry = step('dingtalk', { state: 'needs_admin' });
    const { rerender } = render(<PlatformSetupGuide step={entry} isolated dwsAvailable={false} />);
    expect(screen.getByRole('alert')).toHaveTextContent('请管理员检查钉钉登录工具');
    expect(screen.getByRole('alert')).toHaveTextContent('你的电脑不用安装');
    expect(screen.queryByRole('link')).toBeNull();
    rerender(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable={false} />);
    expect(screen.getByRole('alert')).toHaveTextContent('请安装后重新打开 LinkHub');
    expect(screen.getByRole('link', { name: /钉钉官方安装/ })).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('隔离模式不展示未开放的 wechat', () => {
    const { container } = render(<PlatformSetupGuide step={step('wechat')} isolated dwsAvailable />);
    expect(container).toBeEmptyDOMElement();
  });

  it('隔离模式飞书：按需展开表单，已配置时只显示操作', () => {
    const redirectUri = 'http://127.0.0.1:3001/api/feishu/oauth/callback';
    const { rerender } = render(
      <PlatformSetupGuide step={step('feishu', { detail: { configured: false, redirectUri } })} isolated dwsAvailable />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('请管理员填写应用信息');
    expect(screen.queryByPlaceholderText('App ID')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '填写飞书应用信息' }));
    expect(screen.getByPlaceholderText('App ID')).toBeVisible();
    expect(screen.getByPlaceholderText('App Secret')).toBeVisible();
    expect(screen.getByText(/请管理员在飞书「安全设置 → 重定向 URL」中添加此地址/)).toBeVisible();
    expect(screen.getByText(redirectUri)).toBeInTheDocument();
    expect(screen.queryByText(/机器人|进阶设置与排查/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    // 管理员配置按钮：点击就地展开整机配置表单（不再跳转外链）
    fireEvent.click(screen.getByRole('button', { name: /管理员配置/ }));
    expect(screen.getByText(/请企业管理员先去配置环境后才能开始使用/)).toBeVisible();
    expect(screen.getAllByPlaceholderText('App ID').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole('button', { name: '修改应用信息' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /收起管理员配置/ }));

    rerender(<PlatformSetupGuide step={step('feishu', { detail: { configured: true, redirectUri } })} isolated dwsAvailable />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(redirectUri)).toBeNull();
    expect(screen.getByRole('button', { name: '修改应用信息' })).toBeVisible();

    rerender(<PlatformSetupGuide step={step('feishu', { state: 'ready', detail: { configured: true } })} isolated dwsAvailable />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByRole('button', { name: '修改应用信息' })).toBeVisible();
    expect(screen.queryByText(/机器人|进阶设置与排查/)).toBeNull();
  });

  it('隔离模式飞书应用凭据：未配置可填表保存，已配置可改并预填 App ID、App Secret 必填重填', async () => {
    const redirectUri = 'http://127.0.0.1:3001/api/feishu/oauth/callback';
    const status = vi.fn(async () => ({ configured: true, appId: 'cli_existing', hasSecret: true, redirectUri }));
    const save = vi.fn(async () => ({ configured: true, appId: 'cli_new', hasSecret: true, redirectUri }));
    const api = services.api;
    const before = { status: api.feishuAppStatus, save: api.feishuAppSave };
    api.feishuAppStatus = status;
    api.feishuAppSave = save;
    try {
      const first = render(
        <PlatformSetupGuide step={step('feishu', { detail: { configured: false, redirectUri } })} isolated dwsAvailable />,
      );
      fireEvent.click(screen.getByRole('button', { name: '填写飞书应用信息' }));
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      expect(screen.getByRole('alert')).toHaveTextContent('请填写 App ID。');
      fireEvent.change(screen.getByPlaceholderText('App ID'), { target: { value: 'cli_new' } });
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      expect(screen.getByRole('alert')).toHaveTextContent('请填写 App Secret。');
      fireEvent.change(screen.getByPlaceholderText('App Secret'), { target: { value: 'sec_new' } });
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      await waitFor(() => expect(save).toHaveBeenCalledWith({ appId: 'cli_new', appSecret: 'sec_new' }));
      first.unmount();

      render(
        <PlatformSetupGuide step={step('feishu', { detail: { configured: true, redirectUri } })} isolated dwsAvailable />,
      );
      fireEvent.click(screen.getByRole('button', { name: '修改应用信息' }));
      await waitFor(() => expect(screen.getByPlaceholderText('App ID')).toHaveValue('cli_existing'));
      expect(status).toHaveBeenCalledTimes(1);
      // App Secret 不回显，留空保存被拦下，必须重新填写。
      expect(screen.getByPlaceholderText('App Secret')).toHaveValue('');
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      expect(screen.getByRole('alert')).toHaveTextContent('请填写 App Secret。');
      expect(save).toHaveBeenCalledTimes(1);
      fireEvent.change(screen.getByPlaceholderText('App Secret'), { target: { value: 'sec_rotated' } });
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ appId: 'cli_existing', appSecret: 'sec_rotated' }));
    } finally {
      api.feishuAppStatus = before.status;
      api.feishuAppSave = before.save;
    }
  });

  it.each(['dingtalk', 'feishu'] as const)('已授权但本人收发不可用的 %s 只给修复提示，不要求重新登录', (id) => {
    const entry = step(id, { state: 'needs_admin', summary: '本人已授权，接收未启用',
      hints: ['请管理员开启接收'], detail: { personalBlocked: true } });
    render(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable />);
    expect(screen.getByRole('alert')).toHaveTextContent('收信未开启。请管理员开启后再检查。');
    expect(screen.queryByText(/登录钉钉|本人授权|填写飞书/)).toBeNull();
  });

  it('检测中不把未知状态当成缺工具；接收已禁用时在授权前告知', () => {
    const checking = step('dingtalk', { state: 'error', hints: ['稍后重查服务器状态'] });
    const { rerender } = render(<PlatformSetupGuide step={checking} isolated dwsAvailable={false} />);
    expect(screen.getByRole('alert')).toHaveTextContent('请重新检查');
    expect(screen.queryByText(/登录工具|生成钉钉授权码/)).toBeNull();
    const limited = step('dingtalk', { detail: { receiveEnabled: false } });
    rerender(<PlatformSetupGuide step={limited} isolated dwsAvailable />);
    expect(screen.getByRole('alert')).toHaveTextContent('当前只能发送消息');
    rerender(<PlatformSetupGuide step={limited} isolated={false} dwsAvailable />);
    expect(screen.getByRole('alert')).toHaveTextContent('请管理员开启收信权限');
  });

  it('只读成员不展示应用凭据或发起授权的步骤', () => {
    const entry = step('feishu', { state: 'needs_admin', detail: { readOnly: true }, hints: ['请机主完成设置'] });
    render(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable />);
    expect(screen.getByRole('alert')).toHaveTextContent('请机主完成设置');
    expect(screen.queryByText(/App Secret|填写飞书应用凭据|连接飞书本人账号/)).toBeNull();
  });

  it('邮箱已被平台禁用时仅解释原因，不虚构添加入口', () => {
    const entry = step('mail', { state: 'needs_admin', summary: '服务器尚未启用真实邮箱收发',
      hints: ['请管理员检查邮箱开关'] });
    render(<PlatformSetupGuide step={entry} isolated dwsAvailable />);
    expect(screen.getByRole('group', { name: '邮箱操作' })).toBeEmptyDOMElement();
    expect(screen.queryByText(/添加邮箱账号|测试连接/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each([false, true])('邮箱只展示授权入口和检查按钮，链接只打开官方邮箱（隔离模式 %s）', async (isolated) => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    const { container } = render(<PlatformSetupGuide step={step('mail')} isolated={isolated} dwsAvailable onRefresh={refresh} />);
    expect(container.querySelector('ol')).toBeNull();
    expect(screen.getAllByRole('link')).toHaveLength(2);
    for (const [label, url] of [['QQ 邮箱去授权 →', 'https://mail.qq.com/'], ['163 邮箱去授权 →', 'https://mail.163.com/']]) {
      const link = screen.getByRole('link', { name: label });
      expect(link).toHaveAttribute('href', url);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    fireEvent.click(screen.getByRole('button', { name: /重新检查/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('飞书的外链在管理员步骤内，个人不用找开发者后台', () => {
    const entry = step('feishu', { state: 'needs_admin' });
    render(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable advanced={<span>应用选项</span>} />);
    expect(screen.queryByRole('link', { name: /打开飞书开发者后台/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多设置' }));
    expect(screen.getByRole('link', { name: /打开飞书开发者后台/ })).not.toBeVisible();
    fireEvent.click(screen.getByText(/管理员：权限/));
    expect(screen.getByRole('link', { name: /打开飞书开发者后台/ })).toHaveAttribute('href', 'https://open.feishu.cn/app');
    expect(screen.queryByText(/机器人事件/)).toBeNull();
  });

  it('邮箱授权已通过但首轮未完成，不继续要求登录或误称已经收信', () => {
    const mail = step('mail', { state: 'needs_user_auth', detail: {
      accounts: [{ key: 'test', canSend: true, canReceive: false, receiveState: 'pending' }],
    } });
    render(<PlatformSetupGuide step={mail} isolated dwsAvailable={false} />);
    expect(screen.queryByText(/已连接|登录|收信已就绪/)).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('微信未连接时保留下载按钮，已连接时去掉引导，助手失联时才显示解决办法', () => {
    const { rerender } = render(<PlatformSetupGuide step={step('wechat')} isolated={false} dwsAvailable={false} />);
    expect(screen.getByRole('link', { name: /下载电脑版微信/ })).toHaveAttribute('href', 'https://pc.weixin.qq.com/');
    expect(screen.queryByRole('list')).toBeNull();
    rerender(<PlatformSetupGuide step={step('wechat', { state: 'ready', detail: { bridge: { receiveMode: 'pull' } } })} isolated={false} dwsAvailable={false} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
    rerender(<PlatformSetupGuide step={step('wechat', { state: 'needs_install', detail: { bridge: { reachable: false } } })} isolated={false} dwsAvailable={false} />);
    expect(screen.getByRole('alert')).toHaveTextContent('未连上微信助手。请登录电脑版微信，再点「连接微信」。');
  });
});
