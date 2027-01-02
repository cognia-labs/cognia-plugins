import type { PluginContext } from "@cognia/plugin-sdk"

type Child = ReturnType<PluginContext["shell"]["spawn"]>
const releases = new WeakMap<Child, Promise<void>>()

/** Share the native release receipt between exit handling and Stop. Failed
 * reads are not evidence of exit; a failed release permits explicit recovery. */
export function releaseOwnedChild(child: Child): Promise<void> {
  const existing = releases.get(child)
  if (existing) return existing
  const pending = Promise.resolve().then(() => child.dispose())
  releases.set(child, pending)
  void pending.catch(() => {
    if (releases.get(child) === pending) releases.delete(child)
  })
  return pending
}
