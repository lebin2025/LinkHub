import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, MsgStatus, type UnifiedMessage } from '@unimsg/shared';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService, type LlmResult } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import {
  InvalidPlatformEvent, MessageService, checkStatusTransition, isEmptyPlatformEvent,
} from './message';
import { feishuSample, dingtalkSample } from '../connectors/samples';
import { sentBox } from '../connectors/base';

function makeSvc() {
  const repo = new InMemoryRepository();
  const svc = new MessageService(
    repo, connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {},
  );
  return { repo, svc };
}
const wait = (ms = 80) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!pred()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 可手动放行的 LLM：验证「入库/广播」不等富化完成。
 *  兜底 250ms 自动放行——旧实现若阻塞等待，测试会失败而不是永久挂住。 */
class GatedLlm extends LlmService {
  private release!: () => void;
  private gate: Promise<void>;
  constructor() {
    super({ mode: 'mock' });
    this.gate = new Promise<void>((r) => { this.release = r; });
  }
  async analyze(): Promise<LlmResult> {
    await Promise.race([this.gate, new Promise<void>((r) => setTimeout(r, 250))]);
    return { ok: true, intent: '待办', confidence: 0.9, summary: '摘要', replyDraft: '收到。', source: 'llm' };
  }
  open(): void { this.release(); }
}

test('ingest：同 externalId 重推幂等，不重复入库', async () => {
  const { svc, repo } = makeSvc();
  const a = await svc.ingest(Platform.FEISHU, feishuSample);
  const b = await svc.ingest(Platform.FEISHU, feishuSample);
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(repo.list().length, 1);
  assert.equal(a.message.traceId, b.message.traceId);
});

test('ingestUnified：重启后飞书本人文件回推按 delivery.platformReply 去重', async () => {
  const { svc, repo } = makeSvc();
  const now = new Date().toISOString();
  const sent: UnifiedMessage = {
    traceId: 'trace-compose-file',
    platform: Platform.FEISHU,
    externalId: 'compose:file-1',
    sender: { id: 'linkhub', name: 'LinkHub 统一入口' },
    conversation: { id: 'oc_1', type: 'p2p' },
    type: 'text',
    body: '[附件] 周报.pdf',
    direction: 'out',
    status: MsgStatus.SENT,
    delivery: { mode: 'real', platformReply: 'om_sent_file', at: now },
    createdAt: now,
    updatedAt: now,
  };
  repo.save(sent);

  const echo: UnifiedMessage = {
    ...sent,
    traceId: 'trace-echo-file',
    externalId: 'om_sent_file',
    body: '[文件] 周报.pdf',
    attachments: [{ name: '周报.pdf', mimeType: 'application/pdf', size: 10, fileKey: 'fk_1' }],
    delivery: undefined,
  };
  const r = await svc.ingestUnified(Platform.FEISHU, echo);
  assert.equal(r.duplicate, true);
  assert.equal(r.message.traceId, sent.traceId);
  assert.equal(repo.list().length, 1, '重启窗口内也不能多出一条重复出站');
});

test('reply：走完状态机并真实回写（Mock）', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);
  const before = sentBox[Platform.FEISHU].length;
  const ack = await svc.reply(message.traceId, '收到，周五前交周报');
  assert.equal(ack.message.status, MsgStatus.REPLIED);
  await wait();
  const m = repo.get(message.traceId)!;
  assert.equal(m.status, MsgStatus.SYNCED);
  assert.equal(sentBox[Platform.FEISHU].length, before + 1);
  const events = repo.getLoopLog(message.traceId).map((e) => e.event);
  for (const ev of ['received', 'processing', 'replied', 'sent', 'synced']) {
    assert.ok(events.includes(ev), `missing trace: ${ev}`);
  }
});

test('用户身份自环：平台把刚发出的消息推回来时不入库', async () => {
  const repo = new InMemoryRepository();
  const echoConnectors = {
    ...connectors,
    [Platform.FEISHU]: { ...connectors[Platform.FEISHU], isSelfEcho: () => true },
  };
  const svc = new MessageService(
    repo, echoConnectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {},
  );

  const r = await svc.onPlatformEvent(Platform.FEISHU, feishuSample);
  assert.equal(r.applied, false);
  assert.equal(repo.list().length, 0, '自环事件不应占用收件箱或幂等键');
});

