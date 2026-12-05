import { useCallback, useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'

const BOTTOM_TOLERANCE = 40
const JUMP_THRESHOLD = 120
const USER_COOLDOWN = 150

type Fades = { top: number; bottom: number }

function sameFades(a: Fades, b: Fades) {
  return a.top === b.top && a.bottom === b.bottom
}

/**
 * Edge-fade sensors for any scroll container. Drives the 7-stop non-linear
 * mask through `--cds-scroll-fade-top/bottom`; both edges zero out when the
 * container reaches its start/end so no phantom fade remains.
 */
export function useEdgeFade<T extends HTMLElement>(fadeSize = 28) {
  const ref = useRef<T>(null)
  const [fades, setFades] = useState<Fades>({ top: 0, bottom: 0 })

  const measure = useCallback(() => {
    const element = ref.current
    if (!element) return
    const distance = element.scrollHeight - element.clientHeight
    const next: Fades = {
      top: element.scrollTop > 2 ? fadeSize : 0,
      bottom: distance > 2 && element.scrollTop + element.clientHeight < element.scrollHeight - 2 ? fadeSize : 0,
    }
    setFades(current => (sameFades(current, next) ? current : next))
  }, [fadeSize])

  useEffect(() => {
    measure()
    const element = ref.current
    if (!element) return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [measure])

  return { ref, onScroll: measure, fadeStyle: fadeStyle(fades) }
}

function fadeStyle(fades: Fades): CSSProperties {
  return {
    '--cds-scroll-fade-top': `${fades.top}px`,
    '--cds-scroll-fade-bottom': `${fades.bottom}px`,
  } as CSSProperties
}

type PinningOptions = {
  fadeSize?: number
  tolerance?: number
}

/**
 * Scroll pinning for streaming transcripts.
 *
 * - Re-anchors to the bottom only while the reader is already there
 *   (40px tolerance) and no manual scroll happened in the last 150ms.
 * - A manual wheel/touch/key gesture immediately releases the pin so token
 *   streaming can never steal the viewport from someone reading history.
 * - `away` powers the floating "jump to latest" control.
 */
export function useScrollPinning<T extends HTMLElement>(revision: readonly unknown[], options: PinningOptions = {}) {
  const fadeSize = options.fadeSize ?? 28
  const tolerance = options.tolerance ?? BOTTOM_TOLERANCE
  const containerRef = useRef<T>(null)
  const pinned = useRef(true)
  const lastUserInputAt = useRef(0)
  const programmatic = useRef(false)
  const [away, setAway] = useState(false)
  const [fades, setFades] = useState<Fades>({ top: 0, bottom: 0 })

  const measure = useCallback(() => {
    const element = containerRef.current
    if (!element) return
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight
    pinned.current = distance <= tolerance
    setAway(distance > JUMP_THRESHOLD)
    const next: Fades = {
      top: element.scrollTop > 2 ? fadeSize : 0,
      bottom: distance > 2 ? fadeSize : 0,
    }
    setFades(current => (sameFades(current, next) ? current : next))
  }, [fadeSize, tolerance])

  const onScroll = useCallback(() => {
    if (programmatic.current) programmatic.current = false
    measure()
  }, [measure])

  const markUserInput = useCallback(() => {
    lastUserInputAt.current = performance.now()
    const element = containerRef.current
    if (!element) return
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight
    if (distance > tolerance) pinned.current = false
  }, [tolerance])

  const scrollToBottom = useCallback((smooth = false) => {
    const element = containerRef.current
    if (!element) return
    programmatic.current = true
    element.scrollTo({ top: element.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
    pinned.current = true
    setAway(false)
    setFades(current => {
      const next: Fades = { top: element.scrollTop > 2 ? fadeSize : 0, bottom: 0 }
      return sameFades(current, next) ? current : next
    })
  }, [fadeSize])

  useEffect(() => {
    if (performance.now() - lastUserInputAt.current <= USER_COOLDOWN) return
    if (pinned.current) scrollToBottom(false)
    // The caller owns the streaming revision; the length stays constant.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, revision)

  useEffect(() => {
    measure()
  }, [measure])

  return {
    containerRef: containerRef as RefObject<T | null>,
    away,
    fades,
    onScroll,
    markUserInput,
    scrollToBottom,
    fadeStyle: fadeStyle(fades),
  }
}
