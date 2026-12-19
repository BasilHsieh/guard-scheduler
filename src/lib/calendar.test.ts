import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { loadCalendar, getUsableCachedCalendar, findHolidayMismatches } from './calendar'
import { generateSchedule } from './scheduler'
import { validateSchedule } from './validator'
import { TAIWAN_CALENDAR_2026, WEEKDAY_HOLIDAYS_2026_BY_MONTH } from './__fixtures__/taiwanCalendar2026'
import type { Guard, Post } from '../types'

// ─── 測試環境：記憶體版 localStorage、假的 fetch ───────────────────────────

function memoryStorage(): Storage {
  const m = new Map<string, string>()
  return {
    get length() { return m.size },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => { m.delete(k) },
    setItem: (k, v) => { m.set(k, String(v)) },
  }
}

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// 2026 年平日放的國定假日（含補假），對照 API 真實回應整理
const WEEKDAY_HOLIDAYS_2026 = [
  '2026-01-01',
  '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-27',
  '2026-04-03', '2026-04-06',
  '2026-05-01',
  '2026-06-19',
  '2026-09-25', '2026-09-28',
  '2026-10-09', '2026-10-26',
  '2026-12-25',
]

it('量測腳本共用的假日清單（依月份分）跟 loadCalendar 解析結果一致', () => {
  expect(Object.values(WEEKDAY_HOLIDAYS_2026_BY_MONTH).flat()).toEqual(WEEKDAY_HOLIDAYS_2026)
  expect(WEEKDAY_HOLIDAYS_2026_BY_MONTH[10]).toEqual(['2026-10-09', '2026-10-26'])
})

// ─── loadCalendar ───────────────────────────────────────────────────────────

describe('loadCalendar', () => {
  it('API 成功：只留平日放的國定假日，週六的國慶日不算，並存進快取', async () => {
    fetchMock.mockResolvedValue(okResponse(TAIWAN_CALENDAR_2026))

    const cal = await loadCalendar(2026)

    expect(fetchMock).toHaveBeenCalledWith('https://api.pin-yi.me/taiwan-calendar/2026/', expect.anything())
    expect(cal.source).toBe('api')
    expect(cal.holidays).toEqual(WEEKDAY_HOLIDAYS_2026)
    expect(cal.holidays).not.toContain('2026-10-10') // 國慶日是週六，本來就是假日
    expect(cal.holidays).not.toContain('2026-10-12') // 一般週一
    expect(cal.holidayNames['2026-10-09']).toBe('補假')
    expect(cal.holidayNames['2026-12-25']).toBe('行憲紀念日')
    expect(getUsableCachedCalendar(2026)?.holidays).toEqual(WEEKDAY_HOLIDAYS_2026)
  })

  it('API 連不上但之前存過 → 用快取，source = cache', async () => {
    fetchMock.mockResolvedValueOnce(okResponse(TAIWAN_CALENDAR_2026))
    await loadCalendar(2026)

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const cal = await loadCalendar(2026)

    expect(cal.source).toBe('cache')
    expect(cal.holidays).toEqual(WEEKDAY_HOLIDAYS_2026)
  })

  it('API 連不上也沒有快取 → 假日為空，source = manual（畫面據此提醒）', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    const cal = await loadCalendar(2026)

    expect(cal.source).toBe('manual')
    expect(cal.holidays).toEqual([])
    expect(getUsableCachedCalendar(2026)).toBeNull()
  })

  it('年份還沒公布（API 回 404）→ manual', async () => {
    fetchMock.mockResolvedValue(new Response('Not Found', { status: 404 }))

    const cal = await loadCalendar(2030)

    expect(cal.source).toBe('manual')
    expect(cal.holidays).toEqual([])
  })

  it('API 回空陣列時不會把空假日寫進快取、蓋掉之前的好資料', async () => {
    fetchMock.mockResolvedValueOnce(okResponse(TAIWAN_CALENDAR_2026))
    await loadCalendar(2026)

    fetchMock.mockResolvedValueOnce(okResponse([]))
    const cal = await loadCalendar(2026)

    expect(cal.source).toBe('cache')
    expect(cal.holidays).toEqual(WEEKDAY_HOLIDAYS_2026)
    expect(getUsableCachedCalendar(2026)?.holidays).toEqual(WEEKDAY_HOLIDAYS_2026)
  })

  it('舊版存下的空假日快取不算數', async () => {
    localStorage.setItem('calendar_2026', JSON.stringify({
      year: 2026, holidays: [], holidayNames: {}, source: 'manual', lastUpdated: '2026-01-01T00:00:00Z',
    }))
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    expect(getUsableCachedCalendar(2026)).toBeNull()
    expect((await loadCalendar(2026)).source).toBe('manual')
  })

  it('API 一直沒回應 → 逾時放棄，改走退路', async () => {
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    }))

    const cal = await loadCalendar(2026, { timeoutMs: 20 })

    expect(cal.source).toBe('manual')
  })
})

