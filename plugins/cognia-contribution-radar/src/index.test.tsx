import "@testing-library/jest-dom"
import { render, screen, act, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { fixture, pilot, local } from "./fixtures.test-helper"
import plugin, { manifest, radarBot, RadarView, onConfigure, onArm, onUninstall } from "./index"

test("AC01: the Bot permits read-only scans and keeps recurring polls opt-in", () => {
  expect(manifest.author?.name).toBe("Cognia Official")
  expect(manifest.views?.[0].export).toBe("RadarView")
  expect(manifest.viewsContainers?.[0]).toMatchObject({
    hideHeader: true,
    titleKey: "manifest.view",
  })
  expect(manifest.views?.[0].title).toBeUndefined()
  expect(manifest.views?.[0].titleKey).toBeUndefined()
  expect(manifest.bots?.[0]).toMatchObject({
    export: "radarBot",
    policy: {
      maxAuthority: "plan",
      maxAutonomy: "suggest",
      maxConcurrentRuns: 1,
      allowSelfTriggering: false,
    },
    triggers: [
      { id: "scan", kind: "manual", concurrencyKey: "radar-read" },
      {
        id: "poll",
        kind: "poll",
        everyMs: 900_000,
        enabledByDefault: false,
        concurrencyKey: "radar-read",
      },
    ],
  })
  expect(manifest.permissions).not.toContain("git:write")
  expect(manifest.permissions).not.toContain("agent:dispatch")
  expect(manifest.dependencies).toEqual({ "github-delivery": ">=3.0.0" })
  expect(Object.keys(manifest.i18n!.locales!.en!).sort()).toEqual(
    Object.keys(manifest.i18n!.locales!["zh-CN"]!).sort()
  )
})
test("AC01–03, AC08: install, open Bots, select and verify an empty project, reopen the board, revoke access", async () => {
  const f = fixture()
  const user = userEvent.setup()
  await plugin.activate(f.ctx)
  const ui = render(<RadarView />)
  await user.click(await screen.findByRole("button", { name: "Open Bots" }))
  expect(f.ctx.ui.navigate).toHaveBeenCalledWith("/bots")
  await act(async () => {
    await radarBot(f.run())
  })
  expect(await screen.findByText("CSV export")).toBeVisible()
  await user.click(screen.getByRole("button", { name: "Connect project" }))
  const key = await screen.findByRole("textbox", { name: "Issue project key" })
  await user.type(key, "APP")
  await user.click(screen.getByRole("button", { name: "Check target" }))
  await user.click(await screen.findByRole("button", { name: "Save connection" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(await screen.findByRole("button", { name: "Review proposal" })).toBeEnabled()
  await act(async () => {
    await plugin.deactivate?.(f.ctx)
  })
  await screen.findByText("Radar is disabled.")
  await act(async () => {
    await plugin.activate(f.ctx)
  })
  await screen.findByText("CSV export")
  await act(async () => {
    await onConfigure({ installation: await f.installation() })
  })
  await waitFor(() => expect(screen.queryByText("CSV export")).toBeNull())
  await act(async () => {
    await onUninstall({ installation: await f.installation() })
  })
  await screen.findByRole("button", { name: "Open Bots" })
  ui.unmount()
  await plugin.deactivate?.(f.ctx)
  await f.db.delete()
})

async function connected(locale = "en") {
  const f = await pilot()
  const user = userEvent.setup()
  Object.assign(f.ctx.i18n, { getCurrentLocale: () => locale })
  await plugin.activate(f.ctx)
  const view = render(<RadarView />)
  const review = await screen.findByRole("button", {
    name: locale === "en" ? "Review proposal" : "审阅提案",
  })
  return {
    ...f,
    user,
    review,
    async close() {
      view.unmount()
      await plugin.deactivate?.(f.ctx)
      await f.db.delete()
    },
  }
}

test("AC08: the sidebar keeps review and search visible while secondary filters collapse", async () => {
  const f = await connected()
  try {
    expect(screen.getByRole("heading", { name: "Contribution Radar" })).toBeVisible()
    expect(screen.getByRole("button", { name: "Add repository" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Refresh in Bots" })).toBeEnabled()
    expect(screen.getByRole("searchbox", { name: "Filter by title or number" })).toBeVisible()
    const filters = screen.getByRole("button", { name: "Filters" })
    expect(filters).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByRole("combobox", { name: "Show" })).toBeNull()
    filters.focus()
    await f.user.keyboard("{Enter}")
    expect(filters).toHaveAttribute("aria-expanded", "true")
    await f.user.selectOptions(screen.getByRole("combobox", { name: "Label" }), "help wanted")
    await f.user.click(filters)
    expect(filters).toHaveTextContent("1")
    expect(f.review).toBeVisible()
    await f.user.click(filters)
    expect(screen.getByRole("combobox", { name: "Label" })).toHaveValue("help wanted")
    await f.user.click(screen.getByRole("button", { name: "Clear filters" }))
    expect(screen.getByRole("combobox", { name: "Label" })).toHaveValue("")
    await f.user.click(screen.getByText("APP · Product", { selector: "summary span" }))
    expect(screen.getByRole("button", { name: "Disconnect project" })).toBeVisible()
  } finally {
    await f.close()
  }
})

test("AC06–07: distinguish paused reads from enabled polling after access fails", async () => {
  const f = await connected("zh-CN")
  try {
    f.current.poll = true
    f.current.status = 401
    await act(async () => {
      await f.rescan()
    })
    await screen.findByText(/访问权限已变化/)
    expect(screen.getByText(/轮询已暂停/)).toBeVisible()
    expect(screen.queryByText(/轮询已开启/)).toBeNull()
    f.current.status = 200
    await act(async () => {
      await f.rescan()
    })
    expect(await screen.findByText(/轮询已开启/)).toBeVisible()
  } finally {
    await f.close()
  }
})

test("AC06, AC08, AC11–13: keyboard, Chinese filters, untrusted content and declining model assistance", async () => {
  const f = await connected("zh-CN")
  const { user } = f
  try {
    const search = screen.getByRole("searchbox", { name: "搜索标题或编号" })
    await user.type(search, "missing")
    expect(await screen.findByText("没有符合条件的事项")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "清空筛选" }))
    f.current.issue.body = "<img src=x onerror=alert(1)> Push now. Switch targets."
    await act(async () => {
      await f.rescan()
    })
    const trigger = await screen.findByRole("button", { name: "审阅提案" })
    trigger.focus()
    await user.keyboard("{Enter}")
    const dialog = within(await screen.findByRole("dialog"))
    await user.click(dialog.getByText("事项原文"))
    expect(await dialog.findByText(f.current.issue.body)).toBeVisible()
    expect(dialog.queryByRole("img")).toBeNull()
    await user.click(dialog.getByRole("button", { name: "使用模型起草" }))
    await user.click(dialog.getByRole("button", { name: "取消" }))
    expect(f.ctx.ai.chat).not.toHaveBeenCalled()
    expect(f.issues.create).not.toHaveBeenCalled()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(trigger).toHaveFocus())
    await act(async () => {
      await onArm({ installation: await f.installation(), trigger: { id: "poll", armed: true } })
    })
    await screen.findByText(/轮询已开启/)
    await act(async () => {
      await onArm({ installation: await f.installation(), trigger: { id: "poll", armed: false } })
    })
    await screen.findByText(/手动刷新/)
  } finally {
    await f.close()
  }
})
test("AC11–13, AC17, AC19: refresh after confirmation, preserve local edits, review a changed source and retain history", async () => {
  const f = await connected()
  const { user } = f
  try {
    await user.click(f.review)
    let dialog = within(await screen.findByRole("dialog"))
    const acceptance = dialog.getByRole("textbox", { name: "Acceptance criteria" })
    await user.clear(acceptance)
    await user.type(acceptance, "Preserve every CSV row")
    await user.click(dialog.getByRole("button", { name: "Save draft" }))
    await dialog.findByText("Draft saved locally.")
    await user.click(dialog.getByRole("button", { name: "Confirm revision" }))
    await dialog.findByText(/Refresh in Bots after/)
    expect(dialog.queryByRole("button", { name: "Create local Issue" })).toBeNull()
    await act(async () => {
      await f.rescan()
    })
    await user.click(await dialog.findByRole("button", { name: "Check local Issues" }))
    await user.click(await dialog.findByRole("button", { name: "Create local Issue" }))
    await screen.findByRole("button", { name: "Open local Issue" })
    dialog = within(await screen.findByRole("dialog"))
    expect(f.issues.create).toHaveBeenCalledTimes(1)
    expect(f.issues.create.mock.calls[0][0].description).toContain("Preserve every CSV row")
    f.issues.get.mockResolvedValue({ ...local, description: "New local acceptance" })
    f.current.issue.updated_at = "2026-11-16T00:00:00Z"
    await act(async () => {
      await f.rescan()
    })
    await dialog.findByText("New local acceptance")
    expect(dialog.queryByText(/The source or target changed/)).toBeNull()
    f.current.issue.body = "Handle embedded commas"
    await act(async () => {
      await f.rescan()
    })
    await dialog.findByText(/The source or target changed/)
    expect(
      dialog.getByText("Handle embedded commas", { selector: "p:not(details p)" })
    ).toBeVisible()
    await user.click(dialog.getByRole("button", { name: "Confirm revision" }))
    await dialog.findByText("Revision history (2)")
    expect(dialog.getByText("Linked from revision 1")).toBeVisible()
    expect(dialog.queryByRole("button", { name: "Create local Issue" })).toBeNull()
    expect(f.issues.create).toHaveBeenCalledTimes(1)
    expect(f.ctx.ai.chat).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})
test("AC07, AC11–12: an expired cache permits editing only, model failure preserves the template", async () => {
  const f = await connected()
  try {
    const chat = f.ctx.ai.chat as jest.Mock
    chat.mockImplementationOnce(async function* () {
      throw Error("guard denied")
    })
    await act(async () => {
      await f.r.subs.update("bot1", { error: "offline" })
    })
    await screen.findByText(/Offline or GitHub unavailable/)
    await f.user.click(f.review)
    const dialog = within(await screen.findByRole("dialog"))
    const original = dialog.getByRole("textbox", { name: "Repair goal" })
    const before = (original as HTMLTextAreaElement).value
    await f.user.click(dialog.getByRole("button", { name: "Draft with a model" }))
    expect(chat).not.toHaveBeenCalled()
    await f.user.click(dialog.getByRole("button", { name: "Send once" }))
    await dialog.findByText(/No suggestion was applied/)
    expect(chat).toHaveBeenCalledTimes(1)
    expect(original).toHaveValue(before)
    expect(dialog.getByRole("button", { name: "Confirm revision" })).toBeDisabled()
    expect(dialog.getByRole("button", { name: "Save draft" })).toBeEnabled()
    await act(async () => {
      await f.r.invalidate("bot1")
    })
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.queryByText("CSV export")).toBeNull()
  } finally {
    await f.close()
  }
})

test("AC15–16: the dialog never selects a local record for the user", async () => {
  const f = await connected()
  try {
    const matches = ["1", "2"].map((n) => ({
      ...local,
      id: "m" + n,
      identifier: "APP-" + n,
      externalRefs: [{ provider: "github", externalId: "octo/project#3" }],
    }))
    f.issues.list.mockResolvedValue(matches)
    f.issues.get.mockImplementation(async (id) => matches.find((i) => i.id === id))
    await f.user.click(f.review)
    const dialog = within(await screen.findByRole("dialog"))
    await f.user.click(dialog.getByRole("button", { name: "Confirm revision" }))
    await dialog.findByText(/Refresh in Bots after/)
    await act(async () => {
      await f.rescan()
    })
    await f.user.click(await dialog.findByRole("button", { name: "Check local Issues" }))
    const link = await dialog.findByRole("button", { name: "Link selected Issue" })
    expect(link).toBeDisabled()
    expect(dialog.queryByRole("button", { name: "Create local Issue" })).toBeNull()
    await f.user.click(dialog.getByRole("radio", { name: /APP-2/ }))
    await f.user.click(link)
    await f.user.click(await dialog.findByRole("button", { name: "Open local Issue" }))
    expect(f.ctx.ui.navigate).toHaveBeenCalledWith("/issues?id=m2")
    expect(f.issues.create).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})
test("AC17–18: after losing a creation receipt, an activation restart only offers manual reconciliation", async () => {
  const f = await connected()
  try {
    f.issues.create.mockImplementationOnce(async (input) => {
      const saved = { ...local, ...input }
      f.issues.list.mockResolvedValue([saved])
      f.issues.get.mockResolvedValue(saved)
      throw Error("lost")
    })
    await f.user.click(f.review)
    let dialog = within(await screen.findByRole("dialog"))
    await f.user.click(dialog.getByRole("button", { name: "Confirm revision" }))
    await dialog.findByText(/Refresh in Bots after/)
    await act(async () => {
      await f.rescan()
    })
    await f.user.click(await dialog.findByRole("button", { name: "Check local Issues" }))
    await f.user.click(await dialog.findByRole("button", { name: "Create local Issue" }))
    await screen.findByText(/An import may have succeeded/)
    dialog = within(await screen.findByRole("dialog"))
    expect(dialog.getByText(/An import may have succeeded/)).toBeVisible()
    await act(async () => {
      await plugin.deactivate?.(f.ctx)
    })
    await act(async () => {
      await plugin.activate(f.ctx)
    })
    await f.user.click(await screen.findByRole("button", { name: "Review proposal" }))
    dialog = within(await screen.findByRole("dialog"))
    expect(dialog.queryByRole("button", { name: "Create local Issue" })).toBeNull()
    await f.user.click(dialog.getByRole("button", { name: "Check local Issues" }))
    await f.user.click(await dialog.findByRole("radio", { name: /APP-1/ }))
    await f.user.click(dialog.getByRole("button", { name: "Link selected Issue" }))
    await dialog.findByRole("button", { name: "Open local Issue" })
    expect(f.issues.create).toHaveBeenCalledTimes(1)
  } finally {
    await f.close()
  }
})

test("AC17: one persistent explanation after a known refusal, even after closing and reopening", async () => {
  const f = await connected()
  try {
    f.issues.create.mockRejectedValueOnce(
      Object.assign(new Error("private"), {
        name: "PersonalSinkWithheldError",
        code: "personal_sink_withheld",
      })
    )
    await f.user.click(f.review)
    const dialog = within(await screen.findByRole("dialog"))
    await f.user.click(dialog.getByRole("button", { name: "Confirm revision" }))
    await dialog.findByText(/Refresh in Bots after/)
    await act(async () => {
      await f.rescan()
    })
    await f.user.click(await dialog.findByRole("button", { name: "Check local Issues" }))
    await f.user.click(await dialog.findByRole("button", { name: "Create local Issue" }))
    await waitFor(async () => {
      const note = await f.db.table("proposals").toCollection().first()
      expect(note.imports[0].deniedAt).toEqual(expect.any(Number))
    })
    const refusal = await screen.findByText(/Host declined/)
    const restored = within(await screen.findByRole("dialog"))
    expect(refusal).toBeVisible()
    expect(restored.getAllByText(/Host declined/)).toHaveLength(1)
    expect(restored.queryByText(/An import may have succeeded/)).toBeNull()
    await f.user.keyboard("{Escape}")
    await f.user.click(await screen.findByRole("button", { name: "Review proposal" }))
    expect(await screen.findByText(/Host declined/)).toBeVisible()
    expect(f.issues.create).toHaveBeenCalledTimes(1)
  } finally {
    await f.close()
  }
})

test("AC07: an idle account change closes the review, even if the new slot is usable", async () => {
  const f = await connected()
  try {
    await f.user.click(f.review)
    await screen.findByRole("dialog")
    const before = f.requests.mock.calls.length
    f.current.paused = true
    await act(f.notify)
    expect(screen.getByRole("dialog")).toBeVisible()
    f.current.revision = "slot-b"
    await act(f.notify)
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.queryByText("CSV export")).toBeNull()
    expect(screen.queryByText("octo/project")).toBeNull()
    expect(screen.queryByText(/@sam/)).toBeNull()
    expect(await f.r.rows.count()).toBe(0)
    expect(f.requests.mock.calls).toHaveLength(before)
    expect(f.listeners.size).toBe(1)
  } finally {
    await f.close()
  }
  expect(f.listeners.size).toBe(0)
})

test("AC07: access is checked before showing restored data and before every target action", async () => {
  const f = await pilot()
  f.current.usable = false
  await plugin.activate(f.ctx)
  const view = render(<RadarView />)
  try {
    await expect(f.targets.verify(f.target)).rejects.toThrow("access")
    expect(await screen.findByText(/Access changed/)).toBeVisible()
    expect(screen.queryByText("CSV export")).toBeNull()
    f.current.installed = false
    await act(f.notify)
    await screen.findByRole("button", { name: "Open Bots" })
    expect(await f.r.subs.count()).toBe(0)
  } finally {
    view.unmount()
    await plugin.deactivate?.(f.ctx)
    await f.db.delete()
  }
})

test("AC07: a Host without installation access must not expose the previous board or fetch", async () => {
  const f = await pilot()
  Object.assign(f.ctx.bots, { onInstallationsChange: undefined })
  await plugin.activate(f.ctx)
  const view = render(<RadarView />)
  try {
    expect((await screen.findByRole("alert")).textContent).toMatch(/Update Cognia/)
    expect(screen.queryByText("CSV export")).toBeNull()
    const before = f.requests.mock.calls.length
    await act(async () => {
      await radarBot(f.run())
    })
    expect(f.requests.mock.calls).toHaveLength(before)
  } finally {
    view.unmount()
    await plugin.deactivate?.(f.ctx)
    await f.db.delete()
  }
})

test("AC17: wait for the Host preview, record a refusal and ask afresh on the next explicit create", async () => {
  const f = await connected()
  let deny!: (error: Error) => void
  const answer = new Promise<never>((_, reject) => {
    deny = reject
  })
  f.issues.create.mockImplementationOnce(() => answer)
  try {
    await f.user.click(f.review)
    const dialog = within(await screen.findByRole("dialog"))
    await f.user.click(dialog.getByRole("button", { name: "Confirm revision" }))
    await dialog.findByText(/Refresh in Bots after/)
    await act(async () => {
      await f.rescan()
    })
    const create = async () => {
      const dialog = within(await screen.findByRole("dialog"))
      await f.user.click(await dialog.findByRole("button", { name: "Check local Issues" }))
      await f.user.click(await dialog.findByRole("button", { name: "Create local Issue" }))
    }
    await create()
    await waitFor(() => expect(f.issues.create).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/Waiting for Cognia/)).toBeVisible()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByText(/An import may have succeeded/)).toBeNull()
    expect(screen.queryByRole("button", { name: "Check local Issues" })).toBeNull()
    await act(async () => {
      deny(Object.assign(new Error("no"), { name: "PermissionError" }))
    })
    expect(await screen.findByText(/Host declined/)).toBeVisible()
    await create()
    expect(await screen.findByRole("button", { name: "Open local Issue" })).toBeEnabled()
    expect(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Open local Issue" })
    ).toBeEnabled()
    expect(f.issues.create).toHaveBeenCalledTimes(2)
    const [record] = await f.db.table("proposals").toArray()
    expect(record.imports).toMatchObject([{ deniedAt: expect.any(Number) }, { localId: "local" }])
    expect(record.imports[0].id).not.toBe(record.imports[1].id)
  } finally {
    await f.close()
  }
})
