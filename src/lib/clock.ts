/**
 * 開發模式「模擬今天」的存取：開發頁的設定存在 localStorage，重新整理後還在。
 */

const DEV_KEYS = {
  enabled: 'dev_test_mode_enabled',
  today: 'dev_test_today',
}

// ─── 開發者設定用 API ──────────────────────────────────────────────────

export interface DevTestState {
  enabled: boolean
  today: string  // 'YYYY-MM-DD'；enabled=false 時仍保留上次選擇
}

export function getDevTestState(): DevTestState {
  if (typeof window === 'undefined') {
    return { enabled: false, today: formatDate(new Date()) }
  }
  try {
    const enabled = localStorage.getItem(DEV_KEYS.enabled) === 'true'
    const today = localStorage.getItem(DEV_KEYS.today) ?? formatDate(new Date())
    return { enabled, today }
  } catch {
    return { enabled: false, today: formatDate(new Date()) }
  }
}

export function setDevTestState(state: DevTestState): void {
  try {
    localStorage.setItem(DEV_KEYS.enabled, String(state.enabled))
    if (state.today) localStorage.setItem(DEV_KEYS.today, state.today)
  } catch {
    // ignore
  }
}

function formatDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}