// ─── 用真實假日排班 ──────────────────────────────────────────────────────────

const GUARDS: Guard[] = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6'].map((id) => ({ id, name: id, active: true }))
const POSTS: Post[] = [
  { id: 'A', type: 'weekday', hours: 10 },
  { id: 'B', type: 'weekday', hours: 10 },
  { id: 'C', type: 'weekday', hours: 10 },
  { id: 'D', type: 'weekday', hours: 12 },
  { id: 'E', type: 'weekday', hours: 12 },
  { id: 'F', type: 'holiday', hours: 12 },
  { id: 'G', type: 'holiday', hours: 12 },
]
const HARD_TYPES = new Set(['consecutive_days', 'consecutive_post', 'holiday_day_alternation', 'holiday_post_alternation'])

async function realHolidays2026(): Promise<string[]> {
  fetchMock.mockResolvedValue(okResponse(TAIWAN_CALENDAR_2026))
  return (await loadCalendar(2026)).holidays
}

function postsOn(schedule: ReturnType<typeof generateSchedule>, date: string): string {
  const day = schedule.days.find((d) => d.date === date)!
  return day.assignments.filter((a) => a.postId).map((a) => a.postId).sort().join('')
}

describe('用 API 載入的 2026 真實國定假日排班', () => {
  it('2026-10：10/9、10/26 補假只排 F/G；10/12 照平日排 A–E', async () => {
    const holidays = await realHolidays2026()
    const schedule = generateSchedule(2026, 10, GUARDS, POSTS, holidays, { attempts: 1000, seed: 12345 })

    expect(schedule.days.find((d) => d.date === '2026-10-09')?.isHoliday).toBe(true)
    expect(postsOn(schedule, '2026-10-09')).toBe('FG')
    expect(postsOn(schedule, '2026-10-26')).toBe('FG')
    expect(postsOn(schedule, '2026-10-12')).toBe('ABCDE')
  })

  it('全年 12 個月硬違規（規則 1–4）都是 0', async () => {
    const holidays = await realHolidays2026()
    for (let m = 1; m <= 12; m++) {
      const schedule = generateSchedule(2026, m, GUARDS, POSTS, holidays, { attempts: 1000, seed: 12345 })
      expect(schedule.days.length, `2026-${m} 排不出來`).toBeGreaterThan(0)
      const hard = validateSchedule(schedule, POSTS, GUARDS.map((g) => g.id)).filter((v) => HARD_TYPES.has(v.type))
      expect(hard, `2026-${m} 出現硬違規`).toEqual([])
    }
  })
})

// ─── findHolidayMismatches ──────────────────────────────────────────────────

describe('findHolidayMismatches', () => {
  it('沒載到假日時排的 10 月班表 → 抓出 10/9、10/26 被排成平日', async () => {
    const holidays = await realHolidays2026()
    const stale = generateSchedule(2026, 10, GUARDS, POSTS, [], { attempts: 50, seed: 1 })

    expect(findHolidayMismatches(stale, holidays)).toEqual([
      { date: '2026-10-09', shouldBeHoliday: true },
      { date: '2026-10-26', shouldBeHoliday: true },
    ])
  })

  it('用正確假日排的班表 → 沒有對不上的日子', async () => {
    const holidays = await realHolidays2026()
    const fresh = generateSchedule(2026, 10, GUARDS, POSTS, holidays, { attempts: 50, seed: 1 })

    expect(findHolidayMismatches(fresh, holidays)).toEqual([])
  })

  it('假日被取消（班表當假日、資料說平日）也抓得到', () => {
    const schedule = generateSchedule(2026, 10, GUARDS, POSTS, ['2026-10-12'], { attempts: 50, seed: 1 })

    expect(findHolidayMismatches(schedule, [])).toEqual([{ date: '2026-10-12', shouldBeHoliday: false }])
  })
})
