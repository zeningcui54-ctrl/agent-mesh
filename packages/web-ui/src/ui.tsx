import { isValidElement, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Check, ChevronDown, CircleAlert, Copy, ListEnd, X } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { AgentAccount, HostNode, ProviderId, RoomMessage, TurnEvent } from '@agent-mesh/shared'
import { translateDetail } from './api'
import { isImeComposing } from './design/motion'
import { useScrollPinning } from './design/use-scroll-pinning'
import { CdsButton } from './design/widgets'
import { accountIdentity, accountModel, accountProduct, formatAccountOption, groupAccountsByHost, hostOriginBadge, hostOriginGroup, providerModels, providers, type DisplayAccount, type HostOrigin, type ModelOption } from './model'

export type Notify = (message: string, kind?: 'error' | 'success') => void

export function useAction(notify: Notify) {
  const [busy, setBusy] = useState(false)
  const working = useRef(false)
  const run = async (work: () => Promise<void>) => {
    if (working.current) return
    working.current = true
    setBusy(true)
    try { await work() }
    catch (error) { notify(error instanceof Error ? error.message : '操作失败，请重试。', 'error') }
    finally { working.current = false; setBusy(false) }
  }
  return { busy, run }
}

const toneMap: Record<string, string> = {
  green: 'green', amber: 'amber', red: 'red', blue: 'blue', violet: 'clay', clay: 'clay', neutral: 'neutral',
}

export function Badge({ children, tone = 'neutral', dot = false }: { children: ReactNode; tone?: string; dot?: boolean }) {
  return <span className="badge" data-tone={toneMap[tone] ?? 'neutral'}>{dot && <span className="cds-dot" data-kind={tone === 'green' ? 'ready' : tone === 'red' ? 'error' : tone === 'amber' ? 'running' : 'idle'} />}{children}</span>
}

export function ProviderMark({ provider, small = false }: { provider: ProviderId; small?: boolean }) {
  const details = providers[provider]
  if (!details) return null
  return <span className={`provider-mark${small ? ' small' : ''}`} style={{ '--provider': details.color } as CSSProperties} title={details.name}>{details.initials}</span>
}

export function ProviderBadge({ provider }: { provider: ProviderId }) {
  const details = providers[provider]
  if (!details) return null
  return <span className="provider-badge" style={{ '--provider': details.color } as CSSProperties}>{details.short}</span>
}

import type { ReasoningEffort } from '@agent-mesh/shared'
import { reasoningEfforts } from './model'

export function AccountDisplay({ account, host, includeLocalIp }: { account: DisplayAccount; host?: HostOrigin; includeLocalIp?: boolean }) {
  const model = account.model?.trim()
  return <span className="account-display">
    <span className="account-origin">{hostOriginBadge(host, includeLocalIp)}</span>
    <span className="account-product">{accountProduct(account.provider)}</span>
    <span className="account-model" data-custom={model ? 'true' : undefined} title={model ? `模型：${model}` : '未单独指定模型，沿用账号或 CLI 默认'}>{accountModel(account.model)}{account.reasoningEffort && ` · ${account.reasoningEffort}`}</span>
    <span className="account-identity">{accountIdentity(account, host)}</span>
  </span>
}

export function AccountOptions({ accounts, hosts, issue, modelFor }: {
  accounts: AgentAccount[]; hosts: HostNode[]; issue?: (account: AgentAccount) => string | undefined; modelFor?: (account: AgentAccount) => string | undefined
}) {
  return groupAccountsByHost(accounts, hosts).map(group => <optgroup key={group.id} label={hostOriginGroup(group.host)}>
    {group.accounts.map(account => {
      const unavailable = issue?.(account)
      const label = formatAccountOption({ ...account, model: modelFor ? modelFor(account) : account.model }, group.host)
      return <option key={account.id} value={account.id} disabled={!!unavailable}>
        {unavailable ? `${label} · ${unavailable}` : label}
      </option>
    })}
  </optgroup>)
}

