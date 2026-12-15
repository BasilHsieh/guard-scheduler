import type { CalendarData, MonthSchedule } from '../types'
import { getCalendar, saveCalendar } from '../store'

const API_URL = (year: number) => `https://api.pin-yi.me/taiwan-calendar/${year}/`

/** API 超過這個時間沒回應就放棄，改用快取或只算週末 */
export const DEFAULT_TIMEOUT_MS = 8000

interface ApiRecord {
  date: string       // 'YYYYMMDD'
  isHoliday: boolean
  caption: string
}

function parseDate(raw: string): string {
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
}

function isWeekendDate(date: string): boolean {
  const d = new Date(date).getDay()
  return d === 0 || d === 6
}

async function fetchFromApi(
  year: number,
  timeoutMs: number,
): Promise<{ holidays: string[]; holidayNames: Record<string, string> }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(API_URL(year), { signal: controller.signal })
    if (!res.ok) throw new Error(`API error: ${res.status}`)
    const records: unknown = await res.json()
    // 格式不對（空陣列、錯誤訊息物件）就當失敗，避免把空假日寫進快取蓋掉好資料
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error('API 回應格式不符')
    }

    const holidays: string[] = []
    const holidayNames: Record<string, string> = {}

    for (const r of records as ApiRecord[]) {
      const date = parseDate(r.date)
      if (r.isHoliday && !isWeekendDate(date)) {
        holidays.push(date)
      }
      if (r.caption) {
        holidayNames[date] = r.caption
      }
    }

    return { holidays, holidayNames }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 取得某年的國定假日（只含平日放假的日子，週六日本來就算假日）。
 *
 * 順序：
 * 1. 打 API 成功 → 存進快取，source = 'api'
 * 2. API 失敗但有快取 → 用快取，source = 'cache'
 * 3. 都沒有 → holidays 為空，source = 'manual'（畫面上要提醒使用者）
 */
export async function loadCalendar(
  year: number,
  options: { timeoutMs?: number } = {},
): Promise<CalendarData> {
  try {
    const { holidays, holidayNames } = await fetchFromApi(year, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const data: CalendarData = {
      year,
      holidays,
      holidayNames,
      source: 'api',
      lastUpdated: new Date().toISOString(),
    }
    saveCalendar(data)
    return data
  } catch {
    const cached = getUsableCachedCalendar(year)
    if (cached) return { ...cached, source: 'cache' }

    return {
      year,
      holidays: [],
      holidayNames: {},
      source: 'manual',
      lastUpdated: new Date().toISOString(),
    }
  }
}

/**
 * 讀快取裡可用的假日資料；沒有或是空的（舊版曾把「沒載到」的空資料存進去）就回 null。
 */
export function getUsableCachedCalendar(year: number): CalendarData | null {
  const cached = getCalendar(year)
  return cached && cached.holidays.length > 0 ? cached : null
}

export interface HolidayMismatch {
  date: string
  /** 依目前假日資料，這天應該是假日嗎 */
  shouldBeHoliday: boolean
}

/**
 * 找出班表裡「平日/假日」跟目前假日資料對不上的日子。
 * 例：10 月班表是在還沒載入國定假日時產生的，10/9（補假）在班表裡是平日，
 * 這裡就會回 { date: '2026-10-09', shouldBeHoliday: true }。
 */
export function findHolidayMismatches(schedule: MonthSchedule, holidays: string[]): HolidayMismatch[] {
  const set = new Set(holidays)
  const out: HolidayMismatch[] = []
  for (const day of schedule.days) {
    const shouldBeHoliday = set.has(day.date) || isWeekendDate(day.date)
    if (day.isHoliday !== shouldBeHoliday) out.push({ date: day.date, shouldBeHoliday })
  }
  return out
}
