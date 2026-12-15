import { describe, it, expect } from 'vitest'
import { generateSchedule } from './scheduler'
import { resolveSwap, findSwapConflicts, findSwapSuggestions, describeConflict, type SwapInput } from './swap'
import { buildGridContext, scoreCells, postIdOf } from './swapRepair'
import { validateSchedule } from './validator'
import type { Guard, Post, PostId, MonthSchedule } from '../types'

const GUARDS: Guard[] = ['王大明', '李小華', '張志偉', '陳美玲', '林建國', '吳雅婷'].map((name, i) => ({
  id: `g${i + 1}`,
  name,
  active: true,
}))
const POSTS: Post[] = [
  { id: 'A', type: 'weekday', hours: 10 },
  { id: 'B', type: 'weekday', hours: 10 },
  { id: 'C', type: 'weekday', hours: 10 },
  { id: 'D', type: 'weekday', hours: 12 },
  { id: 'E', type: 'weekday', hours: 12 },
  { id: 'F', type: 'holiday', hours: 12 },
  { id: 'G', type: 'holiday', hours: 12 },
]
const IDS = GUARDS.map((g) => g.id)
const hoursOf = (p: PostId) => POSTS.find((x) => x.id === p)!.hours

const baseline = generateSchedule(2026, 12, GUARDS, POSTS, [], { attempts: 1000, seed: 12345 })

const postOf = (s: MonthSchedule, date: string, gid: string) =>
  s.days.find((d) => d.date === date)!.assignments.find((a) => a.guardId === gid)?.postId ?? null

/** 跟調班精靈同樣的候選規則（還班日可在借班日前或後） */
function enumerate(s: MonthSchedule, after = true): SwapInput[] {
  const out: SwapInput[] = []
  for (const bd of s.days) {
    for (const ba of bd.assignments) {
      if (!ba.postId) continue
      for (const sub of bd.assignments) {
        if (sub.postId || sub.guardId === ba.guardId) continue
        for (const pd of s.days) {
          if (after ? pd.date <= bd.date : pd.date >= bd.date) continue
          const subP = postOf(s, pd.date, sub.guardId)
          if (postOf(s, pd.date, ba.guardId) || !subP) continue
          if (hoursOf(subP) !== hoursOf(ba.postId)) continue
          out.push({
            baseline: s,
            borrowDate: bd.date,
            borrowerId: ba.guardId,
            borrowPostId: ba.postId,
            substituteId: sub.guardId,
            paybackDate: pd.date,
            paybackPostId: subP,
          })
        }
      }
    }
  }
  return out
}

function sample<T>(xs: T[], n: number): T[] {
  const step = xs.length / n
  const out: T[] = []
  for (let k = 0; k < xs.length && out.length < n; k += step) out.push(xs[Math.floor(k)])
  return out
}

function diffCells(a: MonthSchedule, b: MonthSchedule): number {
  let n = 0
  a.days.forEach((d, i) => {
    for (const x of d.assignments) if (postOf(b, b.days[i].date, x.guardId) !== x.postId) n++
  })
  return n
}

/** 每天每個該站的哨點剛好一個人 */
function expectFullCoverage(s: MonthSchedule) {
  for (const d of s.days) {
    const required = d.isHoliday ? ['F', 'G'] : ['A', 'B', 'C', 'D', 'E']
    const worked = d.assignments.map((a) => a.postId).filter(Boolean).sort()
    expect(worked, `${d.date} 哨點覆蓋`).toEqual(required)
  }
}

describe('調班：基準班表', () => {
  it('基準班表本身零違規', () => {
    expect(validateSchedule(baseline, POSTS, IDS)).toEqual([])
  })
})