export function EffortSelect({ value, onChange, defaultLabel = '默认强度（高 · high）', ariaLabel, compact }: {
  value?: ReasoningEffort | ''; onChange: (effort: ReasoningEffort | undefined) => void
  defaultLabel?: string; ariaLabel?: string; compact?: boolean
}) {
  return <select className="effort-select" data-compact={compact || undefined} value={value ?? ''} aria-label={ariaLabel}
    onChange={event => onChange((event.target.value || undefined) as ReasoningEffort | undefined)}>
    <option value="">{defaultLabel}</option>
    {Object.entries(reasoningEfforts).map(([effort, label]) => <option key={effort} value={effort}>{label}</option>)}
  </select>
}

const CUSTOM_MODEL = '__custom__'

export function ModelSelect({ provider, models, value, onChange, defaultLabel = '沿用账号默认', placeholder = '输入模型标识', required, ariaLabel, compact }: {
  provider?: ProviderId; models?: readonly string[]; value: string; onChange: (model: string) => void
  defaultLabel?: string; placeholder?: string; required?: boolean; ariaLabel?: string; compact?: boolean
}) {
  const known = provider ? providerModels[provider] : []
  const discovered = models?.filter(Boolean) ?? []
  // Live-discovered models replace the static presets so unsubscribed models
  // are never offered; known IDs keep their readable provider label.
  const presets: readonly ModelOption[] = discovered.length
    ? discovered.map(id => known.find(option => option.value === id) ?? { value: id, label: id })
    : known
  const [customMode, setCustomMode] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { setCustomMode(false) }, [provider])
  useEffect(() => { if (customMode) input.current?.focus() }, [customMode])
  if (!presets.length) return <input value={value} maxLength={200} required={required} aria-label={ariaLabel}
    placeholder={placeholder} onChange={event => onChange(event.target.value)} />
  const custom = customMode || (!!value && !presets.some(option => option.value === value))
  return <span className="model-select" data-compact={compact || undefined}>
    <select value={custom ? CUSTOM_MODEL : value} required={required} aria-label={ariaLabel} onChange={event => {
      const next = event.target.value
      if (next === CUSTOM_MODEL) { setCustomMode(true); return }
      setCustomMode(false)
      onChange(next)
    }}>
      <option value="">{defaultLabel}</option>
      {presets.map(option => <option key={option.value} value={option.value}>{option.label === option.value ? option.value : `${option.label} · ${option.value}`}</option>)}
      <option value={CUSTOM_MODEL}>自定义模型…</option>
    </select>
    {custom && <input ref={input} required={required} value={value} maxLength={200} placeholder={placeholder}
      aria-label={ariaLabel ? `${ariaLabel}（自定义）` : '自定义模型'} onChange={event => onChange(event.target.value)} />}
  </span>
}

export function Empty({ icon, title, detail, action }: { icon: ReactNode; title: string; detail?: string; action?: ReactNode }) {
  return <div className="empty"><div className="empty-symbol">{icon}</div><h2>{title}</h2>{detail && <p>{detail}</p>}{action}</div>
}

export function Dialog({ title, detail, onClose, children, wide = false }: { title: string; detail?: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useId()
  useEffect(() => {
    const element = dialog.current
    if (!element?.open) element?.showModal()
    return () => { if (element?.open) element.close() }
  }, [])
  return <dialog ref={dialog} className={`dialog${wide ? ' wide' : ''}`} aria-labelledby={heading}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose() }}
    onClick={event => {
      if (event.target === event.currentTarget) {
        event.stopPropagation()
        onClose()
      }
    }}>
    <div className="dialog-inner">
      <header className="dialog-head"><div><h2 id={heading}>{title}</h2>{detail && <p>{detail}</p>}</div><button className="icon-btn" type="button" onClick={onClose} aria-label="关闭"><X size={17} /></button></header>
      {children}
    </div>
  </dialog>
}

