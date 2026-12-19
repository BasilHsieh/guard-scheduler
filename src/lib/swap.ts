/**
 * 調班單求解：在已公布的班表上「改最少的格子」完成借班與還班。
 *
 * 輸入：baseline（目前班表）+ 借班日／借班者／代班者／還班日。
 * 輸出：新班表（六條規則不比原表差，且跟原表差最少格），或說明為什麼不行。
 *
 * 流程：
 *   1. 檢查輸入：借班者當天有班、代班者當天休；還班日代班者有班、借班者休；兩邊同工時。
 *   2. 影響範圍 = 借班日、還班日較早那天起到月底；範圍內有颱風日先拒絕。
 *   3. 把借班、還班那 4 格換好。
 *   4. 注定違規檢查：若違規只牽涉不能改的格子（這 4 格與影響範圍之前的日子），
 *      怎麼修都救不回來 → 直接回報是哪條規則、哪一天。
 *   5. 修補：只在影響範圍內做「同一天兩人對調」，找出違規不比原表多、改動最少的版本。
 *      細節見 swapRepair.ts。
 *   6. 下個月已有班表時，第 5 步先連「下個月月初會不會因此違規」一起算（不比原表多）；
 *      這樣找不到，才退回只看本月的找法，結果裡的 nextMonthAdded 會說下個月多幾筆，
 *      讓畫面先警告再讓主管決定要不要套用。
 */

import type { MonthSchedule, Guard, Post, PostId, SwapRequest } from '../types'
import type { MonthContext } from './scheduler'
import {
  buildGridContext,
  findFixedConflicts,
  postIdOf,
  postIndex,
  nextHeadHard,
  repairCells,
  scoreCells,
  type FixedConflict,
  type RepairOptions,
} from './swapRepair'

export interface SwapInput {
  baseline: MonthSchedule
  borrowDate: string
  borrowerId: string
  borrowPostId: PostId
  substituteId: string
  paybackDate: string
  paybackPostId: PostId
  /**
   * 上個月月底的狀態（buildCarryOver(上個月班表)）。有傳時，調班也會擋下
   * 「跟上月底接起來才違規」的改法，跟畫面上的驗證一致；沒有上月班表就省略。
   */
  carryIn?: MonthContext
  /**
   * 下個月已存的班表。有傳時，調班優先找「不讓下個月月初多出違規」的改法；
   * 找不到才照舊只顧本月，並在結果標出下個月會多幾筆。
   */
  nextMonth?: MonthSchedule | null
}

export type SwapFailReason =
  | 'typhoon_in_range'   // 影響範圍內有颱風日
  | 'locked_conflict'    // 這組調班本身就違規（牽涉的格子都不能改）
  | 'no_solution'        // 修補範圍內找不到不增加違規的改法
  | 'invalid_lock'       // 輸入跟目前班表對不上（例如借班者當天其實沒班）

export type SwapConflict = FixedConflict

export interface SwapResult {
  ok: boolean
  schedule?: MonthSchedule
  /** 跟原班表不同的格數（含借班、還班那 4 格） */
  changedCells?: number
  /** 套用後下個月月初多出幾筆違規（沒傳下個月、或沒多出來就是 0） */
  nextMonthAdded?: number
  reason?: SwapFailReason
  message?: string
  conflicts?: SwapConflict[]
}

const DOW_LABEL = ['日', '一', '二', '三', '四', '五', '六']

