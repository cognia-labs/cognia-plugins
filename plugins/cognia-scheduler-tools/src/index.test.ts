import {
  DEFAULT_PERMISSION_POLICY,
  type PluginToolRegistration,
  type ScheduledTask,
  type SchedulerPermissionPolicy,
} from "@cognia/plugin-sdk"
import { createTestPluginContext } from "@cognia/plugin-sdk/testing"

import definition, {
  AGENT_CREATABLE_TYPES,
  createSchedulerTools,
  DELETE_TOOL,
  deleteScheduledTask,
  MANAGE_TOOL,
  parseTrigger,
  PLUGIN_ID,
  RUN_TOOL,
  runScheduledTask,
  runSchedulerToolAction,
  scheduleDigestBot,
  type SchedulerToolDeps,
} from "./index"

const NOW = Date.parse("2026-09-25T00:00:00Z")

function task(over: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t1",
    name: "Nightly digest",
    type: "plan",
    status: "active",
    trigger: { type: "cron", cronExpression: "0 9 * * *" },
    ...over,
  } as ScheduledTask
}

function makeDeps(policyOverrides: Partial<SchedulerPermissionPolicy> = {}) {
  let policy: SchedulerPermissionPolicy = { ...DEFAULT_PERMISSION_POLICY, ...policyOverrides }
  let tasks: ScheduledTask[] = []
  const createTask = jest.fn(async (_input: unknown) => task({ id: "new_task", name: "n" }))
  const deleteTask = jest.fn(async () => true)
  const runTaskNow = jest.fn(async () => ({ id: "exec_1", status: "running" }))
  const listTasks = jest.fn(async () => tasks)
  const getTask = jest.fn(async (id: string) => tasks.find((t) => t.id === id) ?? null)
  const getPolicy = jest.fn(async () => policy)
  const deps = {
    getPolicy,
    listTasks,
    getTask,
    createTask,
    newTaskId: () => "requested-id",
    deleteTask,
    runTaskNow,
  } as unknown as SchedulerToolDeps
  return {
    deps,
    createTask,
    getTask,
    deleteTask,
    runTaskNow,
    listTasks,
    getPolicy,
    setPolicy: (p: Partial<SchedulerPermissionPolicy>) => {
      policy = { ...policy, ...p }
    },
    setTasks: (t: ScheduledTask[]) => {
      tasks = t
    },
  }
}

describe("the agent-tools switch", () => {
  // `agentToolsEnabled` is the user's answer to "may agents touch the schedule
  // at all". Every action — reads included — must honour it.
  it.each([
    [
      "list",
      () => (h: ReturnType<typeof makeDeps>) => runSchedulerToolAction({ action: "list" }, h.deps),
    ],
    [
      "create",
      () => (h: ReturnType<typeof makeDeps>) =>
        runSchedulerToolAction(
          {
            action: "create",
            name: "x",
            taskType: "chat",
            trigger: { type: "cron", cronExpression: "* * * * *" },
          },
          h.deps
        ),
    ],
    [
      "delete",
      () => (h: ReturnType<typeof makeDeps>) => deleteScheduledTask({ taskId: "t1" }, h.deps),
    ],
    ["run", () => (h: ReturnType<typeof makeDeps>) => runScheduledTask({ taskId: "t1" }, h.deps)],
  ])("refuses %s while it is off", async (_name, build) => {
    const h = makeDeps({ agentToolsEnabled: false })
    h.setTasks([task()])
    const result = await build()(h)
    expect(result).toMatchObject({ ok: false, reason: "agent-tools-disabled" })
    expect(h.listTasks).not.toHaveBeenCalled()
    expect(h.createTask).not.toHaveBeenCalled()
    expect(h.deleteTask).not.toHaveBeenCalled()
    expect(h.runTaskNow).not.toHaveBeenCalled()
  })

  it("treats a policy persisted before the field existed as on", async () => {
    const h = makeDeps({ agentToolsEnabled: undefined })
    await expect(runSchedulerToolAction({ action: "list" }, h.deps)).resolves.toMatchObject({
      ok: true,
    })
  })
})

