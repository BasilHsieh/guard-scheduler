import { useCallback, useEffect, useMemo, useState } from 'react'
import type { MonthSchedule, Guard, Post, PostId, SwapRequest } from '../../types'
import { Icon } from '../../ui/icons'
import { postHours, dowLabelOf, dom, getAssignment } from '../../ui/helpers'
import {
  resolveSwap, makeSwapRequest, findSwapSuggestions, findSwapConflicts, describeConflict,
  type SwapInput, type SwapResult,
} from '../../lib/swap'
import type { MonthContext } from '../../lib/scheduler'
import { addedNextMonthViolations, describeNextMonthViolation, nextMonthOf } from '../../lib/nextMonth'

interface SelectedCell {
  guardId: string
  date: string
  postId: PostId
}

interface Props {
  schedule: MonthSchedule
  guards: Guard[]
  posts: Post[]
  holidays: string[]
  /** 上個月月底的狀態；有上月班表時傳入，調班才會擋下跟上月底接起來的違規 */
  carryIn?: MonthContext
  /** 下個月已存的班表；有傳時調班優先不讓下個月月初違規，避不開就先警告 */
  nextSchedule?: MonthSchedule | null
  selectedCell: SelectedCell | null
  setSelectedCell: (c: SelectedCell | null) => void
  simulatedToday?: { year: number; month: number; dom: number } | null
  onApply: (newSchedule: MonthSchedule, record: SwapRequest) => void
  onPreviewChange?: (p: { substituteId: string | null; paybackDate: string | null } | null) => void
}

// 淺層模擬 — 只換借班+還班兩格，用於預覽工時 & 差距（不做 CSP 求解）
function simulateSwapShallow(
  schedule: MonthSchedule,
  borrowDate: string,
  requesterId: string,
  substituteId: string,
  paybackDate: string | null,
): MonthSchedule {
  return {
    ...schedule,
    days: schedule.days.map(d => {
      if (d.date === borrowDate) {
        const borrowerAssign = d.assignments.find(a => a.guardId === requesterId)
        const borrowPost = borrowerAssign?.postId ?? null
        return {
          ...d,
          assignments: d.assignments.map(a => {
            if (a.guardId === requesterId) return { ...a, postId: null }
            if (a.guardId === substituteId) return { ...a, postId: borrowPost }
            return a
          }),
        }
      }
      if (paybackDate && d.date === paybackDate) {
        const subAssign = d.assignments.find(a => a.guardId === substituteId)
        const paybackPost = subAssign?.postId ?? null
        return {
          ...d,
          assignments: d.assignments.map(a => {
            if (a.guardId === substituteId) return { ...a, postId: null }
            if (a.guardId === requesterId) return { ...a, postId: paybackPost }
            return a
          }),
        }
      }
      return d
    }),
  }
}

function calcHours(schedule: MonthSchedule, posts: Post[], guards: Guard[]): Record<string, number> {
  const h: Record<string, number> = {}
  for (const g of guards) h[g.id] = 0
  for (const d of schedule.days) {
    for (const a of d.assignments) {
      if (a.postId) h[a.guardId] = (h[a.guardId] ?? 0) + postHours(posts, a.postId)
    }
  }
  return h
}