test('sent trace 标注真实发送身份', async () => {
  const repo = new InMemoryRepository();
  const userConnectors = {
    ...connectors,
    [Platform.FEISHU]: {
      ...connectors[Platform.FEISHU],
      send: async () => ({
        ok: true as const,
        mode: 'real' as const,
        identity: 'user' as const,
        platformReply: 'om_user_trace',
      }),
    },
  };
  const svc = new MessageService(
    repo, userConnectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {},
  );

  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);
  await svc.reply(message.traceId, '收到');
  await waitFor(() => repo.get(message.traceId)!.status === MsgStatus.SYNCED);
  const sent = repo.getLoopLog(message.traceId).find((e) => e.event === 'sent');
  assert.match(sent?.detail ?? '', /用户身份/);
});

test('syncStatus：平台回流更新本地状态', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.DINGTALK, dingtalkSample);
  await svc.syncStatus(message.traceId, 'synced');
  assert.equal(repo.get(message.traceId)!.status, MsgStatus.SYNCED);
});

test('markDone：待办标记完成', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);
  await svc.markDone(message.traceId);
  assert.equal(repo.get(message.traceId)!.done, true);
});

test('markTodo：普通消息可手动加入待办并写闭环日志', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);
  repo.update(message.traceId, { type: 'text', done: true });
  const updated = await svc.markTodo(message.traceId);
  assert.equal(updated.type, 'todo');
  assert.equal(updated.done, false);
  assert.ok(svc.getLoopLog(message.traceId).some((entry) => entry.event === 'todo_added'));
});

// ---------------------------------------------------------------------------
// P0：空/畸形事件守卫（不能写 trace、不能占幂等键）
// ---------------------------------------------------------------------------

test('ingest：空对象事件抛 InvalidPlatformEvent，不写消息也不占 unknown 幂等键', async () => {
  const { svc, repo } = makeSvc();
  await assert.rejects(
    () => svc.ingest(Platform.FEISHU, {}),
    (e: unknown) => e instanceof InvalidPlatformEvent
      && e.platform === Platform.FEISHU
      && /空/.test(e.reason),
  );
  assert.equal(repo.list().length, 0, '空事件不得入库');
  assert.equal(repo.findByExternal(Platform.FEISHU, 'unknown'), undefined, 'unknown 去重键必须保持空闲');
});

test('ingest：解析后缺 externalId（三平台均兜底 unknown）→ 400 类错误，后续真实消息仍能入库', async () => {
  const { svc, repo } = makeSvc();
  const feishuNoId = {
    schema: '2.0',
    event: { message: { message_type: 'text', content: JSON.stringify({ text: '没有消息 ID' }) } },
  };
  await assert.rejects(() => svc.ingest(Platform.FEISHU, feishuNoId), /externalId/);
  await assert.rejects(() => svc.ingest(Platform.DINGTALK, { msgtype: 'text', text: { content: '没有消息 ID' } }), /externalId/);
  await assert.rejects(() => svc.ingest(Platform.WECHAT, { from: '某人', text: '没有消息 ID' }), /externalId|唯一 ID/);
  assert.equal(repo.list().length, 0, '畸形事件不得写入任何记录');

  const ok = await svc.ingest(Platform.FEISHU, feishuSample);
  assert.equal(ok.duplicate, false);
  assert.equal(repo.list().length, 1, '同平台后续真实消息不受污染');
});

test('ingest：空白字符串 / 空数组同样按无效事件拒绝', async () => {
  const { svc, repo } = makeSvc();
  await assert.rejects(() => svc.ingest(Platform.FEISHU, '   '), InvalidPlatformEvent);
  await assert.rejects(() => svc.ingest(Platform.FEISHU, []), InvalidPlatformEvent);
  assert.equal(repo.list().length, 0);
  assert.equal(isEmptyPlatformEvent({}), true);
  assert.equal(isEmptyPlatformEvent({ xml: '' }), true, '空 XML 壳解析出的 {xml:""} 也视为空事件');
  assert.equal(isEmptyPlatformEvent({ MsgId: 'x' }), false);
});

