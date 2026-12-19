/**
 * 回頭改上個月時，下個月月初會不會因此違規。
 *
 * 情境（2026 年 12 月 → 2027 年 1 月）：1 月班表已經排好存著，主管回頭改 12 月。
 *   12/31 王大明本來休；改成讓他代吳雅婷上 12/31 的 D 哨之後，他 12/26–12/31 連上 6 天，
 *   1 月班表 1/1（元旦）他本來就排 F → 1/1 變成連上第 7 天。
 *   以前要切到 1 月才看得到，改 12 月的時候完全沒有預警。
 */
import { describe, it, expect } from 'vitest'
import { generateSchedule, buildCarryOver } from './scheduler'
import { validateSchedule, type ViolationType } from './validator'
import { buildGridContext, scoreCells, nextHeadHard, postIdOf } from './swapRepair'
import { resolveSwap, findSwapSuggestions, type SwapInput } from './swap'
import {
  nextMonthOf,
  carryViolations,
  addedNextMonthViolations,
  describeNextMonthViolation,
  summarizeNextMonth,
} from './nextMonth'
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

// 12 月最後 6 天（buildCarryOver 只看月底，不需要整個月）
const DEC_TAIL: DaySchedule[] = [
  day('2026-12-26', true, { G1: 'F', G2: 'G' }), // 六
  day('2026-12-27', true, { G1: 'G', G3: 'F' }), // 日
  day('2026-12-28', false, { G1: 'A', G2: 'B', G3: 'C', G4: 'D', G5: 'E' }),
  day('2026-12-29', false, { G1: 'B', G2: 'C', G4: 'E', G5: 'A', G6: 'D' }),
  day('2026-12-30', false, { G1: 'C', G3: 'A', G4: 'B', G5: 'D', G6: 'E' }),
]
// 改之前：12/31 王大明休、吳雅婷站 D
const DEC_BEFORE = month(2026, 12, [
  ...DEC_TAIL,
  day('2026-12-31', false, { G2: 'A', G3: 'B', G4: 'C', G5: 'E', G6: 'D' }),
])
// 改之後：12/31 王大明代吳雅婷站 D → 12/26–12/31 連上 6 天
const DEC_AFTER = month(2026, 12, [
  ...DEC_TAIL,
  day('2026-12-31', false, { G1: 'D', G2: 'A', G3: 'B', G4: 'C', G5: 'E' }),
])
// 1 月已存的班表（前 4 天）
const JAN = month(2027, 1, [
  day('2027-01-01', true, { G1: 'F', G2: 'G' }), // 五（元旦）：李小華 12/26 也站 G → 本來就違規
  day('2027-01-02', true, { G3: 'G', G4: 'F' }), // 六
  day('2027-01-03', true, { G5: 'F', G6: 'G' }), // 日
  day('2027-01-04', false, { G1: 'A', G2: 'B', G3: 'C', G4: 'D', G5: 'E' }),
])

describe('下個月月初因為這個月而違規', () => {
  it('nextMonthOf：12 月的下一個月是明年 1 月', () => {
    expect(nextMonthOf(2026, 12)).toEqual({ year: 2027, month: 1 })
    expect(nextMonthOf(2026, 11)).toEqual({ year: 2026, month: 12 })
  })

  it('改之前：1 月只有李小華 1/1 一筆是接 12 月才違規的（12/26、1/1 都站 G）', () => {
    const v = carryViolations(DEC_BEFORE, JAN, POSTS, IDS)
    expect(v.map((x) => [x.guardId, x.date, x.type])).toEqual([['G2', '2027-01-01', 'holiday_post_alternation']])
    expect(describeNextMonthViolation(v[0], GUARDS)).toBe('李小華 假日班 12/26、1/1 都站 G 哨（F/G 沒交替）')
  })

  it('真實情境：12/31 讓王大明代班 → 1 月多 1 個違規：王大明 1/1 連上第 7 天', () => {
    const added = addedNextMonthViolations(DEC_BEFORE, DEC_AFTER, JAN, POSTS, IDS)
    expect(added.map((x) => [x.guardId, x.date, x.type])).toEqual([['G1', '2027-01-01', 'consecutive_days']])
    expect(summarizeNextMonth(added, 1, GUARDS)).toBe('1 月班表會多 1 個違規：王大明 1/1 連上第 7 天')
    // 李小華那筆改之前就有，不算這次改出來的
    expect(carryViolations(DEC_AFTER, JAN, POSTS, IDS)).toHaveLength(2)
  })

  it('下個月沒有班表、或 1 月自己就有的違規（不接 12 月也違規），都不算', () => {
    expect(addedNextMonthViolations(DEC_BEFORE, DEC_AFTER, null, POSTS, IDS)).toEqual([])
    // 1 月 1/4 林建國、張志偉…都正常；把 1/2 改成王大明連兩天 F → 1 月自己的違規
    const janOwn = month(2027, 1, [
      ...JAN.days.slice(0, 1),
      day('2027-01-02', true, { G1: 'F', G4: 'G' }), // 王大明 1/1、1/2 都 F：1 月自己的事
      ...JAN.days.slice(2),
    ])
    const v = carryViolations(DEC_BEFORE, janOwn, POSTS, IDS)
    expect(v.some((x) => x.guardId === 'G1')).toBe(false)
  })
})

