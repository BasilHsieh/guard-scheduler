/**
 * 改這個月時，下個月月初會不會因此違規。
 *
 * 情境：1 月班表已經排好、存著。主管回頭改 12 月（調班或重新產生），
 * 王大明變成 12/26–12/31 連上 6 天，而 1 月班表 1/1 他本來就有班 → 1/1 變成連上第 7 天。
 * 以前要切到 1 月才看得到；這裡在改 12 月之前就把「1 月會多出哪幾筆違規」算出來。
 *
 * 「因為這個月才違規」＝ 下個月接上這個月月底（carryIn）驗證才出現、不接就沒有的那幾筆規則 1–4 違規。
 */
import type { Guard, MonthSchedule, Post } from '../types'
import { buildCarryOver } from './scheduler'
import { validateSchedule, type Violation, type ViolationType } from './validator'

const HARD = new Set<ViolationType>([
  'consecutive_days',
  'consecutive_post',
  'holiday_day_alternation',
  'holiday_post_alternation',
])

/** 下一個月的 { year, month }（12 月 → 明年 1 月） */
export function nextMonthOf(year: number, month: number): { year: number; month: number } {
  return month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 }
}

const keyOf = (v: Violation) => `${v.guardId}|${v.date}|${v.type}`

function hardViolations(s: MonthSchedule, posts: Post[], guardIds: string[], carry?: ReturnType<typeof buildCarryOver>) {
  return validateSchedule(s, posts, guardIds, carry).filter((v) => HARD.has(v.type))
}

/**
 * 下個月月初因為接 thisMonth 月底才出現的違規（規則 1–4）。
 * thisMonth 或 nextMonth 沒有班表就是空的。
 */
export function carryViolations(
  thisMonth: MonthSchedule | null,
  nextMonth: MonthSchedule | null,
  posts: Post[],
  guardIds: string[]
): Violation[] {
  if (!thisMonth || !nextMonth || thisMonth.days.length === 0 || nextMonth.days.length === 0) return []
  const alone = new Set(hardViolations(nextMonth, posts, guardIds).map(keyOf))
  return hardViolations(nextMonth, posts, guardIds, buildCarryOver(thisMonth)).filter((v) => !alone.has(keyOf(v)))
}

/**
 * 把這個月從 before 改成 after 之後，下個月「多出來」的違規。
 * before 沒有班表（這個月第一次產生）時，跟「不接」比。
 */
export function addedNextMonthViolations(
  before: MonthSchedule | null,
  after: MonthSchedule,
  nextMonth: MonthSchedule | null,
  posts: Post[],
  guardIds: string[]
): Violation[] {
  if (!nextMonth) return []
  const had = new Set(carryViolations(before, nextMonth, posts, guardIds).map(keyOf))
  return carryViolations(after, nextMonth, posts, guardIds).filter((v) => !had.has(keyOf(v)))
}

function md(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`
}

/** 一筆違規翻成一句話，例如「王大明 1/1 連上第 7 天」 */
export function describeNextMonthViolation(v: Violation, guards: Guard[]): string {
  const name = guards.find((g) => g.id === v.guardId)?.name ?? v.guardId
  const d = md(v.date)
  switch (v.type) {
    case 'consecutive_days': {
      const n = v.message.match(/第 (\d+) 天/)?.[1]
      return `${name} ${d} 連上第 ${n ?? '7'} 天`
    }
    case 'consecutive_post': {
      const p = v.message.match(/在 ([A-G]) 哨點/)?.[1]
      return `${name} 上月最後一天和 ${d} 連兩天站 ${p ?? '同一'} 哨`
    }
    case 'holiday_day_alternation': {
      const prev = v.message.match(/接上月 (\d+\/\d+)/)?.[1]
      const dow = v.message.match(/連續(六|日)/)?.[1]
      return `${name} 假日班 ${prev ?? '上月最後一次'}、${d} 都排在星期${dow ?? '同一天'}（六日沒交替）`
    }
    case 'holiday_post_alternation': {
      const p = v.message.match(/連續 ([FG])/)?.[1]
      const prev = v.message.match(/接上月 (\d+\/\d+)/)?.[1]
      return `${name} 假日班 ${prev ?? '上月最後一次'}、${d} 都站 ${p ?? '同一'} 哨（F/G 沒交替）`
    }
    default:
      return `${name} ${d} ${v.message}`
  }
}

/** 「1 月班表會多 2 個違規：王大明 1/1 連上第 7 天；李小華 1/2 …」 */
export function summarizeNextMonth(
  violations: Violation[],
  nextMonth: number,
  guards: Guard[],
  verb = '會多'
): string {
  const list = violations.map((v) => describeNextMonthViolation(v, guards)).join('；')
  return `${nextMonth} 月班表${verb} ${violations.length} 個違規：${list}`
}