describe("manage_scheduled_task", () => {
  it("lists tasks", async () => {
    const h = makeDeps()
    h.setTasks([task()])
    const r = await runSchedulerToolAction({ action: "list" }, h.deps)
    expect(r).toMatchObject({ ok: true, action: "list", count: 1 })
    expect((r as unknown as { tasks: Array<{ id: string }> }).tasks[0].id).toBe("t1")
  })

  it("attributes a created task to the agent and its session", async () => {
    const h = makeDeps()
    const r = await runSchedulerToolAction(
      {
        action: "create",
        name: "daily plan",
        taskType: "plan",
        trigger: { type: "interval", intervalMinutes: 30 },
        payload: { planId: "p1" },
      },
      h.deps,
      { sessionId: "s1" }
    )
    expect(r).toMatchObject({ ok: true, action: "create", taskId: "new_task" })
    expect(h.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "daily plan",
        type: "plan",
        trigger: expect.objectContaining({ type: "interval", intervalMs: 30 * 60_000 }),
        payload: { planId: "p1" },
        createdBy: { kind: "agent", pluginId: PLUGIN_ID, sessionId: "s1" },
      })
    )
  })

  it("leaves the policy to the host gate and relays its refusal verbatim", async () => {
    // agentAutoCreate / confirmationRequired / the per-agent quota live in
    // `assertTaskWriteAllowed`. The plugin no longer second-guesses them (its
    // old quota counted EVERY task, the user's included).
    const h = makeDeps({ maxTasksPerSource: 1 })
    h.setTasks([task(), task({ id: "t2" })])
    h.createTask.mockRejectedValueOnce(
      Object.assign(new Error("Agents are not allowed to add to your schedule on their own."), {
        code: "TASK_WRITE_REFUSED",
      })
    )
    const r = await runSchedulerToolAction(
      {
        action: "create",
        name: "x",
        taskType: "chat",
        trigger: { type: "cron", cronExpression: "0 9 * * *" },
      },
      h.deps
    )
    expect(r).toEqual({
      ok: false,
      reason: "policy",
      error: "Agents are not allowed to add to your schedule on their own.",
    })
    expect(h.createTask).toHaveBeenCalledTimes(1)
    expect(h.getTask).not.toHaveBeenCalled()
  })

  describe("a create that does not return a task", () => {
    const args = {
      action: "create" as const,
      name: "follow up",
      taskType: "chat" as const,
      trigger: { type: "cron" as const, cronExpression: "0 9 * * *" },
    }

    it("asks for its id, so it can tell whether the row was saved", async () => {
      const h = makeDeps()
      await runSchedulerToolAction(args, h.deps)
      expect(h.createTask).toHaveBeenCalledWith(expect.objectContaining({ id: "requested-id" }))
    })

    it("reports a saved but unscheduled task as created, so the agent does not add it twice", async () => {
      const h = makeDeps()
      h.createTask.mockImplementationOnce(async () => {
        h.setTasks([task({ id: "requested-id", name: "follow up" })])
        throw Object.assign(new Error("Could not arm"), { code: "TASK_SAVED_NOT_SCHEDULED" })
      })
      const r = await runSchedulerToolAction(args, h.deps)
      expect(r).toMatchObject({
        ok: true,
        action: "create",
        taskId: "requested-id",
        scheduled: false,
        warning: expect.stringMatching(/Do not create it again/),
      })
    })

    it("carries the Host's reason when it threw after saving", async () => {
      const h = makeDeps()
      h.createTask.mockImplementationOnce(async () => {
        h.setTasks([task({ id: "requested-id" })])
        throw new Error("native IPC unavailable")
      })
      const r = await runSchedulerToolAction(args, h.deps)
      expect(r).toMatchObject({
        ok: true,
        status: "active",
        warning: expect.stringContaining("native IPC unavailable"),
      })
      expect(r).not.toHaveProperty("scheduled")
    })

    it("reports that nothing was saved when the scheduler confirms the undo", async () => {
      const h = makeDeps()
      h.createTask.mockRejectedValueOnce(
        Object.assign(new Error("nothing was saved"), { code: "SCHEDULE_FAILED" })
      )
      await expect(runSchedulerToolAction(args, h.deps)).resolves.toMatchObject({
        ok: false,
        reason: "failed",
        error: expect.stringMatching(/nothing was saved/),
      })
    })

    it.each(["missing receipt", "connection lost"])(
      "keeps %s uncertain until the original target confirms the task",
      async (mode) => {
        const h = makeDeps()
        let host = "A"
        h.deps.bindTarget = async () => host
        if (mode === "missing receipt") h.createTask.mockResolvedValueOnce(null as never)
        else h.createTask.mockRejectedValueOnce(new Error("connection lost"))
        const result = await runSchedulerToolAction(args, h.deps)
        expect(result).toMatchObject({
          ok: false,
          reason: "unknown",
          taskId: "requested-id",
          target: "A",
          error: expect.stringMatching(/Do not create it again/),
        })
        expect(result).not.toMatchObject({
          error: expect.stringMatching(/nothing was saved|safe to try/i),
        })
        expect(h.getTask).toHaveBeenCalledWith("requested-id", "A")
        const verify = { action: "list" as const, taskId: "requested-id", target: "A" }
        await expect(runSchedulerToolAction(verify, h.deps)).resolves.toMatchObject({
          ok: false,
          reason: "unknown",
          taskId: "requested-id",
        })
        h.setTasks([task({ id: "requested-id", runCount: 1 })])
        await expect(runSchedulerToolAction(verify, h.deps)).resolves.toMatchObject({
          ok: true,
          action: "list",
          count: 1,
          tasks: [{ id: "requested-id", status: "active", runCount: 1 }],
        })
        host = "B"
        h.getTask.mockClear()
        await expect(runSchedulerToolAction(verify, h.deps)).resolves.toMatchObject({
          ok: false,
          reason: "target-changed",
          taskId: "requested-id",
        })
        expect(h.getTask).not.toHaveBeenCalled()
        expect(h.listTasks).not.toHaveBeenCalled()
        expect(h.createTask).toHaveBeenCalledTimes(1)
      }
    )

    it("reports recorded execution without classifying a lost reply as a failed schedule", async () => {
      const h = makeDeps()
      h.deps.bindTarget = async () => "A"
      h.createTask.mockResolvedValueOnce(null as never)
      const lastRunAt = new Date("2026-12-01T00:00:00Z")
      const nextRunAt = new Date("2026-12-02T00:00:00Z")
      h.setTasks([task({ id: "requested-id", runCount: 1, lastRunAt, nextRunAt })])
      const receipt = await runSchedulerToolAction(args, h.deps)
      expect(receipt).toMatchObject({
        ok: true,
        taskId: "requested-id",
        status: "active",
        started: true,
        runCount: 1,
        lastRunAt,
        nextRunAt,
      })
      expect(receipt).not.toHaveProperty("scheduled", false)
      expect(receipt).not.toMatchObject({
        warning: expect.stringMatching(/could not be scheduled/i),
      })
    })

    it("does not assume a persisted active task has or has not been armed", async () => {
      const h = makeDeps()
      h.createTask.mockResolvedValueOnce(null as never)
      h.setTasks([task({ id: "requested-id", runCount: 0, nextRunAt: new Date() })])
      const receipt = await runSchedulerToolAction(args, h.deps)
      expect(receipt).toMatchObject({
        ok: true,
        taskId: "requested-id",
        status: "active",
        runCount: 0,
      })
      expect(receipt).not.toHaveProperty("scheduled")
      expect(receipt).not.toHaveProperty("started")
    })

    it("says it cannot tell when the lookup fails too, and asks for a list first", async () => {
      const h = makeDeps()
      h.createTask.mockResolvedValueOnce(null as never)
      h.getTask.mockRejectedValueOnce(new Error("host unreachable"))
      await expect(runSchedulerToolAction(args, h.deps)).resolves.toMatchObject({
        ok: false,
        reason: "unknown",
        taskId: "requested-id",
        error: expect.stringMatching(/Do not create it again/),
      })
    })
  })

  it("never lets an agent create a script task", async () => {
    const h = makeDeps({ scriptTasksEnabled: true })
    expect(AGENT_CREATABLE_TYPES).not.toContain("script")
    const r = await runSchedulerToolAction(
      {
        action: "create",
        name: "s",
        taskType: "script",
        trigger: { type: "cron", cronExpression: "* * * * *" },
      },
      h.deps
    )
    expect(r.ok).toBe(false)
    expect(h.createTask).not.toHaveBeenCalled()
  })

  it("rejects a missing name or an unsupported task type", async () => {
    const h = makeDeps()
    const trigger = { type: "cron" as const, cronExpression: "* * * * *" }
    expect(
      (await runSchedulerToolAction({ action: "create", taskType: "chat", trigger }, h.deps)).ok
    ).toBe(false)
    expect(
      (
        await runSchedulerToolAction(
          { action: "create", name: "w", taskType: "workflow", trigger },
          h.deps
        )
      ).ok
    ).toBe(false)
    expect(h.createTask).not.toHaveBeenCalled()
  })

  it("rejects an unknown action", async () => {
    const h = makeDeps()
    const r = await runSchedulerToolAction({ action: "bogus" } as never, h.deps)
    expect(r.ok).toBe(false)
  })
})

