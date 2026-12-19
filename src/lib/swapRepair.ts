/**
 * 調班的「最小改動修補」核心。
 *
 * 想法：調班不是重排，而是在已公布的班表上改最少的格子。
 *   1. 先把借班、還班那 4 格換好。
 *   2. 若因此違規，每一步只做「同一天兩個人對調」（互換哨點，或一人上班一人休互換），
 *      這樣每天每個哨永遠有人站。
 *   3. 用 beam search（每一層只保留最有希望的幾十個版本往下試）找出
 *      「違規不比原表多」且「跟原表差最少格」的版本。
 *
 * 這裡的規則計算必須跟 validator.ts 一致：分數為 0 ⇔ validateSchedule 回傳空陣列。
 * 跨月也一樣：buildGridContext 收到的 carryIn 要跟傳給 validateSchedule 的是同一份。
 *
 * 下個月：buildGridContext 另外傳了下個月已存的班表時，分數還會加上
 * 「下個月月初因為接這個月月底而違規」的筆數（規則 1–4，每筆 × 1000，見 nextHeadHard）。
 * 這樣改這個月時，搜尋會把「害下個月月初違規」當成跟本月違規一樣的事避開。
 */

import type { MonthSchedule, Post, PostId } from '../types'
import type { MonthContext } from './scheduler'

