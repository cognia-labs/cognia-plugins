"use client"

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { useLiveQuery } from "@cognia/plugin-ui"
import {
  getActiveMeetingState,
  subscribeActiveMeetingState,
  type ActiveMeetingState,
} from "../active"
import type { BotConnectionSummary } from "../feishu-connection"
import type { MeetingRuntime } from "../runtime"
import type {
  MeetingArtifact,
  MeetingOperation,
  MeetingSession,
  ScheduledMeeting,
  TranscriptSegment,
} from "../types"

export function useActiveMeetingState(): ActiveMeetingState {
  return useSyncExternalStore(
    subscribeActiveMeetingState,
    getActiveMeetingState,
    getActiveMeetingState
  )
}

export function useMeetingSessions(runtime: MeetingRuntime | null): MeetingSession[] | undefined {
  return useLiveQuery(() => (runtime ? runtime.store.listSessions() : []), [runtime], undefined)
}

export function useMeetingSchedules(
  runtime: MeetingRuntime | null
): ScheduledMeeting[] | undefined {
  return useLiveQuery(() => (runtime ? runtime.listSchedules() : []), [runtime], undefined)
}

export function useMeetingSegments(
  runtime: MeetingRuntime | null,
  sessionId: string | undefined
): TranscriptSegment[] | undefined {
  return useLiveQuery(
    () => (runtime && sessionId ? runtime.listSegments(sessionId) : []),
    [runtime, sessionId],
    undefined
  )
}

export function useMeetingArtifacts(
  runtime: MeetingRuntime | null,
  sessionId: string | undefined
): MeetingArtifact[] | undefined {
  return useLiveQuery(
    () => (runtime && sessionId ? runtime.listArtifacts(sessionId) : []),
    [runtime, sessionId],
    undefined
  )
}

export function useMeetingOperations(
  runtime: MeetingRuntime | null,
  sessionId: string | undefined
): MeetingOperation[] | undefined {
  return useLiveQuery(
    () => (runtime && sessionId ? runtime.listOperations(sessionId) : []),
    [runtime, sessionId],
    undefined
  )
}

export function useFeishuBotConnections(runtime: MeetingRuntime | null) {
  const [connections, setConnections] = useState<BotConnectionSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (!runtime) {
      setConnections([])
      return
    }
    setLoading(true)
    setError(null)
    try {
      const list = await runtime.listBotConnections()
      setConnections(list)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [runtime])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return { connections, loading, error, refresh }
}

/** Formats elapsed seconds as `MM:SS` or `HH:MM:SS` for live sessions. */
export function formatElapsedDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  const pad = (n: number) => String(n).padStart(2, "0")
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`
}

export function useElapsedClock(startedAt: number | undefined, active: boolean): string | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active || !startedAt) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active, startedAt])
  if (!startedAt) return null
  return formatElapsedDuration(now - startedAt)
}
