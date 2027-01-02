import { createVisualization } from "./model"
import {
  exportVisualizationHtml,
  exportVisualizationReport,
  exportVisualizationSvg,
  type VisualizationExportLabels,
} from "./export"

const labels: VisualizationExportLabels = {
  columns: { label: "Label", value: "Value", group: "Group", source: "Source", target: "Target" },
  dataHeading: "Data",
  emptyReport: "No visualizations.",
}

it("exports self-contained accessible SVG and HTML without injecting labels", () => {
  const spec = createVisualization({
    title: "A < B",
    profile: "bar",
    data: [{ label: "<script>", value: 2 }],
  })
  expect(new TextDecoder().decode(exportVisualizationSvg(spec))).toContain("&lt;script&gt;")
  const html = new TextDecoder().decode(exportVisualizationHtml(spec, labels, "zh-CN"))
  expect(html).not.toContain("<script>")
  expect(html).toContain('lang="zh-CN"')
  expect(html).toContain("<svg")
  expect(html).toContain("<th>Label</th>")
})

it("report renders every session visualization into one standalone document", () => {
  const a = createVisualization({
    title: "Revenue",
    profile: "bar",
    data: [{ label: "Q1", value: 10 }],
  })
  const b = createVisualization({
    title: "Share",
    profile: "pie",
    data: [
      { label: "A", value: 3 },
      { label: "B", value: 1 },
    ],
  })
  const html = exportVisualizationReport([a, b], { title: "Report", lang: "en", labels })
  expect(html).toContain("Revenue")
  expect(html).toContain("Share")
  // Each chart ships its wide and its phone-width layout.
  expect((html.match(/<svg/g) ?? []).length).toBe(4)
  expect(html).toContain("@media (max-width:520px)")
  expect(html).toContain('name="viewport"')
  expect(html).toContain('class="table-scroll"')
  expect(exportVisualizationReport([], { title: "Report", lang: "en", labels })).toContain(
    "No visualizations."
  )
})

it("keeps the zero-share explanation in SVG, HTML, and session reports", () => {
  const source = createVisualization({
    title: "Share",
    profile: "donut",
    data: [{ label: "A", value: 0 }],
  })
  const localized = { ...labels, noShares: "无可计算的占比" }
  for (const output of [
    new TextDecoder().decode(exportVisualizationSvg(source, localized)),
    new TextDecoder().decode(exportVisualizationHtml(source, localized)),
    exportVisualizationReport([source], { title: "Test", lang: "zh-CN", labels: localized }),
  ]) {
    expect(output).toContain("无可计算的占比")
    expect(output).not.toContain("(100%)")
  }
})

it("exports every table row, field and exact value even after row 20", () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    label: `entry-${i + 1} & accurate original label retained in full`,
    value: i + 0.125,
    group: `group-${i + 1}`,
  }))
  const spec = createVisualization({ title: "Table", profile: "table", data: rows })
  const svg = new TextDecoder().decode(exportVisualizationSvg(spec, labels))
  expect(svg.match(/entry-\d+/g)).toHaveLength(25)
  expect(svg).toContain("entry-25 &amp; accurate original label retained in full")
  expect(svg).toContain("24.125")
  expect(svg).toContain("group-25")
  expect(svg).toContain(">Group</text>")
  const height = Number(svg.match(/viewBox="0 0 [\d.]+ ([\d.]+)"/)?.[1])
  const y = Number(svg.match(/<text [^>]* y="([\d.]+)"[^>]*>entry-25 /)?.[1])
  expect(height).toBeGreaterThan(y)
})

it("writes one accessible HTML data table without duplicating table rows as responsive SVGs", () => {
  const table = createVisualization({
    title: "Rows",
    profile: "table",
    data: [{ label: "Only once", value: 3 }],
  })
  const html = new TextDecoder().decode(exportVisualizationHtml(table, labels))
  expect(html.match(/Only once/g)).toHaveLength(1)
  expect(html).toContain("<table>")
  expect(html).not.toContain("<svg")
})
