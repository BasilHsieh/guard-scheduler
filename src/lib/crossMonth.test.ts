/**
 * 跨月銜接：排班、驗證、調班都要接著上個月的月底往下算。
 *
 * 情境（2026 年 11 → 12 月）：
 *   王大明 11/26–11/30 連上 5 天、11/30 站 A 哨、上一次假日班是 11/29（日）G 哨。
 *   12 月如果不知道這些，12/1 起又能連上 6 天（實際連 11 天）、12/1 又站 A、12/6（日）又站 G，
 *   畫面卻顯示全過。
 */
import { describe, it, expect } from 'vitest'
import { generateSchedule, buildCarryOver, prevMonthOf, type MonthContext } from './scheduler'
import { validateSchedule, calcRuleStats, type ViolationType } from './validator'
import { buildGridContext, scoreCells, postIdOf } from './swapRepair'
import { resolveSwap, findSwapConflicts, describeConflict, type SwapInput } from './swap'
import type { Guard, Post, PostId, DaySchedule, MonthSchedule } from '../types'

const GUARDS: Guard[] = ['王大明', '李小華', '張志偉', '陳美玲', '林建國', '吳雅婷'].map((name, i) => ({
  id: `G${i + 1}`,
  name,
  active: true,
}))
const IDS = GUARDS.map((g) => g.id)
const POSTS: Post[] = [
  { id: 'A', type: 'weekday', hours: 10 },
  { id: 'B', type: 'weekday', hours: 10 },
  { id: 'C', type: 'weekday', hours: 10 },
  { id: 'D', type: 'weekday', hours: 12 },
  { id: 'E', type: 'weekday', hours: 12 },
  { id: 'F', type: 'holiday', hours: 12 },
  { id: 'G', type: 'holiday', hours: 12 },
]
const HARD = new Set<ViolationType>([
  'consecutive_days',
  'consecutive_post',
  'holiday_day_alternation',
  'holiday_post_alternation',
])

function day(date: string, isHoliday: boolean, a: Partial<Record<string, PostId>>): DaySchedule {
  return {
    date,
    isHoliday,
    isTyphoon: false,
    assignments: IDS.map((id) => ({ guardId: id, postId: a[id] ?? null })),
  }
}
function month(year: number, m: number, days: DaySchedule[]): MonthSchedule {
  return { year, month: m, days, updatedAt: '' }
}
const hardOf = (s: MonthSchedule, carry?: MonthContext) =>
  validateSchedule(s, POSTS, IDS, carry).filter((v) => HARD.has(v.type))

// 11 月最後 5 天（buildCarryOver 只看月底，不需要整個月）
const NOV_TAIL = month(2026, 11, [
  day('2026-11-26', false, { G1: 'A', G2: 'B', G3: 'C', G4: 'D', G5: 'E' }),
  day('2026-11-27', false, { G1: 'B', G2: 'C', G3: 'D', G4: 'E', G6: 'A' }),
  day('2026-11-28', true, { G1: 'F', G2: 'G' }), // 六
  day('2026-11-29', true, { G1: 'G', G3: 'F' }), // 日
  day('2026-11-30', false, { G1: 'A', G2: 'B', G3: 'C', G4: 'D', G6: 'E' }),
])

// 12 月前 6 天：故意讓王大明、李小華跟 11 月底接起來違規，其他人沒問題
const DEC_HEAD = month(2026, 12, [
  day('2026-12-01', false, { G1: 'A', G2: 'C', G3: 'B', G4: 'E', G5: 'D' }), // 王大明 11/30、12/1 都站 A
  day('2026-12-02', false, { G1: 'B', G2: 'D', G3: 'C', G5: 'E', G6: 'A' }), // 王大明連上第 7 天
  day('2026-12-03', false, { G2: 'E', G3: 'D', G4: 'A', G5: 'B', G6: 'C' }),
  day('2026-12-04', false, { G1: 'C', G3: 'E', G4: 'B', G5: 'A', G6: 'D' }),
  day('2026-12-05', true, { G2: 'G', G4: 'F' }), // 六：李小華上次假日班也是六、G
  day('2026-12-06', true, { G1: 'G', G6: 'F' }), // 日：王大明上次假日班也是日、G
])

