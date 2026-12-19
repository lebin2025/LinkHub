import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { App as AntApp, Button, Tooltip } from 'antd';
import {
  CheckOutlined,
  CopyOutlined,
  HistoryOutlined,
  LeftOutlined,
  LoadingOutlined,
  MailOutlined,
  ReloadOutlined,
  RightOutlined,
} from '@ant-design/icons';
import type { UnifiedMessage } from '../../types';
import { IntentTag } from '../../components/IntentTag';
import { TYPE_LABEL, clamp, conversationLabel, formatDateTime } from '../../utils/format';

/** AI 面板的三个标签页（与参考图一致） */
type AiTab = 'analyze' | 'reply' | 'tools';

const TABS: Array<{ key: AiTab; label: string }> = [
  { key: 'analyze', label: '消息分析' },
  { key: 'reply', label: '智能回复' },
  { key: 'tools', label: '快捷工具' },
];

/** 超过这个字数才值得摘一遍：短消息在气泡里已经读完了 */
const SUMMARY_MIN_CHARS = 60;

/**
 * 面板图标：一枚渐变的四角星芒。
 * 用内联 SVG 而不是字体图标 —— 矢量在任何缩放/主题下都锐利，
 * 渐变与光点也能直接跟着设计令牌换色，不需要额外资源。
 */
function AiMark({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      className="ai-mark"
    >
      <defs>
        <linearGradient id="ai-mark-grad" x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--ai-mark-a)" />
          <stop offset="0.52" stopColor="var(--ai-mark-b)" />
          <stop offset="1" stopColor="var(--ai-mark-c)" />
        </linearGradient>
      </defs>
      {/* 主星芒：四段曲线内凹，边缘比菱形更利 */}
      <path
        d="M12 1.6c.7 4.6 1.8 7.1 3.6 8.9 1.8 1.8 4.3 2.9 8.9 3.6-4.6.7-7.1 1.8-8.9 3.6-1.8 1.8-2.9 4.3-3.6 8.9-.7-4.6-1.8-7.1-3.6-8.9C6.6 16 4.1 14.9-.5 14.2c4.6-.7 7.1-1.8 8.9-3.6C10.2 8.8 11.3 6.3 12 1.6Z"
        fill="url(#ai-mark-grad)"
      />
      {/* 两颗伴星：让整体像「在思考」，不是一块死图标 */}
      <circle cx="19.6" cy="4.6" r="1.5" fill="url(#ai-mark-grad)" opacity="0.75" />
      <circle cx="4.6" cy="19.2" r="0.95" fill="url(#ai-mark-grad)" opacity="0.5" />
    </svg>
  );
}


/**
 * AI 机器人矢量图标（取自用户提供的 AI机器人.svg）。
 * 内联 SVG + currentColor：矢量在任意缩放下都锐利，颜色跟随主题与按钮状态。
 */
export function AiRobotIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className="ai-robot-icon"
    >
      <path d="M64 528.064a48 48 0 1 1 96 0v192a48 48 0 0 1-96 0v-192zM864 528.064a48 48 0 1 1 96 0v192a48 48 0 0 1-96 0v-192zM368 896.064a48 48 0 0 1-48-48v-32a48 48 0 1 1 96 0v32a48 48 0 0 1-48 48z" />
      <path d="M304 960.064a48 48 0 0 1 0-96h96a48 48 0 1 1 0 96h-96zM656 896.064a48 48 0 0 1-48-48v-32a48 48 0 1 1 96 0v32a48 48 0 0 1-48 48z" />
      <path d="M624 960.064a48 48 0 0 1 0-96h96a48 48 0 1 1 0 96h-96z" />
      <path d="M384 448m-64 0a64 64 0 1 0 128 0 64 64 0 1 0-128 0Z" />
      <path d="M640 448m-64 0a64 64 0 1 0 128 0 64 64 0 1 0-128 0Z" />
      <path d="M750.848 192.224a128 128 0 0 1 118.656 150.016l-50.848 288-1.12 5.696a128 128 0 0 1-119.136 99.936l-5.76 0.128v-73.6a54.4 54.4 0 0 0 53.536-44.928l50.816-288A54.4 54.4 0 0 0 743.424 265.6H280.576a54.4 54.4 0 0 0-53.568 63.872l50.816 288a54.4 54.4 0 0 0 53.536 44.928V736a128 128 0 0 1-124.896-100.064l-1.12-5.696-50.848-288A128 128 0 0 1 280.576 192h462.848l7.424 0.224zM692.608 662.4V736H331.424v-73.6h361.248z" />
      <path d="M248.8 169.376a32 32 0 0 1 61.824-16.576l16.576 61.824a32 32 0 1 1-61.824 16.576l-16.576-61.824zM480 160a32 32 0 1 1 64 0v32a32 32 0 1 1-64 0V160zM770.88 169.376a32 32 0 1 0-61.792-16.576l-16.576 61.824a32 32 0 0 0 61.824 16.576l16.576-61.824z" />
      <path d="M608 112c0 26.496-42.976 48-96 48s-96-21.504-96-48S458.976 64 512 64s96 21.504 96 48z" />
    </svg>
  );
}

