/**
 * Motion presets and input guards for the warm editorial design system.
 * Springs are expressed as calibrated stagger/ease pairs so that the UI never
 * relies on generic linear transitions.
 */
export const SPRING_BOUNCY = { stiffness: 600, damping: 30, mass: 1 }
export const SPRING_SNAPPY = { stiffness: 320, damping: 28, mass: 1 }
export const SPRING_GENTLE = { stiffness: 380, damping: 18, mass: 1 }
export const SPRING_HEAVY = { stiffness: 1200, damping: 80, mass: 0.1 }

export const EASE = {
  swift: 'cubic-bezier(0.16, 1, 0.3, 1)',
  expand: 'cubic-bezier(0.19, 1, 0.22, 1)',
  enter: 'cubic-bezier(0.22, 1, 0.36, 1)',
  out: 'cubic-bezier(0.165, 0.84, 0.44, 1)',
  snap: 'cubic-bezier(0.32, 0.72, 0, 1)',
  overshoot: 'cubic-bezier(0.34, 1.3, 0.64, 1)',
  pop: 'cubic-bezier(0.34, 1.56, 0.64, 1)',
} as const

type ImeKeyboardEvent = {
  nativeEvent?: { isComposing?: boolean }
  keyCode?: number
  isComposing?: boolean
}

/**
 * CJK input-method guard. Enter that confirms candidate selection must never
 * submit a message: composition flag or legacy keyCode 229 both release it.
 */
export function isImeComposing(event: ImeKeyboardEvent): boolean {
  return Boolean(event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229)
}
