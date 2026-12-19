import { useEffect, useMemo, useState } from 'react'
import type { MonthSchedule, Guard, Post, PostId, SwapRequest, CalendarData } from './types'
import {
  getGuards, saveGuards,
  getPosts, savePosts,
  getSchedule, saveSchedule,
  getSwapRequests, appendSwapRequest,
} from './store'
import { generateSchedule, buildCarryOver, prevMonthOf, type MonthContext } from './lib/scheduler'
import { loadCalendar, getUsableCachedCalendar, findHolidayMismatches } from './lib/calendar'
import { validateSchedule, calcMonthlyHours, calcPostCounts, type Violation } from './lib/validator'
import { nextMonthOf, carryViolations, addedNextMonthViolations, summarizeNextMonth } from './lib/nextMonth'
import { getDevTestState, setDevTestState } from './lib/clock'
import { ALL_POST_IDS } from './ui/constants'
import { toDisplayViolations, buildAuditRows } from './ui/helpers'
import { Icon } from './ui/icons'

import Topbar, { type Page, type View, type Theme } from './components/v2/Topbar'
import OverviewBar from './components/v2/OverviewBar'
import Matrix from './components/v2/Matrix'
import CalendarView from './components/v2/Calendar'
import ViolationAudit from './components/v2/ViolationAudit'
import SwapDrawer from './components/v2/SwapDrawer'
import SettingsPage from './components/v2/SettingsPage'
import DevPage from './components/v2/DevPage'
import TweaksPanel, { type Density } from './components/v2/TweaksPanel'

interface SelectedCell {
  guardId: string
  date: string
  postId: PostId
}

interface SimulatedToday {
  year: number
  month: number
  dom: number
}

function loadDevState(): { devMode: boolean; simulated: SimulatedToday | null } {
  const state = getDevTestState()
  if (!state.enabled) return { devMode: false, simulated: null }
  const [y, m, d] = state.today.split('-').map(Number)
  if (!y || !m || !d) return { devMode: false, simulated: null }
  return { devMode: true, simulated: { year: y, month: m, dom: d } }
}

