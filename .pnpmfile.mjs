// Every `pnpm install` here, including the one pnpm runs by itself before
// `pnpm exec` or a script when node_modules is out of date, first checks that
// `.vendor/authoring-kit/` is the kit `authoring-kit.lock.json` pins. The kit's
// packages are `file:` tarballs, so installing against another kit would
// silently rewrite their integrity in pnpm-lock.yaml. After pulling a new pin,
// run `node scripts/bootstrap.mjs`, then `pnpm install`.
import { assertKitPinned } from "./scripts/bootstrap.mjs"

export const hooks = {
  preResolution({ lockfileDir }) {
    assertKitPinned({ root: lockfileDir })
  },
}
