import { admitted } from "./admission"
const err = () =>
  Object.assign(new Error("Rate limit exceeded"), {
    name: "RateLimitError",
    pluginId: "cognia-mobile-dev",
    operation: "shell:execute",
  })
test("never retries a promise rejection (unknown delivery), even with rate-limit-shaped fields", async () => {
  const fn = jest.fn(() => Promise.reject(err()))
  await expect(admitted(fn, "shell:execute")).rejects.toThrow()
  expect(fn).toHaveBeenCalledTimes(1)
})
test("can wait for a pre-dispatch budget slot; cancellation stops the second attempt", async () => {
  jest.useFakeTimers()
  try {
    const fn = jest
      .fn<Promise<string>, []>()
      .mockImplementationOnce(() => {
        throw err()
      })
      .mockResolvedValue("ok")
    const result = admitted(fn, "shell:execute")
    await jest.advanceTimersByTimeAsync(5200)
    await expect(result).resolves.toBe("ok")
    expect(fn).toHaveBeenCalledTimes(2)
    const ac = new AbortController()
    const blocked = jest.fn(() => {
      throw err()
    })
    const promise = admitted(blocked, "shell:execute", ac.signal)
    ac.abort()
    await expect(promise).rejects.toThrow("Cancelled")
    expect(blocked).toHaveBeenCalledTimes(1)
  } finally {
    jest.useRealTimers()
  }
})