test('ingest：邮箱轮询事件（source=imap）不受空事件守卫影响', async () => {
  const { svc, repo } = makeSvc();
  const raw = {
    source: 'imap',
    account: 'qq',
    folder: 'INBOX',
    uid: 42,
    messageId: '<m42@qq.com>',
    inReplyTo: '',
    subject: '周报',
    date: new Date().toISOString(),
    from: { name: '小王', address: 'wang@qq.com' },
    to: 'me@qq.com',
    text: '周五前交周报',
  };
  const r = await svc.ingest(Platform.MAIL, raw);
  assert.equal(r.duplicate, false);
  assert.equal(r.message.externalId, 'qq:INBOX:42');
  assert.equal(repo.list({ platform: Platform.MAIL }).length, 1);
});

// ---------------------------------------------------------------------------
// P1：状态回流防倒退
// ---------------------------------------------------------------------------

test('syncStatus：received→synced 正常前进', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.DINGTALK, dingtalkSample);
  const r = await svc.syncStatus(message.traceId, 'synced');
  assert.equal(r.applied, true);
  assert.equal(repo.get(message.traceId)!.status, MsgStatus.SYNCED);
});

test('syncStatus：synced 收到 received 被忽略，写 sync_ignored 且保持原状态', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.DINGTALK, dingtalkSample);
  await svc.syncStatus(message.traceId, 'synced');

  const r = await svc.syncStatus(message.traceId, 'received');
  assert.equal(r.applied, false);
  assert.equal(repo.get(message.traceId)!.status, MsgStatus.SYNCED, '已同步的消息不得被打回 received');
  const ignored = repo.getLoopLog(message.traceId).filter((e) => e.event === 'sync_ignored');
  assert.equal(ignored.length, 1);
  assert.match(ignored[0].detail ?? '', /倒退/);
});

test('syncStatus：failed→sent 允许（失败后重试前进）', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.DINGTALK, dingtalkSample);
  repo.update(message.traceId, { status: MsgStatus.FAILED });

  const r = await svc.syncStatus(message.traceId, 'sent');
  assert.equal(r.applied, true);
  assert.equal(repo.get(message.traceId)!.status, MsgStatus.SENT);
});

test('syncStatus：同状态重复回流忽略，不重复改写', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.DINGTALK, dingtalkSample);
  repo.update(message.traceId, { status: MsgStatus.PROCESSING });

  const r = await svc.syncStatus(message.traceId, 'processing');
  assert.equal(r.applied, false);
  assert.equal(repo.get(message.traceId)!.status, MsgStatus.PROCESSING);
});

test('syncStatus：未知平台状态沿用 synced 兜底（不算畸形事件）', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.DINGTALK, dingtalkSample);
  const r = await svc.syncStatus(message.traceId, 'delivered');
  assert.equal(r.applied, true);
  assert.equal(repo.get(message.traceId)!.status, MsgStatus.SYNCED);
});

test('checkStatusTransition：状态序矩阵（前进/倒退/failed 重试）', () => {
  assert.equal(checkStatusTransition(MsgStatus.RECEIVED, MsgStatus.SYNCED).allowed, true);
  assert.equal(checkStatusTransition(MsgStatus.PROCESSING, MsgStatus.RECEIVED).allowed, false);
  assert.equal(checkStatusTransition(MsgStatus.SYNCED, MsgStatus.RECEIVED).allowed, false);
  assert.equal(checkStatusTransition(MsgStatus.SYNCED, MsgStatus.SYNCED).allowed, false);
  assert.equal(checkStatusTransition(MsgStatus.FAILED, MsgStatus.SENT).allowed, true);
  assert.equal(checkStatusTransition(MsgStatus.FAILED, MsgStatus.PROCESSING).allowed, true, '失败后允许重试回前序');
  assert.equal(checkStatusTransition(MsgStatus.SENT, MsgStatus.FAILED).allowed, false, '正常状态不能被回流打成 failed');
});

test('onPlatformEvent：状态回流事件按 externalId 命中，且不会新入库消息', async () => {
  const { svc, repo } = makeSvc();
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);
  const r = await svc.onPlatformEvent(Platform.FEISHU, {
    event: 'status', externalId: 'om_demo_001', status: 'processing',
  });
  assert.equal(r.applied, true);
  assert.equal(repo.get(message.traceId)!.status, MsgStatus.PROCESSING);
  assert.equal(repo.list().length, 1, 'status 事件不能被当成新消息再入库');
});

