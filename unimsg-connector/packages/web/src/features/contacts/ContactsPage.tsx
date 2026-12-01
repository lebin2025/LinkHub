/**
 * 通讯录（赛题 A 层次 3）：按名字在平台通讯录里找人，直接发第一条消息。
 *
 * 这个页面对应评委给的那条验证口径——「在不同通道能收发杨老师对应账号的信息」。
 * 它和「新建发送」的区别是：新建发送只能选**已有会话**（已经聊过的人），
 * 而这里选的是**通讯录里的人**，哪怕从来没聊过也能发起。
 *
 * 三条不糊弄的原则（与全项目一致）：
 *  1. 平台没开通讯录权限 → 显示「缺什么权限、去哪开」，不显示「查无此人」；
 *  2. 微信个人版没有通讯录 → 如实说明，不拿会话名录冒充；
 *  3. 发送结果照实回显：真实送达还是模拟发送，由后端 delivery 决定，页面不加工。
 */
import { useEffect, useState } from 'react';
import { Alert, App as AntApp, Button, Input, Modal, Segmented, Spin, Tag } from 'antd';
import { SendOutlined, UserOutlined } from '@ant-design/icons';
import { Platform } from '../../types';
import type { ContactPeople, ContactPerson } from '../../services/api';
import { services, store } from '../../store';
import { EmptyState } from '../../components/EmptyState';
import { PLATFORM_META } from '../../utils/format';

/** 通讯录可用的平台（微信/邮箱没有通讯录，仍列出来是为了给出「为什么不能用」） */
const PLATFORM_TABS: Platform[] = [Platform.FEISHU, Platform.DINGTALK, Platform.WECHAT, Platform.MAIL];

const PLATFORM_LABEL: Record<Platform, string> = {
  [Platform.FEISHU]: PLATFORM_META.feishu.name,
  [Platform.DINGTALK]: PLATFORM_META.dingtalk.name,
  [Platform.WECHAT]: PLATFORM_META.wechat.name,
  [Platform.MAIL]: PLATFORM_META.mail.name,
};

export function ContactsPage() {
  const { message: toast } = AntApp.useApp();
  const [platform, setPlatform] = useState<Platform>(Platform.FEISHU);
  const [keyword, setKeyword] = useState('');
  const [result, setResult] = useState<ContactPeople>();
  const [loading, setLoading] = useState(false);
  /** 正在给谁写消息（null = 弹窗关闭） */
  const [target, setTarget] = useState<ContactPerson>();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  const search = async (nextKeyword = keyword, nextPlatform = platform) => {
    const q = nextKeyword.trim();
    if (!q) {
      setResult(undefined);
      return;
    }
    setLoading(true);
    try {
      const r = await services.api.contactsPeople(nextPlatform, q);
      setResult(r);
    } catch (e) {
      setResult({
        platform: nextPlatform,
        available: false,
        reason: e instanceof Error ? e.message : '通讯录检索失败',
        items: [],
      });
    } finally {
      setLoading(false);
    }
  };

  // 切换平台时清空上一次的结果：不同平台的名单混在一起会认错人
  useEffect(() => {
    setResult(undefined);
    setKeyword('');
  }, [platform]);

  const send = async () => {
    if (!target) return;
    const text = draft.trim();
    if (!text) {
      toast.error('先写一句要发的内容');
      return;
    }
    setSending(true);
    try {
      const taskId = await store.compose({
        platform,
        targetUserId: target.id,
        conversationTitle: target.name,
        conversationType: 'p2p',
        text,
      });
      toast.success(`已提交给 ${target.name}，发送结果见收件箱（${taskId.slice(0, 8)}）`);
      setTarget(undefined);
      setDraft('');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '发送失败');
    } finally {
      setSending(false);
    }
  };

  const items = result?.items ?? [];

  return (
    <div className="page page--contacts">
      <section className="surface-card contacts-head">
        <div className="contacts-head__title">
          <UserOutlined /> 从通讯录找人发消息
        </div>
        <p className="contacts-head__desc">
          这里搜的是平台<b>通讯录</b>里的人，不是「已经聊过的会话」——所以能给从没聊过的人发第一条消息。
          飞书需要应用具备通讯录读取权限；钉钉走本人登录态，无需应用凭据。
        </p>
        <Segmented
          value={platform}
          onChange={(v) => setPlatform(v as Platform)}
          options={PLATFORM_TABS.map((p) => ({ label: PLATFORM_LABEL[p], value: p }))}
        />
        <div className="contacts-head__search">
          <Input.Search
            allowClear
            value={keyword}
            placeholder="输入姓名后回车（例如：杨老师）"
            onChange={(e) => setKeyword(e.target.value)}
            onSearch={(v) => void search(v)}
            enterButton="搜索"
            loading={loading}
            maxLength={64}
          />
        </div>
      </section>

      {result && !result.available && (
        <Alert
          type="warning"
          showIcon
          message={`${PLATFORM_LABEL[platform]} 通讯录不可用`}
          description={result.reason}
        />
      )}

      {result?.available && result.source && (
        <div className="contacts-source">名单来源：{result.source}</div>
      )}

      {loading && <Spin />}

      {!loading && result?.available && items.length === 0 && (
        <EmptyState
          title="没有匹配的人"
          description="换个关键词试试；如果通讯录刚更新，重新搜索即可（这个接口不缓存）。"
        />
      )}

      <div className="contacts-list">
        {items.map((person) => (
          <article key={person.id} className="surface-card contacts-item">
            <div className="contacts-item__main">
              <span className="contacts-item__avatar" aria-hidden="true">
                {person.name.slice(0, 1)}
              </span>
              <div>
                <div className="contacts-item__name">
                  {person.name}
                  {person.detail ? <Tag>{person.detail}</Tag> : null}
                </div>
                <div className="contacts-item__id">人员 ID：{person.id}</div>
              </div>
            </div>
            <Button
              type="primary"
              icon={<SendOutlined />}
              onClick={() => {
                setTarget(person);
                setDraft('');
              }}
            >
              发消息
            </Button>
          </article>
        ))}
      </div>

      <Modal
        open={Boolean(target)}
        title={target ? `给 ${target.name} 发消息` : ''}
        onCancel={() => setTarget(undefined)}
        onOk={() => void send()}
        okText="发送"
        cancelText="取消"
        confirmLoading={sending}
        destroyOnHidden
      >
        <p className="contacts-modal__hint">
          目标：{PLATFORM_LABEL[platform]} · {target?.name}（{target?.id}）
        </p>
        <Input.TextArea
          autoFocus
          rows={4}
          value={draft}
          maxLength={4000}
          showCount
          placeholder="写点什么……发送后会在收件箱生成一条会话，能按 traceId 回放整条链路。"
          onChange={(e) => setDraft(e.target.value)}
        />
      </Modal>
    </div>
  );
}