describe('scoreCells 跟 validator 一致', () => {
  it('隨機打亂後，分數為 0 ⇔ validator 沒有違規', () => {
    const ctx = buildGridContext(baseline, POSTS)
    let seed = 42
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31
      return seed / 2 ** 31
    }
    let zero = 0
    let nonZero = 0
    for (let t = 0; t < 300; t++) {
      const cells = ctx.base.slice()
      const moves = 1 + Math.floor(rand() * 3)
      for (let m = 0; m < moves; m++) {
        const i = Math.floor(rand() * ctx.D)
        const a = Math.floor(rand() * ctx.G)
        const b = Math.floor(rand() * ctx.G)
        const v = cells[i * ctx.G + a]
        cells[i * ctx.G + a] = cells[i * ctx.G + b]
        cells[i * ctx.G + b] = v
      }
      const s: MonthSchedule = {
        ...baseline,
        days: baseline.days.map((d, i) => ({
          ...d,
          assignments: ctx.guardIds.map((gid, j) => ({ guardId: gid, postId: postIdOf(cells[i * ctx.G + j]) })),
        })),
      }
      const score = scoreCells(ctx, cells)
      const v = validateSchedule(s, POSTS, IDS)
      expect(score === 0, `第 ${t} 次：分數 ${score}、違規 ${v.length}`).toBe(v.length === 0)
      if (score === 0) zero++
      else nonZero++
    }
    expect(zero).toBeGreaterThan(0)
    expect(nonZero).toBeGreaterThan(0)
  })
})

describe('resolveSwap：最小改動', () => {
  const combos = sample(enumerate(baseline), 60)
  // 每組只算一次（找不到解的組合會再加寬搜尋，較慢），各測試共用結果
  let cache: ReturnType<typeof resolveSwap>[] | null = null
  const results = () => (cache ??= combos.map((c) => resolveSwap(c, GUARDS, POSTS, [])))

  it('套用成功的調班：零違規、借還班 4 格正確、影響範圍前不動、每個哨都有人站', () => {
    let ok = 0
    combos.forEach((c, k) => {
      const r = results()[k]
      if (!r.ok) return
      ok++
      const s = r.schedule!
      expect(validateSchedule(s, POSTS, IDS)).toEqual([])
      expect(postOf(s, c.borrowDate, c.borrowerId)).toBeNull()
      expect(postOf(s, c.borrowDate, c.substituteId)).toBe(c.borrowPostId)
      expect(postOf(s, c.paybackDate, c.substituteId)).toBeNull()
      expect(postOf(s, c.paybackDate, c.borrowerId)).toBe(c.paybackPostId)
      for (const d of baseline.days) {
        if (d.date >= c.borrowDate) break
        expect(s.days.find((x) => x.date === d.date)!.assignments).toEqual(d.assignments)
      }
      expectFullCoverage(s)
      expect(r.changedCells).toBe(diffCells(baseline, s))
    })
    expect(ok).toBeGreaterThan(combos.length / 3)
  }, 60_000)

  it('改動格數中位數不超過 10 格（整月 186 格）', () => {
    const diffs = results()
      .filter((r) => r.ok)
      .map((r) => r.changedCells!)
      .sort((a, b) => a - b)
    expect(diffs[Math.floor(diffs.length / 2)]).toBeLessThanOrEqual(10)
    expect(Math.min(...diffs)).toBe(4)
  }, 60_000)

  it('失敗時一定說明原因，不會回傳有違規的班表', () => {
    for (const r of results()) {
      if (r.ok) continue
      expect(r.schedule).toBeUndefined()
      expect(['locked_conflict', 'no_solution']).toContain(r.reason)
      expect(r.message).toBeTruthy()
    }
  }, 60_000)

  it('還班日在借班日之前也能處理，還班日之前不動', () => {
    const before = sample(enumerate(baseline, false), 20)
    let ok = 0
    for (const c of before) {
      const r = resolveSwap(c, GUARDS, POSTS, [])
      if (!r.ok) continue
      ok++
      expect(validateSchedule(r.schedule!, POSTS, IDS)).toEqual([])
      for (const d of baseline.days) {
        if (d.date >= c.paybackDate) break
        expect(r.schedule!.days.find((x) => x.date === d.date)!.assignments).toEqual(d.assignments)
      }
    }
    expect(ok).toBeGreaterThan(0)
  }, 60_000)
})