// ---------- 富化不阻塞入库（真实 LLM 平均 5s+，不能卡住 Webhook 与收件箱） ----------

test('ingest：先广播 received 立即返回，富化在后台完成后补广播 updated', async () => {
  const repo = new InMemoryRepository();
  const llm = new GatedLlm();
  const events: Array<{ type: string; data?: unknown }> = [];
  const svc = new MessageService(
    repo, connectors, llm, new OcrService(), new RateLimiter(3, 5), (e) => events.push(e),
  );

  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);

  assert.equal(events.filter((e) => e.type === 'message.received').length, 1, '入库后应立即广播');
  assert.equal(events.some((e) => e.type === 'message.updated'), false, 'LLM 未返回前不应有 updated');
  assert.equal(repo.get(message.traceId)!.intent, undefined, 'ingest 不应等待意图识别');

  llm.open();
  await waitFor(() => repo.get(message.traceId)!.intent === '待办');
  assert.ok(events.some((e) => e.type === 'message.updated'), '富化完成后应广播 updated');
  assert.equal(repo.get(message.traceId)!.intentSource, 'llm', '真实模型结果要如实标注来源');
});

test('ingest：富化抛异常时不崩溃、不回滚入库，并写 enrich_failed 日志', async () => {
  class BoomLlm extends LlmService {
    constructor() { super({ mode: 'mock' }); }
    async analyze(): Promise<LlmResult> { throw new Error('boom'); }
  }
  const repo = new InMemoryRepository();
  const svc = new MessageService(
    repo, connectors, new BoomLlm(), new OcrService(), new RateLimiter(3, 5), () => {},
  );
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);

  await waitFor(() => repo.getLoopLog(message.traceId).some((e) => e.event === 'enrich_failed'));
  assert.equal(repo.get(message.traceId)!.status, MsgStatus.RECEIVED, '消息照常保留');
  assert.equal(repo.list().length, 1);
});


test('ingestUnified：个人身份接收器与 ingest 共用幂等/trace 链路，重复到达返回 duplicate', async () => {
  const { svc, repo } = makeSvc();
  const incoming = {
    traceId: 'trace-user-1',
    platform: Platform.FEISHU,
    externalId: 'om_personal_1',
    sender: { id: 'ou_peer', name: '对方' },
    conversation: { id: 'oc_1', type: 'p2p' as const },
    type: 'text' as const,
    body: '本人账号收到的消息',
    receivedAs: 'user' as const,
    status: MsgStatus.RECEIVED,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const a = await svc.ingestUnified(Platform.FEISHU, incoming);
  assert.equal(a.duplicate, false);
  assert.equal(a.message.receivedAs, 'user');
  const b = await svc.ingestUnified(Platform.FEISHU, { ...incoming, traceId: 'trace-user-1-dup' });
  assert.equal(b.duplicate, true);
  assert.equal(b.message.traceId, a.message.traceId);
  assert.equal(repo.list({ platform: Platform.FEISHU }).length, 1);
  // 缺 externalId → 与 ingest 同一守卫（不得占死去重键）
  await assert.rejects(
    () => svc.ingestUnified(Platform.FEISHU, { ...incoming, externalId: 'unknown' }),
    /externalId/,
  );
});

test('reply 指定 identity：只对本次发送生效，绝不写回消息（否则会永久粘住身份）', async () => {
  const repo = new InMemoryRepository();
  const seen: Array<string | undefined> = [];
  const spyConnectors = {
    ...connectors,
    [Platform.FEISHU]: {
      ...connectors[Platform.FEISHU],
      send: async (msg: { sendIdentity?: string }) => {
        seen.push(msg.sendIdentity);
        return { ok: true as const, mode: 'mock' as const };
      },
    },
  };
  const svc = new MessageService(
    repo, spyConnectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {},
  );
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);

  const ack = await svc.reply(message.traceId, '收到', [], 'bot');
  assert.equal(ack.message.sendIdentity, undefined, '请求里的身份不能写进消息');
  await wait();
  assert.deepEqual(seen, ['bot'], '本次发送必须按指定身份发出');
  assert.equal(repo.get(message.traceId)!.sendIdentity, undefined, '发完也不能留在消息上');

  const processing = repo.getLoopLog(message.traceId).find((e) => e.event === 'processing');
  assert.match(processing?.detail ?? '', /指定发送身份=机器人/);
  assert.ok(!(processing?.detail ?? '').endsWith('，'), '不得有尾逗号');

  // 第二次回复不再指定身份 → 交还平台策略（undefined），不会被上一次的选择带走
  await svc.reply(message.traceId, '第二条');
  await wait();
  assert.deepEqual(seen, ['bot', undefined], '上一次选的身份不能粘到下一次发送');
});


