import type { MonthSchedule, Post, PostId } from '../types'
import type { MonthContext } from './scheduler'

export type ViolationType =
  | 'consecutive_days'
  | 'consecutive_post'
  | 'holiday_day_alternation'
  | 'holiday_post_alternation'
  | 'hours_imbalance'
  | 'post_imbalance'

export interface Violation {
  date: string
  guardId: string
  type: ViolationType
  message: string
}

export interface RuleCheck {
  type: ViolationType
  label: string
}

export const RULES: RuleCheck[] = [
  { type: 'consecutive_days',         label: '不超過連續 6 天上班' },
  { type: 'consecutive_post',         label: '不重複相鄰哨點' },
  { type: 'holiday_day_alternation',  label: '假日星期交替（六 ↔ 日）' },
  { type: 'holiday_post_alternation', label: '假日哨點交替（F ↔ G）' },
  { type: 'hours_imbalance',          label: '每人月總時數相近' },
  { type: 'post_imbalance',           label: '每個哨點平均分配' },
]

function isWeekend(date: string): boolean {
  const d = new Date(date).getDay()
  return d === 0 || d === 6
}

function isHolidayDay(date: string, schedule: MonthSchedule): boolean {
  const day = schedule.days.find(d => d.date === date)
  return day?.isHoliday ?? isWeekend(date)
}