/**
 * AI 智能助手面板：把「理解这条消息」和「准备怎么回」拆成两个标签页，
 * 再加一个「快捷工具」承接原有的消息操作。
 *
 * 所有展示内容都来自消息上已有的 AI 字段（intent / intentSource / replyDraft），
 * 没有后端生成接口的项（例如「对方要解决的问题」）宁可留空，也不在前端编造。
 * 快捷工具里的每个按钮都必须有真实回调（复制 / 已读 / 完成 / 回放），
 * 没有回调就不渲染——不做只有外观的假按钮。
 *
 * 展开状态默认自持（单独渲染时默认展开，保持旧行为）；详情页可传入
 * `open` / `onOpenChange` 受控，让「收起」时整列不占位，只留右上角的图标入口。
 */
export function AiSuggestion({
  message,
  open: openProp,
  onOpenChange,
  onUseDraft,
  onRegenerate,
  regenerating = false,
  onCopyBody,
  onMarkRead,
  onMarkDone,
  onTrace,
  onReviewTodo,
}: {
  message: UnifiedMessage;
  /** 受控展开态；不传则由面板自己维护（默认展开） */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onUseDraft: (draft: string) => void;
  onRegenerate: () => void;
  /** 后端正在重新分析：按钮进入 loading，避免连点重复调用模型 */
  regenerating?: boolean;
  /** 快捷工具：复制原文 / 切换已读 / 标记完成 / 打开回放（详情页注入真实回调） */
  onCopyBody?: () => void;
  onMarkRead?: () => void;
  onMarkDone?: () => void;
  onTrace?: () => void;
  onReviewTodo?: () => void;
}) {
  const { message: toast } = AntApp.useApp();
  // 受控用外部状态；非受控默认展开，保持组件单独使用时的既有行为
  const [openState, setOpenState] = useState(true);
  const open = openProp ?? openState;
  const setOpen = (next: boolean | ((value: boolean) => boolean)) => {
    const value = typeof next === 'function' ? next(open) : next;
    if (openProp === undefined) setOpenState(value);
    onOpenChange?.(value);
  };
  const contentId = useId();
  const toggleLabel = open ? '收起 AI 助手' : '展开 AI 助手';
  const [tab, setTab] = useState<AiTab>('analyze');
  /** 高光块按序号平移：三栏等宽，位置不依赖测量 */
  const tabIndex = Math.max(0, TABS.findIndex((item) => item.key === tab));
  // 只有「用户点了重新生成、正在等模型」才算生成中；
  // 没有 intent 的历史导入/未分析消息不能一直显示成「正在生成…」（以前会永远转圈）。
  const pending = regenerating;
  const missingAnalysis = !message.intent && !regenerating;
  const fallback = !message.intent || message.intent === '未分类';

  // 来源标签取消息上记录的「当时」厂商，绝不固定写 MiMo；旧数据没有记录就只说「大模型识别」
  const sourceIsLlm = message.intentSource === 'llm';
  // 低精度仍来自真实模型：只提示「信息不足、草稿偏短」，绝不写成规则兜底
  const lowPrecision = sourceIsLlm && message.aiPrecision === 'low';
  const confidenceText = typeof message.aiConfidence === 'number'
    ? `${Math.round(message.aiConfidence * 100)}%`
    : '较低';
  const sourceLabel = sourceIsLlm
    ? (message.aiProvider ? `${message.aiProvider} 识别` : '大模型识别')
    : '关键词规则';
  const sourceTitle = sourceIsLlm
    ? `由真实大模型识别${message.aiModel ? `（模型 ${message.aiModel}）` : ''}${lowPrecision ? '；本次信息量较少，属低精度结果' : ''}`
    : 'AI 模型暂时不可用，已改用关键词规则';

  /** 建议动作：按现有状态做确定性推断，不是模型输出，所以单独标注 */
  const nextAction = message.needsReview
    ? '先核对图片 / 文件内容，再回复'
    : message.done
      ? '已处理完成，无需再跟进'
      : message.reply
        ? '已回复，如需补充可继续发送'
        : '待回复';

  async function copyDraft() {
    if (!message.replyDraft) return;
    try {
      await navigator.clipboard.writeText(message.replyDraft);
      toast.success('草稿已复制');
    } catch {
      toast.info(message.replyDraft);
    }
  }

  const tools = [
    onCopyBody && { key: 'copy', icon: <CopyOutlined />, label: '复制消息内容', onClick: onCopyBody },
    onMarkRead && {
      key: 'read',
      icon: <MailOutlined />,
      label: message.readAt ? '标为未读' : '标为已读',
      onClick: onMarkRead,
    },
    onMarkDone && { key: 'done', icon: <CheckOutlined />, label: '标记完成', onClick: onMarkDone },
    onTrace && { key: 'trace', icon: <HistoryOutlined />, label: '查看消息全程记录', onClick: onTrace },
  ].filter(Boolean) as Array<{ key: string; icon: ReactNode; label: string; onClick: () => void }>;

  return (
    <aside className={open ? 'ai-panel' : 'ai-panel ai-panel--collapsed'} aria-label="AI 智能助手">
      <header className="ai-panel__head">
        <span className="ai-panel__icon" aria-hidden="true">
          <AiMark size={15} />
        </span>
        <span className="ai-panel__titles">
          <span className="ai-panel__title">AI 智能助手</span>
          <span className="ai-panel__sub">消息理解 · 回复建议 · 快捷操作</span>
        </span>
        {/* 重新分析作用于整条消息（意图 + 草稿），所以放在面板级，切标签也随时可用 */}
        <Tooltip title="用当前 AI 配置重新分析这条消息">
          <button
            type="button"
            className="ai-panel__action"
            aria-label="重新生成"
            disabled={regenerating}
            onClick={onRegenerate}
          >
            {regenerating ? <LoadingOutlined /> : <ReloadOutlined />}
          </button>
        </Tooltip>
        {/* 受控收起时入口由外部（详情区右上角图标）承担，面板内不再重复渲染展开按钮 */}
        {(open || openProp === undefined) && (
          <button
            type="button"
            className="ai-panel__collapse"
            aria-label={toggleLabel}
            title={toggleLabel}
            aria-expanded={open}
            aria-controls={contentId}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? <RightOutlined /> : <LeftOutlined />}
          </button>
        )}
      </header>

      <div className="ai-panel__content" id={contentId}>
          <div className="ai-tabs" role="tablist" aria-label="AI 功能">
            {/* 选中高光：一块随标签切换滑动的白片，动效与侧栏导航同一套弹簧曲线 */}
            <span
              className="ai-tabs__glow"
              style={{ transform: `translateX(calc(${tabIndex} * (100% + var(--ai-tab-gap))))` }}
              aria-hidden="true"
            />
            {TABS.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                id={`ai-tab-${item.key}`}
                aria-selected={tab === item.key}
                aria-controls={`ai-panel-${item.key}`}
                className={`ai-tab${tab === item.key ? ' is-active' : ''}`}
                onClick={() => setTab(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {/* 低精度是整条消息的属性（信息量不足），与当前停在哪个标签无关，放在面板级 */}
          {lowPrecision && (
            <p className="ai-precision" role="note">
              信息量较少 · 模型把握 {confidenceText}，草稿偏简短、精度较低，建议补充上下文后再发送
            </p>
          )}

          <div
            className="ai-panel__body"
            role="tabpanel"
            id={`ai-panel-${tab}`}
            aria-labelledby={`ai-tab-${tab}`}
          >
            {tab === 'analyze' && (
              <>
                <section className="ai-block" aria-label="消息理解">
                  <h4 className="ai-block__label">消息意图</h4>
                  <div className="ai-intent">
                    {pending && message.direction === 'out' ? (
                      <span className="ai-facts__muted">主动发信，无需识别来信意图</span>
                    ) : pending ? (
                      <span className="ai-facts__muted">分析中…</span>
                    ) : missingAnalysis ? (
                      <span className="ai-facts__muted">暂无 AI 分析结果（历史导入或尚未分析的消息），可点右上角「重新生成」。</span>
                    ) : (
                      <>
                        <IntentTag intent={message.intent} />
                        {message.intentSource && (
                          <span
                            className={`ai-panel__source${sourceIsLlm ? ' is-llm' : ''}`}
                            title={sourceTitle}
                          >
                            {sourceLabel}
                          </span>
                        )}
                        {fallback && (
                          <span className="ai-facts__muted">
                            {sourceIsLlm ? '信息不足，模型暂未归类' : '没识别出来，暂归为「未分类」'}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                </section>

                {message.todoSuggestion && onReviewTodo && (
                  <section className="ai-block" aria-label="待办建议">
                    <h4 className="ai-block__label">待办建议</h4>
                    <p className="ai-summary">{message.todoSuggestion.title}</p>
                    <Button size="small" onClick={onReviewTodo}>核对待办</Button>
                  </section>
                )}

                <section className="ai-block" aria-label="消息摘要">
                  <h4 className="ai-block__label">消息摘要</h4>
                  {message.body.trim().length > SUMMARY_MIN_CHARS ? (
                    <>
                      <p className="ai-summary">{clamp(message.body, 160)}</p>
                      <p className="ai-note">摘自原文，未做模型改写</p>
                    </>
                  ) : (
                    /* 短消息在气泡里已经读完了，再摘一遍只会制造重复噪音 */
                    <p className="ai-facts__muted">消息较短，已在聊天区完整展示。</p>
                  )}
                </section>

                <section className="ai-block" aria-label="关键信息">
                  <h4 className="ai-block__label">关键信息</h4>
                  <dl className="ai-facts">
                    <div>
                      <dt>消息类型</dt>
                      <dd>{TYPE_LABEL[message.type]}</dd>
                    </div>
                    <div>
                      <dt>所属会话</dt>
                      <dd>{conversationLabel(message)}</dd>
                    </div>
                    {message.dueAt && (
                      <div>
                        <dt>待办截止</dt>
                        <dd>{formatDateTime(message.dueAt)}</dd>
                      </div>
                    )}
                    <div>
                      <dt>建议动作</dt>
                      <dd>{nextAction}</dd>
                    </div>
                  </dl>
                </section>
              </>
            )}

            {tab === 'reply' && (
              <section className="ai-block" aria-label="回复建议">
                <h4 className="ai-block__label">回复建议</h4>
                <div className={`ai-draft${pending ? ' is-pending' : ''}`}>
                  {pending
                    ? '正在根据消息内容生成回复草稿…'
                    : message.replyDraft || (missingAnalysis
                      ? '这条消息还没有 AI 草稿，可点右上角「重新生成」让 AI 分析，或直接在下方输入回复。'
                      : '暂无草稿，可直接在下方输入回复。')}
                </div>
                <div className="ai-panel__actions">
                  <Button
                    size="small"
                    type="primary"
                    ghost
                    disabled={!message.replyDraft}
                    onClick={() => message.replyDraft && onUseDraft(message.replyDraft)}
                  >
                    采用草稿
                  </Button>
                  <Button
                    size="small"
                    type="text"
                    icon={<CopyOutlined />}
                    disabled={!message.replyDraft}
                    onClick={() => void copyDraft()}
                  >
                    复制
                  </Button>
                </div>
              </section>
            )}

            {tab === 'tools' && (
              <section className="ai-block" aria-label="快捷工具">
                <h4 className="ai-block__label">快捷工具</h4>
                {tools.length > 0 ? (
                  <div className="ai-tools">
                    {tools.map((tool) => (
                      <button
                        key={tool.key}
                        type="button"
                        className="ai-tool"
                        onClick={tool.onClick}
                      >
                        <span className="ai-tool__icon" aria-hidden="true">
                          {tool.icon}
                        </span>
                        <span className="ai-tool__label">{tool.label}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="ai-facts__muted">当前无可用的消息操作。</p>
                )}
                <p className="ai-note">以上均为现有消息操作，不额外调用模型。</p>
              </section>
            )}
          </div>
      </div>
    </aside>
  );
}