test('processSend 失败：failureReason 上浮到消息（截断 300 字）、完整原因进 trace/DLQ、广播带原因', async () => {
  const repo = new InMemoryRepository();
  const broadcasts: { type: string; data?: any }[] = [];
  const longReason = '飞书当前是真实模式（FEISHU_MODE=real），但缺少 FEISHU_APP_ID / FEISHU_APP_SECRET。'.repeat(20);
  const failingConnectors = {
    ...connectors,
    [Platform.FEISHU]: {
      ...connectors[Platform.FEISHU],
      send: async () => {
        throw new Error(longReason);
      },
    },
  } as typeof connectors;
  const svc = new MessageService(
    repo, failingConnectors, new LlmService(), new OcrService(), new RateLimiter(1, 5),
    (e) => broadcasts.push(e as any),
  );
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);
  await svc.reply(message.traceId, '收到');
  const started = Date.now();
  while (repo.get(message.traceId)!.status !== MsgStatus.FAILED) {
    if (Date.now() - started > 3000) throw new Error('waitFor failed');
    await new Promise((r) => setTimeout(r, 10));
  }
  const failed = repo.get(message.traceId)!;
  assert.ok(failed.failureReason, '消息必须带 failureReason');
  assert.ok(failed.failureReason!.length <= 301, 'failureReason 必须截断（≤300+省略号）');
  assert.ok(failed.failureReason!.endsWith('…'));
  // 完整原因仍进 trace 与死信队列
  const traceFailed = repo.getLoopLog(message.traceId).find((e) => e.event === 'failed');
  assert.ok((traceFailed?.detail ?? '').length > 300, 'trace 保留完整原因');
  assert.equal(repo.listDlq().length, 1);
  assert.ok(repo.listDlq()[0]!.reason.length > 300, 'DLQ 保留完整原因');
  // WS 广播 message.failed 带原因
  const failedEvent = broadcasts.find((b) => b.type === 'message.failed');
  assert.ok(failedEvent, '必须广播 message.failed');
  assert.ok(failedEvent!.data.failureReason, '广播数据带 failureReason');
});

/** 可切换来源的 LLM：验证「重新生成」用当前配置重算且如实标注来源 */
class SwitchableLlm extends LlmService {
  calls = 0;
  source: 'llm' | 'rules' = 'llm';
  precision: 'high' | 'low' = 'high';
  constructor() { super({ mode: 'mock' }); }
  async analyze(): Promise<LlmResult> {
    this.calls += 1;
    return {
      ok: true,
      intent: '待办',
      confidence: 0.9,
      summary: '摘要',
      replyDraft: this.source === 'llm' ? '模型草稿' : '规则草稿',
      source: this.source,
      ...(this.source === 'llm'
        ? { provider: 'mimo', model: 'mimo-v2.6-flash', precision: this.precision }
        : {}),
    };
  }
}