describe("parseTrigger", () => {
  it("refuses to invent a missing field", () => {
    expect(parseTrigger(undefined)).toMatchObject({ ok: false })
    expect(parseTrigger({ type: "cron" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/cronExpression/),
    })
    expect(parseTrigger({ type: "interval" })).toMatchObject({ ok: false })
    expect(parseTrigger({ type: "interval", intervalMinutes: 0 })).toMatchObject({ ok: false })
    expect(parseTrigger({ type: "once" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/runAt/),
    })
    expect(parseTrigger({ type: "event" })).toMatchObject({ ok: false })
    expect(parseTrigger({ type: "weekly" } as never)).toMatchObject({ ok: false })
  })

  it("rejects an unparseable or past runAt and an unknown time zone", () => {
    expect(parseTrigger({ type: "once", runAt: "tomorrow-ish" }, NOW)).toMatchObject({ ok: false })
    expect(parseTrigger({ type: "once", runAt: "2020-01-01T00:00:00Z" }, NOW)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/past/),
    })
    expect(
      parseTrigger({ type: "cron", cronExpression: "0 9 * * *", timezone: "Mars/Olympus" })
    ).toMatchObject({ ok: false })
  })

  it("builds each trigger kind from complete arguments", () => {
    expect(
      parseTrigger({ type: "cron", cronExpression: " 0 9 * * * ", timezone: "Asia/Shanghai" })
    ).toEqual({
      ok: true,
      trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "Asia/Shanghai" },
    })
    expect(parseTrigger({ type: "interval", intervalMinutes: 2 })).toEqual({
      ok: true,
      trigger: { type: "interval", intervalMs: 120_000 },
    })
    const once = parseTrigger({ type: "once", runAt: "2026-09-26T08:00:00Z" }, NOW)
    expect(once).toEqual({
      ok: true,
      trigger: { type: "once", runAt: new Date("2026-09-26T08:00:00Z") },
    })
    // A local time is read in the trigger's zone, never in the Host's.
    expect(
      parseTrigger({ type: "once", runAt: "2026-09-26T09:00:00", timezone: "Asia/Shanghai" }, NOW)
    ).toEqual({
      ok: true,
      trigger: {
        type: "once",
        runAt: new Date("2026-09-26T01:00:00Z"),
        timezone: "Asia/Shanghai",
      },
    })
    expect(parseTrigger({ type: "once", runAt: "2026-09-26T09:00:00" }, NOW)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/no UTC offset/),
    })
    expect(parseTrigger({ type: "event", eventType: "goal.completed" })).toEqual({
      ok: true,
      trigger: { type: "event", eventType: "goal.completed" },
    })
  })
})

