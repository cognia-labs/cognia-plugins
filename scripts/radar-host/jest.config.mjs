import path from "node:path"
import { pathToFileURL } from "node:url"

// Run with the Host's database, transforms and runtime bindings, including
// when the candidate packages live outside the prepared Host checkout.
const host = process.cwd()
const { default: configure } = await import(pathToFileURL(path.join(host, "jest.config.ts")))
const { projects } = await configure()
const dom = projects.find((project) => project.displayName === "jsdom")
if (!dom) throw new Error("Missing Host jsdom Jest project")

export default {
  ...dom,
  rootDir: host,
  roots: [import.meta.dirname],
  displayName: "radar-host",
  testMatch: ["**/dispatch.spec.js"],
  testPathIgnorePatterns: ["/node_modules/"],
  moduleNameMapper: {
    "^(react|react-dom|dexie|next-intl|lucide-react)(/.*)?$": "<rootDir>/node_modules/$1$2",
    ...dom.moduleNameMapper,
  },
}