function md(date: string | undefined): string {
  if (!date) return '上個月'
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`
}

/** 把注定違規翻成給主管看的一句話 */
export function describeConflict(c: SwapConflict, guards: Guard[]): string {
  const name = guards.find((g) => g.id === c.guardId)?.name ?? c.guardId
  switch (c.rule) {
    case 1:
      return `${name} 到 ${md(c.date)} 會連續上班 7 天`
    case 2:
      return `${name} ${md(c.prevDate)}、${md(c.date)} 連兩天站 ${c.postId} 哨`
    case 3:
      return `${name} 假日班 ${md(c.prevDate)}、${md(c.date)} 都排在星期${DOW_LABEL[c.dow!]}`
    case 4:
      return `${name} 假日班 ${md(c.prevDate)}、${md(c.date)} 都站 ${c.postId} 哨`
  }
}

interface Prepared {
  ok: true
  ctx: ReturnType<typeof buildGridContext>
  start: Int8Array
  fixed: Uint8Array
  changed: Uint8Array
  editable: Uint8Array
  startIndex: number
}

function prepare(
  input: SwapInput,
  posts: Post[],
  withNext = false
): Prepared | { ok: false; reason: SwapFailReason; message: string } {
  const { baseline, borrowDate, paybackDate, borrowerId, substituteId } = input
  const days = baseline.days
  const bi = days.findIndex((d) => d.date === borrowDate)
  const pi = days.findIndex((d) => d.date === paybackDate)
  if (bi < 0 || pi < 0 || bi === pi) {
    return { ok: false, reason: 'invalid_lock', message: '借班日與還班日必須是本月中不同的兩天' }
  }

  const ctx = buildGridContext(baseline, posts, input.carryIn, withNext ? input.nextMonth : null)
  const { G, guardIds } = ctx
  const rj = guardIds.indexOf(borrowerId)
  const sj = guardIds.indexOf(substituteId)
  if (rj < 0 || sj < 0 || rj === sj) {
    return { ok: false, reason: 'invalid_lock', message: '借班者與代班者必須是班表上不同的兩個人' }
  }

  const base = ctx.base
  const hoursOf = (idx: number) => ctx.hoursByPost[idx]
  if (
    base[bi * G + rj] !== postIndex(input.borrowPostId) ||
    base[bi * G + sj] !== -1 ||
    base[pi * G + sj] !== postIndex(input.paybackPostId) ||
    base[pi * G + rj] !== -1 ||
    hoursOf(postIndex(input.borrowPostId)) !== hoursOf(postIndex(input.paybackPostId))
  ) {
    return { ok: false, reason: 'invalid_lock', message: '調班內容跟目前班表對不上，請重新選擇' }
  }

  const startIndex = Math.min(bi, pi)
  const typhoon = days.filter((d, i) => i >= startIndex && d.isTyphoon)
  if (typhoon.length > 0) {
    return {
      ok: false,
      reason: 'typhoon_in_range',
      message: `影響範圍內有颱風日（${typhoon.map((d) => d.date.slice(5)).join('、')}），請先還原颱風設定再調班`,
    }
  }

  const n = ctx.D * G
  const start = base.slice()
  const fixed = new Uint8Array(n)
  const changed = new Uint8Array(n)
  const editable = new Uint8Array(n)

  start[bi * G + rj] = -1
  start[bi * G + sj] = postIndex(input.borrowPostId)
  start[pi * G + sj] = -1
  start[pi * G + rj] = postIndex(input.paybackPostId)
  for (const k of [bi * G + rj, bi * G + sj, pi * G + sj, pi * G + rj]) {
    fixed[k] = 1
    changed[k] = 1
  }
  for (let i = 0; i < ctx.D; i++) {
    for (let j = 0; j < G; j++) {
      const k = i * G + j
      if (i < startIndex) fixed[k] = 1
      if (!fixed[k]) editable[k] = 1
    }
  }
  return { ok: true, ctx, start, fixed, changed, editable, startIndex }
}

const QUICK_SEARCH: RepairOptions = { maxDepth: 8, beamWidth: 60 }
const WIDE_SEARCH: RepairOptions = { maxDepth: 12, beamWidth: 200 }

/**
 * 只檢查「這組調班本身會不會注定違規」，不做修補，很快。
 * 調班精靈用它把注定違規的還班日標成不可選。
 */
export function findSwapConflicts(input: SwapInput, posts: Post[]): SwapConflict[] {
  const p = prepare(input, posts)
  if (!p.ok) return []
  return findFixedConflicts(p.ctx, p.start, p.fixed, p.changed)
}

/**
 * 嘗試求出套用某張調班單後的新排班。
 */
export function resolveSwap(
  input: SwapInput,
  guards: Guard[],
  posts: Post[],
  // 保留參數維持舊呼叫方式；假日已記在 baseline 每天的 isHoliday 上
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _holidays: string[] = [],
  options?: RepairOptions
): SwapResult {
  const p = prepare(input, posts)
  if (!p.ok) return { ok: false, reason: p.reason, message: p.message }

  const conflicts = findFixedConflicts(p.ctx, p.start, p.fixed, p.changed)
  if (conflicts.length > 0) {
    return {
      ok: false,
      reason: 'locked_conflict',
      conflicts,
      message: `這組調班本身就會違規：${conflicts.map((c) => describeConflict(c, guards)).join('；')}`,
    }
  }

  // 目標：違規不比原表多（原表零違規時，就是調完也要零違規）
  // 沒指定搜尋範圍時分兩段：先快速找（多數組合幾十毫秒內完成），找不到再加寬搜尋一次
  const search = (q: Prepared, extra: RepairOptions = {}) => {
    const target = scoreCells(q.ctx, q.ctx.base)
    return options
      ? repairCells(q.ctx, q.start, q.editable, target, { ...options, ...extra })
      : repairCells(q.ctx, q.start, q.editable, target, { ...QUICK_SEARCH, ...extra }) ??
        repairCells(q.ctx, q.start, q.editable, target, { ...WIDE_SEARCH, ...extra })
  }

  // 下個月已有班表：先找連下個月月初也不多出違規的改法（本月自己的違規也不能變多）
  let result: ReturnType<typeof repairCells> = null
  let nextMonthAdded = 0
  const pn = input.nextMonth?.days.length ? prepare(input, posts, true) : null
  if (pn?.ok) {
    result = search(pn, { monthTarget: scoreCells(p.ctx, p.ctx.base) })
    if (!result) {
      // 找不到就照舊只顧本月；下個月會多幾筆交給畫面警告
      result = search(p)
      if (result) nextMonthAdded = Math.max(0, nextHeadHard(pn.ctx, result.cells) - nextHeadHard(pn.ctx, pn.ctx.base))
    }
  } else {
    result = search(p)
  }
  if (!result) {
    return {
      ok: false,
      reason: 'no_solution',
      message: '找不到只改少量格子、又不增加違規的調法，建議換代班人或還班日',
    }
  }

  const { G, guardIds } = p.ctx
  const schedule: MonthSchedule = {
    ...input.baseline,
    updatedAt: new Date().toISOString(),
    days: input.baseline.days.map((d, i) => {
      if (i < p.startIndex) return d
      return {
        ...d,
        assignments: guardIds.map((gid, j) => ({ guardId: gid, postId: postIdOf(result.cells[i * G + j]) })),
      }
    }),
  }
  return { ok: true, schedule, changedCells: result.diff, nextMonthAdded }
}

/**
 * 建立 SwapRequest 記錄物件。
 */
export function makeSwapRequest(input: SwapInput): SwapRequest {
  return {
    id: `sw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    year: input.baseline.year,
    month: input.baseline.month,
    appliedAt: new Date().toISOString(),
    borrowDate: input.borrowDate,
    borrowerId: input.borrowerId,
    borrowPostId: input.borrowPostId,
    substituteId: input.substituteId,
    paybackDate: input.paybackDate,
    paybackPostId: input.paybackPostId,
  }
}