export default function SwapDrawer(p: Props) {
  const {
    schedule, guards, posts, holidays, carryIn, nextSchedule,
    selectedCell, setSelectedCell, simulatedToday,
    onApply, onPreviewChange,
  } = p

  const [substituteId, setSubstituteId] = useState<string | null>(null)
  const [paybackDate, setPaybackDate] = useState<string | null>(null)
  const [applying, setApplying] = useState(false)
  const [failMessage, setFailMessage] = useState<string | null>(null)
  const open = !!selectedCell

  const cellKey = selectedCell ? `${selectedCell.guardId}:${selectedCell.date}` : null

  // 切格時重置
  const [formCellKey, setFormCellKey] = useState(cellKey)
  if (formCellKey !== cellKey) {
    setFormCellKey(cellKey)
    setSubstituteId(null)
    setPaybackDate(null)
    setFailMessage(null)
  }

  // Esc 關閉
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelectedCell(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, setSelectedCell])

  // preview 通知
  useEffect(() => {
    onPreviewChange?.(selectedCell ? { substituteId, paybackDate } : null)
  }, [selectedCell, substituteId, paybackDate, onPreviewChange])

  const borrowDay = selectedCell ? schedule.days.find(d => d.date === selectedCell.date) : null
  const requester = selectedCell ? guards.find(g => g.id === selectedCell.guardId) : null
  const borrowHours = selectedCell ? postHours(posts, selectedCell.postId) : 0

  const substitutes = useMemo(() => {
    if (!selectedCell || !borrowDay) return []
    return guards.filter(g => {
      if (g.id === selectedCell.guardId) return false
      const a = borrowDay.assignments.find(x => x.guardId === g.id)
      return !a?.postId
    })
  }, [selectedCell, borrowDay, guards])

  const now = simulatedToday ?? (() => {
    const n = new Date()
    return { year: n.getFullYear(), month: n.getMonth() + 1, dom: n.getDate() }
  })()

  const { year: nowYear, month: nowMonth, dom: nowDom } = now
  const isPastDate = useCallback((date: string) => {
    if (schedule.year !== nowYear) return schedule.year < nowYear
    if (schedule.month !== nowMonth) return schedule.month < nowMonth
    return dom(date) < nowDom
  }, [schedule.year, schedule.month, nowYear, nowMonth, nowDom])

  const paybackCandidates = useMemo(() => {
    if (!selectedCell || !substituteId) return []
    return schedule.days.filter(d => {
      if (d.date === selectedCell.date) return false
      if (isPastDate(d.date)) return false
      const reqA = d.assignments.find(a => a.guardId === selectedCell.guardId)
      if (reqA?.postId) return false
      const subA = d.assignments.find(a => a.guardId === substituteId)
      if (!subA?.postId) return false
      if (postHours(posts, subA.postId) !== borrowHours) return false
      return true
    })
  }, [selectedCell, substituteId, schedule, posts, borrowHours, isPastDate])

  const scoredCandidates = useMemo(() => {
    if (!selectedCell || !substituteId) return []
    const hoursBefore = calcHours(schedule, posts, guards)
    const spreadBefore = Math.max(...Object.values(hoursBefore)) - Math.min(...Object.values(hoursBefore))
    return paybackCandidates.map(d => {
      const sim = simulateSwapShallow(schedule, selectedCell.date, selectedCell.guardId, substituteId, d.date)
      const hoursAfter = calcHours(sim, posts, guards)
      const spreadAfter = Math.max(...Object.values(hoursAfter)) - Math.min(...Object.values(hoursAfter))
      const substitutePost = d.assignments.find(a => a.guardId === substituteId)?.postId ?? null
      const input: SwapInput | null = substitutePost ? {
        baseline: schedule,
        borrowDate: selectedCell.date,
        borrowerId: selectedCell.guardId,
        borrowPostId: selectedCell.postId,
        substituteId,
        paybackDate: d.date,
        paybackPostId: substitutePost,
        carryIn,
        nextMonth: nextSchedule,
      } : null
      // 注定違規的組合不用試；其餘先用快速搜尋估改動格數（選定後套用時會再完整找一次）
      const conflicts = input ? findSwapConflicts(input, posts) : []
      const quick = input && conflicts.length === 0
        ? resolveSwap(input, guards, posts, holidays, { maxDepth: 8, beamWidth: 60 })
        : null
      return {
        day: d,
        spreadAfter,
        spreadBefore,
        delta: spreadAfter - spreadBefore,
        conflicts,
        hasNewViolation: conflicts.length > 0,
        changedCells: quick?.ok ? quick.changedCells ?? null : null,
        nextMonthAdded: quick?.ok ? quick.nextMonthAdded ?? 0 : 0,
        substitutePost,
      }
    })
  }, [selectedCell, substituteId, paybackCandidates, schedule, posts, guards, holidays, carryIn, nextSchedule])

  const impact = useMemo(() => {
    if (!selectedCell || !substituteId) return null
    const before = schedule
    const after = simulateSwapShallow(before, selectedCell.date, selectedCell.guardId, substituteId, paybackDate)
    const hoursBefore = calcHours(before, posts, guards)
    const hoursAfter = calcHours(after, posts, guards)
    const hbArr = Object.values(hoursBefore)
    const haArr = Object.values(hoursAfter)
    const spreadBefore = Math.max(...hbArr) - Math.min(...hbArr)
    const spreadAfter = Math.max(...haArr) - Math.min(...haArr)
    const selected = scoredCandidates.find(c => c.day.date === paybackDate)
    return {
      requesterBefore: hoursBefore[selectedCell.guardId],
      requesterAfter: hoursAfter[selectedCell.guardId],
      substituteBefore: hoursBefore[substituteId],
      substituteAfter: hoursAfter[substituteId],
      spreadBefore,
      spreadAfter,
      newViolations: (selected?.conflicts ?? []).map(c => describeConflict(c, guards)),
    }
  }, [selectedCell, substituteId, paybackDate, schedule, posts, guards, scoredCandidates])

  const paybackPostId = (paybackDate && substituteId && selectedCell)
    ? getAssignment(schedule, paybackDate, substituteId)
    : null
  // 選定還班日後先完整求解一次，預覽改動格數；套用時直接用這個結果
  const preview: SwapResult | null = useMemo(() => {
    if (!selectedCell || !substituteId || !paybackDate || !paybackPostId) return null
    return resolveSwap(
      {
        baseline: schedule,
        borrowDate: selectedCell.date,
        borrowerId: selectedCell.guardId,
        borrowPostId: selectedCell.postId,
        substituteId,
        paybackDate,
        paybackPostId,
        carryIn,
        nextMonth: nextSchedule,
      },
      guards, posts, holidays,
    )
  }, [selectedCell, substituteId, paybackDate, paybackPostId, schedule, guards, posts, holidays, carryIn, nextSchedule])

  // 套用後下個月月初會多出的違規（調班找不到避開的改法時才會有）
  const nextMonthNum = nextMonthOf(schedule.year, schedule.month).month
  const nextAdded = useMemo(
    () => preview?.ok && preview.schedule
      ? addedNextMonthViolations(schedule, preview.schedule, nextSchedule ?? null, posts, guards.map(g => g.id))
      : [],
    [preview, schedule, nextSchedule, posts, guards]
  )

  // 這組不行時，改找同一天借班的其他代班人／還班日
  const suggestions = useMemo(() => {
    if (!selectedCell || !preview || preview.ok) return []
    if (preview.reason !== 'no_solution' && preview.reason !== 'locked_conflict') return []
    return findSwapSuggestions(
      {
        baseline: schedule,
        borrowDate: selectedCell.date,
        borrowerId: selectedCell.guardId,
        borrowPostId: selectedCell.postId,
        carryIn,
        nextMonth: nextSchedule,
      },
      guards, posts, holidays, 3,
      date => !isPastDate(date),
    )
  }, [preview, selectedCell, schedule, guards, posts, holidays, carryIn, nextSchedule, isPastDate])

  const canApply = !!(selectedCell && substituteId && paybackDate && paybackPostId && preview?.ok && !applying)

  const spreadVerdict: 'ok' | 'same' | 'warn' | 'bad' | null = !impact ? null
    : impact.spreadAfter < impact.spreadBefore ? 'ok'
    : impact.spreadAfter === impact.spreadBefore ? 'same'
    : impact.spreadAfter > 12 ? 'bad' : 'warn'

  const hasNewViolation = !!impact && impact.newViolations.length > 0

  function handleApply() {
    if (!selectedCell || !substituteId || !paybackDate || !paybackPostId) return
    setApplying(true)
    setFailMessage(null)
    try {
      if (preview?.ok && preview.schedule) {
        const record = makeSwapRequest({
          baseline: schedule,
          borrowDate: selectedCell.date,
          borrowerId: selectedCell.guardId,
          borrowPostId: selectedCell.postId,
          substituteId,
          paybackDate,
          paybackPostId,
        })
        onApply(preview.schedule, record)
        setSelectedCell(null)
      } else {
        setFailMessage(preview?.message ?? '無法套用調班')
      }
    } finally {
      setApplying(false)
    }
  }

  return (
    <>
      <div className={`swap-backdrop ${open ? 'open' : ''}`} onClick={() => setSelectedCell(null)} />
      <aside className={`swap-drawer ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div className="swap-drawer-header">
          <div style={{ flex: 1 }}>
            <h2>調班精靈</h2>
            <div className="sub">點矩陣上其他格可直接切換 · Esc 關閉</div>
          </div>
          <button className="close-btn" onClick={() => setSelectedCell(null)} aria-label="關閉">
            <Icon.Close />
          </button>
        </div>

        <div className="swap-drawer-body">
          {open && selectedCell && borrowDay && requester && (
            <>
              {/* Step 1 */}
              <div className="swap-step">
                <div className="swap-step-title"><span className="num">1</span>借班格（已選）</div>
                <div className="swap-borrow-card">
                  <div className="date mono">
                    {selectedCell.date}
                    <br />
                    <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--ink-3)' }}>
                      {dowLabelOf(selectedCell.date)}{borrowDay.isHoliday ? '・假' : ''}
                    </span>
                  </div>
                  <div className="desc">
                    <strong>{requester.name}</strong> 原值 <strong>{selectedCell.postId}</strong> 哨
                    <span className="mono">（{borrowHours}h）</span>
                  </div>
                  <span className="legend-chip">
                    <span className="dot" style={{ background: `var(--post-${selectedCell.postId}-bg)` }} />
                    <span className="label mono">{selectedCell.postId}</span>
                  </span>
                </div>
              </div>

              {/* Step 2 */}
              <div className="swap-step">
                <div className="swap-step-title"><span className="num">2</span>代班人（當天休息的人）</div>
                {substitutes.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>這天沒有人休息可代班。</div>
                ) : (
                  <div className="sub-chip-group">
                    {substitutes.map(s => (
                      <button
                        key={s.id}
                        className={`sub-chip ${substituteId === s.id ? 'active' : ''}`}
                        onClick={() => setSubstituteId(s.id)}
                      >
                        {s.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Step 3 */}
              {substituteId && (
                <div className="swap-step">
                  <div className="swap-step-title">
                    <span className="num">3</span>還班日（需同工時 {borrowHours}h）
                  </div>
                  {scoredCandidates.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--danger)' }}>找不到可行還班日，建議換代班人。</div>
                  ) : (
                    <div className="payback-list" style={{ maxHeight: 220 }}>
                      {(() => {
                        // 「最佳」只從不會害下個月月初違規的裡面挑；全部都會才從全部挑
                        const clean = scoredCandidates.filter(s => s.changedCells !== null && s.nextMonthAdded === 0)
                        const pool = clean.length ? clean : scoredCandidates
                        const counts = pool
                          .map(s => s.changedCells)
                          .filter((n): n is number => n !== null)
                        const minChanged = counts.length ? Math.min(...counts) : null
                        return scoredCandidates.map(s => {
                          const p = s.substitutePost
                          const isBest = minChanged !== null && s.changedCells === minChanged && pool.includes(s)
                          return (
                            <div
                              key={s.day.date}
                              className={`payback-row ${paybackDate === s.day.date ? 'active' : ''}`}
                              style={s.hasNewViolation ? { opacity: 0.55 } : undefined}
                              title={s.hasNewViolation ? s.conflicts.map(c => describeConflict(c, guards)).join('\n') : undefined}
                              onClick={() => { setPaybackDate(s.day.date); setFailMessage(null) }}
                            >
                              <span className="d">{s.day.date.slice(5)} {dowLabelOf(s.day.date)}</span>
                              <span style={{ fontSize: 11, color: 'var(--ink-3)', display: 'flex', alignItems: 'center', gap: 6 }}>
                                {s.day.isHoliday ? '假日 · ' : ''}
                                {s.hasNewViolation ? (
                                  <span style={{ color: 'var(--danger)', fontWeight: 600 }}>⚠ 這組本身會違規</span>
                                ) : s.changedCells !== null ? (
                                  <>
                                    改 <span className="mono" style={{ fontWeight: 600, color: 'var(--ink-2)' }}>{s.changedCells}</span> 格
                                    {s.nextMonthAdded > 0 && (
                                      <span style={{ color: 'var(--warn)', fontWeight: 600 }}>
                                        · {nextMonthNum} 月多 {s.nextMonthAdded} 個違規
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  <span style={{ color: 'var(--warn)' }}>較難調整</span>
                                )}
                                {isBest && !s.hasNewViolation && (
                                  <span style={{
                                    fontSize: 9, fontWeight: 700, letterSpacing: '0.04em',
                                    padding: '1px 5px', borderRadius: 3,
                                    background: 'var(--ok-soft)', color: 'var(--ok)',
                                  }}>最佳</span>
                                )}
                              </span>
                              {p && (
                                <span
                                  className={`p post-${p}`}
                                  style={{ background: `var(--post-${p}-bg)`, color: `var(--post-${p}-ink)` }}
                                >{p}</span>
                              )}
                            </div>
                          )
                        })
                      })()}
                    </div>
                  )}
                </div>
              )}

              {/* 影響預覽 */}
              {impact && (
                <div className="impact-block">
                  <div className="impact-head">
                    調班影響預覽
                    {hasNewViolation ? (
                      <span className="verdict bad">這組本身會違規</span>
                    ) : preview && !preview.ok ? (
                      <span className="verdict bad">找不到調法</span>
                    ) : preview?.ok && nextAdded.length > 0 ? (
                      <span className="verdict warn">改動 {preview.changedCells} 格・{nextMonthNum} 月多 {nextAdded.length} 個違規</span>
                    ) : preview?.ok ? (
                      <span className="verdict ok">改動 {preview.changedCells} 格・零新增違規</span>
                    ) : spreadVerdict === 'ok' ? (
                      <span className="verdict ok">工時更平均</span>
                    ) : spreadVerdict === 'warn' ? (
                      <span className="verdict warn">工時差距變大</span>
                    ) : spreadVerdict === 'bad' ? (
                      <span className="verdict bad">工時差距超標</span>
                    ) : (
                      <span className="verdict" style={{ background: 'var(--bg-inset)', color: 'var(--ink-3)' }}>無變化</span>
                    )}
                  </div>

                  <div className="impact-rows">
                    <div className="impact-row">
                      <span className="lbl">{requester.name} 月工時</span>
                      <span className="delta">
                        <span className="from mono">{impact.requesterBefore}h</span>
                        <span className="arrow">→</span>
                        <span className="to mono">{impact.requesterAfter}h</span>
                      </span>
                      <span className={`badge ${impact.requesterAfter - impact.requesterBefore < 0 ? 'down' : impact.requesterAfter - impact.requesterBefore > 0 ? 'up' : 'same'}`}>
                        {impact.requesterAfter - impact.requesterBefore > 0 ? '+' : ''}
                        {impact.requesterAfter - impact.requesterBefore}h
                      </span>
                    </div>
                    <div className="impact-row">
                      <span className="lbl">
                        {guards.find(g => g.id === substituteId)?.name} 月工時
                      </span>
                      <span className="delta">
                        <span className="from mono">{impact.substituteBefore}h</span>
                        <span className="arrow">→</span>
                        <span className="to mono">{impact.substituteAfter}h</span>
                      </span>
                      <span className={`badge ${impact.substituteAfter - impact.substituteBefore < 0 ? 'down' : impact.substituteAfter - impact.substituteBefore > 0 ? 'up' : 'same'}`}>
                        {impact.substituteAfter - impact.substituteBefore > 0 ? '+' : ''}
                        {impact.substituteAfter - impact.substituteBefore}h
                      </span>
                    </div>
                    <div className="impact-row">
                      <span className="lbl">團隊工時差距</span>
                      <span className="delta">
                        <span className="from mono">{impact.spreadBefore}h</span>
                        <span className="arrow">→</span>
                        <span className="to mono">{impact.spreadAfter}h</span>
                      </span>
                      <span className={`badge ${
                        impact.spreadAfter < impact.spreadBefore ? 'down'
                        : impact.spreadAfter > impact.spreadBefore ? 'up' : 'same'
                      }`}>
                        {impact.spreadAfter > impact.spreadBefore ? '+' : ''}
                        {impact.spreadAfter - impact.spreadBefore}h
                      </span>
                    </div>
                    {preview?.ok && preview.changedCells !== undefined && (
                      <div className="impact-row">
                        <span className="lbl">班表改動</span>
                        <span style={{ fontSize: 11 }}>
                          借班、還班 4 格
                          {preview.changedCells > 4 ? `，另外為了守住規則調整其他 ${preview.changedCells - 4} 格` : '，其他人的班都不動'}
                        </span>
                        <span />
                      </div>
                    )}
                    {!paybackDate && (
                      <div className="impact-row" style={{ color: 'var(--ink-3)', fontStyle: 'italic' }}>
                        <span className="lbl">還班日</span>
                        <span style={{ fontSize: 11 }}>尚未選擇 — 選完後會更新影響</span>
                        <span />
                      </div>
                    )}
                  </div>

                  {nextAdded.length > 0 && (
                    <div className="impact-warn">
                      <div className="title">
                        ⚠ 套用後，{nextMonthNum} 月班表會多 {nextAdded.length} 個違規（{schedule.month} 月本身沒有新增違規）
                      </div>
                      <ul>
                        {nextAdded.map((v, i) => (
                          <li key={i}>{describeNextMonthViolation(v, guards)}</li>
                        ))}
                      </ul>
                      <div style={{ fontSize: 12 }}>
                        找不到同時顧到 {nextMonthNum} 月的調法。可以換代班人或還班日；
                        仍要套用的話，之後到 {nextMonthNum} 月重新產生或調班修掉。
                      </div>
                    </div>
                  )}

                  {hasNewViolation && (
                    <div className="impact-warn">
                      <div className="title">⚠ 這組調班本身就會違規，怎麼調都救不回來</div>
                      <ul>
                        {impact.newViolations.map((v, i) => (
                          <li key={i}>{v}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {(failMessage || (preview && !preview.ok && preview.reason !== 'locked_conflict')) && (
                <div className="impact-block">
                  <div className="impact-warn">
                    <div className="title">⚠ 無法套用</div>
                    <div style={{ fontSize: 12 }}>{failMessage ?? preview?.message}</div>
                  </div>
                </div>
              )}

              {suggestions.length > 0 && (
                <div className="impact-block">
                  <div className="impact-warn">
                    {suggestions.length > 0 && (
                      <>
                        <div className="title">可行的替代組合：</div>
                        <ul>
                          {suggestions.map((s, i) => (
                            <li key={i} style={{ cursor: 'pointer' }} onClick={() => {
                              setSubstituteId(s.substituteId)
                              setPaybackDate(s.paybackDate)
                              setFailMessage(null)
                            }}>
                              <strong>{guards.find(g => g.id === s.substituteId)?.name}</strong>
                              {' · 還班 '}<span className="mono">{s.paybackDate.slice(5)}</span>
                              {' · '}<span className="mono">{s.paybackPostId}</span> 哨
                              {' · 改 '}<span className="mono">{s.changedCells}</span> 格
                              {s.nextMonthAdded > 0 && ` · ${nextMonthNum} 月多 ${s.nextMonthAdded} 個違規`}
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="swap-drawer-footer">
          <button className="btn ghost" onClick={() => setSelectedCell(null)}>取消</button>
          <div style={{ flex: 1 }} />
          <button
            className="btn primary"
            disabled={!canApply}
            style={{ opacity: canApply ? 1 : 0.5 }}
            onClick={handleApply}
          >
            {applying ? '求解中…' : '套用調班並自動修復'}
          </button>
        </div>
      </aside>
    </>
  )
}
