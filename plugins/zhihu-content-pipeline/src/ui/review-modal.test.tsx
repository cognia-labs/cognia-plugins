/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { registerPluginI18n, unregisterPluginI18n } from "@cognia/plugin-sdk/api/i18n"
import { Dialog } from "@cognia/plugin-ui"
import manifestJson from "../../plugin.json"
import { PLUGIN_ID } from "../ids"
import {
  getPipelineDb,
  setPipelineDbFromDexie,
  setReviewHost,
  type ReviewHost,
} from "../db/runtime"
import { pipelineStore } from "../db/fake-dexie.test-helpers"
import {
  MissingReviewItemError,
  REVIEW_PAGE_SIZE,
  type DraftRow,
  type ResearchRow,
  type TopicRow,
} from "../db/tables"
import { ReviewModal } from "./review-modal"

// A functional `useLiveQuery`: run the querier and re-run it when deps change.
// The fake Dexie is not a real Dexie, so the live-query observer has nothing
// to subscribe to; this keeps the data flow the component sees identical.
jest.mock("@cognia/plugin-ui", () => ({
  ...jest.requireActual<typeof import("@cognia/plugin-ui")>("@cognia/plugin-ui"),
  useLiveQuery: (querier: () => Promise<unknown>, deps?: unknown[]) => {
    const React = jest.requireActual<typeof import("react")>("react")
    const [value, setValue] = React.useState<unknown>(undefined)
    React.useEffect(() => {
      let live = true
      void Promise.resolve(querier()).then((result) => {
        if (live) setValue(result)
      })
      return () => {
        live = false
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, deps)
    return value
  },
}))

const EN = manifestJson.i18n.locales.en
const en = (key: keyof typeof EN, params: Record<string, string> = {}) =>
  EN[key].replace(/\{(\w+)\}/g, (match, name: string) => params[name] ?? match)

const topics: TopicRow[] = [
  {
    id: "t1",
    title: "选题甲：一个相当长的标题，用来确认窄屏下不会被截断或撑破对话框",
    source: "zhihu-hot",
    reason: "理由甲",
    score: 90,
    status: "candidate",
    createdAt: 2,
  },
  { id: "t2", title: "选题乙", source: "weibo", status: "candidate", createdAt: 1 },
  {
    id: "t3",
    title: "已选题",
    source: "zhihu-hot",
    status: "selected",
    createdAt: 3,
    sessionId: "sess_written",
  },
]
const research: ResearchRow[] = [
  {
    id: "r1",
    topicId: "t3",
    kind: "fact",
    content: "一条可引用的事实",
    sourceUrl: "https://example.com/source",
    createdAt: 5,
  },
]
const drafts: DraftRow[] = [
  {
    id: "d1",
    topicId: "t3",
    title: "草稿甲",
    markdownBody: "# 草稿甲\n\n正文",
    images: [],
    status: "draft",
    createdAt: 1,
  },
  { id: "d2", title: "无会话草稿", markdownBody: "x", images: [], status: "draft", createdAt: 0 },
]

let store: ReturnType<typeof pipelineStore>
let host: {
  session: { startSeededSession: jest.Mock; switchSession: jest.Mock }
  clipboard: { writeText: jest.Mock }
  ui: { navigate: jest.Mock; showToast: jest.Mock }
}

function renderModal(onClose = jest.fn()) {
  render(
    <Dialog open>
      <ReviewModal onClose={onClose} modalId="m" />
    </Dialog>
  )
  return onClose
}

function pendingResult<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const draftAction = (key: "review.draftCopyAria" | "review.draftOpenSessionAria") =>
  screen.findByRole("button", { name: en(key, { title: drafts[0].title }) })

function registerReviewMessages(locale: keyof typeof manifestJson.i18n.locales) {
  const messages = manifestJson.i18n.locales[locale]
  registerPluginI18n({
    pluginId: PLUGIN_ID,
    messages: {
      en: Object.fromEntries(
        Object.entries(messages).map(([key, value]) => [`plugin.${PLUGIN_ID}.${key}`, value])
      ),
    },
  })
}

beforeEach(async () => {
  registerReviewMessages("en")
  store = pipelineStore()
  await store.db.table("topics").bulkPut(topics)
  await store.db.table("research").bulkPut(research)
  await store.db.table("drafts").bulkPut(drafts)
  setPipelineDbFromDexie(store.dexie)
  host = {
    session: {
      startSeededSession: jest.fn(async () => ({ sessionId: "sess_new" })),
      switchSession: jest.fn(async () => undefined),
    },
    clipboard: { writeText: jest.fn(async () => undefined) },
    ui: { navigate: jest.fn(() => true), showToast: jest.fn() },
  }
  setReviewHost(host satisfies ReviewHost)
})

afterEach(async () => {
  await store.db.delete()
  setPipelineDbFromDexie(null)
  setReviewHost(null)
  unregisterPluginI18n(PLUGIN_ID)
})

describe("ReviewModal", () => {
  it("is a labelled dialog body with no close button or width of its own", async () => {
    renderModal()
    expect(screen.getByRole("heading", { name: en("review.title") })).toBeInTheDocument()
    await screen.findByText(topics[1].title)
    // The host dialog draws the only close control.
    expect(screen.queryByRole("button", { name: /close|关闭/i })).not.toBeInTheDocument()
    const body = screen.getByTestId("zhihu-review")
    expect(body.outerHTML).not.toMatch(/\bw-\[|min\(640px/)
  })

  it("queries only candidates until another view is opened", async () => {
    const page = jest.spyOn(getPipelineDb()!, "reviewPage")
    renderModal()
    await screen.findByText(topics[0].title)
    expect(page.mock.calls.map(([view]) => view)).toEqual(["candidates"])
    expect(screen.queryByText("草稿甲")).not.toBeInTheDocument()
    expect(screen.queryByText("一条可引用的事实")).not.toBeInTheDocument()
  })

  it("pages through candidate topics and goes back without losing the ordering", async () => {
    await store.db.table("topics").bulkPut(
      Array.from({ length: 23 }, (_, i) => ({
        id: `id-${i}`,
        title: `topic-${i}`,
        createdAt: i + 10,
        status: "candidate",
        source: "demo",
      }))
    )
    renderModal()
    await screen.findByText("topic-22")
    expect(screen.queryByText("topic-0")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: en("review.next") }))
    await screen.findByText("topic-0")
    expect(screen.queryByText("topic-22")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: en("review.previous") }))
    await screen.findByText("topic-22")
  })

  it("offers a retry for a link failure, then resumes the same Writer", async () => {
    const onClose = renderModal()
    jest.spyOn(getPipelineDb()!, "setTopicStatus").mockRejectedValueOnce(new Error("write failed"))
    await userEvent.click(
      await screen.findByRole("button", {
        name: en("review.startWritingAria", { title: "选题乙" }),
      })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent("sess_new")
    expect(onClose).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole("button", { name: en("review.linkRetry") }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(host.session.startSeededSession).toHaveBeenCalledTimes(1)
    expect(host.session.switchSession).toHaveBeenCalledWith("sess_new")
  })

  it("renders candidate topics in full, not truncated", async () => {
    renderModal()
    const title = await screen.findByText(topics[0].title)
    expect(title.className).not.toContain("truncate")
    expect(screen.getByText("理由甲")).toBeInTheDocument()
    // Only candidates are offered.
    expect(
      screen.queryByRole("button", { name: en("review.startWritingAria", { title: "已选题" }) })
    ).not.toBeInTheDocument()
  })

  it("starts a Writer session, then marks the topic selected with the session, and closes", async () => {
    const onClose = renderModal()
    await userEvent.click(
      await screen.findByRole("button", {
        name: en("review.startWritingAria", { title: "选题乙" }),
      })
    )
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(host.session.startSeededSession).toHaveBeenCalledWith(
      expect.objectContaining({
        title: en("session.title", { title: "选题乙" }),
        seedUserMessage: expect.stringContaining("选题乙"),
      })
    )
    expect(await store.db.table("topics").get("t2")).toMatchObject({
      status: "selected",
      sessionId: "sess_new",
    })
  })

  it("keeps the topic a candidate and says why when the session cannot start", async () => {
    host.session.startSeededSession.mockRejectedValueOnce(new Error("no chat runtime"))
    const onClose = renderModal()
    await userEvent.click(
      await screen.findByRole("button", {
        name: en("review.startWritingAria", { title: "选题乙" }),
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId("zhihu-review-error")).toHaveTextContent(
        en("review.startFailed", { message: "no chat runtime" })
      )
    )
    expect(onClose).not.toHaveBeenCalled()
    expect((await store.db.table("topics").get("t2"))?.status).toBe("candidate")
  })

  it("shows the research notes the crew saved, with their source", async () => {
    renderModal()
    await userEvent.click(screen.getByRole("button", { name: en("review.research") }))
    const notes = await screen.findByTestId("zhihu-review-research")
    expect(notes).not.toHaveTextContent("一条可引用的事实")
    await userEvent.click(within(notes).getByRole("button", { name: /fact/ }))
    await within(notes).findByText("一条可引用的事实")
    expect(notes).toHaveTextContent("一条可引用的事实")
    expect(notes).toHaveTextContent("已选题")
    expect(within(notes).getByRole("link")).toHaveAttribute("href", "https://example.com/source")
  })

  it("expands, copies and reopens a draft's writing session", async () => {
    const onClose = renderModal()
    await userEvent.click(screen.getByRole("button", { name: en("review.drafts") }))
    const [first] = await screen.findAllByTestId("zhihu-review-draft")

    await userEvent.click(
      within(first).getByRole("button", { name: en("review.draftShowAria", { title: "草稿甲" }) })
    )
    expect(await screen.findByTestId("zhihu-review-draft-body")).toHaveTextContent("正文")

    await userEvent.click(
      within(first).getByRole("button", { name: en("review.draftCopyAria", { title: "草稿甲" }) })
    )
    expect(host.clipboard.writeText).toHaveBeenCalledWith("# 草稿甲\n\n正文")
    expect(host.ui.showToast).toHaveBeenCalledWith(en("review.draftCopied"), "success")

    await userEvent.click(
      within(first).getByRole("button", {
        name: en("review.draftOpenSessionAria", { title: "草稿甲" }),
      })
    )
    await waitFor(() => expect(host.session.switchSession).toHaveBeenCalledWith("sess_written"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("offers no session link for a draft whose topic never opened one", async () => {
    renderModal()
    await userEvent.click(screen.getByRole("button", { name: en("review.drafts") }))
    const [, second] = await screen.findAllByTestId("zhihu-review-draft")
    expect(
      within(second).queryByRole("button", {
        name: en("review.draftOpenSessionAria", { title: "无会话草稿" }),
      })
    ).not.toBeInTheDocument()
  })

  it("reports a copy that failed", async () => {
    host.clipboard.writeText.mockRejectedValueOnce(new Error("denied"))
    renderModal()
    await userEvent.click(screen.getByRole("button", { name: en("review.drafts") }))
    const [first] = await screen.findAllByTestId("zhihu-review-draft")
    await userEvent.click(
      within(first).getByRole("button", { name: en("review.draftCopyAria", { title: "草稿甲" }) })
    )
    await waitFor(() =>
      expect(screen.getByTestId("zhihu-review-error")).toHaveTextContent(
        en("review.draftCopyFailed", { message: "denied" })
      )
    )
  })

  it.each([
    ["drafts", "d1", en("review.draftShowAria", { title: drafts[0].title })],
    ["drafts", "d1", en("review.draftCopyAria", { title: drafts[0].title })],
    ["research", "r1", en("review.showNote", { kind: "fact · 已选题" })],
  ] as const)("localizes a stale %s row %s on %s while mounted", async (view, id, action) => {
    renderModal()
    await userEvent.click(screen.getByRole("button", { name: en(`review.${view}`) }))
    const button = await screen.findByRole("button", { name: action })
    await store.db.table(view).delete(id)
    await userEvent.click(button)
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe(
      view === "drafts" ? "This draft has been removed." : "This research note has been removed."
    )
    act(() => registerReviewMessages("zh-CN"))
    expect(alert.textContent).toBe(view === "drafts" ? "该草稿已被删除。" : "该调研笔记已被删除。")
    expect(host.clipboard.writeText).not.toHaveBeenCalled()
    expect(host.ui.showToast).not.toHaveBeenCalled()
  })

  it.each(["research", "next"] as const)(
    "retires a deleted draft alert on %s navigation",
    async (target) => {
      if (target === "next") {
        await store.db.table("drafts").bulkPut(
          Array.from({ length: REVIEW_PAGE_SIZE }, (_, index) => ({
            ...drafts[1],
            id: `extra-${index}`,
            title: `Draft ${index}`,
          }))
        )
      }
      renderModal()
      await userEvent.click(screen.getByRole("button", { name: en("review.drafts") }))
      const copy = await draftAction("review.draftCopyAria")
      await store.db.table("drafts").delete(drafts[0].id)
      await userEvent.click(copy)
      expect(await screen.findByRole("alert")).toHaveTextContent(en("review.draftGone"))
      await userEvent.click(screen.getByRole("button", { name: en(`review.${target}`) }))
      await screen.findByText(target === "next" ? drafts[1].title : "fact · 已选题")
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(host.clipboard.writeText).not.toHaveBeenCalled()
    }
  )

  it("keeps the new error when a draft read rejects after leaving and returning", async () => {
    const pending = pendingResult<DraftRow>()
    const read = jest.spyOn(getPipelineDb()!, "getDraft").mockReturnValueOnce(pending.promise)
    renderModal()
    await userEvent.click(screen.getByRole("button", { name: en("review.drafts") }))
    await userEvent.click(await draftAction("review.draftCopyAria"))
    expect(read).toHaveBeenCalledWith(drafts[0].id)
    await userEvent.click(screen.getByRole("button", { name: en("review.research") }))
    await screen.findByText("fact · 已选题")
    await userEvent.click(screen.getByRole("button", { name: en("review.drafts") }))
    host.session.switchSession.mockRejectedValueOnce(new Error("session unavailable"))
    await userEvent.click(await draftAction("review.draftOpenSessionAria"))
    const current = en("review.draftOpenFailed", { message: "session unavailable" })
    expect(await screen.findByRole("alert")).toHaveTextContent(current)
    await act(async () => pending.reject(new MissingReviewItemError("draft", drafts[0].id)))
    expect(screen.getByRole("alert")).toHaveTextContent(current)
    expect(host.clipboard.writeText).not.toHaveBeenCalled()
  })

  it.each(["resolves", "rejects"])(
    "ignores a draft read that %s after switching tabs",
    async (outcome) => {
      const pending = pendingResult<DraftRow>()
      const read = jest.spyOn(getPipelineDb()!, "getDraft").mockReturnValueOnce(pending.promise)
      renderModal()
      await userEvent.click(screen.getByRole("button", { name: en("review.drafts") }))
      await userEvent.click(await draftAction("review.draftCopyAria"))
      expect(read).toHaveBeenCalledWith(drafts[0].id)
      await userEvent.click(screen.getByRole("button", { name: en("review.research") }))
      await screen.findByText("fact · 已选题")
      await act(async () => {
        if (outcome === "resolves") pending.resolve(drafts[0])
        else pending.reject(new MissingReviewItemError("draft", drafts[0].id))
      })
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(host.clipboard.writeText).not.toHaveBeenCalled()
      expect(host.ui.showToast).not.toHaveBeenCalled()
    }
  )

  it("ignores a late Writer link failure and its retry button after navigation", async () => {
    const pending = pendingResult<void>()
    const link = jest.spyOn(getPipelineDb()!, "setTopicStatus").mockReturnValueOnce(pending.promise)
    const onClose = renderModal()
    await userEvent.click(
      await screen.findByRole("button", {
        name: en("review.startWritingAria", { title: topics[1].title }),
      })
    )
    await waitFor(() => expect(link).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByRole("button", { name: en("review.research") }))
    await screen.findByText("fact · 已选题")
    await act(async () => pending.reject(new Error("old link failure")))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: en("review.linkRetry") })).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("keeps a newer localized copy error when a previous session switch fails", async () => {
    const pending = pendingResult<void>()
    host.session.switchSession.mockReturnValueOnce(pending.promise)
    renderModal()
    await userEvent.click(screen.getByRole("button", { name: en("review.drafts") }))
    await userEvent.click(await draftAction("review.draftOpenSessionAria"))
    await store.db.table("drafts").delete(drafts[0].id)
    await userEvent.click(await draftAction("review.draftCopyAria"))
    expect(await screen.findByRole("alert")).toHaveTextContent(en("review.draftGone"))
    act(() => registerReviewMessages("zh-CN"))
    await act(async () => pending.reject(new Error("old switch failure")))
    expect(screen.getByRole("alert")).toHaveTextContent("该草稿已被删除。")
  })

  it("guides the empty state to the topic workflow", async () => {
    await store.db.table("topics").clear()
    const onClose = renderModal()
    const empty = await screen.findByTestId("zhihu-review-empty")
    expect(empty).toHaveTextContent("知乎选题候选")
    await userEvent.click(within(empty).getByRole("button", { name: en("review.openWorkflows") }))
    expect(host.ui.navigate).toHaveBeenCalledWith("/workflows")
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("says the data could not be read instead of showing it as empty", async () => {
    jest.spyOn(getPipelineDb()!, "reviewPage").mockRejectedValue(new Error("idb closed"))
    renderModal()
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        en("review.loadFailed", { message: "idb closed" })
      )
    )
  })

  it("explains a shell without storage", async () => {
    setPipelineDbFromDexie(null)
    renderModal()
    expect(await screen.findByTestId("zhihu-review-no-storage")).toHaveTextContent(
      en("review.storageUnavailable")
    )
  })

  it("keeps every action at least 36px tall on narrow screens", async () => {
    renderModal()
    await userEvent.click(screen.getByRole("button", { name: en("review.drafts") }))
    await screen.findAllByTestId("zhihu-review-draft")
    for (const button of screen.getAllByRole("button")) {
      expect(button.className).toMatch(/(^|\s)h-9(\s|$)/)
    }
  })
})
