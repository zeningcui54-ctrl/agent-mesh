import { type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react'
import { Monitor, Moon, Sun } from 'lucide-react'
import type { ThemeChoice } from './theme'
import { useEdgeFade } from './use-scroll-pinning'

export type ButtonTone = 'primary' | 'secondary' | 'ghost' | 'danger' | 'quiet'
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg' | 'icon'

export function CdsButton({
  tone = 'secondary',
  size = 'md',
  icon,
  children,
  className = '',
  type = 'button',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  tone?: ButtonTone
  size?: ButtonSize
  icon?: ReactNode
}) {
  return (
    <button
      type={type}
      data-cds="Button"
      data-tone={tone}
      data-size={size}
      className={`btn btn-${tone} btn-${size}${className ? ` ${className}` : ''}`}
      {...rest}
    >
      {icon && <span className="btn-glyph" aria-hidden="true">{icon}</span>}
      {children !== undefined && children !== null && <span className="btn-label">{children}</span>}
    </button>
  )
}

export type SegmentItem = {
  value: string
  label: string
  icon?: ReactNode
  title?: string
}

/**
 * 9999px pill track with a pure-geometry sliding thumb. Two geometric
 * paddings (1px) keep the thumb concentric inside the track.
 */
export function SegmentedControl({
  items,
  value,
  onChange,
  size = 'md',
  label,
  iconOnly = false,
}: {
  items: SegmentItem[]
  value: string
  onChange: (value: string) => void
  size?: 'sm' | 'md'
  label: string
  iconOnly?: boolean
}) {
  const activeIndex = Math.max(0, items.findIndex(item => item.value === value))
  return (
    <div
      className={`segmented segmented-${size}${iconOnly ? ' is-icon-only' : ''}`}
      role="tablist"
      aria-label={label}
      data-segments={items.length}
    >
      <span
        className="segmented-thumb"
        aria-hidden="true"
        style={{
          left: `calc(1px + ${activeIndex} * (100% - 2px) / ${items.length})`,
          width: `calc((100% - 2px) / ${items.length})`,
        } as CSSProperties}
      />
      {items.map(item => {
        const active = item.value === value
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={active}
            data-active={active}
            className="segmented-item"
            title={item.title ?? item.label}
            onClick={() => onChange(item.value)}
          >
            {item.icon && <span className="segmented-icon" aria-hidden="true">{item.icon}</span>}
            <span className="segmented-label">{item.label}</span>
          </button>
        )
      })}
    </div>
  )
}

const themeItems: SegmentItem[] = [
  { value: 'light', label: '浅色', icon: <Sun size={13} />, title: '浅色暖纸' },
  { value: 'dark', label: '暗色', icon: <Moon size={13} />, title: '暗色暖炭' },
  { value: 'system', label: '跟随系统', icon: <Monitor size={13} />, title: '跟随系统外观' },
]

export function ThemeSwitch({ value, onChange, compact = false }: { value: ThemeChoice; onChange: (value: ThemeChoice) => void; compact?: boolean }) {
  return (
    <SegmentedControl
      items={themeItems}
      value={value}
      onChange={next => onChange(next as ThemeChoice)}
      size="sm"
      label="外观模式"
      iconOnly={compact}
    />
  )
}

export function StatusDot({ kind = 'ready', label }: { kind?: 'ready' | 'running' | 'error' | 'idle' | 'clay' | 'pulse'; label?: string }) {
  return (
    <span className="dot-label">
      <span className="cds-dot" data-kind={kind} aria-hidden="true" />
      {label && <span>{label}</span>}
    </span>
  )
}

export function QuietDots({ label }: { label?: string }) {
  return (
    <span className="dot-label">
      <span className="timeline-quiet-dots" aria-hidden="true"><span /><span /><span /></span>
      {label && <span>{label}</span>}
    </span>
  )
}

export function ToggleSwitch({ checked, onChange, label, hint }: { checked: boolean; onChange: (value: boolean) => void; label: ReactNode; hint?: string }) {
  return (
    <label className="switch">
      <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} />
      <span className="switch-track" aria-hidden="true" />
      <span className="switch-label">{label}{hint && <small>{hint}</small>}</span>
    </label>
  )
}

/** Scroll container with live 7-stop edge fades. */
export function ScrollList({ children, className = '', label, fadeSize = 28 }: { children: ReactNode; className?: string; label?: string; fadeSize?: number }) {
  const { ref, onScroll, fadeStyle } = useEdgeFade<HTMLDivElement>(fadeSize)
  return (
    <div
      ref={ref}
      className={`scroll-list cds-scroll-fade${className ? ` ${className}` : ''}`}
      style={fadeStyle}
      onScroll={onScroll}
      aria-label={label}
    >
      {children}
    </div>
  )
}