test('reanalyze：历史消息按当前配置重算，写厂商标签 / 闭环日志 / 广播；规则回退时抹掉旧标签', async () => {
  const repo = new InMemoryRepository();
  const llm = new SwitchableLlm();
  const events: string[] = [];
  const svc = new MessageService(
    repo, connectors, llm, new OcrService(), new RateLimiter(3, 5), (e) => events.push(e.type),
  );
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);
  await waitFor(() => Boolean(repo.get(message.traceId)?.intent));
  const first = repo.get(message.traceId)!;
  assert.equal(first.intentSource, 'llm');
  assert.ok(first.aiProvider, '真实模型应记录厂商显示名');
  assert.equal(first.replyDraft, '模型草稿');
  assert.equal(first.aiConfidence, 0.9, '置信度要落到消息上供前端显示精度');
  assert.equal(first.aiPrecision, 'high');

  const outcome = await svc.reanalyze(message.traceId);
  const updated = outcome.message;
  assert.equal(llm.calls, 2, '重新生成必须真的再调用一次 LLM');
  assert.equal(outcome.source, 'llm');
  assert.equal(outcome.fallbackReason, undefined);
  assert.equal(updated.intentSource, 'llm');
  assert.equal(updated.replyDraft, '模型草稿');
  assert.ok(events.filter((t) => t === 'message.updated').length >= 2);
  const log = repo.getLoopLog(message.traceId).map((e) => e.event);
  assert.ok(log.includes('reanalyze_requested'));
  assert.ok(log.includes('reanalyze_done'));

  // 低精度仍来自模型：只留一条说明性 trace，绝不能变成规则兜底
  llm.precision = 'low';
  const lowOutcome = await svc.reanalyze(message.traceId);
  assert.equal(lowOutcome.message.intentSource, 'llm');
  assert.equal(lowOutcome.message.aiPrecision, 'low');
  assert.equal(lowOutcome.message.replyDraft, '模型草稿');
  assert.equal(lowOutcome.fallbackReason, undefined);
  assert.ok(repo.getLoopLog(message.traceId).map((e) => e.event).includes('intent_low_precision'));

  llm.source = 'rules';
  const fallbackOutcome = await svc.reanalyze(message.traceId);
  const fallback = fallbackOutcome.message;
  assert.equal(fallbackOutcome.source, 'rules');
  assert.equal(fallback.intentSource, 'rules');
  assert.equal(fallback.aiProvider, undefined);
  assert.equal(fallback.aiModel, undefined);
  assert.equal(fallback.aiConfidence, undefined, '规则兜底要抹掉上一次模型的置信度');
  assert.equal(fallback.aiPrecision, undefined);
  assert.equal(fallback.replyDraft, '规则草稿');

  await assert.rejects(() => svc.reanalyze('not-exist'), /not found/);
});

test('reply 重试时清掉上一次失败原因', async () => {
  const repo = new InMemoryRepository();
  const svc = new MessageService(repo, connectors, new LlmService(), new OcrService(), new RateLimiter(1, 5), () => {});
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);
  // 直接写入一条历史失败原因，模拟上一次失败
  repo.update(message.traceId, { status: MsgStatus.FAILED, failureReason: '上一次失败的原因' });
  const ack = await svc.reply(message.traceId, '重试');
  assert.equal(ack.message.failureReason, undefined);
  await wait();
  assert.equal(repo.get(message.traceId)!.failureReason, undefined);
});

test('list：服务端搜索 q / 时间游标 before / 最新N条 limit（评审 P0-3）', () => {
  const repo = new InMemoryRepository();
  const svc = new MessageService(repo, connectors, new LlmService(), new OcrService(), new RateLimiter(1, 5), () => {});
  const base = Date.parse('2026-11-20T10:00:00+08:00');
  const mk = (i: number, body: string, senderName: string): UnifiedMessage => ({
    traceId: `t-${i}`,
    platform: Platform.FEISHU,
    externalId: `e-${i}`,
    sender: { id: 'u', name: senderName },
    type: 'text',
    body,
    direction: 'in',
    status: MsgStatus.RECEIVED,
    createdAt: new Date(base + i * 60_000).toISOString(),
    updatedAt: new Date(base + i * 60_000).toISOString(),
  });
  repo.save(mk(0, '合同今天必须确认', '郑友佳'));
  repo.save(mk(1, '周报已发', '李四'));
  repo.save(mk(2, '合同盖章扫描件', '王五'));
  repo.save(mk(3, '会议纪要', '郑友佳'));
  repo.save(mk(4, '无关消息', '赵六'));

  // q：正文 / 联系人子串（大小写不敏感）；repo.list 按 createdAt 降序返回
  assert.deepEqual(svc.list({ q: '合同' }).map((m) => m.traceId), ['t-2', 't-0']);
  assert.deepEqual(svc.list({ q: '郑友' }).map((m) => m.traceId), ['t-3', 't-0']);
  assert.deepEqual(svc.list({ q: '  合同  ' }).map((m) => m.traceId), ['t-2', 't-0'], '首尾空白忽略');

  // limit：只取最新 N 条，createdAt 降序（与 Mock 全量列表同序）
  assert.deepEqual(svc.list({ limit: 2 }).map((m) => m.traceId), ['t-4', 't-3']);

  // before：时间游标，配合 limit 实现「加载更早」
  const cursor = new Date(base + 3 * 60_000).toISOString();
  assert.deepEqual(svc.list({ before: cursor, limit: 2 }).map((m) => m.traceId), ['t-2', 't-1']);

  // q + limit 叠加
  assert.deepEqual(svc.list({ q: '合同', limit: 1 }).map((m) => m.traceId), ['t-2']);

  // 不传参数 = 全量（旧行为完全不变）
  assert.equal(svc.list().length, 5);
});