export function Confirm({ title, detail, label, onClose, action, notify }: { title: string; detail: string; label: string; onClose: () => void; action: () => Promise<void>; notify: Notify }) {
  const { busy, run } = useAction(notify)
  return <Dialog title={title} detail={detail} onClose={onClose}>
    <div className="form-footer"><CdsButton tone="ghost" onClick={onClose}>取消</CdsButton><CdsButton tone="danger" disabled={busy} onClick={() => void run(action)}>{label}</CdsButton></div>
  </Dialog>
}

async function copyText(value: string) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(value); return }
    catch { /* Fall through for browser permission settings on LAN hosts. */ }
  }
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  const input = document.createElement('textarea')
  input.value = value
  input.className = 'clipboard-source'
  input.setAttribute('readonly', '')
  const parent = document.querySelector('dialog[open]') ?? document.body
  parent.append(input)
  input.select()
  try { if (!document.execCommand('copy')) throw new Error('浏览器未允许复制，请手动选中并复制。') }
  finally { input.remove(); focused?.focus() }
}

export function CopyButton({ value, label = '复制', notify, className = 'btn btn-sm btn-secondary' }: { value: string; label?: string; notify: Notify; className?: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return <button className={className} type="button" onClick={async () => {
    try {
      await copyText(value)
      clearTimeout(timer.current)
      setCopied(true)
      timer.current = setTimeout(() => setCopied(false), 2000)
    } catch { notify('浏览器未允许复制，请手动选中并复制。', 'error') }
  }}>{copied ? <Check size={13} /> : <Copy size={13} />}<span>{copied ? '已复制' : label}</span></button>
}

/** Code block: #0d0d0c surface, 12px radius, 2.5s copy feedback. */
function CodeBlock({ language, code, children, notify }: { language?: string; code: string; children: ReactNode; notify: Notify }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return <div className="code-block">
    <div className="code-bar">
      <span>{language ?? '纯文本'}</span>
      {code && <button className="code-copy" type="button" data-copied={copied} onClick={async () => {
        try {
          await copyText(code)
          clearTimeout(timer.current)
          setCopied(true)
          timer.current = setTimeout(() => setCopied(false), 2500)
        } catch { notify('浏览器未允许复制，请手动选中并复制。', 'error') }
      }}>{copied ? <><Check size={11} /> 已复制</> : <><Copy size={11} /> 复制</>}</button>}
    </div>
    <pre>{children}</pre>
  </div>
}

export function Markdown({ source, notify }: { source: string; notify: Notify }) {
  return <div className="md"><ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{
    a: ({ children, href }) => href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
    img: ({ alt }) => alt ? <span>{alt}</span> : null,
    table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
    pre: ({ children }) => {
      const code = isValidElement<{ className?: string; children?: string }>(children) ? children : undefined
      const language = /(?:^|\s)language-([^\s]+)/u.exec(code?.props.className ?? '')?.[1]
      const value = typeof code?.props.children === 'string' ? code.props.children.replace(/\n$/u, '') : ''
      return <CodeBlock language={language} code={value} notify={notify}>{children}</CodeBlock>
    },
  }}>{source}</ReactMarkdown></div>
}

