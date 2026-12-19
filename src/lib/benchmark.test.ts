import { describe, it, expect } from 'vitest'
import { generateSchedule, buildCarryOver, type MonthContext } from './scheduler'
import { validateSchedule, calcMonthlyHours, calcPostCounts } from './validator'
import type { Guard, Post, PostId, MonthSchedule } from '../types'
import { TAIWAN_CALENDAR_2026 } from './__fixtures__/taiwanCalendar2026'

/**
 * 12 個月 benchmark：驗證新演算法的硬違規（規則 1-4）應為 0，
 * 並量化軟目標（規則 5-6）的達成率。
 *
 * 跑法：npm test
 * 要跳過：改成 describe.skip
 */

const GUARDS: Guard[] = [
  { id: 'G1', name: '王大明', active: true },
  { id: 'G2', name: '李小華', active: true },
  { id: 'G3', name: '張志偉', active: true },
  { id: 'G4', name: '陳美玲', active: true },
  { id: 'G5', name: '林建國', active: true },
  { id: 'G6', name: '吳雅婷', active: true },
]
const POSTS: Post[] = [
  { id: 'A', type: 'weekday', hours: 10 },
  { id: 'B', type: 'weekday', hours: 10 },
  { id: 'C', type: 'weekday', hours: 10 },
  { id: 'D', type: 'weekday', hours: 12 },
  { id: 'E', type: 'weekday', hours: 12 },
  { id: 'F', type: 'holiday', hours: 12 },
  { id: 'G', type: 'holiday', hours: 12 },
]
const GUARD_IDS = GUARDS.map((g) => g.id)

// 2026 台灣國定假日（只含平日放的，週末本來就是假日）。
// 對照 api.pin-yi.me 的真實回應（src/lib/__fixtures__/taiwanCalendar2026.ts），
// 跟 calendar.test.ts 用 loadCalendar 解析出來的結果一致。
const HOLIDAYS_2026: Record<number, string[]> = {
  1: ['2026-01-01'],                                                          // 開國紀念日
  2: ['2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-27'], // 春節＋和平紀念日補假
  3: [],
  4: ['2026-04-03', '2026-04-06'],                                            // 兒童節、清明節補假
  5: ['2026-05-01'],                                                          // 勞動節
  6: ['2026-06-19'],                                                          // 端午節
  7: [],
  8: [],
  9: ['2026-09-25', '2026-09-28'],                                            // 中秋節、教師節
  10: ['2026-10-09', '2026-10-26'],                                           // 國慶補假、光復節補假
  11: [],
  12: ['2026-12-25'],                                                         // 行憲紀念日
}

describe('基準測試用的假日清單', () => {
  it('跟 API 真實回應一致（平日放的國定假日）', () => {
    const fromApi = TAIWAN_CALENDAR_2026
      .map((r) => ({ ...r, iso: `${r.date.slice(0, 4)}-${r.date.slice(4, 6)}-${r.date.slice(6, 8)}` }))
      .filter((r) => r.isHoliday && ![0, 6].includes(new Date(r.iso).getDay()))
      .map((r) => r.iso)
    expect(Object.values(HOLIDAYS_2026).flat()).toEqual(fromApi)
  })
})

interface MonthStat {
  month: string
  hardViolations: number
  hoursMin: number
  hoursMax: number
  hoursSpread: number
  hoursMeetsThreshold: boolean
  postMaxSpread: number
  postMeetsThreshold: boolean
  perPostSpreads: Record<PostId, number>
}

const HARD_TYPES = new Set(['consecutive_days', 'consecutive_post', 'holiday_day_alternation', 'holiday_post_alternation'])

function analyzeMonth(year: number, month: number): MonthStat {
  const holidays = HOLIDAYS_2026[month] ?? []
  const schedule = generateSchedule(year, month, GUARDS, POSTS, holidays, { attempts: 1000, seed: 12345 })
  return statOf(schedule, year, month)
}