test('snooze：设置 / 取消稍后处理，写 trace 并广播 message.updated（评审 P1-6）', async () => {
  const repo = new InMemoryRepository();
  const events: string[] = [];
  const svc = new MessageService(repo, connectors, new LlmService(), new OcrService(), new RateLimiter(1, 5), (e) => events.push(e.type));
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);

  await svc.snooze(message.traceId, '2026-11-23T09:00:00.000Z');
  assert.equal(repo.get(message.traceId)!.snoozedUntil, '2026-11-23T09:00:00.000Z');
  assert.equal(events[events.length - 1], 'message.updated');

  await svc.snooze(message.traceId, null);
  assert.equal(repo.get(message.traceId)!.snoozedUntil, undefined, '取消 = 清空字段');

  await assert.rejects(() => svc.snooze('not-exist', '2026-11-23T09:00:00.000Z'), /not found/);
});

test('F5 回归：轮询快路径 hasMessage 未传 ownerId 时按机器主人查（与入库归属一致），重复入库不再追加 redelivered', async () => {
  const { repo, svc } = makeSvc();
  svc.setDefaultOwner('owner-x');

  // 入库归属默认主人（等价于真实轮询：ingest 不显式传 ownerId）
  const first = await svc.ingest(Platform.FEISHU, feishuSample);
  assert.equal(first.duplicate, false);
  assert.equal(repo.get(first.message.traceId)?.ownerId, 'owner-x');

  // 默认通道的幂等快路径：不传 ownerId 也应命中（旧实现查空 ownerId 键 → 永远 false → 每轮重复入库）
  assert.equal(
    svc.hasMessage(Platform.FEISHU, first.message.externalId),
    true,
    'hasMessage 必须和 ingestUnified 用同一条归属兜底，否则轮询每 5s 重复判重写 trace',
  );
  // 显式传主人 id 同样命中
  assert.equal(svc.hasMessage(Platform.FEISHU, first.message.externalId, 'owner-x'), true);
  // 别人的槽位（第二个账号）查不到这条消息
  assert.equal(svc.hasMessage(Platform.FEISHU, first.message.externalId, 'other-user'), false);

  // 平台重复推送多次：redelivered 日志只保留 1 条（不再无上限膨胀 + 全量落盘）
  await svc.ingest(Platform.FEISHU, feishuSample);
  await svc.ingest(Platform.FEISHU, feishuSample);
  const redelivered = repo.getLoopLog(first.message.traceId).filter((e) => e.event === 'redelivered');
  assert.equal(redelivered.length, 1, '同一条消息的重复投递日志应去重为 1 条');
});


test('markDemo：示例注入的消息带 demo=true（界面标注演示样例，不冒充真实来信）', async () => {
  const { repo, svc } = makeSvc();
  const { message } = await svc.ingest(Platform.FEISHU, feishuSample);
  assert.notEqual(message.demo, true, '真实入库默认不带演示标记');
  const marked = svc.markDemo(message.traceId)!;
  assert.equal(marked.demo, true);
  assert.equal(repo.get(message.traceId)?.demo, true, '标记应落库并可回放');
  // 幂等：重复标记不报错、仍为 true
  assert.equal(svc.markDemo(message.traceId)?.demo, true);
  assert.equal(svc.markDemo('not-exist-id'), undefined);
});
