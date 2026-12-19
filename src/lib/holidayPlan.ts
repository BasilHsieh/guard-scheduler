/**
 * 假日班先排：逐日排班之前，先把整個月的假日 F/G 班一次排好。
 *
 * 為什麼要先排：規則 3、4（假日班六日交替、F/G 交替）把每個人的假日班鎖成固定節奏。
 * 上一次假日班是「週六 F」的人，下一次只能「週日 G」，再下一次又只能「週六 F」……
 * 所以只看週末的話，每個人屬於兩種節奏之一：
 *   甲：週六 F、週日 G 輪流
 *   乙：週六 G、週日 F 輪流
 * 每個週六、週日都要甲、乙各一個人；甲的人只在週六站 F，乙的人只在週日站 F。
 * 例：8 月有 5 個週六、5 個週日。6 個人裡如果甲 4 人、乙 2 人，乙那 2 人要分掉 5 個週日 F，
 * 一定有人 3 次，甲的人卻有 3 個只輪到 1 次，F 就差 2，怎麼對調都修不回來。
 * 只有站過平日的國定假日（例如週五）之後，下一次假日班才能換節奏。
 * 逐日挑人的時候看不到這些，所以先整個月一起排。
 *
 * 這裡做的事：
 *   1. 從上月最後一次假日班推出每個人現在的節奏，用回溯搜尋把整個月的假日班排好，
 *      要求每人 F 次數差 ≤1、G 次數差 ≤1。
 *   2. 有平日國定假日（可以換節奏）的月份，同時讓月底兩種節奏的人數一半一半，
 *      下個月不管有幾個週六、週日都排得平均。
 *   3. 做不到差 ≤1 就放寬到差 ≤2，再做不到回傳 null，照舊逐日排。
 *   4. 下個月已經排好時（回頭重排這個月），可以傳 endAfter：每人下個月第一次假日 F/G 班。
 *      先找「每人本月最後一次假日班都跟它六日、F/G 交替」的排法，
 *      例：1/2（六）站 G 的王大明，12 月最後一次假日班就不能是週六、也不能是 G，只能是週日 F。
 *      找不到才照原本的方式排（下個月月初會違規，畫面另外警告）。
 *
 * 搜尋只排假日班；平日班仍由 scheduler.ts 逐日排，並照這份計畫替要上假日班的人預留休息。
 */

import type { PostId } from '../types'
import type { MonthContext, LockedCells } from './scheduler'

export interface HolidayPlan {
  /** 日期 → 哨點 → 排給誰 */
  assign: Record<string, Partial<Record<PostId, string>>>
  /** 每人每個假日哨排了幾次（只算本月） */
  counts: Record<string, Partial<Record<PostId, number>>>
  /**
   * 下個月第一個週末大概誰站（只用來在本月月底替他預留休息，不寫進班表；下個月會重排）。
   * 例：8/1 是週六，能站「週六 G」的只有 7/26 站過「週日 F」的那個人；
   * 他 7/27–7/31 如果天天上班，8/1 就連上第 7 天，8 月整個月排不出來。
   */
  lookahead: Record<string, Partial<Record<PostId, string>>>
}

/**
 * 跨 attempt 共用：已經證明做不到的放寬層級，之後的 attempt 直接跳過。
 * [0] 連下個月第一個週末一起排、[1] 只排本月、[2] 接已排好的下個月（endAfter），各記各的。
 */
export interface PlanCache {
  minLevel: [number, number, number]
}

export function newPlanCache(): PlanCache {
  return { minLevel: [0, 0, 0] }
}

/** 每人下個月第一次假日 F/G 班（星期幾、哪一哨）；下個月沒有假日班的人不列 */
export type EndAfter = Record<string, { dow: number; post: PostId }>

/** 一段連續的假日班最多排幾天（留彈性給平日排休，避免撞上連上 6 天的上限） */
const MAX_RUN = 3
/** 每一層放寬最多試幾步，超過就換下一層 */
const NODE_BUDGET = 4000
/** 放寬到第幾層：0 = 每人 F、G 次數差 ≤1；1 = 差 ≤2 */
const MAX_LEVEL = 1

function dayOfWeek(date: string): number {
  return new Date(date).getDay()
}

