/**
 * 調班量測：產生一份零違規的月班表，列舉調班精靈會給使用者的組合，
 * 量「調班後改動格數」與「調班後違規數」。
 *
 * 跑法：SWAP_BENCH=1 npx vitest run scripts/swap-bench.test.ts
 * （沒設 SWAP_BENCH 時整組跳過，不拖慢 npm test）
 *
 * 可調環境變數：
 *   SWAP_BENCH_MONTHS  要量的月份，逗號分隔，預設 12
 *   SWAP_BENCH_MAX     每月最多量幾組（等距抽樣），預設 120
 */
import { describe, it, expect } from 'vitest'
import { generateSchedule } from '../src/lib/scheduler'
import { resolveSwap } from '../src/lib/swap'
import { validateSchedule, type ViolationType } from '../src/lib/validator'
import type { Guard, Post, MonthSchedule, PostId } from '../src/types'

const GUARDS: Guard[] = [
  { id: 'g1', name: '王大明', active: true },
  { id: 'g2', name: '李小華', active: true },
  { id: 'g3', name: '張志偉', active: true },
  { id: 'g4', name: '陳美玲', active: true },
  { id: 'g5', name: '林建國', active: true },
  { id: 'g6', name: '吳雅婷', active: true },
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
const HOLIDAYS_2026: Record<number, string[]> = {
  1: ['2026-01-01', '2026-01-02'],
  2: ['2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20'],
  4: ['2026-04-03', '2026-04-06'],
  5: ['2026-05-01'],
  6: ['2026-06-19'],
  9: ['2026-09-25'],
  10: ['2026-10-09', '2026-10-12'],
}
const hoursOf = (p: PostId) => POSTS.find((x) => x.id === p)!.hours

interface Combo {
  borrowDate: string
  borrowerId: string
  borrowPostId: PostId
  substituteId: string
  paybackDate: string
  paybackPostId: PostId
}

/** 跟調班精靈同樣的候選規則：代班人=借班日休的人；還班日=借班日之後、借班者休、代班者上同工時的班 */
function enumerateCombos(s: MonthSchedule): Combo[] {
  const out: Combo[] = []
  for (const bd of s.days) {
    for (const ba of bd.assignments) {
      if (!ba.postId) continue
      for (const sub of bd.assignments) {
        if (sub.postId || sub.guardId === ba.guardId) continue
        for (const pd of s.days) {
          if (pd.date <= bd.date) continue
          const borrowerP = pd.assignments.find((a) => a.guardId === ba.guardId)?.postId
          const subP = pd.assignments.find((a) => a.guardId === sub.guardId)?.postId
          if (borrowerP || !subP) continue
          if (hoursOf(subP) !== hoursOf(ba.postId)) continue
          out.push({
            borrowDate: bd.date, borrowerId: ba.guardId, borrowPostId: ba.postId,
            substituteId: sub.guardId, paybackDate: pd.date, paybackPostId: subP,
          })
        }
      }
    }
  }
  return out
}

function diffCells(a: MonthSchedule, b: MonthSchedule): number {
  let n = 0
  for (let i = 0; i < a.days.length; i++) {
    for (const x of a.days[i].assignments) {
      const y = b.days[i].assignments.find((z) => z.guardId === x.guardId)
      if (y?.postId !== x.postId) n++
    }
  }
  return n
}

const median = (xs: number[]) => {
  if (!xs.length) return NaN
  const s = [...xs].sort((p, q) => p - q)
  return s[Math.floor(s.length / 2)]
}

describe.skipIf(!process.env.SWAP_BENCH)('調班量測', () => {
  const months = (process.env.SWAP_BENCH_MONTHS ?? '12').split(',').map(Number)
  const maxPerMonth = Number(process.env.SWAP_BENCH_MAX ?? 120)

  for (const month of months) {
    it(`2026-${month}`, () => {
      const holidays = HOLIDAYS_2026[month] ?? []
      const baseline = generateSchedule(2026, month, GUARDS, POSTS, holidays, { attempts: 1000, seed: 12345 })
      const baseViol = validateSchedule(baseline, POSTS, GUARD_IDS)
      expect(baseViol.length, '基準班表本身要零違規').toBe(0)

      const all = enumerateCombos(baseline)
      const step = Math.max(1, all.length / maxPerMonth)
      const combos: Combo[] = []
      for (let k = 0; k < all.length && combos.length < maxPerMonth; k += step) combos.push(all[Math.floor(k)])

      const diffs: number[] = []
      let ok = 0, noSol = 0, zeroViol = 0
      const reasons: Record<string, number> = {}
      let maxMs = 0
      const typeCount: Partial<Record<ViolationType, number>> = {}
      const t0 = Date.now()
      for (const c of combos) {
        const t1 = Date.now()
        const r = resolveSwap({ baseline, ...c }, GUARDS, POSTS, holidays)
        maxMs = Math.max(maxMs, Date.now() - t1)
        if (!r.ok || !r.schedule) { noSol++; reasons[r.reason ?? '?'] = (reasons[r.reason ?? '?'] ?? 0) + 1; continue }
        ok++
        diffs.push(diffCells(baseline, r.schedule))
        const v = validateSchedule(r.schedule, POSTS, GUARD_IDS)
        if (v.length === 0) zeroViol++
        for (const t of new Set(v.map((x) => x.type))) typeCount[t] = (typeCount[t] ?? 0) + 1
      }
      const ms = Date.now() - t0
      const totalCells = baseline.days.length * GUARDS.length
      console.log(
        `\n[2026-${month}] 可列舉 ${all.length} 組，量 ${combos.length} 組（整月 ${totalCells} 格）` +
        `\n  排得出 ${ok}、無解 ${noSol}（${JSON.stringify(reasons)}）` +
        `\n  改動格數：最少 ${Math.min(...diffs)}、中位數 ${median(diffs)}、最多 ${Math.max(...diffs)}；10 格以內 ${diffs.filter((d) => d <= 10).length} 組` +
        `\n  調班後零違規：${zeroViol}/${ok}（${((zeroViol / Math.max(ok, 1)) * 100).toFixed(0)}%）` +
        `\n  違規類型（出現的組數）：${JSON.stringify(typeCount)}` +
        `\n  平均每組耗時 ${(ms / combos.length).toFixed(0)} ms，最慢 ${maxMs} ms`
      )
    }, 600_000)
  }
})