describe('buildCarryOver：從上個月月底算出每人狀態', () => {
  const c = buildCarryOver(NOV_TAIL)

  it('連上天數：從月底往前數到休假為止', () => {
    expect(c.consecutive).toEqual({ G1: 5, G2: 1, G3: 2, G4: 1, G5: 0, G6: 1 })
  })

  it('上月最後一天的哨點；最後一天休就是 null（11/26 站過 E 也不算）', () => {
    expect(c.lastPost).toEqual({ G1: 'A', G2: 'B', G3: 'C', G4: 'D', G5: null, G6: 'E' })
  })

  it('最後一次假日 F/G 班：星期、哨點、日期', () => {
    expect(c.lastHolidayDow.G1).toBe(0)
    expect(c.lastHolidayPost.G1).toBe('G')
    expect(c.lastHolidayDate?.G1).toBe('2026-11-29')
    expect(c.lastHolidayDow.G2).toBe(6)
    expect(c.lastHolidayPost.G2).toBe('G')
    expect(c.lastHolidayPost.G4).toBeNull()
  })

  it('prevMonthOf：1 月的上一個月是去年 12 月', () => {
    expect(prevMonthOf(2026, 1)).toEqual({ year: 2025, month: 12 })
    expect(prevMonthOf(2026, 12)).toEqual({ year: 2026, month: 11 })
  })
})

describe('validateSchedule：接上個月月底檢查規則 1–4', () => {
  const carry = buildCarryOver(NOV_TAIL)

  it('沒傳上月狀態：只看本月，跟以前一樣全過（這就是原本抓不到的情況）', () => {
    expect(hardOf(DEC_HEAD)).toEqual([])
  })

  it('規則 1：11/26–11/30 連上 5 天，12/2 是連上第 7 天', () => {
    const v = hardOf(DEC_HEAD, carry).filter((x) => x.type === 'consecutive_days')
    expect(v).toEqual([
      { date: '2026-12-02', guardId: 'G1', type: 'consecutive_days', message: '連續上班第 7 天（含上月底 5 天）' },
    ])
  })

  it('規則 2：11/30 站 A、12/1 又站 A', () => {
    const v = hardOf(DEC_HEAD, carry).filter((x) => x.type === 'consecutive_post')
    expect(v).toEqual([
      { date: '2026-12-01', guardId: 'G1', type: 'consecutive_post', message: '連續兩天在 A 哨點（上月最後一天也是 A）' },
    ])
  })

  it('規則 3–4：本月第一次假日班跟上月最後一次比（星期、哨點都沒交替）', () => {
    const v = hardOf(DEC_HEAD, carry).filter(
      (x) => x.type === 'holiday_day_alternation' || x.type === 'holiday_post_alternation'
    )
    expect(v.map((x) => `${x.guardId} ${x.date} ${x.type}`).sort()).toEqual([
      'G1 2026-12-06 holiday_day_alternation',
      'G1 2026-12-06 holiday_post_alternation',
      'G2 2026-12-05 holiday_day_alternation',
      'G2 2026-12-05 holiday_post_alternation',
    ])
    expect(v.find((x) => x.guardId === 'G1')!.message).toContain('接上月 11/29')
  })

  it('本月已有假日班時只跟本月比，不再看上個月', () => {
    // 王大明 12/5（六）先上 F：12/5 跟 11/29（日 G）比 → 過；12/6（日 G）跟 12/5 比 → 過
    const s = month(2026, 12, [
      day('2026-12-05', true, { G1: 'F', G4: 'G' }),
      day('2026-12-06', true, { G1: 'G', G6: 'F' }),
    ])
    const v = hardOf(s, carry).filter(
      (x) => x.guardId === 'G1' && (x.type === 'holiday_day_alternation' || x.type === 'holiday_post_alternation')
    )
    expect(v).toEqual([])
  })

  it('calcRuleStats 也接上月：最長連上 7 天、跨月同哨 1 次、假日未交替各 2 次', () => {
    const st = calcRuleStats(DEC_HEAD, POSTS, IDS, carry)
    expect(st.consecutiveDaysMax).toBe(7)
    expect(st.consecutivePostViolations).toBe(1)
    expect(st.holidayDayAlternationViolations).toBe(2)
    expect(st.holidayPostAlternationViolations).toBe(2)
    const noCarry = calcRuleStats(DEC_HEAD, POSTS, IDS)
    expect(noCarry.consecutivePostViolations).toBe(0)
    expect(noCarry.holidayDayAlternationViolations).toBe(0)
  })
})