describe('注定違規', () => {
  it('代班人前一天剛好站同一哨：直接回報，不嘗試修補', () => {
    const c = enumerate(baseline).find((x) => {
      const i = baseline.days.findIndex((d) => d.date === x.borrowDate)
      return i > 0 && postOf(baseline, baseline.days[i - 1].date, x.substituteId) === x.borrowPostId
    })!
    expect(c).toBeDefined()
    const conflicts = findSwapConflicts(c, POSTS)
    expect(conflicts.some((k) => k.rule === 2 && k.guardId === c.substituteId && k.date === c.borrowDate)).toBe(true)

    const r = resolveSwap(c, GUARDS, POSTS, [])
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('locked_conflict')
    expect(r.message).toContain('連兩天站')
    const name = GUARDS.find((g) => g.id === c.substituteId)!.name
    expect(describeConflict(conflicts[0], GUARDS)).toContain(name)
  })

  it('注定違規的組合：只要保留那 4 格，規則 1–4 一定違規（確認不是誤判）', () => {
    // 注定違規只牽涉不能改的格子，所以任何保留這 4 格、不動影響範圍前日子的班表都會違規
    for (const c of sample(enumerate(baseline), 80)) {
      if (findSwapConflicts(c, POSTS).length === 0) continue
      const ctx = buildGridContext(baseline, POSTS)
      const G = ctx.G
      const cells = ctx.base.slice()
      const bi = baseline.days.findIndex((d) => d.date === c.borrowDate)
      const pi = baseline.days.findIndex((d) => d.date === c.paybackDate)
      cells[bi * G + ctx.guardIds.indexOf(c.borrowerId)] = -1
      cells[bi * G + ctx.guardIds.indexOf(c.substituteId)] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].indexOf(c.borrowPostId)
      cells[pi * G + ctx.guardIds.indexOf(c.substituteId)] = -1
      cells[pi * G + ctx.guardIds.indexOf(c.borrowerId)] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].indexOf(c.paybackPostId)
      expect(scoreCells(ctx, cells)).toBeGreaterThanOrEqual(1000)
    }
  })
})

describe('輸入檢查', () => {
  const c = enumerate(baseline)[0]

  it('影響範圍內有颱風日：拒絕', () => {
    const typhoon: MonthSchedule = {
      ...baseline,
      days: baseline.days.map((d) => (d.date === '2026-12-31' ? { ...d, isTyphoon: true } : d)),
    }
    const r = resolveSwap({ ...c, baseline: typhoon }, GUARDS, POSTS, [])
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('typhoon_in_range')
  })

  it('借班者當天其實沒班：拒絕', () => {
    const r = resolveSwap({ ...c, borrowerId: c.substituteId, substituteId: c.borrowerId }, GUARDS, POSTS, [])
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('invalid_lock')
  })
})

describe('findSwapSuggestions', () => {
  it('建議依改動格數由少到多，且每一筆都能套用', () => {
    const c = sample(enumerate(baseline), 10)[3]
    const sugg = findSwapSuggestions(
      { baseline, borrowDate: c.borrowDate, borrowerId: c.borrowerId, borrowPostId: c.borrowPostId },
      GUARDS,
      POSTS,
      [],
    )
    expect(sugg.length).toBeGreaterThan(0)
    for (let i = 1; i < sugg.length; i++) expect(sugg[i].changedCells).toBeGreaterThanOrEqual(sugg[i - 1].changedCells)
    for (const s of sugg) {
      const r = resolveSwap(
        { baseline, borrowDate: c.borrowDate, borrowerId: c.borrowerId, borrowPostId: c.borrowPostId, ...s },
        GUARDS,
        POSTS,
        [],
      )
      expect(r.ok).toBe(true)
    }
  }, 60_000)
})