// ─── 用完整的月份：產生 11 → 12 → 1 月 ─────────────────────────────────────

const NOV = generateSchedule(2026, 11, GUARDS, POSTS, [], { seed: 1, attempts: 500 })
const NOV_CARRY = buildCarryOver(NOV)
const DEC = generateSchedule(2026, 12, GUARDS, POSTS, [], { seed: 1, attempts: 500, carryOver: NOV_CARRY })
const JAN_FULL = generateSchedule(2027, 1, GUARDS, POSTS, ['2027-01-01'], {
  seed: 2,
  attempts: 500,
  carryOver: buildCarryOver(DEC),
})
// 對照用：假設 1/1 不放假（平日班），12/31 → 1/1 才會碰到「連兩天同哨」
const JAN_NO_HOLIDAY = generateSchedule(2027, 1, GUARDS, POSTS, [], {
  seed: 3,
  attempts: 500,
  carryOver: buildCarryOver(DEC),
})
const hardOf = (s: MonthSchedule) =>
  validateSchedule(s, POSTS, IDS, NOV_CARRY).filter((v) => HARD.has(v.type))

describe('調班計分（scoreCells）連下個月月初一起算，跟驗證器一致', () => {
  it('基準：三個月都零違規，12 → 1 月接得起來', () => {
    expect(hardOf(DEC)).toEqual([])
    expect(carryViolations(DEC, JAN_FULL, POSTS, IDS)).toEqual([])
  })

  it('隨機打亂 12 月月底、1 月月初：下個月那幾筆 = 驗證器接 12 月才多出來的筆數', () => {
    let seed = 2027
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31
      return seed / 2 ** 31
    }
    const shuffleDays = (s: MonthSchedule, from: number, to: number, moves: number): MonthSchedule => {
      const days = s.days.map((d) => ({ ...d, assignments: d.assignments.map((a) => ({ ...a })) }))
      for (let m = 0; m < moves; m++) {
        const i = from + Math.floor(rand() * (to - from))
        const a = Math.floor(rand() * IDS.length)
        const b = Math.floor(rand() * IDS.length)
        const x = days[i].assignments[a].postId
        days[i].assignments[a].postId = days[i].assignments[b].postId
        days[i].assignments[b].postId = x
      }
      return { ...s, days }
    }
    let hits = 0
    const types = new Set<string>()
    for (let t = 0; t < 300; t++) {
      const jan = shuffleDays(t % 2 ? JAN_FULL : JAN_NO_HOLIDAY, 0, 10, Math.floor(rand() * 4))
      const ctx = buildGridContext(DEC, POSTS, NOV_CARRY, jan)
      const plain = buildGridContext(DEC, POSTS, NOV_CARRY)
      const cells = ctx.base.slice()
      for (let m = Math.floor(rand() * 4); m > 0; m--) {
        const i = ctx.D - 1 - Math.floor(rand() * 8) // 只動月底 8 天
        const a = Math.floor(rand() * ctx.G)
        const b = Math.floor(rand() * ctx.G)
        const v = cells[i * ctx.G + a]
        cells[i * ctx.G + a] = cells[i * ctx.G + b]
        cells[i * ctx.G + b] = v
      }
      const dec: MonthSchedule = {
        ...DEC,
        days: DEC.days.map((d, i) => ({
          ...d,
          assignments: ctx.guardIds.map((gid, j) => ({ guardId: gid, postId: postIdOf(cells[i * ctx.G + j]) })),
        })),
      }
      const expected = carryViolations(dec, jan, POSTS, IDS)
      expect(nextHeadHard(ctx, cells), `第 ${t} 次`).toBe(expected.length)
      expect(scoreCells(ctx, cells) - scoreCells(plain, cells), `第 ${t} 次`).toBe(expected.length * 1000)
      if (expected.length > 0) hits++
      for (const v of expected) types.add(v.type)
    }
    expect(hits).toBeGreaterThan(50)
    expect(types.size).toBe(4) // 四條規則都有碰到
  })
})

