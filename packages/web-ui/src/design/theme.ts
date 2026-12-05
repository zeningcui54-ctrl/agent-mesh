export type ThemeChoice = 'light' | 'dark' | 'system'

const storageKey = 'agentmesh.theme'
const media = () => window.matchMedia('(prefers-color-scheme: dark)')

export function readTheme(): ThemeChoice {
  try {
    const value = localStorage.getItem(storageKey)
    if (value === 'light' || value === 'dark' || value === 'system') return value
  } catch { /* Storage can be unavailable in private mode. */ }
  return 'system'
}

export function resolvedTheme(choice: ThemeChoice) {
  return choice === 'system' ? (media().matches ? 'dark' : 'light') : choice
}

export function applyTheme(choice: ThemeChoice) {
  const mode = resolvedTheme(choice)
  const root = document.documentElement
  root.dataset.mode = mode
  root.dataset.themeChoice = choice
  root.classList.toggle('dark', mode === 'dark')
  root.style.colorScheme = mode
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', mode === 'dark' ? '#0b0b0b' : '#f9f9f7')
}

export function storeTheme(choice: ThemeChoice) {
  try { localStorage.setItem(storageKey, choice) } catch { /* Ignore. */ }
  applyTheme(choice)
}

/** Applies the persisted theme before React mounts, and tracks system changes. */
export function watchTheme(onChange: (mode: 'light' | 'dark') => void) {
  const query = media()
  const listener = () => {
    if (readTheme() !== 'system') return
    applyTheme('system')
    onChange(resolvedTheme('system'))
  }
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}
