import {
  definePlugin,
  definePluginManifest,
  type PluginManifest,
  type PluginContext,
  type BotHandlerV1,
} from "@cognia/plugin-sdk"
import type { BotLifecycleHookV1 } from "@cognia/plugin-sdk/api/bot"
import metadata from "../plugin.json"
import { Radar } from "./store"
import { getActive, requireRadar, setActive } from "./active"
import { refresh } from "./bot"

export { RadarView } from "./view"
export const manifest = definePluginManifest({ ...(metadata as unknown as PluginManifest) })
export const radarBot: BotHandlerV1 = (run) => refresh(requireRadar(), run)
export const onConfigure: BotLifecycleHookV1 = ({ installation }) =>
  requireRadar().invalidate(installation.id)
export const onUninstall: BotLifecycleHookV1 = ({ installation }) =>
  requireRadar().invalidate(installation.id, true)
export const onArm: BotLifecycleHookV1 = async ({ installation, trigger }) => {
  if (trigger?.id === "poll")
    await requireRadar().subs.update(installation.id, { poll: trigger.armed })
}
export default definePlugin({
  manifest,
  activate: async (context: PluginContext) => {
    const enable = () => {
      if (getActive()?.ctx === context) return
      const radar = new Radar(context)
      radar.watch()
      setActive(radar)
    }
    const disable = () => {
      if (getActive()?.ctx === context) setActive()
    }
    enable()
    context.lifecycle.onDispose(disable, "contribution-radar")
    return { onEnable: enable, onDisable: disable }
  },
  deactivate: async (context) => {
    if (getActive()?.ctx === context) setActive()
  },
})