describe("delete_scheduled_task", () => {
  it("deletes an existing task", async () => {
    const h = makeDeps()
    h.setTasks([task()])
    await expect(deleteScheduledTask({ taskId: "t1" }, h.deps)).resolves.toMatchObject({
      ok: true,
      action: "delete",
      taskId: "t1",
    })
    expect(h.deleteTask).toHaveBeenCalledWith("t1", { actor: { kind: "agent" } })
  })

  it("says so when the id names no task, and requires an id", async () => {
    const h = makeDeps()
    await expect(deleteScheduledTask({ taskId: "missing" }, h.deps)).resolves.toMatchObject({
      ok: false,
    })
    await expect(deleteScheduledTask({}, h.deps)).resolves.toMatchObject({ ok: false })
    expect(h.deleteTask).not.toHaveBeenCalled()
  })
})

describe("run_scheduled_task", () => {
  it("runs a task now with the run-now trigger source", async () => {
    const h = makeDeps()
    h.setTasks([task()])
    await expect(runScheduledTask({ taskId: "t1" }, h.deps)).resolves.toMatchObject({
      ok: true,
      action: "run",
      executionId: "exec_1",
    })
    expect(h.runTaskNow).toHaveBeenCalledWith("t1", {
      triggerSource: "run-now",
      actor: { kind: "agent" },
    })
  })

  it("never runs a script task for an agent", async () => {
    const h = makeDeps({ scriptTasksEnabled: true })
    h.setTasks([task({ type: "script", name: "cleanup.sh" })])
    await expect(runScheduledTask({ taskId: "t1" }, h.deps)).resolves.toMatchObject({
      ok: false,
      reason: "script-task",
    })
    expect(h.runTaskNow).not.toHaveBeenCalled()
  })
})