export default function App() {
  const [page, setPage] = useState<Page>('schedule')
  const now = new Date()

  const [guards, setGuardsState] = useState<Guard[]>(getGuards)
  const [posts, setPostsState] = useState<Post[]>(getPosts)
  const [month, setMonth] = useState({ year: now.getFullYear(), month: now.getMonth() + 1 })
  const [schedule, setSchedule] = useState<MonthSchedule | null>(null)
  // 上個月的班表：產生、驗證、調班都要接著它的月底往下算（跨月連上天數、相鄰同哨、假日交替）
  const [prevSchedule, setPrevSchedule] = useState<MonthSchedule | null>(null)
  // 下個月已存的班表：改這個月時先算下個月月初會不會因此違規，會的話先講
  const [nextSchedule, setNextSchedule] = useState<MonthSchedule | null>(null)
  const [swapRequests, setSwapRequestsState] = useState<SwapRequest[]>([])
  const [selectedCell, setSelectedCell] = useState<SelectedCell | null>(null)
  const [injectedViolations, setInjectedViolations] = useState<Violation[]>([])
  // API 回來的國定假日（含失敗時的退路）；API 一次給一整年，所以換年份才重抓
  const [loadedCalendar, setLoadedCalendar] = useState<CalendarData | null>(null)
  const [calendarReloadKey, setCalendarReloadKey] = useState(0)

  const [view, setView] = useState<View>('matrix')
  const [theme, setTheme] = useState<Theme>('light')
  const [density, setDensity] = useState<Density>('cozy')
  const [tweaksOpen, setTweaksOpen] = useState(false)

  const [initialDev] = useState(loadDevState)
  const [devMode, setDevMode] = useState(initialDev.devMode)
  const [simulatedToday, setSimulatedToday] = useState<SimulatedToday | null>(initialDev.simulated)
  const [solverAttempts, setSolverAttempts] = useState(500)

  const effSimulatedToday = devMode ? simulatedToday : null

  // Apply theme
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  // 載入國定假日：開啟時、換到別的年份時、按「重試」時
  useEffect(() => {
    let cancelled = false
    loadCalendar(month.year).then(data => {
      if (!cancelled) setLoadedCalendar(data)
    })
    return () => { cancelled = true }
  }, [month.year, calendarReloadKey])

  // 換月份（含第一次開啟）時，在畫面更新前就載入那個月的資料
  const monthKey = `${month.year}-${month.month}`
  const [loadedMonthKey, setLoadedMonthKey] = useState<string | null>(null)
  if (loadedMonthKey !== monthKey) {
    setLoadedMonthKey(monthKey)
    setSchedule(getSchedule(month.year, month.month))
    const pm = prevMonthOf(month.year, month.month)
    setPrevSchedule(getSchedule(pm.year, pm.month))
    const nm = nextMonthOf(month.year, month.month)
    setNextSchedule(getSchedule(nm.year, nm.month))
    setSwapRequestsState(getSwapRequests(month.year, month.month))
    setSelectedCell(null)
  }

  // 開發模式的「模擬今天」存進 localStorage，重新整理後還在
  useEffect(() => {
    if (devMode && simulatedToday) {
      const t = `${simulatedToday.year}-${String(simulatedToday.month).padStart(2, '0')}-${String(simulatedToday.dom).padStart(2, '0')}`
      setDevTestState({ enabled: true, today: t })
    } else {
      setDevTestState({
        enabled: false,
        today: simulatedToday
          ? `${simulatedToday.year}-${String(simulatedToday.month).padStart(2, '0')}-${String(simulatedToday.dom).padStart(2, '0')}`
          : '',
      })
    }
  }, [devMode, simulatedToday])

  function setGuards(g: Guard[]) {
    setGuardsState(g)
    saveGuards(g)
  }

  function setPosts(p: Post[]) {
    setPostsState(p)
    savePosts(p)
  }

  function toggleTheme() {
    setTheme(t => (t === 'light' ? 'dark' : 'light'))
  }

  function onPrevMonth() {
    setMonth(m => {
      let mm = m.month - 1
      let yy = m.year
      if (mm < 1) { mm = 12; yy -= 1 }
      return { year: yy, month: mm }
    })
  }
  function onNextMonth() {
    setMonth(m => {
      let mm = m.month + 1
      let yy = m.year
      if (mm > 12) { mm = 1; yy += 1 }
      return { year: yy, month: mm }
    })
  }

  function retryCalendar() {
    setLoadedCalendar(null)
    setCalendarReloadKey(k => k + 1)
  }

  function onRegenerate() {
    const activeG = guards.filter(g => g.active)
    // 假日還在載入（第一次開、也沒有快取）時不排，免得補假被排成平日班
    if (activeG.length === 0 || !calendar) return
    // 有上個月的班表就接著它排：例如 11/26–11/30 連上 5 天的人，12/1 最多再上 1 天
    const pm = prevMonthOf(month.year, month.month)
    const prev = getSchedule(pm.year, pm.month)
    const carryOver = prev && prev.days.length > 0 ? buildCarryOver(prev) : undefined
    setPrevSchedule(prev)
    // 下個月已經排好的話，盡量排成不會讓下個月月初違規的樣子
    const nm = nextMonthOf(month.year, month.month)
    const next = getSchedule(nm.year, nm.month)
    setNextSchedule(next)
    const result = generateSchedule(month.year, month.month, activeG, posts, holidays, {
      attempts: solverAttempts,
      carryOver,
      nextMonth: next,
    })
    if (result.days.length > 0) {
      const added = addedNextMonthViolations(schedule, result, next, posts, activeG.map(g => g.id))
      if (added.length > 0 && !window.confirm(
        `重新產生後，${summarizeNextMonth(added, nm.month, activeG)}。\n\n` +
        `仍要套用嗎？（按「取消」維持目前的 ${month.month} 月班表）`
      )) return
      saveSchedule(result)
      setSchedule(result)
      setInjectedViolations([])
      setSelectedCell(null)
    } else {
      alert(carryOver
        ? `接上 ${pm.month} 月底的班之後，${month.month} 月找不到不違規的排法。請先調整 ${pm.month} 月月底的班（例如讓月底連上很多天的人休一天），再重新產生。`
        : `${month.month} 月找不到不違規的排法，請確認人員數量與哨點設定。`)
    }
  }

  function onRunScenario(kind: 'inject' | 'clear') {
    if (kind === 'clear') {
      setInjectedViolations([])
      return
    }
    if (!schedule) return
    const first = guards[0]
    const day = schedule.days[1]
    if (!first || !day) return
    setInjectedViolations([
      {
        date: day.date,
        guardId: first.id,
        type: 'consecutive_post',
        message: '模擬違規：示範用',
      },
    ])
  }

  function onExport(fmt: 'csv' | 'xlsx' | 'json') {
    alert(`匯出 ${fmt.toUpperCase()}（原型示範）`)
  }

  function handleSwapApplied(newSchedule: MonthSchedule, record: SwapRequest) {
    saveSchedule(newSchedule)
    setSchedule(newSchedule)
    appendSwapRequest(record)
    setSwapRequestsState(getSwapRequests(record.year, record.month))
    setSelectedCell(null)
  }

  const activeGuards = guards.filter(g => g.active)
  // API 還沒回來時先用上次存的；兩者都沒有就是 null（載入中）
  const calendar: CalendarData | null =
    loadedCalendar?.year === month.year ? loadedCalendar : getUsableCachedCalendar(month.year)
  const holidays = calendar?.holidays ?? []
  const holidaysMissing = calendar?.source === 'manual'
  // 班表若是在還沒有假日資料時產生的（例如 12/25 被排成平日班），提醒重新產生
  const holidayMismatches =
    schedule && calendar && !holidaysMissing &&
    schedule.year === month.year && schedule.month === month.month
      ? findHolidayMismatches(schedule, calendar.holidays)
      : []
  const mismatchText = (shouldBeHoliday: boolean) =>
    holidayMismatches
      .filter(m => m.shouldBeHoliday === shouldBeHoliday)
      .map(m => {
        const name = calendar?.holidayNames[m.date]
        return `${m.date.slice(5).replace('-', '/')}${name ? `（${name}）` : ''}`
      })
      .join('、')

  const hours: Record<string, number> = useMemo(() => {
    const h: Record<string, number> = {}
    for (const g of activeGuards) {
      h[g.id] = schedule ? calcMonthlyHours(g.id, schedule, posts) : 0
    }
    return h
  }, [schedule, activeGuards, posts])

  const postCounts: Record<string, Record<PostId, number>> = useMemo(() => {
    const res: Record<string, Record<PostId, number>> = {}
    for (const g of activeGuards) {
      res[g.id] = schedule
        ? calcPostCounts(g.id, schedule)
        : { A: 0, B: 0, C: 0, D: 0, E: 0, F: 0, G: 0 }
    }
    return res
  }, [schedule, activeGuards])

  const carryIn: MonthContext | undefined = useMemo(
    () => (prevSchedule && prevSchedule.days.length > 0 ? buildCarryOver(prevSchedule) : undefined),
    [prevSchedule]
  )

  const realViolations: Violation[] = useMemo(() => {
    if (!schedule) return []
    return validateSchedule(schedule, posts, activeGuards.map(g => g.id), carryIn)
  }, [schedule, posts, activeGuards, carryIn])

  // 下個月月初因為接這個月月底才違規的（在這個月也看得到，不用切過去才發現）
  const nextMonthNum = nextMonthOf(month.year, month.month).month
  const nextCarryViolations: Violation[] = useMemo(
    () => carryViolations(schedule, nextSchedule, posts, activeGuards.map(g => g.id)),
    [schedule, nextSchedule, posts, activeGuards]
  )

  const allViolations = useMemo(
    () => [...realViolations, ...injectedViolations],
    [realViolations, injectedViolations]
  )

  const displayViolations = useMemo(
    () => toDisplayViolations(allViolations, activeGuards),
    [allViolations, activeGuards]
  )

  const audits = useMemo(() => {
    if (!schedule) return []
    return buildAuditRows(schedule, posts, activeGuards.map(g => g.id), allViolations)
  }, [schedule, posts, activeGuards, allViolations])

  const violationKeys = useMemo(() => {
    const s = new Set<string>()
    for (const v of allViolations) {
      if (v.date) s.add(`${v.guardId}:${v.date}`)
    }
    return s
  }, [allViolations])

  const hourVals = Object.values(hours)
  const hoursSpread = hourVals.length ? Math.max(...hourVals) - Math.min(...hourVals) : 0

  const maxPostSpread = useMemo(() => {
    let max = 0
    for (const p of ALL_POST_IDS) {
      const vs = activeGuards.map(g => postCounts[g.id]?.[p] ?? 0)
      if (!vs.length) continue
      const sp = Math.max(...vs) - Math.min(...vs)
      if (sp > max) max = sp
    }
    return max
  }, [activeGuards, postCounts])

  const previewKeys = new Set<string>()

  return (
    <div className="app" data-density={density}>
      <Topbar
        page={page}
        setPage={setPage}
        month={month}
        view={view} setView={setView}
        theme={theme} toggleTheme={toggleTheme}
        onPrevMonth={onPrevMonth}
        onNextMonth={onNextMonth}
        onExport={onExport}
        onRegenerate={onRegenerate}
        regenerateDisabled={!calendar}
      />

      {page === 'settings' ? (
        <SettingsPage guards={guards} setGuards={setGuards} posts={posts} setPosts={setPosts} />
      ) : page === 'dev' ? (
        <DevPage
          devMode={devMode}
          setDevMode={setDevMode}
          simulatedToday={simulatedToday}
          setSimulatedToday={setSimulatedToday}
          solverAttempts={solverAttempts}
          setSolverAttempts={setSolverAttempts}
          onRunScenario={onRunScenario}
        />
      ) : (
        <div className="app-body">
          <div className="main-col">
            {effSimulatedToday && (
              <div className="sim-today-banner">
                <span>🧪 開發模式：模擬今天 =</span>
                <span className="mono">
                  {effSimulatedToday.year}-
                  {String(effSimulatedToday.month).padStart(2, '0')}-
                  {String(effSimulatedToday.dom).padStart(2, '0')}
                </span>
              </div>
            )}

            {!calendar && (
              <div className="notice-banner info">
                正在載入 {month.year} 年國定假日…
              </div>
            )}

            {holidaysMissing && (
              <div className="notice-banner warn" role="alert">
                <span>
                  ⚠ 沒載到 {month.year} 年國定假日（假日資料網站連不上，或還沒公布這一年）。
                  目前只有週六、週日算假日，像國慶補假這種平日放假的日子會被排成平日班。
                </span>
                <button className="btn" onClick={retryCalendar}>重試</button>
              </div>
            )}

            {holidayMismatches.length > 0 && (
              <div className="notice-banner warn" role="alert">
                <span>
                  ⚠ 這個月的班表跟國定假日對不上：
                  {mismatchText(true) && <>{mismatchText(true)} 在班表裡是平日班。</>}
                  {mismatchText(false) && <>{mismatchText(false)} 在班表裡是假日班。</>}
                  按上方「產生排班」重新產生就會套用（會蓋掉這個月已套用的調班）。
                </span>
              </div>
            )}

            {nextCarryViolations.length > 0 && (
              <div className="notice-banner warn" role="alert">
                <span>
                  ⚠ {summarizeNextMonth(nextCarryViolations, nextMonthNum, activeGuards, '月初有')}。
                  這些是接這個月月底才違規的：調整這個月月底的班，或到 {nextMonthNum} 月重新產生、調班都可以解。
                </span>
              </div>
            )}

            {!schedule ? (
              <div className="main-card">
                <div className="swap-empty" style={{ padding: 64 }}>
                  <div className="icon" style={{ color: 'var(--ink-3)' }}><Icon.Table /></div>
                  <div>
                    {activeGuards.length === 0
                      ? '請先到設定頁新增人員'
                      : '本月尚未產生排班，點擊上方「產生排班」開始'}
                  </div>
                </div>
              </div>
            ) : (
              <>
                <OverviewBar
                  schedule={schedule}
                  guards={activeGuards}
                  posts={posts}
                  violationsCount={allViolations.length}
                  hours={hours}
                  postCounts={postCounts}
                  hoursSpread={hoursSpread}
                  maxPostSpread={maxPostSpread}
                />

                {view === 'matrix' ? (
                  <Matrix
                    schedule={schedule}
                    guards={activeGuards}
                    posts={posts}
                    hours={hours}
                    violationKeys={violationKeys}
                    selectedCell={selectedCell}
                    setSelectedCell={setSelectedCell}
                    previewKeys={previewKeys}
                    simulatedToday={effSimulatedToday}
                  />
                ) : (
                  <CalendarView
                    schedule={schedule}
                    guards={activeGuards}
                    violationKeys={violationKeys}
                    selectedCell={selectedCell}
                    setSelectedCell={setSelectedCell}
                  />
                )}

                <ViolationAudit violations={displayViolations} audits={audits} />

                {swapRequests.length > 0 && (
                  <div className="main-card">
                    <div className="main-card-header">
                      <h2>調班紀錄 · 本月 {swapRequests.length} 筆</h2>
                    </div>
                    <div style={{ padding: '8px 16px 16px' }}>
                      {[...swapRequests]
                        .sort((a, b) => b.appliedAt.localeCompare(a.appliedAt))
                        .map(r => {
                          const borrower = guards.find(g => g.id === r.borrowerId)
                          const sub = guards.find(g => g.id === r.substituteId)
                          return (
                            <div key={r.id} style={{
                              display: 'flex', alignItems: 'center', gap: 12,
                              padding: '10px 12px', borderBottom: '1px solid var(--line-soft)',
                              fontSize: 13,
                            }}>
                              <span style={{ color: 'var(--ink-3)' }} className="mono">
                                {r.appliedAt.slice(0, 10)}
                              </span>
                              <span><strong>{borrower?.name}</strong> 借 <span className="mono">{r.borrowDate.slice(5)}</span> · {r.borrowPostId} 哨</span>
                              <Icon.Swap />
                              <span><strong>{sub?.name}</strong> 還 <span className="mono">{r.paybackDate.slice(5)}</span> · {r.paybackPostId} 哨</span>
                            </div>
                          )
                        })}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {schedule && (
        <SwapDrawer
          schedule={schedule}
          guards={activeGuards}
          posts={posts}
          holidays={holidays}
          carryIn={carryIn}
          nextSchedule={nextSchedule}
          selectedCell={selectedCell}
          setSelectedCell={setSelectedCell}
          simulatedToday={effSimulatedToday}
          onApply={handleSwapApplied}
        />
      )}

      <TweaksPanel
        visible={tweaksOpen}
        onClose={() => setTweaksOpen(false)}
        view={view} setView={setView}
        theme={theme} toggleTheme={toggleTheme}
        density={density} setDensity={setDensity}
      />

      <button
        className="tweaks-fab visible btn"
        style={{ position: 'fixed', right: 20, bottom: 20, zIndex: 40 }}
        onClick={() => setTweaksOpen(v => !v)}
      >
        <Icon.Settings /> Tweaks
      </button>
    </div>
  )
}