describe('generateSchedule：有上月狀態就照著排', () => {
  it('月初避開：連上 6 天的人 12/1 休、11/30 站 A 的人 12/1 不站 A、假日接著交替', () => {
    const carry: MonthContext = {
      consecutive: { G1: 6 },
      lastPost: { G2: 'A' },
      lastHolidayDow: { G3: 6 },
      lastHolidayPost: { G3: 'F' },
    }
    for (const seed of [1, 2, 3]) {
      const s = generateSchedule(2026, 12, GUARDS, POSTS, [], { attempts: 300, seed, carryOver: carry })
      expect(s.days.length).toBe(31)
      const d1 = s.days[0].assignments
      expect(d1.find((a) => a.guardId === 'G1')!.postId).toBeNull()
      expect(d1.find((a) => a.guardId === 'G2')!.postId).not.toBe('A')
      // 張志偉上次假日班是週六 F → 本月第一次假日班必須是週日 G
      const firstHol = s.days.find((d) => d.isHoliday && d.assignments.some((a) => a.guardId === 'G3' && a.postId))!
      expect(new Date(firstHol.date).getDay()).toBe(0)
      expect(firstHol.assignments.find((a) => a.guardId === 'G3')!.postId).toBe('G')
      expect(hardOf(s, carry)).toEqual([])
    }
  })

  it('不給上月狀態時月初沒有限制（舊行為），接上月檢查就會抓到違規', () => {
    // 用 11 月月底的狀態檢查一份「沒接上月」排出來的 12 月
    const nov = generateSchedule(2026, 11, GUARDS, POSTS, [], { attempts: 300, seed: 7 })
    const carry = buildCarryOver(nov)
    let caught = 0
    for (const seed of [1, 2, 3, 4, 5]) {
      const blind = generateSchedule(2026, 12, GUARDS, POSTS, [], { attempts: 300, seed })
      caught += hardOf(blind, carry).length
      const aware = generateSchedule(2026, 12, GUARDS, POSTS, [], { attempts: 300, seed, carryOver: carry })
      expect(hardOf(aware, carry)).toEqual([])
    }
    expect(caught).toBeGreaterThan(0)
  })
})

// ─── 調班：計分必須跟驗證器一樣接上個月 ────────────────────────────────

const NOV = generateSchedule(2026, 11, GUARDS, POSTS, [], { attempts: 1000, seed: 12345 })
const CARRY = buildCarryOver(NOV)
const DEC = generateSchedule(2026, 12, GUARDS, POSTS, [], { attempts: 1000, seed: 12345, carryOver: CARRY })

const postOf = (s: MonthSchedule, date: string, gid: string) =>
  s.days.find((d) => d.date === date)!.assignments.find((a) => a.guardId === gid)?.postId ?? null

/** 借班日在 from–to 之間的所有合法調班組合（跟調班精靈同樣的候選規則） */
function combos(s: MonthSchedule, from: string, to: string, carryIn?: MonthContext): SwapInput[] {
  const hours = (p: PostId) => POSTS.find((x) => x.id === p)!.hours
  const out: SwapInput[] = []
  for (const bd of s.days) {
    if (bd.date < from || bd.date > to) continue
    for (const ba of bd.assignments) {
      if (!ba.postId) continue
      for (const sub of bd.assignments) {
        if (sub.postId || sub.guardId === ba.guardId) continue
        for (const pd of s.days) {
          if (pd.date <= bd.date) continue
          const subP = postOf(s, pd.date, sub.guardId)
          if (postOf(s, pd.date, ba.guardId) || !subP || hours(subP) !== hours(ba.postId)) continue
          out.push({
            baseline: s,
            borrowDate: bd.date,
            borrowerId: ba.guardId,
            borrowPostId: ba.postId,
            substituteId: sub.guardId,
            paybackDate: pd.date,
            paybackPostId: subP,
            carryIn,
          })
        }
      }
    }
  }
  return out
}

