import { useSyncExternalStore } from "react"
import { Radar } from "./store"

let active: Radar | undefined
const listeners = new Set<() => void>()
function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => {
    listeners.delete(notify)
  }
}
export function setActive(next?: Radar) {
  if (active === next) return
  active?.signal.abort()
  active = next
  listeners.forEach((notify) => notify())
}
export const getActive = () => active
export function requireRadar() {
  if (!active) throw new Error("Radar is disabled")
  return active
}
export function useRadar() {
  return useSyncExternalStore(subscribe, getActive, getActive)
}