describe("scheduler dispatch and receipts", () => {
  const args = {
    action: "create",
    name: "Review",
    taskType: "plan",
    trigger: { type: "interval", intervalMinutes: 30 },
    payload: { planId: "p1" },
  } as const

  it.each([MANAGE_TOOL, DELETE_TOOL, RUN_TOOL])(
    "does not dispatch %s if cancelled during the policy check",
    async (name) => {
      const h = makeDeps()
      h.setTasks([task()])
      const ac = new AbortController()
      h.getPolicy.mockImplementationOnce(async () => {
        ac.abort()
        return DEFAULT_PERMISSION_POLICY
      })
      const tool = createSchedulerTools(h.deps).find((item) => item.name === name)!
      const result = await tool.execute(name === MANAGE_TOOL ? args : { taskId: "t1" }, {
        config: {},
        signal: ac.signal,
      })
      expect(result).toMatchObject({ ok: false, reason: "cancelled" })
      expect(h.createTask).not.toHaveBeenCalled()
      expect(h.deleteTask).not.toHaveBeenCalled()
      expect(h.runTaskNow).not.toHaveBeenCalled()
    }
  )

  it.each([DELETE_TOOL, RUN_TOOL])(
    "checks cancellation after resolving the ID for %s",
    async (name) => {
      const h = makeDeps()
      const ac = new AbortController()
      h.getTask.mockImplementationOnce(async () => {
        ac.abort()
        return task()
      })
      const tool = createSchedulerTools(h.deps).find((item) => item.name === name)!
      const result = await tool.execute({ taskId: "t1" }, { config: {}, signal: ac.signal })
      expect(result).toMatchObject({ ok: false, reason: "cancelled" })
      expect(h.getTask).toHaveBeenCalledWith("t1", undefined)
      expect(h.listTasks).not.toHaveBeenCalled()
      expect(h.deleteTask).not.toHaveBeenCalled()
      expect(h.runTaskNow).not.toHaveBeenCalled()
    }
  )

  it("uses one target for the policy, write and uncertain receipt lookup", async () => {
    const bound = makeDeps()
    bound.deps.bindTarget = jest.fn(async () => "host-a")
    bound.createTask.mockRejectedValueOnce(new Error("connection lost"))
    bound.getTask.mockRejectedValueOnce(new Error("Host changed"))
    const result = await runSchedulerToolAction(args, bound.deps)
    expect(result).toMatchObject({ ok: false, reason: "unknown", taskId: "requested-id" })
    expect(bound.createTask).toHaveBeenCalledTimes(1)
    expect(bound.getTask).toHaveBeenCalledWith("requested-id", "host-a")
    expect(bound.getPolicy).toHaveBeenCalledWith("host-a")
    expect(bound.createTask).toHaveBeenCalledWith(expect.objectContaining({ id: "requested-id" }), {
      target: "host-a",
    })
  })

  it.each([DELETE_TOOL, RUN_TOOL])(
    "keeps %s on the target that returned its task",
    async (name) => {
      const bound = makeDeps()
      bound.setTasks([task()])
      bound.deps.bindTarget = jest.fn(async () => "host-a")
      const tool = createSchedulerTools(bound.deps).find((entry) => entry.name === name)!
      await expect(tool.execute({ taskId: "t1" }, { config: {} })).resolves.toMatchObject({
        ok: true,
      })
      expect(bound.deps.bindTarget).toHaveBeenCalledTimes(1)
      expect(bound.getPolicy).toHaveBeenCalledTimes(1)
      expect(bound.getTask).toHaveBeenCalledWith("t1", "host-a")
      expect(name === DELETE_TOOL ? bound.deleteTask : bound.runTaskNow).toHaveBeenCalledTimes(1)
      expect(name === DELETE_TOOL ? bound.deleteTask : bound.runTaskNow).toHaveBeenCalledWith(
        "t1",
        expect.objectContaining({ target: "host-a" })
      )
    }
  )

  it("reports a Host AbortError when the request has not been saved", async () => {
    const h = makeDeps()
    h.createTask.mockRejectedValueOnce(new DOMException("cancel", "AbortError"))
    const manage = createSchedulerTools(h.deps).find((tool) => tool.name === MANAGE_TOOL)!
    await expect(manage.execute(args, { config: {} })).resolves.toMatchObject({
      ok: false,
      reason: "cancelled",
    })
  })

  it("forwards cancellation out of band and attributes each write to the actual caller", async () => {
    const h = makeDeps()
    h.setTasks([task()])
    const [manage, remove, run] = createSchedulerTools(h.deps)
    const signal = new AbortController().signal
    const ctx = { config: {}, signal, sessionId: "from-chat" }
    const actor = { kind: "agent", sessionId: "from-chat" }
    await manage.execute(args, ctx)
    await run.execute({ taskId: "t1" }, ctx)
    await remove.execute({ taskId: "t1" }, ctx)
    expect(h.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ createdBy: { ...actor, pluginId: PLUGIN_ID } }),
      { signal }
    )
    expect(h.createTask.mock.calls[0][0]).not.toHaveProperty("signal")
    expect(h.runTaskNow).toHaveBeenCalledWith("t1", { triggerSource: "run-now", actor, signal })
    expect(h.deleteTask).toHaveBeenCalledWith("t1", { actor, signal })
  })

  it("keeps the write receipt after dispatch even if the client cancels", async () => {
    const h = makeDeps()
    const ac = new AbortController()
    h.createTask.mockImplementationOnce(async () => {
      ac.abort()
      return task({ id: "requested-id" })
    })
    const [manage] = createSchedulerTools(h.deps)
    await expect(manage.execute(args, { config: {}, signal: ac.signal })).resolves.toMatchObject({
      ok: true,
      taskId: "requested-id",
    })
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it("relays list failures, and resolves IDs independently of list filters", async () => {
    const h = makeDeps()
    h.listTasks.mockRejectedValueOnce(new Error("offline"))
    h.getTask.mockResolvedValue(task())
    const [manage, remove, run] = createSchedulerTools(h.deps)
    await expect(manage.execute({ action: "list" }, { config: {} })).resolves.toEqual({
      ok: false,
      error: "offline",
    })
    for (const tool of [run, remove]) {
      await expect(tool.execute({ taskId: "t1" }, { config: {} })).resolves.toMatchObject({
        ok: true,
        taskId: "t1",
      })
    }
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    expect(h.getTask).toHaveBeenCalledTimes(2)
  })
})