/**
 * 月底的節奏：甲（週六 F／週日 G）回傳 1，乙（週六 G／週日 F）回傳 -1，
 * 還沒定（沒站過假日班，或最後一次是平日國定假日，下一次可以選）回傳 0。
 */
function rhythmOf(lastDow: number, lastPost: PostId | null): number {
  if (lastPost === null) return 0
  if (lastDow === 6) return lastPost === 'F' ? 1 : -1
  if (lastDow === 0) return lastPost === 'G' ? 1 : -1
  return 0
}

/** 兩種節奏的人數差，扣掉還能自己選節奏的人 */
function rhythmImbalance(lastDow: number[], lastPost: (PostId | null)[]): number {
  let sum = 0
  let free = 0
  for (let g = 0; g < lastDow.length; g++) {
    const r = rhythmOf(lastDow[g], lastPost[g])
    if (r === 0) free++
    else sum += r
  }
  return Math.max(0, Math.abs(sum) - free)
}

/**
 * allDates     本月每一天
 * nextDates    下個月 1 號到第一個週日（只排週末，算進搜尋但不算本月次數）
 *
 * 先連下個月第一個週末一起排；排不出來（例如上月留下的節奏讓那個週末本來就排不滿）
 * 就只排本月，至少本月的 F/G 還是平均。都排不出來回傳 null。
 */
export function planHolidayShifts(
  allDates: string[],
  nextDates: string[],
  isHolidayDate: (date: string) => boolean,
  holidayPosts: PostId[],
  guardIds: string[],
  carryOver: MonthContext | undefined,
  lockedCells: LockedCells | undefined,
  rng: () => number,
  cache: PlanCache,
  endAfter?: EndAfter
): HolidayPlan | null {
  // 只處理 F/G：規則 3、4 是為這兩哨訂的
  if (holidayPosts.length === 0 || holidayPosts.some((p) => p !== 'F' && p !== 'G')) return null
  if (guardIds.length < holidayPosts.length) return null
  const args = [allDates, isHolidayDate, holidayPosts, guardIds, carryOver, lockedCells, rng] as const
  return (
    (endAfter ? planWith(...args, [], cache, 2, endAfter) : null) ??
    planWith(...args, nextDates, cache, 0) ??
    (nextDates.length > 0 ? planWith(...args, [], cache, 1) : null)
  )
}