describe('重新產生 12 月：1 月已存時，盡量不讓 1 月月初違規', () => {
  it('換 8 個亂數種子重排 12 月：1 月都沒多出違規，12 月本身也零違規', () => {
    let brokeWithout = 0
    for (let s = 10; s < 18; s++) {
      const regen = generateSchedule(2026, 12, GUARDS, POSTS, [], {
        seed: s,
        attempts: 500,
        carryOver: NOV_CARRY,
        nextMonth: JAN_FULL,
      })
      expect(validateSchedule(regen, POSTS, IDS, NOV_CARRY), `種子 ${s}`).toEqual([])
      expect(addedNextMonthViolations(DEC, regen, JAN_FULL, POSTS, IDS), `種子 ${s}`).toEqual([])

      const old = generateSchedule(2026, 12, GUARDS, POSTS, [], { seed: s, attempts: 500, carryOver: NOV_CARRY })
      if (addedNextMonthViolations(DEC, old, JAN_FULL, POSTS, IDS).length > 0) brokeWithout++
    }
    // 對照：不傳 1 月時，多數種子都會讓 1 月月初違規（這就是要修的問題）
    expect(brokeWithout).toBeGreaterThan(4)
  })

  it('沒有 11 月班表、12/25 行憲紀念日放假（畫面上實際遇到的情況）：也不讓 1 月月初違規', () => {
    const hol = ['2026-12-25']
    const dec = generateSchedule(2026, 12, GUARDS, POSTS, hol, { seed: 3, attempts: 500 })
    const jan = generateSchedule(2027, 1, GUARDS, POSTS, ['2027-01-01'], {
      seed: 13,
      attempts: 500,
      carryOver: buildCarryOver(dec),
    })
    for (let s = 100; s < 106; s++) {
      const regen = generateSchedule(2026, 12, GUARDS, POSTS, hol, { seed: s, attempts: 500, nextMonth: jan })
      expect(validateSchedule(regen, POSTS, IDS), `種子 ${s}`).toEqual([])
      expect(addedNextMonthViolations(dec, regen, jan, POSTS, IDS), `種子 ${s}`).toEqual([])
    }
  })
})