const toolPhases = { started: '开始', updated: '更新', completed: '结束' }
export function TurnLog({ events, live = false, defaultOpen = false, title = '工具与执行日志' }: {
  events: TurnEvent[]; live?: boolean; defaultOpen?: boolean; title?: string
}) {
  const [open, setOpen] = useState(defaultOpen)
  const manual = useRef(false)
  const body = useRef<HTMLDivElement>(null)
  const lines = events.flatMap(event => {
    switch (event.type) {
      case 'text': return []
      case 'reset': return [['会话重新开始', '']]
      case 'thread': return [['会话', event.threadId]]
      case 'tool': return [[`工具${toolPhases[event.phase]}`, [event.name, event.detail].filter(Boolean).join(' · ')]]
      case 'log': return [['日志', event.message]]
      case 'error': return [['错误', event.message]]
    }
  })
  const latest = live ? events.findLast(event => event.type === 'tool' || event.type === 'log' || event.type === 'error') : undefined
  const liveSummary = latest?.type === 'tool' ? `正在执行：${[latest.name, latest.detail].filter(Boolean).join(' · ')}`
    : latest?.type === 'log' ? `最新日志：${latest.message}`
      : latest?.type === 'error' ? `最新错误：${latest.message}` : undefined
  useEffect(() => {
    if (live && !manual.current) setOpen(true)
  }, [live])
  useEffect(() => {
    const element = body.current
    if (element && open && live) element.scrollTop = element.scrollHeight
  }, [open, live, events.length])
  if (!lines.length) return null
  return <div className="fold" data-open={open}>
    <button className="fold-head" type="button" aria-expanded={open} onClick={() => { manual.current = true; setOpen(value => !value) }}>
      <span className="cds-dot" data-kind={live ? 'clay' : 'idle'} />
      <span>{title}</span>
      {liveSummary && <span className="fold-live">{liveSummary}</span>}
      <span className="fold-count">{lines.length}</span>
      <ChevronDown size={12} className="fold-caret" />
    </button>
    <div className="cds-fold" data-open={open}>
      <div className="fold-clip">
        <div className="fold-body-inner" ref={body}>
          {lines.map(([label = '', line = ''], index) => <p className="log-line" data-kind={label === '错误' ? 'error' : label.startsWith('工具') ? 'tool' : 'log'} key={index}>
            <span>{label}</span><span>{line}</span>
          </p>)}
        </div>
      </div>
    </div>
  </div>
}

export function TurnContent({ content, status, error, events, notify, defaultOpenLog = false, logTitle }: {
  content: string; status: RoomMessage['status']; error?: string; events: TurnEvent[]; notify: Notify; defaultOpenLog?: boolean; logTitle?: string
}) {
  return <>
    {content && <Markdown source={content} notify={notify} />}
    {status === 'streaming' && <span className="stream-note"><span className="timeline-quiet-dots" aria-hidden="true"><span /><span /><span /></span>{!content && '正在生成回复…'}</span>}
    {status === 'error' && <div className="turn-error"><CircleAlert size={14} />{translateDetail(error, '本轮执行失败。')}</div>}
    {status === 'aborted' && <div className="turn-error stopped"><CircleAlert size={14} />{translateDetail(error, '本轮已中止。')}</div>}
    <TurnLog events={events} live={status === 'streaming'} defaultOpen={defaultOpenLog} title={logTitle} />
  </>
}

/**
 * Streaming transcript with 40px bottom pinning and a 150ms manual-scroll
 * cooldown. While pinned, new tokens re-anchor instantly; once the reader
 * scrolls away, streaming never steals the viewport back.
 */
export function Transcript({ children, label, revision }: { children: ReactNode; label: string; revision: unknown }) {
  const { containerRef, away, onScroll, markUserInput, scrollToBottom, fadeStyle } = useScrollPinning<HTMLDivElement>([revision])
  return <div className="transcript-shell">
    <div
      className="transcript cds-scroll-fade"
      ref={containerRef}
      style={fadeStyle}
      aria-label={label}
      tabIndex={0}
      onScroll={onScroll}
      onWheel={markUserInput}
      onTouchMove={markUserInput}
      onKeyDown={event => {
        if (isImeComposing(event)) return
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) markUserInput()
      }}
    >
      <div className="reading">{children}</div>
    </div>
    {away && <button className="jump-latest" type="button" onClick={() => scrollToBottom(true)}><ListEnd size={13} /> 跳到最新</button>}
  </div>
}
