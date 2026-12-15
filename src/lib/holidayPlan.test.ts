/**
 * 假日班先排（holidayPlan.ts）。
 *
 * 情境：6 個人接著 5 月排 6 月。5 月最後一次假日班，4 個人是「週日 G」（甲：週六 F、週日 G 輪流），
 * 2 個人是「週日 F」（乙：週六 G、週日 F 輪流）。6 月只有 6/19（週五）是平日的國定假日，
 * 這天站班的人下一次假日班可以換節奏。
 * 如果 6 月底還是甲 4、乙 2，7 月沒有國定假日、節奏不會變，8 月（5 個週六、5 個週日）
 * 乙那 2 人就得分掉 5 個週日 F，一定有人 F 3 次、有人 1 次。
 */
import { describe, it, expect } from 'vitest'
import { planHolidayShifts, newPlanCache, type HolidayPlan } from './holidayPlan'
import type { MonthContext } from './scheduler'
import type { PostId } from '../types'

const IDS = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6']
const HOLIDAY_POSTS: PostId[] = ['F', 'G']

function monthDates(year: number, month: number): string[] {
  const n = new Date(year, month, 0).getDate()
  return Array.from({ length: n }, (_, i) => `${year}-${String(month).padStart(2, '0')}-${String(i + 1).padStart(2, '0')}`)
}
const dow = (d: string) => new Date(d).getDay()
const isWeekend = (d: string) => dow(d) === 0 || dow(d) === 6

function seededRng(seed: number): () => number {
  let t = seed >>> 0
  return () => {
    t = (t + 0x6d2b79f5) >>> 0
    let r = Math.imul(t ^ (t >>> 15), 1 | t)
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296
  }
}

// 5 月底：G1–G4 最後一次假日班 5/31（日）G，G5、G6 是 5/31（日）F（假資料，只用來給節奏）
const CARRY_MAY: MonthContext = {
  consecutive: Object.fromEntries(IDS.map((id) => [id, 0])),
  lastPost: Object.fromEntries(IDS.map((id) => [id, null])),
  lastHolidayDow: Object.fromEntries(IDS.map((id) => [id, 0])),
  lastHolidayPost: { G1: 'G', G2: 'G', G3: 'G', G4: 'G', G5: 'F', G6: 'F' },
}

/** 照計畫逐日走一遍：檢查規則 3、4（接上月），並回傳每人最後一次假日班 */
function walk(plan: HolidayPlan, dates: string[], carry: MonthContext) {
  const last = Object.fromEntries(
    IDS.map((id) => [id, { dow: carry.lastHolidayDow[id], post: carry.lastHolidayPost[id] }])
  )
  const problems: string[] = []
  for (const date of dates) {
    const slot = plan.assign[date] ?? plan.lookahead[date]
    if (!slot) continue
    for (const post of HOLIDAY_POSTS) {
      const gid = slot[post]!
      if (last[gid].dow === dow(date)) problems.push(`${date} ${gid} 星期沒交替`)
      if (last[gid].post === post) problems.push(`${date} ${gid} 哨點沒交替`)
      last[gid] = { dow: dow(date), post }
    }
  }
  return { last, problems }
}

/** 甲（週六 F／週日 G）、乙（週六 G／週日 F）各幾人 */
function rhythmCounts(last: Record<string, { dow: number | null; post: PostId | null }>) {
  let x = 0
  let y = 0
  for (const { dow: d, post } of Object.values(last)) {
    if ((d === 6 && post === 'F') || (d === 0 && post === 'G')) x++
    if ((d === 6 && post === 'G') || (d === 0 && post === 'F')) y++
  }
  return { x, y }
}

describe('planHolidayShifts：整個月的假日班先排好', () => {
  const june = monthDates(2026, 6)
  const julyFirstWeekend = ['2026-07-01', '2026-07-02', '2026-07-03', '2026-07-04', '2026-07-05']
  const isHoliday = (d: string) => isWeekend(d) || d === '2026-06-19'
  const plan = planHolidayShifts(
    june, julyFirstWeekend, isHoliday, HOLIDAY_POSTS, IDS, CARRY_MAY, undefined, seededRng(7), newPlanCache()
  )!

  it('每個假日的 F、G 都排了人，兩哨不同人', () => {
    expect(plan).not.toBeNull()
    for (const d of june.filter(isHoliday)) {
      const slot = plan.assign[d]
      expect(slot.F, d).toBeDefined()
      expect(slot.G, d).toBeDefined()
      expect(slot.F, d).not.toBe(slot.G)
    }
  })

  it('照計畫走，規則 3、4 接著 5 月底都沒違反（下個月第一個週末也是）', () => {
    expect(walk(plan, [...june, ...julyFirstWeekend], CARRY_MAY).problems).toEqual([])
  })

  it('每人 F 次數差 ≤1、G 次數差 ≤1', () => {
    for (const post of HOLIDAY_POSTS) {
      const cs = IDS.map((id) => plan.counts[id][post]!)
      expect(Math.max(...cs) - Math.min(...cs), post).toBeLessThanOrEqual(1)
      expect(cs.reduce((a, b) => a + b, 0)).toBe(june.filter(isHoliday).length)
    }
  })

  it('月初甲 4 人、乙 2 人，靠 6/19 換節奏，月底變成各 3 人', () => {
    expect(rhythmCounts(walk(plan, [], CARRY_MAY).last)).toEqual({ x: 4, y: 2 })
    expect(rhythmCounts(walk(plan, june, CARRY_MAY).last)).toEqual({ x: 3, y: 3 })
  })

  it('下個月第一個週末（7/4 六、7/5 日）也先排了人，但不算進 6 月的次數', () => {
    expect(Object.keys(plan.lookahead).sort()).toEqual(['2026-07-04', '2026-07-05'])
    expect(plan.assign['2026-07-04']).toBeUndefined()
  })

  it('沒有平日國定假日的月份換不了節奏：7 月接著甲 4、乙 2 排，月底還是甲 4、乙 2', () => {
    const july = monthDates(2026, 7)
    const p = planHolidayShifts(july, [], isWeekend, HOLIDAY_POSTS, IDS, CARRY_MAY, undefined, seededRng(1), newPlanCache())!
    expect(walk(p, july, CARRY_MAY).problems).toEqual([])
    expect(rhythmCounts(walk(p, july, CARRY_MAY).last)).toEqual({ x: 4, y: 2 })
  })

  it('鎖定的格子照鎖的排：鎖成假日哨的直接排定，鎖成休的那天不排他', () => {
    const locks = { '2026-06-06': { G5: 'G' as PostId, G1: null } }
    const p = planHolidayShifts(june, [], isHoliday, HOLIDAY_POSTS, IDS, CARRY_MAY, locks, seededRng(3), newPlanCache())!
    expect(p.assign['2026-06-06'].G).toBe('G5')
    expect(p.assign['2026-06-06'].F).not.toBe('G1')
  })

  it('假日哨不是 F/G（自訂哨點）時不先排，照舊逐日排', () => {
    expect(
      planHolidayShifts(june, [], isHoliday, ['E'], IDS, undefined, undefined, seededRng(1), newPlanCache())
    ).toBeNull()
  })
})