function md(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`
}

/**
 * 跨月：carryIn 是上個月月底的狀態（buildCarryOver(上個月班表)）。
 * 有傳時，規則 1–4 會接著上個月往下算：
 *   規則 1  月初的連續天數加上上月底已連上的天數
 *   規則 2  本月 1 日跟上月最後一天比
 *   規則 3–4 本月第一次假日 F/G 班跟上月最後一次假日 F/G 班比
 * 沒傳（例如第一個月、或上個月沒有班表）就只看本月，跟以前一樣。
 */
export function validateSchedule(
  schedule: MonthSchedule,
  posts: Post[],
  guardIds: string[],
  carryIn?: MonthContext
): Violation[] {
  const violations: Violation[] = []
  const days = schedule.days

  for (const guardId of guardIds) {
    for (let i = 0; i < days.length; i++) {
      const day = days[i]
      const assignment = day.assignments.find(a => a.guardId === guardId)
      if (!assignment || assignment.postId === null) continue

      const date = day.date
      const postId = assignment.postId

      // 規則 1：連續上班不超過 6 天（從本月 1 日起都沒休，就接上上月底的天數）
      let consecutive = 0
      let reachedMonthStart = true
      for (let j = i - 1; j >= 0; j--) {
        const prev = days[j].assignments.find(a => a.guardId === guardId)
        if (prev?.postId !== null && prev?.postId !== undefined) consecutive++
        else { reachedMonthStart = false; break }
      }
      const carried = reachedMonthStart ? (carryIn?.consecutive[guardId] ?? 0) : 0
      if (consecutive + carried >= 6) {
        violations.push({
          date, guardId, type: 'consecutive_days',
          message: `連續上班第 ${consecutive + carried + 1} 天` + (carried > 0 ? `（含上月底 ${carried} 天）` : ''),
        })
      }

      // 規則 2：不能連續同哨點（本月 1 日跟上月最後一天比）
      if (i > 0) {
        const prevA = days[i - 1].assignments.find(a => a.guardId === guardId)
        if (prevA?.postId === postId) {
          violations.push({ date, guardId, type: 'consecutive_post', message: `連續兩天在 ${postId} 哨點` })
        }
      } else if (carryIn?.lastPost[guardId] === postId) {
        violations.push({ date, guardId, type: 'consecutive_post', message: `連續兩天在 ${postId} 哨點（上月最後一天也是 ${postId}）` })
      }

      // 規則 3 & 4：假日輪替
      if (isHolidayDay(date, schedule) && (postId === 'F' || postId === 'G')) {
        const prevHolidays = days
          .filter(d => d.date < date && isHolidayDay(d.date, schedule))
          .reverse()

        // 上一次假日 F/G 班：先找本月，本月沒有就用上月最後一次
        let prevHol: { dow: number; postId: PostId; fromPrevMonth: string | null } | null = null
        for (const prevDay of prevHolidays) {
          const prevA = prevDay.assignments.find(a => a.guardId === guardId)
          if (!prevA?.postId || (prevA.postId !== 'F' && prevA.postId !== 'G')) continue
          prevHol = { dow: new Date(prevDay.date).getDay(), postId: prevA.postId, fromPrevMonth: null }
          break
        }
        if (!prevHol && carryIn) {
          const dow = carryIn.lastHolidayDow[guardId] ?? null
          const p = carryIn.lastHolidayPost[guardId] ?? null
          if (dow !== null && p !== null) {
            prevHol = { dow, postId: p, fromPrevMonth: carryIn.lastHolidayDate?.[guardId] ?? '' }
          }
        }

        if (prevHol) {
          const currDow = new Date(date).getDay()
          const suffix = prevHol.fromPrevMonth === null
            ? ''
            : prevHol.fromPrevMonth ? `，接上月 ${md(prevHol.fromPrevMonth)}` : '，接上月'
          if (prevHol.dow === currDow) {
            violations.push({ date, guardId, type: 'holiday_day_alternation', message: `假日星期未交替（連續${currDow === 6 ? '六' : '日'}${suffix}）` })
          }
          if (prevHol.postId === postId) {
            violations.push({ date, guardId, type: 'holiday_post_alternation', message: `假日哨點未交替（連續 ${postId}${suffix}）` })
          }
        }
      }
    }
  }

  // 規則 5：時數平衡（最多與最少相差超過 12h 視為不平衡）
  const hoursMap = Object.fromEntries(
    guardIds.map(id => [id, calcMonthlyHours(id, schedule, posts)])
  )
  const hoursValues = Object.values(hoursMap)
  const maxH = Math.max(...hoursValues)
  const minH = Math.min(...hoursValues)
  if (maxH - minH > 12) {
    for (const guardId of guardIds) {
      const h = hoursMap[guardId]
      if (h === maxH || h === minH) {
        violations.push({
          date: '',
          guardId,
          type: 'hours_imbalance',
          message: `本月 ${h}h（最高 ${maxH}h，最低 ${minH}h，差距 ${maxH - minH}h）`,
        })
      }
    }
  }

  // 規則 6：哨點平均（同哨點中最多與最少相差超過 2 次視為不平衡）
  const postIds: PostId[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
  for (const postId of postIds) {
    const countMap = Object.fromEntries(
      guardIds.map(id => [id, calcPostCounts(id, schedule)[postId]])
    )
    const counts = Object.values(countMap)
    const maxC = Math.max(...counts)
    const minC = Math.min(...counts)
    if (maxC - minC > 1) {
      for (const guardId of guardIds) {
        const c = countMap[guardId]
        if (c === maxC || c === minC) {
          violations.push({
            date: '',
            guardId,
            type: 'post_imbalance',
            message: `哨點 ${postId}：${c} 次（最高 ${maxC}，最低 ${minC}）`,
          })
        }
      }
    }
  }

  return violations
}

export interface RuleStats {
  consecutiveDaysMax: number
  consecutivePostViolations: number
  consecutivePostChecks: number
  holidayDayAlternationViolations: number
  holidayDayAlternationChecks: number
  holidayPostAlternationViolations: number
  holidayPostAlternationChecks: number
  hoursMax: number
  hoursMin: number
  hoursSpread: number
  postMaxSpread: number
}

export function calcRuleStats(
  schedule: MonthSchedule,
  posts: Post[],
  guardIds: string[],
  carryIn?: MonthContext
): RuleStats {
  const days = schedule.days

  let consecutiveDaysMax = 0
  let consecutivePostViolations = 0
  let consecutivePostChecks = 0
  let holidayDayAlternationViolations = 0
  let holidayDayAlternationChecks = 0
  let holidayPostAlternationViolations = 0
  let holidayPostAlternationChecks = 0

  for (const guardId of guardIds) {
    // 有 carryIn 時從上月底的狀態接著算（見 validateSchedule 說明）
    let streak = carryIn?.consecutive[guardId] ?? 0
    let lastHolidayFGDow: number | null = carryIn?.lastHolidayDow[guardId] ?? null
    let lastHolidayFGPost: PostId | null = carryIn?.lastHolidayPost[guardId] ?? null

    for (let i = 0; i < days.length; i++) {
      const day = days[i]
      const a = day.assignments.find((x) => x.guardId === guardId)
      const postId = a?.postId ?? null

      if (postId) {
        streak++
        if (streak > consecutiveDaysMax) consecutiveDaysMax = streak

        const prevPost = i > 0
          ? days[i - 1].assignments.find((x) => x.guardId === guardId)?.postId ?? null
          : carryIn?.lastPost[guardId] ?? null
        if (prevPost) {
          consecutivePostChecks++
          if (prevPost === postId) consecutivePostViolations++
        }

        if (isHolidayDay(day.date, schedule) && (postId === 'F' || postId === 'G')) {
          if (lastHolidayFGDow !== null && lastHolidayFGPost !== null) {
            const dow = new Date(day.date).getDay()
            holidayDayAlternationChecks++
            if (lastHolidayFGDow === dow) holidayDayAlternationViolations++
            holidayPostAlternationChecks++
            if (lastHolidayFGPost === postId) holidayPostAlternationViolations++
          }
          lastHolidayFGDow = new Date(day.date).getDay()
          lastHolidayFGPost = postId
        }
      } else {
        streak = 0
      }
    }
  }

  const hoursArr = guardIds.map((id) => calcMonthlyHours(id, schedule, posts))
  const hoursMax = hoursArr.length ? Math.max(...hoursArr) : 0
  const hoursMin = hoursArr.length ? Math.min(...hoursArr) : 0
  const hoursSpread = hoursMax - hoursMin

  const postIds: PostId[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
  let postMaxSpread = 0
  for (const p of postIds) {
    const cs = guardIds.map((id) => calcPostCounts(id, schedule)[p])
    if (!cs.length) continue
    const spread = Math.max(...cs) - Math.min(...cs)
    if (spread > postMaxSpread) postMaxSpread = spread
  }

  return {
    consecutiveDaysMax,
    consecutivePostViolations,
    consecutivePostChecks,
    holidayDayAlternationViolations,
    holidayDayAlternationChecks,
    holidayPostAlternationViolations,
    holidayPostAlternationChecks,
    hoursMax,
    hoursMin,
    hoursSpread,
    postMaxSpread,
  }
}

export function calcPostCounts(guardId: string, schedule: MonthSchedule): Record<PostId, number> {
  const counts: Record<PostId, number> = { A: 0, B: 0, C: 0, D: 0, E: 0, F: 0, G: 0 }
  for (const day of schedule.days) {
    const a = day.assignments.find(a => a.guardId === guardId)
    if (a?.postId) counts[a.postId]++
  }
  return counts
}

export function calcMonthlyHours(guardId: string, schedule: MonthSchedule, posts: Post[]): number {
  return schedule.days.reduce((total, day) => {
    const a = day.assignments.find(a => a.guardId === guardId)
    if (!a?.postId) return total
    const post = posts.find(p => p.id === a.postId)
    return total + (post?.hours ?? 0)
  }, 0)
}
