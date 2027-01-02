import { LOG_EVIDENCE, METRIC_EVIDENCE } from "./fixtures"
import { validateTimelineDraft } from "./validator"

describe("validateTimelineDraft", () => {
  const check = (time: string, event: string, evidenceIds = ["log_004"], component = "gateway") =>
    validateTimelineDraft(
      {
        rows: [
          {
            time,
            event,
            component,
            signals: [],
            flags: [],
            confidence: 0.9,
            sources: ["logs"],
            evidenceIds,
          },
        ],
      },
      LOG_EVIDENCE
    )
  it.each(["provider fallback", "任务已切换至备用服务"])(
    "requires one record supporting the event, component and instant for %s",
    (event) => {
      const ids = ["log_001", "log_003", "log_004"]
      expect(check("12:02:54.312", event, ids).ok).toBe(true)
      expect(check("12:02:09.113", event, ids).issues.map((e) => e.code)).toContain(
        "row.event_unsupported"
      )
      expect(check("12:02:54.312", event, ids, "provider").issues.map((e) => e.code)).toContain(
        "row.component_unsupported"
      )
    }
  )
  it.each(["12:02:54", "12:02:54.312", "2026-08-04T20:02:54.312+08:00"])(
    "matches English and Chinese fallback evidence at %s",
    (time) => {
      expect(check(time, "provider fallback").ok).toBe(true)
      expect(check(time, "任务已切换至备用服务").ok).toBe(true)
      expect(check(time, "数据库已被覆盖").issues.map((e) => e.code)).toEqual([
        "row.event_unsupported",
      ])
    }
  )
  it.each(["00:00:00", "12:02:54.313", "2026-08-03T12:02:54Z"])(
    "separates timestamp conflicts from semantic support at %s",
    (time) => {
      expect(check(time, "provider fallback").issues.map((e) => e.code)).toEqual([
        "row.time_conflict",
      ])
    }
  )
  it.each(["25:30:00", "2026-08-04T12:02:54", ""])(
    "rejects invalid or ambiguous times %s",
    (time) => {
      expect(check(time, "provider fallback").issues.map((e) => e.code)).toEqual([
        "row.time_invalid",
      ])
    }
  )

  it("rejects an empty timeline and malformed rows", () => {
    const empty = validateTimelineDraft({ rows: [] }, LOG_EVIDENCE)
    const malformed = validateTimelineDraft({ rows: [null as never] }, LOG_EVIDENCE)

    expect(empty.issues.map((item) => item.code)).toContain("timeline.empty")
    expect(malformed.issues.map((item) => item.code)).toContain("row.invalid")
  })

  it("rejects rows without evidence", () => {
    const result = validateTimelineDraft(
      {
        rows: [
          {
            time: "12:02:10",
            component: "gateway",
            event: "fallback happened",
            signals: [],
            evidenceIds: [],
            sources: ["logs"],
            confidence: 0.9,
            flags: ["fallback"],
          },
        ],
      },
      LOG_EVIDENCE
    )

    expect(result.ok).toBe(false)
    expect(result.issues.map((issue) => issue.code)).toContain("row.evidence_missing")
  })

  it("rejects unknown evidence ids and uncited sources", () => {
    const result = validateTimelineDraft(
      {
        rows: [
          {
            time: "12:02:10",
            component: "gateway",
            event: "fallback happened",
            signals: [],
            evidenceIds: ["missing"],
            sources: ["trace"],
            confidence: 0.9,
            flags: ["fallback"],
          },
        ],
      },
      LOG_EVIDENCE
    )

    expect(result.ok).toBe(false)
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["row.evidence_unknown", "row.source_uncited"])
    )
  })

  it("rejects invalid confidence and unsupported finding evidence", () => {
    const result = validateTimelineDraft(
      {
        rows: [
          {
            time: "12:02:54",
            component: "gateway",
            event: "fallback occurred",
            signals: [],
            evidenceIds: ["log_004"],
            sources: ["logs", "file"],
            confidence: 2,
            flags: ["fallback"],
          },
        ],
        findings: [{ text: "token was exposed", evidenceIds: ["missing"] }],
      },
      LOG_EVIDENCE
    )

    expect(result.issues.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        "row.confidence_invalid",
        "finding.evidence_unknown",
        "finding.sensitive_text",
      ])
    )
  })

  it("rejects sensitive user-facing text", () => {
    const result = validateTimelineDraft(
      {
        rows: [
          {
            time: "12:02:10",
            component: "gateway",
            event: "api_key ak_789 was used",
            signals: [],
            evidenceIds: ["log_001"],
            sources: ["logs"],
            confidence: 0.9,
            flags: [],
          },
        ],
      },
      LOG_EVIDENCE
    )

    expect(result.ok).toBe(false)
    expect(result.issues.map((issue) => issue.code)).toContain("row.sensitive_text")
  })

  it.each(["tenant t-001", "user u-123", "client IP 10.20.30.40"])(
    "rejects unredacted subject data: %s",
    (event) => {
      const result = validateTimelineDraft(
        {
          rows: [
            {
              time: "12:02:09",
              component: "gateway",
              event,
              signals: [],
              evidenceIds: ["log_001"],
              sources: ["logs"],
              confidence: 0.9,
              flags: [],
            },
          ],
        },
        LOG_EVIDENCE
      )

      expect(result.issues.map((issue) => issue.code)).toContain("row.sensitive_text")
    }
  )

  it("rejects fabricated provider, status, model, latency, component, and event claims", () => {
    const result = validateTimelineDraft(
      {
        rows: [
          {
            time: "12:02:54",
            component: "database",
            event: "database corrupted provider qwen-vllm-c status=500 model=qwen4-99b 999ms",
            signals: [],
            evidenceIds: ["log_004"],
            sources: ["logs"],
            confidence: 0.9,
            flags: ["error"],
          },
        ],
      },
      LOG_EVIDENCE
    )

    expect(result.issues.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        "row.component_unsupported",
        "row.claim_unsupported",
        "row.event_unsupported",
      ])
    )
  })

  it("rejects request events inferred from metrics alone", () => {
    const result = validateTimelineDraft(
      {
        rows: [
          {
            time: "12:02:54",
            component: "gateway",
            event: "fallback occurred",
            signals: ["fallback"],
            evidenceIds: ["metric_001"],
            sources: ["metrics"],
            confidence: 0.7,
            flags: ["fallback"],
          },
        ],
      },
      METRIC_EVIDENCE
    )

    expect(result.issues.map((issue) => issue.code)).toContain("row.metrics_only_event")
  })
})