describe('調班 12 月月底：1 月已存時，優先找不讓 1 月月初違規的調法', () => {
  const QUICK = { maxDepth: 8, beamWidth: 60 }
  // 12/24 以後所有「借班者有班、代班者休；還班日相反、同工時」的組合
  function combos(): SwapInput[] {
    const out: SwapInput[] = []
    const days = DEC.days.filter((d) => d.date >= '2026-12-24')
    for (const b of days) {
      for (const p of days) {
        if (b.date === p.date) continue
        for (const ra of b.assignments) {
          if (!ra.postId) continue
          for (const sa of b.assignments) {
            if (sa.postId) continue
            const subOnP = p.assignments.find((x) => x.guardId === sa.guardId)!.postId
            const reqOnP = p.assignments.find((x) => x.guardId === ra.guardId)!.postId
            if (!subOnP || reqOnP) continue
            const h = (id: PostId) => POSTS.find((x) => x.id === id)!.hours
            if (h(subOnP) !== h(ra.postId)) continue
            out.push({
              baseline: DEC,
              borrowDate: b.date,
              borrowerId: ra.guardId,
              borrowPostId: ra.postId,
              substituteId: sa.guardId,
              paybackDate: p.date,
              paybackPostId: subOnP,
              carryIn: NOV_CARRY,
            })
          }
        }
      }
    }
    return out
  }

  it('假日班互換會改到兩人的六日節奏，1 月避不開：照舊可以套用，並正確回報 1 月多幾筆', () => {
    let broke = 0
    for (const input of combos()) {
      const plain = resolveSwap(input, GUARDS, POSTS, [], QUICK)
      const aware = resolveSwap({ ...input, nextMonth: JAN_FULL }, GUARDS, POSTS, [], QUICK)
      // 顧到 1 月不會讓原本調得出來的變成調不出來（找不到就退回原本的找法）
      expect(aware.ok).toBe(plain.ok)
      if (!plain.ok || !aware.ok) continue
      const label = `${input.borrowerId} ${input.borrowDate} ↔ ${input.substituteId} ${input.paybackDate}`
      expect(hardOf(aware.schedule!), label).toEqual([]) // 12 月本身還是零違規
      const plainAdded = addedNextMonthViolations(DEC, plain.schedule!, JAN_FULL, POSTS, IDS).length
      const awareAdded = addedNextMonthViolations(DEC, aware.schedule!, JAN_FULL, POSTS, IDS).length
      expect(aware.nextMonthAdded, label).toBe(awareAdded)
      expect(awareAdded, label).toBeLessThanOrEqual(plainAdded)
      if (awareAdded > 0) broke++
    }
    expect(broke).toBeGreaterThan(0)
  })

  it('月底連上天數：調法會讓代班人 1 月初連上第 7 天時，改找讓他月底休一天的調法', () => {
    // 對每組調班，造一份「1 月只排代班人、從 1/1 起剛好讓原本那種調法變成第 7 天」的 1 月月初
    let tried = 0
    let avoided = 0
    for (const input of combos()) {
      const plain = resolveSwap(input, GUARDS, POSTS, [], QUICK)
      if (!plain.ok) continue
      const j = IDS.indexOf(input.substituteId)
      const endStreak = (m: MonthSchedule) => {
        let n = 0
        for (let i = m.days.length - 1; i >= 0 && m.days[i].assignments[j].postId; i--) n++
        return n
      }
      const after = endStreak(plain.schedule!)
      if (after === 0 || endStreak(DEC) >= after) continue
      const lastPost = plain.schedule!.days.at(-1)!.assignments[j].postId
      const run = 7 - after // 1 月從 1/1 起連上幾天，加上 12 月底剛好第 7 天
      const posts: PostId[] = lastPost === 'A' ? ['B', 'A'] : ['A', 'B']
      const jan = month(2027, 1, Array.from({ length: 7 }, (_, i) => day(
        `2027-01-0${i + 1}`, false, i < run ? { [input.substituteId]: posts[i % 2] } : {},
      )))
      expect(addedNextMonthViolations(DEC, plain.schedule!, jan, POSTS, IDS).length).toBeGreaterThan(0)
      tried++
      const aware = resolveSwap({ ...input, nextMonth: jan }, GUARDS, POSTS, [], QUICK)
      expect(aware.ok).toBe(true)
      expect(hardOf(aware.schedule!)).toEqual([])
      const added = addedNextMonthViolations(DEC, aware.schedule!, jan, POSTS, IDS).length
      expect(aware.nextMonthAdded).toBe(added)
      if (added === 0) avoided++
    }
    expect(tried).toBeGreaterThan(3)
    expect(avoided).toBeGreaterThan(0)
  })

  it('替代組合：不會害 1 月的排在前面', () => {
    const input = combos()[0]
    const s = findSwapSuggestions(
      { baseline: DEC, borrowDate: input.borrowDate, borrowerId: input.borrowerId, borrowPostId: input.borrowPostId, carryIn: NOV_CARRY, nextMonth: JAN_FULL },
      GUARDS, POSTS, [], 10
    )
    for (let i = 1; i < s.length; i++) expect(s[i].nextMonthAdded).toBeGreaterThanOrEqual(s[i - 1].nextMonthAdded)
  })
})