export const POST_IDS: PostId[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
const POST_INDEX: Record<PostId, number> = { A: 0, B: 1, C: 2, D: 3, E: 4, F: 5, G: 6 }
const F_IDX = 5
const G_IDX = 6
export const OFF = -1

/** 班表的格子版本：cells[day * G + guard] = 哨點編號（0–6）或 OFF */
export interface GridContext {
  D: number
  G: number
  guardIds: string[]
  dates: string[]
  isHoliday: boolean[]
  dow: number[]
  hoursByPost: number[]
  base: Int8Array
  /**
   * 跨月銜接（上月底的狀態），每人一格，順序同 guardIds。沒有上月班表時全是「無限制」：
   *   carryStreak  上月底連上幾天（0）
   *   carryPrev    上月最後一天的哨點（OFF）
   *   carryHolDow  上月最後一次假日 F/G 班的星期（-1）
   *   carryHolPost 上月最後一次假日 F/G 班的哨點（OFF）
   *   carryHolDate 上月最後一次假日 F/G 班的日期（null；只用來寫說明）
   */
  carryStreak: number[]
  carryPrev: number[]
  carryHolDow: number[]
  carryHolPost: number[]
  carryHolDate: (string | null)[]
  /** 上月最後一天的日期（只用來寫說明） */
  prevMonthLastDate: string
  /**
   * 下個月已存的班表（只取月初會接到本月的部分，順序同 guardIds；沒傳就是 null）。
   * nextCells[day * G + guard]，下個月沒有的人整排都是 OFF。
   */
  next: { D: number; cells: Int8Array; isHoliday: boolean[]; dow: number[] } | null
}

export function postIndex(p: PostId | null | undefined): number {
  return p ? POST_INDEX[p] : OFF
}

export function postIdOf(idx: number): PostId | null {
  return idx === OFF ? null : POST_IDS[idx]
}

function dayBefore(date: string): string {
  const d = new Date(date + 'T00:00:00')
  d.setDate(d.getDate() - 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function buildGridContext(
  schedule: MonthSchedule,
  posts: Post[],
  carryIn?: MonthContext,
  nextMonth?: MonthSchedule | null
): GridContext {
  const guardIds: string[] = []
  const seen = new Set<string>()
  for (const d of schedule.days) {
    for (const a of d.assignments) {
      if (!seen.has(a.guardId)) {
        seen.add(a.guardId)
        guardIds.push(a.guardId)
      }
    }
  }
  const D = schedule.days.length
  const G = guardIds.length
  const base = new Int8Array(D * G).fill(OFF)
  schedule.days.forEach((d, i) => {
    for (const a of d.assignments) {
      base[i * G + guardIds.indexOf(a.guardId)] = postIndex(a.postId)
    }
  })
  const hoursByPost = POST_IDS.map((id) => posts.find((p) => p.id === id)?.hours ?? 0)
  const dates = schedule.days.map((d) => d.date)
  return {
    D,
    G,
    guardIds,
    dates,
    isHoliday: schedule.days.map((d) => d.isHoliday),
    dow: schedule.days.map((d) => new Date(d.date).getDay()),
    hoursByPost,
    base,
    carryStreak: guardIds.map((id) => carryIn?.consecutive[id] ?? 0),
    carryPrev: guardIds.map((id) => postIndex(carryIn?.lastPost[id])),
    carryHolDow: guardIds.map((id) => carryIn?.lastHolidayDow[id] ?? -1),
    carryHolPost: guardIds.map((id) => postIndex(carryIn?.lastHolidayPost[id])),
    carryHolDate: guardIds.map((id) => carryIn?.lastHolidayDate?.[id] ?? null),
    prevMonthLastDate: dates.length ? dayBefore(dates[0]) : '',
    next: nextMonth && nextMonth.days.length > 0 ? buildNextHead(nextMonth, guardIds) : null,
  }
}

function buildNextHead(next: MonthSchedule, guardIds: string[]): NonNullable<GridContext['next']> {
  const G = guardIds.length
  const col = new Map(guardIds.map((id, j) => [id, j]))
  const cells = new Int8Array(next.days.length * G).fill(OFF)
  next.days.forEach((d, i) => {
    for (const a of d.assignments) {
      const j = col.get(a.guardId)
      if (j !== undefined) cells[i * G + j] = postIndex(a.postId)
    }
  })
  return {
    D: next.days.length,
    cells,
    isHoliday: next.days.map((d) => d.isHoliday),
    dow: next.days.map((d) => new Date(d.date).getDay()),
  }
}

/**
 * 下個月月初「因為接本月月底才違規」的筆數（跟 validator 接上 carryIn 才多出來的那幾筆一致）：
 *   規則 1  下個月從 1 日起沒休的那一段，加上本月底連上天數超過 6 天的日子
 *           （只算前 6 天；第 7 天起就算本月底休息也違規，那是下個月自己的事）
 *   規則 2  下個月 1 日跟本月最後一天同哨
 *   規則 3–4 下個月第一次假日 F/G 班跟本月最後一次假日 F/G 班同星期／同哨
 * 算的是本月第 j 人。
 */
function nextHeadOf(ctx: GridContext, j: number, cells: Int8Array): number {
  const next = ctx.next!
  const { D, G, isHoliday, dow } = ctx
  // 本月月底的狀態（跟 buildCarryOver 一樣只看本月）
  let streak = 0
  for (let i = D - 1; i >= 0 && cells[i * G + j] !== OFF; i--) streak++
  const prev = D > 0 ? cells[(D - 1) * G + j] : OFF
  let lastHolDow = -1
  let lastHolPost = OFF
  for (let i = D - 1; i >= 0; i--) {
    const p = cells[i * G + j]
    if (isHoliday[i] && (p === F_IDX || p === G_IDX)) {
      lastHolDow = dow[i]
      lastHolPost = p
      break
    }
  }

  let hard = 0
  for (let i = 0; i < next.D && i < 6; i++) {
    const p = next.cells[i * G + j]
    if (p === OFF) break
    if (streak + i + 1 > 6) hard++ // 規則 1
  }
  const first = next.cells[j]
  if (first !== OFF && first === prev) hard++ // 規則 2
  if (lastHolPost !== OFF) {
    for (let i = 0; i < next.D; i++) {
      const p = next.cells[i * G + j]
      if (!next.isHoliday[i] || (p !== F_IDX && p !== G_IDX)) continue
      if (lastHolDow === next.dow[i]) hard++ // 規則 3
      if (lastHolPost === p) hard++ // 規則 4
      break
    }
  }
  return hard
}

/** 只算下個月月初因本月而違規的筆數（沒傳下個月就是 0） */
export function nextHeadHard(ctx: GridContext, cells: Int8Array): number {
  return scoreParts(ctx, cells).nextHard
}

/**
 * 規則分數：0 代表六條規則全過。
 *   規則 1–4（每一筆）× 1000
 *   規則 6 每個哨點超出門檻的次數 × 10
 *   規則 5 工時差超過 12h 的時數 × 1
 */
export function scoreCells(ctx: GridContext, cells: Int8Array): number {
  const { score } = scoreParts(ctx, cells)
  return score
}

function scoreParts(ctx: GridContext, cells: Int8Array): { score: number; nextHard: number } {
  const { D, G, isHoliday, dow, hoursByPost } = ctx
  let hard = 0
  let nextHard = 0
  const hours = new Array<number>(G).fill(0)
  const counts = new Int16Array(7 * G)

  for (let j = 0; j < G; j++) {
    // 從上月底的狀態接著算（沒有上月班表時就是 0 / OFF / -1）
    let streak = ctx.carryStreak[j]
    let prev = ctx.carryPrev[j]
    let lastHolDow = ctx.carryHolDow[j]
    let lastHolPost = ctx.carryHolPost[j]
    for (let i = 0; i < D; i++) {
      const p = cells[i * G + j]
      if (p === OFF) {
        streak = 0
        prev = OFF
        continue
      }
      streak++
      if (streak > 6) hard++ // 規則 1
      if (p === prev) hard++ // 規則 2
      prev = p
      hours[j] += hoursByPost[p]
      counts[p * G + j]++
      if (isHoliday[i] && (p === F_IDX || p === G_IDX)) {
        if (lastHolPost !== OFF) {
          if (lastHolDow === dow[i]) hard++ // 規則 3
          if (lastHolPost === p) hard++ // 規則 4
        }
        lastHolDow = dow[i]
        lastHolPost = p
      }
    }
    if (ctx.next) nextHard += nextHeadOf(ctx, j, cells)
  }

  let maxH = -Infinity
  let minH = Infinity
  for (const h of hours) {
    if (h > maxH) maxH = h
    if (h < minH) minH = h
  }
  const hoursExcess = Math.max(0, maxH - minH - 12)

  let postExcess = 0
  for (let p = 0; p < 7; p++) {
    let mx = -Infinity
    let mn = Infinity
    for (let j = 0; j < G; j++) {
      const c = counts[p * G + j]
      if (c > mx) mx = c
      if (c < mn) mn = c
    }
    postExcess += Math.max(0, mx - mn - 1)
  }

  return { score: (hard + nextHard) * 1000 + postExcess * 10 + hoursExcess, nextHard }
}

// ─── 注定違規：只由「不能改的格子」造成的規則 1–4 違規 ──────────────────

export interface FixedConflict {
  rule: 1 | 2 | 3 | 4
  guardId: string
  date: string
  /** 規則 2：前一天；規則 3、4：上一次假日班的日期 */
  prevDate?: string
  postId?: PostId
  dow?: number
}

/**
 * 找出「怎麼修都救不回來」的違規：牽涉的格子全都不能改（鎖定的 4 格或已過去的日子），
 * 而且至少有一格是這次調班改的（原表本來就有的違規不算在這次調班頭上）。
 * 上個月的班一律視為不能改、也不是這次調班改的。
 */
export function findFixedConflicts(
  ctx: GridContext,
  cells: Int8Array,
  fixed: Uint8Array,
  changed: Uint8Array
): FixedConflict[] {
  const { D, G, isHoliday, dow, dates, guardIds } = ctx
  const out: FixedConflict[] = []

  for (let j = 0; j < G; j++) {
    // 規則 1：連續 7 個上班日全都不能改，且其中有這次調班改的格子
    // （月初接著上月底的連續天數算；上月的格子不能改、也不算這次改的）
    let run = ctx.carryStreak[j]
    for (let i = 0; i < D; i++) {
      const k = i * G + j
      if (cells[k] === OFF || !fixed[k]) {
        run = 0
        continue
      }
      run++
      if (run < 7) continue
      let touched = false
      for (let t = Math.max(0, i - 6); t <= i; t++) if (changed[t * G + j]) touched = true
      if (touched) out.push({ rule: 1, guardId: guardIds[j], date: dates[i] })
    }

    for (let i = 0; i < D; i++) {
      const k = i * G + j
      const p = cells[k]
      if (p === OFF || !fixed[k]) continue

      // 規則 2：跟前一天同哨，兩格都不能改（1 日跟上月最後一天比）
      if (i > 0) {
        const kp = (i - 1) * G + j
        if (cells[kp] === p && fixed[kp] && (changed[k] || changed[kp])) {
          out.push({ rule: 2, guardId: guardIds[j], date: dates[i], prevDate: dates[i - 1], postId: postIdOf(p)! })
        }
      } else if (ctx.carryPrev[j] === p && changed[k]) {
        out.push({ rule: 2, guardId: guardIds[j], date: dates[i], prevDate: ctx.prevMonthLastDate, postId: postIdOf(p)! })
      }

      // 規則 3、4：假日 F/G 跟上一次假日 F/G 比；中間任何一個假日格可以改就不算注定
      // 本月往前都沒有假日 F/G 班時，跟上月最後一次比
      if (isHoliday[i] && (p === F_IDX || p === G_IDX)) {
        let resolved = false
        for (let t = i - 1; t >= 0; t--) {
          if (!isHoliday[t]) continue
          const kt = t * G + j
          if (!fixed[kt]) {
            resolved = true
            break
          }
          const q = cells[kt]
          if (q !== F_IDX && q !== G_IDX) continue
          if (changed[k] || changed[kt]) {
            if (dow[t] === dow[i]) {
              out.push({ rule: 3, guardId: guardIds[j], date: dates[i], prevDate: dates[t], dow: dow[i] })
            }
            if (q === p) {
              out.push({ rule: 4, guardId: guardIds[j], date: dates[i], prevDate: dates[t], postId: postIdOf(p)! })
            }
          }
          resolved = true
          break
        }
        const q = ctx.carryHolPost[j]
        if (!resolved && q !== OFF && changed[k]) {
          const prevDate = ctx.carryHolDate[j] ?? undefined
          if (ctx.carryHolDow[j] === dow[i]) {
            out.push({ rule: 3, guardId: guardIds[j], date: dates[i], prevDate, dow: dow[i] })
          }
          if (q === p) {
            out.push({ rule: 4, guardId: guardIds[j], date: dates[i], prevDate, postId: postIdOf(p)! })
          }
        }
      }
    }
  }
  return out
}

// ─── 修補搜尋 ──────────────────────────────────────────────────────────

export interface RepairOptions {
  /** 最多對調幾步（每步改 2 格） */
  maxDepth?: number
  /** 每一層保留幾個版本往下試 */
  beamWidth?: number
  /**
   * 有下個月時用：本月自己的分數（不含下個月月初那幾筆）也不能超過這個值。
   * 免得搜尋拿「本月多 1 個違規」去換「下個月少 1 個」，總分一樣卻讓本月變差。
   */
  monthTarget?: number
}

export interface RepairResult {
  cells: Int8Array
  score: number
  diff: number
}

function diffAgainst(base: Int8Array, cells: Int8Array): number {
  let n = 0
  for (let k = 0; k < cells.length; k++) if (cells[k] !== base[k]) n++
  return n
}

interface Candidate {
  parent: Int8Array
  k1: number
  k2: number
  score: number
  diff: number
  order: number
}

/**
 * 從 start 出發，只對調 editable 的格子（同一天兩人互換），
 * 找到分數 ≤ targetScore 且跟原表差最少的版本；找不到回傳 null。
 */
export function repairCells(
  ctx: GridContext,
  start: Int8Array,
  editable: Uint8Array,
  targetScore: number,
  opts: RepairOptions = {}
): RepairResult | null {
  const maxDepth = opts.maxDepth ?? 8
  const beamWidth = opts.beamWidth ?? 60
  const { D, G, base } = ctx

  const monthTarget = opts.monthTarget
  const monthOk = (cells: Int8Array, score: number) =>
    monthTarget === undefined || score - nextHeadHard(ctx, cells) * 1000 <= monthTarget

  const startScore = scoreCells(ctx, start)
  if (startScore <= targetScore && monthOk(start, startScore)) {
    return { cells: start, score: startScore, diff: diffAgainst(base, start) }
  }

  // 每一天可以動的人
  const editableByDay: number[][] = []
  for (let i = 0; i < D; i++) {
    const js: number[] = []
    for (let j = 0; j < G; j++) if (editable[i * G + j]) js.push(j)
    editableByDay.push(js)
  }

  let beam: { cells: Int8Array; diff: number }[] = [{ cells: start, diff: diffAgainst(base, start) }]
  const visited = new Set<string>([keyOf(start)])

  for (let depth = 1; depth <= maxDepth; depth++) {
    const cands: Candidate[] = []
    let order = 0
    for (const s of beam) {
      const cells = s.cells
      for (let i = 0; i < D; i++) {
        const js = editableByDay[i]
        for (let x = 0; x < js.length; x++) {
          for (let y = x + 1; y < js.length; y++) {
            const k1 = i * G + js[x]
            const k2 = i * G + js[y]
            const v1 = cells[k1]
            const v2 = cells[k2]
            if (v1 === v2) continue
            // 原地對調、算分、換回來
            cells[k1] = v2
            cells[k2] = v1
            const score = scoreCells(ctx, cells)
            cells[k1] = v1
            cells[k2] = v2
            const diff =
              s.diff -
              (v1 !== base[k1] ? 1 : 0) -
              (v2 !== base[k2] ? 1 : 0) +
              (v2 !== base[k1] ? 1 : 0) +
              (v1 !== base[k2] ? 1 : 0)
            cands.push({ parent: cells, k1, k2, score, diff, order: order++ })
          }
        }
      }
    }
    if (cands.length === 0) return null

    cands.sort((a, b) => a.score - b.score || a.diff - b.diff || a.order - b.order)

    const hit = cands.filter((c) => c.score <= targetScore)
    if (hit.length > 0) {
      // 已排序：分數相同時 diff 小的在前；但要在「達標」裡挑 diff 最小
      let best: { c: Candidate; cells: Int8Array } | null = null
      for (const c of hit) {
        if (best && c.diff >= best.c.diff) continue
        const cells = materialize(c)
        if (monthOk(cells, c.score)) best = { c, cells }
      }
      if (best) return { cells: best.cells, score: best.c.score, diff: best.c.diff }
    }

    const next: { cells: Int8Array; diff: number }[] = []
    for (const c of cands) {
      if (next.length >= beamWidth) break
      const cells = materialize(c)
      const key = keyOf(cells)
      if (visited.has(key)) continue
      visited.add(key)
      next.push({ cells, diff: c.diff })
    }
    if (next.length === 0) return null
    beam = next
  }
  return null
}

function materialize(c: Candidate): Int8Array {
  const cells = c.parent.slice()
  const v = cells[c.k1]
  cells[c.k1] = cells[c.k2]
  cells[c.k2] = v
  return cells
}

function keyOf(cells: Int8Array): string {
  let s = ''
  for (let k = 0; k < cells.length; k++) s += String.fromCharCode(cells[k] + 66)
  return s
}
