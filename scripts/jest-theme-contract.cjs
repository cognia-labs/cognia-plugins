// The Host runs these same suites against its appearance modules. In the
// standalone repository derive the editable palette from the pinned kit, not
// from a theme under test. Ink colors are computed by the Host. Link and mark
// are editable CSS variables with no Tailwind --color-* alias.
const { css, hostVariables } = require("../.vendor/authoring-kit/contract/style.json")
const ink = new Set(["--success-ink", "--warning-ink", "--info-ink"])
const tokens = new Set(["--link", "--mark"])
for (const [, token] of css.matchAll(/--color-[\w-]+:\s*var\((--[\w-]+)\)/g)) {
  if (!ink.has(token)) tokens.add(token)
}
for (const token of tokens) {
  if (!hostVariables.includes(token)) throw new Error(`Unknown kit theme variable: ${token}`)
}

// Theme manifests ship opaque sRGB hex values. Reject other formats rather
// than assuming a default color for a value we cannot measure.
function luminance(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`Expected an opaque theme color: ${hex}`)
  const [red, green, blue] = hex.slice(1).match(/../g).map((channel) => {
    const value = parseInt(channel, 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function wcagContrast(foreground, background) {
  const a = luminance(foreground)
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

module.exports = { THEME_TOKEN_CSS_VARS: [...tokens], wcagContrast }