describe('調班計分（scoreCells）跟驗證器一致：含跨月', () => {
  it('基準：接著 11 月排出的 12 月，接上月檢查也零硬違規', () => {
    expect(DEC.days.length).toBe(31)
    expect(hardOf(DEC, CARRY)).toEqual([])
  })

  it('隨機打亂月初幾天 + 隨機的上月狀態：分數為 0 ⇔ 沒違規，且硬違規數完全相同', () => {
    let seed = 2026
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31
      return seed / 2 ** 31
    }
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]
    let zero = 0
    let crossMonthHits = 0
    for (let t = 0; t < 300; t++) {
      // 一半用真的 11 月月底狀態，一半亂造（包含連上 6 天、各種哨點、假日星期）
      const carry: MonthContext =
        t % 2 === 0
          ? CARRY
          : {
              consecutive: Object.fromEntries(IDS.map((id) => [id, Math.floor(rand() * 7)])),
              lastPost: Object.fromEntries(IDS.map((id) => [id, pick<PostId | null>([null, 'A', 'B', 'C', 'D', 'E', 'F', 'G'])])),
              lastHolidayDow: Object.fromEntries(IDS.map((id) => [id, pick<number | null>([null, 0, 6, 5])])),
              lastHolidayPost: Object.fromEntries(IDS.map((id) => [id, pick<PostId | null>([null, 'F', 'G'])])),
            }
      // lastHolidayDow 跟 lastHolidayPost 要嘛都有、要嘛都沒有（buildCarryOver 的保證）
      for (const id of IDS) {
        if (carry.lastHolidayDow[id] === null || carry.lastHolidayPost[id] === null) {
          carry.lastHolidayDow[id] = null
          carry.lastHolidayPost[id] = null
        }
      }
      const ctx = buildGridContext(DEC, POSTS, carry)
      const cells = ctx.base.slice()
      const moves = Math.floor(rand() * 3)
      for (let m = 0; m < moves; m++) {
        const i = Math.floor(rand() * 8) // 只動月初 8 天，跨月規則才會被碰到
        const a = Math.floor(rand() * ctx.G)
        const b = Math.floor(rand() * ctx.G)
        const v = cells[i * ctx.G + a]
        cells[i * ctx.G + a] = cells[i * ctx.G + b]
        cells[i * ctx.G + b] = v
      }
      const s: MonthSchedule = {
        ...DEC,
        days: DEC.days.map((d, i) => ({
          ...d,
          assignments: ctx.guardIds.map((gid, j) => ({ guardId: gid, postId: postIdOf(cells[i * ctx.G + j]) })),
        })),
      }
      const withCarry = scoreCells(ctx, cells)
      const noCarry = scoreCells(buildGridContext(DEC, POSTS), cells)
      const v = validateSchedule(s, POSTS, IDS, carry)
      const hardWith = v.filter((x) => HARD.has(x.type)).length
      const hardWithout = hardOf(s).length
      expect(withCarry === 0, `第 ${t} 次：分數 ${withCarry}、違規 ${v.length}`).toBe(v.length === 0)
      // 規則 5–6 不受上月影響，所以兩個分數的差一定是「跨月多出的硬違規數 × 1000」
      expect(withCarry - noCarry, `第 ${t} 次`).toBe((hardWith - hardWithout) * 1000)
      if (withCarry === 0) zero++
      if (hardWith > hardWithout) crossMonthHits++
    }
    expect(zero).toBeGreaterThan(0)
    expect(crossMonthHits).toBeGreaterThan(30)
  })
})

