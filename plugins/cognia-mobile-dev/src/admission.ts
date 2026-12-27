/** Only retry rejection synchronously thrown by Cognia's token bucket before IPC.
 * A promise rejection, output, timeout, or an unknown dispatch must never replay a write. */
export async function admitted<T>(
  call: () => Promise<T>,
  operation: string,
  signal?: AbortSignal,
): Promise<T> {
  const end = Date.now() + 60000
  for (;;) {
    if (signal?.aborted) throw Error("Cancelled before dispatch")
    let pending: Promise<T>
    try {
      pending = call()
    } catch (e) {
      const x = e as { name?: string; pluginId?: string; operation?: string }
      if (
        x?.name !== "RateLimitError" ||
        x.pluginId !== "cognia-mobile-dev" ||
        x.operation !== operation ||
        Date.now() >= end
      )
        throw e
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          clearTimeout(timer)
          reject(Error("Cancelled while waiting for host admission"))
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", cancel)
          resolve()
        }, 5100)
        if (signal?.aborted) cancel()
        else signal?.addEventListener("abort", cancel, { once: true })
      })
      continue
    }
    return await pending
  }
}