describe("scheduler-tools activation", () => {
  it("registers list/create freely and delete/run behind approval, through ctx.userScheduler", async () => {
    const registered: PluginToolRegistration[] = []
    const { ctx } = createTestPluginContext({
      pluginId: PLUGIN_ID,
      overrides: {
        agent: { registerTool: (tool: PluginToolRegistration) => void registered.push(tool) },
        userScheduler: {
          getPolicy: jest.fn(async () => DEFAULT_PERMISSION_POLICY),
          listTasks: jest.fn(async () => []),
          getTask: jest.fn(async () => null),
          createTask: jest.fn(),
          deleteTask: jest.fn(),
          runTaskNow: jest.fn(),
        },
      },
    })

    await definition.activate(ctx)
    expect(registered.map((tool) => tool.name)).toEqual([MANAGE_TOOL, DELETE_TOOL, RUN_TOOL])
    for (const tool of registered) expect(Object.hasOwn(tool, "pluginId")).toBe(false)
    const approval = Object.fromEntries(
      registered.map((tool) => [tool.name, tool.definition.requiresApproval])
    )
    expect(approval).toEqual({ [MANAGE_TOOL]: false, [DELETE_TOOL]: true, [RUN_TOOL]: true })
    expect(registered.find((tool) => tool.name === RUN_TOOL)?.definition.timeoutMs).toBe(600_000)

    const manage = registered[0]!
    await expect(manage.execute({ action: "list" }, { config: {} })).resolves.toEqual({
      ok: true,
      action: "list",
      count: 0,
      tasks: [],
    })
    expect(ctx.userScheduler.listTasks).toHaveBeenCalledTimes(1)
  })

  it("turns a thrown dependency into a structured error", async () => {
    const h = makeDeps()
    h.getPolicy.mockRejectedValueOnce(new Error("settings unavailable"))
    const [manage] = createSchedulerTools(h.deps)
    await expect(manage!.execute({ action: "list" }, { config: {} })).resolves.toEqual({
      ok: false,
      error: "settings unavailable",
    })
  })

  it("releases the Bot's captured context when the activation is disposed", async () => {
    const { ctx, dispose } = createTestPluginContext({ pluginId: PLUGIN_ID })
    await definition.activate(ctx)
    await dispose()
    const botCtx = {
      config: {},
      step: { run: async <T>(_: string, fn: () => Promise<T>) => fn() },
      progress: jest.fn(),
      log: jest.fn(),
    }
    await expect(scheduleDigestBot(botCtx as never)).rejects.toThrow("not active")
  })
})