function planWith(
  allDates: string[],
  isHolidayDate: (date: string) => boolean,
  holidayPosts: PostId[],
  guardIds: string[],
  carryOver: MonthContext | undefined,
  lockedCells: LockedCells | undefined,
  rng: () => number,
  nextDates: string[],
  cache: PlanCache,
  mode: 0 | 1 | 2,
  endAfter?: EndAfter
): HolidayPlan | null {
  const N = guardIds.length
  const P = holidayPosts.length

  const days = [
    ...allDates.map((date, idx) => ({ date, idx, dow: dayOfWeek(date), next: false })),
    ...nextDates.map((date, i) => ({ date, idx: allDates.length + i, dow: dayOfWeek(date), next: true })),
  ].filter((d) => (d.next ? d.dow === 0 || d.dow === 6 : isHolidayDate(d.date)))
  const H = days.filter((d) => !d.next).length // 本月的假日天數
  if (H === 0) return null

  // 鎖定格子（調班場景）：鎖成假日哨的直接排定；鎖成其他（休或平日哨）的那天不能排
  const fixed: (number | -1)[][] = days.map(() => holidayPosts.map(() => -1))
  const blocked: boolean[][] = days.map(() => guardIds.map(() => false))
  if (lockedCells) {
    days.forEach((d, k) => {
      const locks = lockedCells[d.date]
      if (!locks) return
      guardIds.forEach((gid, g) => {
        if (!(gid in locks)) return
        const p = holidayPosts.indexOf(locks[gid] as PostId)
        if (p >= 0 && fixed[k][p] === -1) fixed[k][p] = g
        else blocked[k][g] = true
      })
    })
  }

  // 每人目前的狀態（從上月接過來）
  const carryConsec = guardIds.map((id) => carryOver?.consecutive[id] ?? 0)
  const carryPrevPost = guardIds.map((id) => carryOver?.lastPost[id] ?? null)
  const initDow = guardIds.map((id) => carryOver?.lastHolidayDow[id] ?? -1)
  const initPost = guardIds.map((id) => carryOver?.lastHolidayPost[id] ?? null)
  const endDow = guardIds.map((id) => endAfter?.[id]?.dow ?? -1)
  const endPost = guardIds.map((id) => endAfter?.[id]?.post ?? null)

  // 這個月完全沒有平日國定假日時，節奏只會從「還沒定」變成甲或乙，不會在甲乙之間換：
  // 月底的人數差最少就是月初的差扣掉還沒定的人。用這個當下限，搜到就停。
  const hasWeekdayHoliday = days.some((d) => d.dow !== 0 && d.dow !== 6)
  const imbalanceFloor = Math.max(
    N % 2,
    hasWeekdayHoliday ? 0 : rhythmImbalance(initDow, initPost)
  )

  for (let level = cache.minLevel[mode]; level <= MAX_LEVEL; level++) {
    const result = search(level)
    if (result.plan) return result.plan
    // 整棵樹搜完都沒有解：這一層做不到，之後的 attempt 不必再試
    if (!result.cutOff) cache.minLevel[mode] = level + 1
  }
  return null

  function search(level: number): { plan: HolidayPlan | null; cutOff: boolean } {
    const cap = holidayPosts.map(() => Math.ceil(H / N) + level)
    const floor = holidayPosts.map(() => Math.max(0, Math.floor(H / N) - level))
    const capTotal = Math.ceil((H * P) / N) + 1 + level

    const lastDow = [...initDow]
    const lastPost = [...initPost]
    const cnt = guardIds.map(() => holidayPosts.map(() => 0))
    const tot = guardIds.map(() => 0)
    const lastWork = guardIds.map(() => -1) // 上一次排假日班是第幾天（allDates 的索引）
    const runAt = guardIds.map(() => 0) // 那天為止連續排了幾天假日班
    const pick: number[][] = days.map(() => holidayPosts.map(() => -1))

    let nodes = 0
    let cutOff = false
    let best: { imbalance: number; pick: number[][] } | null = null
    let monthEndImbalance = 0

    const runIfAssigned = (g: number, idx: number) => (lastWork[g] === idx - 1 && idx > 0 ? runAt[g] : 0) + 1

    function eligible(k: number, p: number, g: number, used: boolean[]): boolean {
      if (used[g] || blocked[k][g]) return false
      const d = days[k]
      const post = holidayPosts[p]
      if (lastDow[g] === d.dow) return false // 規則 3
      if (lastPost[g] === post) return false // 規則 4
      if (d.idx === 0 && carryPrevPost[g] === post) return false // 規則 2（接上月最後一天）
      if (!d.next && (cnt[g][p] >= cap[p] || tot[g] >= capTotal)) return false
      const run = runIfAssigned(g, d.idx)
      if (run > MAX_RUN) return false
      // 從 1 號起就連著排：加上上月底已連上的天數，不能超過 6 天（規則 1）
      if (d.idx - run + 1 === 0 && carryConsec[g] + run > 6) return false
      return true
    }

    function assign(k: number, p: number, g: number) {
      const d = days[k]
      const saved = [lastDow[g], lastPost[g], lastWork[g], runAt[g]] as const
      runAt[g] = runIfAssigned(g, d.idx)
      lastWork[g] = d.idx
      lastDow[g] = d.dow
      lastPost[g] = holidayPosts[p]
      cnt[g][p]++
      tot[g]++
      pick[k][p] = g
      return () => {
        ;[lastDow[g], lastPost[g], lastWork[g], runAt[g]] = saved as [number, PostId | null, number, number]
        cnt[g][p]--
        tot[g]--
        pick[k][p] = -1
      }
    }

    // 剩下的天數還補得到每人最少要站的次數嗎
    function stillFeasible(k: number): boolean {
      if (k >= H) return true
      const remaining = H - k - 1
      for (let p = 0; p < P; p++) {
        let need = 0
        for (let g = 0; g < N; g++) need += Math.max(0, floor[p] - cnt[g][p])
        if (need > remaining) return false
      }
      return true
    }

    // 排序用：這次排了以後，這個人會變成哪種節奏（還沒定的人優先補到人少的那邊）
    function rhythmBias(g: number, k: number, p: number): number {
      if (rhythmOf(lastDow[g], lastPost[g]) !== 0) return 0
      const after = rhythmOf(days[k].dow, holidayPosts[p])
      if (after === 0) return 0
      let sum = 0
      for (let x = 0; x < N; x++) sum += rhythmOf(lastDow[x], lastPost[x])
      return sum * after > 0 ? 1 : sum * after < 0 ? -1 : 0
    }

    // 回傳 true = 停止搜尋（找到最好的、或步數用完）
    // 接已排好的下個月：每人本月最後一次假日班要跟下個月第一次六日、F/G 都交替
    function endMatches(): boolean {
      for (let g = 0; g < N; g++) {
        // 本月沒排到假日班的人，下個月接的是空的（buildCarryOver 只看本月），不用比
        if (endPost[g] === null || tot[g] === 0) continue
        if (lastDow[g] === endDow[g] || lastPost[g] === endPost[g]) return false
      }
      return true
    }

    function dfsDay(k: number): boolean {
      // 本月排完：記下月底兩種節奏的人數差（下個月第一個週末只是預留，不算）
      if (k === H) {
        if (endAfter && !endMatches()) return false
        monthEndImbalance = rhythmImbalance(lastDow, lastPost)
      }
      if (k === days.length) {
        const imbalance = monthEndImbalance
        if (!best || imbalance < best.imbalance) best = { imbalance, pick: pick.map((r) => [...r]) }
        return imbalance <= imbalanceFloor
      }
      const used = guardIds.map(() => false)
      const undo: (() => void)[] = []
      const open: number[] = []
      for (let p = 0; p < P; p++) {
        const g = fixed[k][p]
        if (g === -1) open.push(p)
        else {
          used[g] = true
          undo.push(assign(k, p, g))
        }
      }
      const stop = dfsPost(k, open, used)
      while (undo.length) undo.pop()!()
      return stop
    }

    function dfsPost(k: number, open: number[], used: boolean[]): boolean {
      if (open.length === 0) return stillFeasible(k) ? dfsDay(k + 1) : false

      // 候選最少的哨先排
      let bestP = -1
      let bestCands: number[] = []
      for (const p of open) {
        const cs: number[] = []
        for (let g = 0; g < N; g++) if (eligible(k, p, g, used)) cs.push(g)
        if (bestP === -1 || cs.length < bestCands.length) {
          bestP = p
          bestCands = cs
        }
      }
      if (bestCands.length === 0) return false

      // 站這哨次數少的、假日班總數少的先試；還沒定節奏的人往人少的那邊排；其餘隨機
      const p = bestP
      const ordered = bestCands
        .map((g) => ({ g, key: cnt[g][p] * 4 + tot[g] * 2 + rhythmBias(g, k, p) * 3 + rng() * 1.5 }))
        .sort((a, b) => a.key - b.key)
      const rest = open.filter((x) => x !== p)
      for (const { g } of ordered) {
        if (++nodes > NODE_BUDGET) {
          cutOff = true
          return true
        }
        used[g] = true
        const undo = assign(k, p, g)
        const stop = dfsPost(k, rest, used)
        undo()
        used[g] = false
        if (stop) return true
      }
      return false
    }

    dfsDay(0)
    const found = best as { imbalance: number; pick: number[][] } | null
    if (!found) return { plan: null, cutOff }

    const plan: HolidayPlan = { assign: {}, counts: {}, lookahead: {} }
    for (const gid of guardIds) plan.counts[gid] = Object.fromEntries(holidayPosts.map((p) => [p, 0]))
    days.forEach((d, k) => {
      const slot: Partial<Record<PostId, string>> = {}
      holidayPosts.forEach((post, p) => {
        const gid = guardIds[found.pick[k][p]]
        slot[post] = gid
        if (!d.next) plan.counts[gid][post]! += 1
      })
      if (d.next) plan.lookahead[d.date] = slot
      else plan.assign[d.date] = slot
    })
    return { plan, cutOff }
  }
}