describe('調班：注定違規也看上個月', () => {
  const first = combos(DEC, '2026-12-01', '2026-12-01', CARRY)[0]

  it('代班人 11/30 站的哨跟 12/1 要代的哨一樣：直接回報', () => {
    expect(first).toBeDefined()
    const carry: MonthContext = { ...CARRY, lastPost: { ...CARRY.lastPost, [first.substituteId]: first.borrowPostId } }
    const input = { ...first, carryIn: carry }
    const conflicts = findSwapConflicts(input, POSTS)
    const c = conflicts.find((k) => k.rule === 2 && k.guardId === first.substituteId)!
    expect(c).toBeDefined()
    expect(c.date).toBe('2026-12-01')
    expect(c.prevDate).toBe('2026-11-30')
    expect(describeConflict(c, GUARDS)).toContain(`11/30、12/1 連兩天站 ${first.borrowPostId} 哨`)
    // 不給上月狀態就看不到（修之前的行為）
    expect(findSwapConflicts({ ...first, carryIn: undefined }, POSTS).some((k) => k.rule === 2 && k.guardId === first.substituteId)).toBe(false)
    const r = resolveSwap(input, GUARDS, POSTS)
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('locked_conflict')
  })

  it('代班人 11 月底已連上 6 天，12/1 再代班就是第 7 天', () => {
    const carry: MonthContext = { ...CARRY, consecutive: { ...CARRY.consecutive, [first.substituteId]: 6 } }
    const conflicts = findSwapConflicts({ ...first, carryIn: carry }, POSTS)
    const c = conflicts.find((k) => k.rule === 1 && k.guardId === first.substituteId)!
    expect(c).toBeDefined()
    expect(describeConflict(c, GUARDS)).toContain('到 12/1 會連續上班 7 天')
  })

  it('本月第一個假日代班，跟代班人上月最後一次假日班同星期、同哨', () => {
    const hol = combos(DEC, '2026-12-05', '2026-12-05', CARRY)[0]
    expect(hol).toBeDefined()
    const sub = hol.substituteId
    // 12/5 是 12 月第一個假日，代班人本月在這之前沒有假日班
    const carry: MonthContext = {
      ...CARRY,
      lastHolidayDow: { ...CARRY.lastHolidayDow, [sub]: 6 },
      lastHolidayPost: { ...CARRY.lastHolidayPost, [sub]: hol.borrowPostId },
      lastHolidayDate: { ...CARRY.lastHolidayDate, [sub]: '2026-11-28' },
    }
    const conflicts = findSwapConflicts({ ...hol, carryIn: carry }, POSTS).filter((k) => k.guardId === sub)
    expect(conflicts.map((k) => k.rule).sort()).toEqual([3, 4])
    expect(describeConflict(conflicts.find((k) => k.rule === 3)!, GUARDS)).toContain('11/28、12/5 都排在星期六')
  })
})

describe('調班：修補結果接上月也不違規', () => {
  // 借班日在月初第一週：最容易碰到跨月規則
  const all = combos(DEC, '2026-12-01', '2026-12-07', CARRY)
  const step = Math.max(1, Math.floor(all.length / 40))
  const sample = all.filter((_, k) => k % step === 0).slice(0, 40)

  it('套用成功的調班，接上月檢查零硬違規；不給上月狀態時則可能留下跨月違規', () => {
    let ok = 0
    let blindLeaks = 0
    for (const c of sample) {
      const r = resolveSwap(c, GUARDS, POSTS, [], { maxDepth: 8, beamWidth: 60 })
      if (r.ok) {
        ok++
        expect(hardOf(r.schedule!, CARRY), `${c.borrowDate} ${c.borrowerId}→${c.substituteId}`).toEqual([])
      }
      const blind = resolveSwap({ ...c, carryIn: undefined }, GUARDS, POSTS, [], { maxDepth: 8, beamWidth: 60 })
      if (blind.ok && hardOf(blind.schedule!, CARRY).length > 0) blindLeaks++
    }
    expect(ok).toBeGreaterThan(sample.length / 3)
    // 證明這組測試真的會碰到跨月：不接上月時，至少有一組調班會留下跨月違規
    expect(blindLeaks).toBeGreaterThan(0)
  }, 120_000)
})
