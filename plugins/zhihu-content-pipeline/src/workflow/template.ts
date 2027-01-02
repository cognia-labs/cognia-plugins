import { defineWorkflowTemplate } from "@cognia/plugin-sdk"
import type {
  PluginWorkflowTemplateDef,
  PluginWorkflowTemplateNode,
  PluginWorkflowTemplateEdge,
} from "@cognia/plugin-sdk"
import { nodeKind } from "../ids"
import { SAVE_TOPICS_KIND } from "../nodes/save-topics"

const SAVE_TOPICS_NODE_KIND = nodeKind(SAVE_TOPICS_KIND)

const RANK_SYSTEM_PROMPT =
  "你是知乎选题编辑。给你一份知乎热榜原始数据，请聚类去重、判断每个话题是否适合写知乎回答（有具体的人+具体信息、现有回答有空白），" +
  "为每个候选打 0-100 分并给一句升温/适配理由。只输出一个 JSON 数组，元素形如 " +
  '{ "title": string, "url": string, "reason": string, "score": number }，按 score 降序，最多 8 条。不要输出 JSON 以外的任何文字。'

const NODES: PluginWorkflowTemplateNode[] = [
  {
    id: "note",
    type: "annotation.note",
    typeVersion: 1,
    position: { x: 0, y: -130 },
    data: {
      label: "运行前检查",
      params: {
        text:
          "这是手动草稿，工作流和每日 09:00 触发器均未启用，当前没有下次运行。\n" +
          "先在桌面端安装 zget-cli 并执行 zget login，在「设置 → AI」配置模型路由，再手动运行并核对终端命令。\n" +
          "终端命令属于高风险操作，默认策略会阻止未经审批的自动运行。若需定时执行，请在命令前添加审批步骤，安排人员响应，检查时区，再启用触发器和工作流。",
      },
    },
  },
  {
    id: "trigger",
    type: "trigger.cron",
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: "每日 09:00（初始未启用）", params: { cron: "0 9 * * *" } },
  },
  {
    id: "scan",
    type: "action.system.terminal",
    typeVersion: 1,
    position: { x: 240, y: 0 },
    data: {
      label: "知乎热榜",
      params: {
        command: "zget hot --format json",
        onFailure: "throw",
        // A cron-triggered run has nobody present to answer a consent prompt.
        // Without this the node takes the DOCK path (`terminal.ts`), which
        // calls `requestAgentTrust` and opens a tab — so the 09:00 run just
        // sat waiting on a dialog until it timed out and failed the workflow.
        unattended: true,
      },
    },
  },
  {
    id: "rank",
    type: "ai.prompt",
    typeVersion: 2,
    position: { x: 480, y: 0 },
    data: {
      label: "聚类打分",
      params: {
        // `routed` uses the app's configured provider routing. WITHOUT it the
        // node falls into `ai-prompt`'s explicit branch, which needs
        // provider+model+apiKey ON THE NODE — the template has no place to put
        // them, so every run hit the "using stub echo" fallback, `save` failed
        // to parse the echo and swallowed it, and the daily cron wrote 0 rows
        // while reporting success.
        mode: "routed",
        systemPrompt: RANK_SYSTEM_PROMPT,
        // NOTE: no `.out` wrapper — the runtime stores a node's raw executor
        // output at `upstream[id]` (see lib/workflow/editor/expr-ref.ts).
        userPrompt: "知乎热榜原始数据如下，请产出候选选题 JSON：\n\n{{ $node['scan'].output }}",
      },
    },
  },
  {
    id: "save",
    type: SAVE_TOPICS_NODE_KIND,
    typeVersion: 1,
    position: { x: 720, y: 0 },
    data: {
      label: "存选题候选",
      params: { candidates: "{{ $node['rank'].completion }}", source: "zhihu-hot" },
    },
  },
]

const EDGES: PluginWorkflowTemplateEdge[] = [
  { id: "e_trigger_scan", source: "trigger", target: "scan" },
  { id: "e_scan_rank", source: "scan", target: "rank" },
  { id: "e_rank_save", source: "rank", target: "save" },
]

export const TOPIC_DISCOVERY_TEMPLATE = defineWorkflowTemplate({
  id: "zhihu-topic-discovery",
  name: "知乎选题候选（手动草稿）",
  description:
    "桌面端手动采集热榜、打分并保存选题。每日 09:00 触发器初始关闭，默认策略会阻止未经审批的终端命令自动运行。",
  category: "automation",
  icon: "Newspaper",
  complexity: "intermediate",
  nodes: NODES,
  edges: EDGES,
  requires: {
    pluginNodeKinds: [SAVE_TOPICS_NODE_KIND],
  },
}) satisfies PluginWorkflowTemplateDef