function statOf(schedule: MonthSchedule, year: number, month: number, carryIn?: MonthContext): MonthStat {
  const violations = validateSchedule(schedule, POSTS, GUARD_IDS, carryIn)

  const hardCount = violations.filter((v) => HARD_TYPES.has(v.type)).length

  const hoursArr = GUARD_IDS.map((id) => calcMonthlyHours(id, schedule, POSTS))
  const hoursMin = Math.min(...hoursArr)
  const hoursMax = Math.max(...hoursArr)
  const hoursSpread = hoursMax - hoursMin

  const postIds: PostId[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
  const perPostSpreads = {} as Record<PostId, number>
  let postMaxSpread = 0
  for (const p of postIds) {
    const counts = GUARD_IDS.map((id) => calcPostCounts(id, schedule)[p])
    const spread = Math.max(...counts) - Math.min(...counts)
    perPostSpreads[p] = spread
    postMaxSpread = Math.max(postMaxSpread, spread)
  }

  return {
    month: `${year}-${String(month).padStart(2, '0')}`,
    hardViolations: hardCount,
    hoursMin,
    hoursMax,
    hoursSpread,
    hoursMeetsThreshold: hoursSpread <= 12,
    postMaxSpread,
    postMeetsThreshold: postMaxSpread <= 1,
    perPostSpreads,
  }
}

describe('benchmark：2026 全年 12 個月', () => {
  const stats: MonthStat[] = []
  for (let m = 1; m <= 12; m++) stats.push(analyzeMonth(2026, m))

  // 印出總表
  const headers = '月份      | 硬違規 | 時數區間   | Spread | ≤12h | 哨點 max | ≤1'
  console.log('\n' + headers)
  console.log('-'.repeat(headers.length))
  for (const s of stats) {
    const row = [
      s.month,
      String(s.hardViolations).padStart(6),
      `${s.hoursMin}h-${s.hoursMax}h`.padEnd(10),
      `${s.hoursSpread}h`.padStart(6),
      (s.hoursMeetsThreshold ? '✓' : '✗').padEnd(4),
      String(s.postMaxSpread).padStart(8),
      s.postMeetsThreshold ? '✓' : '✗',
    ].join(' | ')
    console.log(row)
  }

  const hardOK = stats.every((s) => s.hardViolations === 0)
  const hoursOK = stats.filter((s) => s.hoursMeetsThreshold).length
  const postOK = stats.filter((s) => s.postMeetsThreshold).length
  console.log('-'.repeat(headers.length))
  console.log(`硬違規 0   ：${hardOK ? '全部月份 ✓' : '有月份違規 ✗'}`)
  console.log(`時數 ≤ 12h ：${hoursOK}/12 個月達標`)
  console.log(`哨點 ≤ 1   ：${postOK}/12 個月達標`)
  console.log('')

  it('硬違規（規則 1-4）：全部月份必須為 0', () => {
    for (const s of stats) {
      expect(s.hardViolations, `${s.month} 出現硬違規`).toBe(0)
    }
  })

  it('軟目標（規則 5–6）：12 個月都達標（工時差 ≤12h、每哨點差 ≤1）', () => {
    expect(stats.length).toBe(12)
    for (const s of stats) {
      expect(s.hoursMeetsThreshold, `${s.month} 工時差 ${s.hoursSpread}h`).toBe(true)
      expect(s.postMeetsThreshold, `${s.month} 哨點差 ${s.postMaxSpread}`).toBe(true)
    }
  })
})

/**
 * 連續 12 個月接續排（實際使用的方式）：每個月都接著上個月月底排，
 * 驗證也接上個月（月初的連上天數、相鄰同哨、假日交替都跟上月底連起來算）。
 * 1 月沒有上個月的班表，從零開始。
 *
 * 每個月另外用同一份上月狀態、關掉「排完後小修」再排一次，對照小修前後。
 */
describe('benchmark：2026 全年 12 個月接續排（跨月銜接）', () => {
  const chain: MonthSchedule[] = []
  const raws: MonthSchedule[] = []
  const stats: MonthStat[] = []
  const rawStats: MonthStat[] = []
  const violationPairs: { month: string; raw: number; polished: number }[] = []
  const changedCells: number[] = []
  let blindCrossMonth = 0
  for (let m = 1; m <= 12; m++) {
    const carry = m > 1 ? buildCarryOver(chain[m - 2]) : undefined
    const holidays = HOLIDAYS_2026[m] ?? []
    const opts = { attempts: 1000, seed: 12345, carryOver: carry }
    const s = generateSchedule(2026, m, GUARDS, POSTS, holidays, opts)
    const raw = generateSchedule(2026, m, GUARDS, POSTS, holidays, { ...opts, polish: false })
    chain.push(s)
    raws.push(raw)
    let changed = 0
    s.days.forEach((d, t) =>
      d.assignments.forEach((a, j) => {
        if (a.postId !== raw.days[t].assignments[j].postId) changed++
      })
    )
    changedCells.push(changed)
    stats.push(statOf(s, 2026, m, carry))
    rawStats.push(statOf(raw, 2026, m, carry))
    violationPairs.push({
      month: `2026-${String(m).padStart(2, '0')}`,
      raw: validateSchedule(raw, POSTS, GUARD_IDS, carry).length,
      polished: validateSchedule(s, POSTS, GUARD_IDS, carry).length,
    })
    // 對照：同一個月「不接上月」排出來的班表（跨月銜接之前的做法），接上月檢查會抓到幾個跨月違規
    if (carry) {
      const blind = generateSchedule(2026, m, GUARDS, POSTS, holidays, { attempts: 1000, seed: 12345 })
      blindCrossMonth += validateSchedule(blind, POSTS, GUARD_IDS, carry).filter((v) => HARD_TYPES.has(v.type)).length
    }
  }

  console.log('\n[接續排] 月份    | 硬違規 | 時數差 | ≤12h | 哨點 max（小修前 → 後） | ≤1 | 小修改了幾格')
  stats.forEach((s, i) => {
    const before = rawStats[i].postMaxSpread
    console.log(
      `[接續排] ${s.month} | ${String(s.hardViolations).padStart(6)} | ${`${s.hoursSpread}h`.padStart(6)} | ${
        s.hoursMeetsThreshold ? '✓' : '✗'
      }    | ${`${before} → ${s.postMaxSpread}`.padStart(22)} | ${s.postMeetsThreshold ? '✓' : '✗'}  | ${changedCells[i]}`
    )
  })
  const rawPostOK = rawStats.filter((s) => s.postMeetsThreshold).length
  const postOK = stats.filter((s) => s.postMeetsThreshold).length
  console.log(`[接續排] 硬違規 0：${stats.filter((s) => s.hardViolations === 0).length}/12 個月`)
  console.log(`[接續排] 時數 ≤ 12h：${stats.filter((s) => s.hoursMeetsThreshold).length}/12 個月`)
  console.log(`[接續排] 哨點 ≤ 1：${postOK}/12 個月（同樣的上月狀態、不小修：${rawPostOK}/12）`)
  console.log(`[對照] 每月各自排、不接上月：2–12 月月初共 ${blindCrossMonth} 個跨月硬違規（跨月銜接之前畫面看不到）\n`)

  it('每個月都排得出來（接上月後不會無解）', () => {
    for (const s of chain) expect(s.days.length, `${s.year}-${s.month} 無解`).toBeGreaterThan(0)
  })

  it('硬違規（規則 1-4，含跨月）：全部月份必須為 0', () => {
    for (const s of stats) expect(s.hardViolations, `${s.month} 出現硬違規`).toBe(0)
  })

  it('排完後小修：每個月的違規數都不比沒小修多，哨點達標月數不減', () => {
    for (const p of violationPairs) expect(p.polished, `${p.month}`).toBeLessThanOrEqual(p.raw)
    expect(postOK).toBeGreaterThanOrEqual(rawPostOK)
  })

  it('排完後小修只做同日對調、改得很少：每天站的哨點不變，每個月最多改 12 格（6 次對調）', () => {
    const postsOf = (d: MonthSchedule['days'][number]) => d.assignments.map((a) => a.postId ?? '-').sort().join('')
    chain.forEach((s, i) => {
      s.days.forEach((d, t) => expect(postsOf(d), d.date).toBe(postsOf(raws[i].days[t])))
      expect(changedCells[i], stats[i].month).toBeLessThanOrEqual(12)
    })
  })

  it('修正前的做法確實會留下跨月違規（確認這組基準測得到問題）', () => {
    expect(blindCrossMonth).toBeGreaterThan(0)
  })
})

/**
 * 多組種子接續排：同一套做法換 12 組隨機種子，各自接續排 2026 全年（共 144 個月）。
 * 「假日班先排」之前，排完再小修也只有 133/144 個月哨點差 ≤1：沒達標的月份全是假日 F 不平均
 * （例：某人整月 F 3 次、別人 1 次），其中種子 2 的 10 月還整個月排不出來（空班表也算進了 133）。
 */
describe('benchmark：12 組種子 × 2026 全年接續排', () => {
  const SEEDS = [12345, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
  const results: { seed: number; stat: MonthStat; empty: boolean }[] = []
  for (const seed of SEEDS) {
    let prev: MonthSchedule | undefined
    for (let m = 1; m <= 12; m++) {
      const carry = prev ? buildCarryOver(prev) : undefined
      const s = generateSchedule(2026, m, GUARDS, POSTS, HOLIDAYS_2026[m] ?? [], { attempts: 1000, seed, carryOver: carry })
      results.push({ seed, stat: statOf(s, 2026, m, carry), empty: s.days.length === 0 })
      prev = s
    }
  }
  const postOK = results.filter((r) => !r.empty && r.stat.postMeetsThreshold).length
  console.log(`[多組種子] 哨點 ≤ 1：${postOK}/${results.length} 個月（假日班先排之前 133/144）`)

  it('每個月都排得出來，硬違規 0、工時差 ≤12h', () => {
    for (const r of results) {
      const label = `種子 ${r.seed} ${r.stat.month}`
      expect(r.empty, `${label} 排不出來`).toBe(false)
      expect(r.stat.hardViolations, label).toBe(0)
      expect(r.stat.hoursMeetsThreshold, `${label} 工時差 ${r.stat.hoursSpread}h`).toBe(true)
    }
  })

  it('哨點差 ≤1：144 個月至少 142 個月達標', () => {
    expect(postOK).toBeGreaterThanOrEqual(142)
  })
})