// ─── 無解時的替代方案建議 ─────────────────────────────────────────────

export interface SwapSuggestion {
  substituteId: string
  paybackDate: string
  paybackPostId: PostId
  changedCells: number
  /** 套用後下個月月初多出幾筆違規；排序時排在不會多出的後面 */
  nextMonthAdded: number
}

/**
 * 固定「借班日 + 借班者 + 借班哨」，試所有（代班人 × 還班日）組合，
 * 回傳改動最少的幾組（最多 maxSuggestions 筆）。
 * isAllowedPayback 可用來排除已經過去的日子。
 */
export function findSwapSuggestions(
  partial: Omit<SwapInput, 'substituteId' | 'paybackDate' | 'paybackPostId'>,
  guards: Guard[],
  posts: Post[],
  holidays: string[],
  maxSuggestions = 3,
  isAllowedPayback: (date: string) => boolean = () => true
): SwapSuggestion[] {
  const found: SwapSuggestion[] = []
  const { baseline, borrowDate, borrowerId, borrowPostId, carryIn, nextMonth } = partial
  const borrowHours = posts.find((p) => p.id === borrowPostId)?.hours
  if (!borrowHours) return []

  const borrowDay = baseline.days.find((d) => d.date === borrowDate)
  if (!borrowDay) return []
  const candidateSubs = guards.filter((g) => {
    if (g.id === borrowerId) return false
    const a = borrowDay.assignments.find((x) => x.guardId === g.id)
    return a !== undefined && !a.postId
  })

  for (const sub of candidateSubs) {
    for (const d of baseline.days) {
      if (d.date === borrowDate || !isAllowedPayback(d.date)) continue
      const borrowerA = d.assignments.find((a) => a.guardId === borrowerId)
      const subA = d.assignments.find((a) => a.guardId === sub.id)
      if (borrowerA?.postId) continue
      if (!subA?.postId) continue
      const paybackPostId = subA.postId
      if (posts.find((p) => p.id === paybackPostId)?.hours !== borrowHours) continue

      const input: SwapInput = {
        baseline, borrowDate, borrowerId, borrowPostId,
        substituteId: sub.id, paybackDate: d.date, paybackPostId, carryIn, nextMonth,
      }
      // 建議要試很多組，只用快速搜尋
      const result = resolveSwap(input, guards, posts, holidays, QUICK_SEARCH)
      if (result.ok) {
        found.push({
          substituteId: sub.id, paybackDate: d.date, paybackPostId,
          changedCells: result.changedCells!, nextMonthAdded: result.nextMonthAdded ?? 0,
        })
      }
    }
  }

  return found
    .sort((a, b) =>
      a.nextMonthAdded - b.nextMonthAdded ||
      a.changedCells - b.changedCells ||
      a.paybackDate.localeCompare(b.paybackDate))
    .slice(0, maxSuggestions)
}
