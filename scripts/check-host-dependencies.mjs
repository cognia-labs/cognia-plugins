#!/usr/bin/env node
// Compare the dependency versions this repository declares with the Host's.
//
//   node scripts/check-host-dependencies.mjs <host directory>
//
// <host directory> holds the Host's package.json, pnpm-workspace.yaml,
// pnpm-lock.yaml and the patch files its patchedDependencies name: a Host
// checkout, or what scripts/sync-from-host.sh exports from the revision it
// imports. Until Cognia consumes the released set (plan P4), the Host builds
// the set it ships from the same plugin sources, so a package this repository
// resolves to another version makes the two sets differ: docx, zod, Tailwind,
// PDF.js, mermaid and the AI SDK catalog once changed 57 files of it.
//
// Compared, for every package both repositories have:
// - direct dependencies: the version this lockfile resolves for the root
//   package equals the Host root package's, or, for one the Host only has
//   deeper in its graph, is a version the Host's lockfile resolves;
// - overrides: one both declare has the same value, a `catalog:` value read
//   through its catalog; one only the Host declares is missing here when this
//   lockfile has the package it targets; an exact version only this repository
//   pins must be one the Host resolves;
// - catalog entries both declare are equal, and an exact version only this
//   repository's catalog has must be one the Host resolves;
// - patches: every Host patch for a package version this lockfile has is
//   applied here from a byte-identical file, and none is applied here alone.
// Transitive versions are not compared: lockfiles resolved at different times
// differ in some of them, and pnpm cannot move a package down to the other
// repository's version. Their effect is what the tests and the comparison of
// the produced sets check.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** A lockfile version without its peer suffix: `16.3.3(react@19.3.1)` → `16.3.3`. */
const withoutPeers = (version) => String(version).replace(/\(.*$/, "")

/** `name@version` (scoped or not) → [name, version]; a bare name has no version. */
function splitSpecifier(specifier) {
  const at = specifier.lastIndexOf("@")
  return at > 0 ? [specifier.slice(0, at), specifier.slice(at + 1)] : [specifier, undefined]
}

/**
 * The package an override key targets: `minimatch@3.1.5>brace-expansion` →
 * `brace-expansion`, `@xmldom/xmldom@>=0.7 <0.9` → `@xmldom/xmldom`. A `>`
 * before `=` or a digit belongs to a version range, not to a parent chain.
 */
export function overrideTarget(key) {
  const last = key.split(/>(?![=\d])/).at(-1)
  const at = last.indexOf("@", 1)
  return at > 0 ? last.slice(0, at) : last
}

/** What `directory` declares and resolves. */
export function readDependencyState(directory) {
  const read = (file) => fs.readFileSync(path.join(directory, file), "utf8")
  const workspace = parse(read("pnpm-workspace.yaml")) ?? {}
  const lock = parse(read("pnpm-lock.yaml")) ?? {}
  const versions = new Map()
  for (const key of Object.keys(lock.packages ?? {})) {
    const [name, version] = splitSpecifier(key)
    if (!versions.has(name)) versions.set(name, new Set())
    versions.get(name).add(version)
  }
  const importer = lock.importers?.["."] ?? {}
  const direct = new Map()
  for (const group of ["dependencies", "devDependencies", "optionalDependencies"])
    for (const [name, entry] of Object.entries(importer[group] ?? {}))
      direct.set(name, withoutPeers(entry.version))
  return {
    directory,
    direct,
    versions,
    overrides: workspace.overrides ?? {},
    catalog: workspace.catalog ?? {},
    patches: workspace.patchedDependencies ?? {},
  }
}

const effective = (value, name, catalog) =>
  value === "catalog:" || value === "catalog:default" ? catalog[name] : value

const listed = (versions) => [...versions].sort().join(", ")

/** Every difference between `here` and `host` (see the header), as sentences. */
export function compareWithHost(here, host) {
  const findings = []
  const counts = { dependencies: 0, overrides: 0, catalog: 0, patches: 0 }

  for (const [name, version] of here.direct) {
    if (/^(?:file|link|workspace):/.test(version)) continue
    const hostRoot = host.direct.get(name)
    if (hostRoot !== undefined && !/^(?:file|link|workspace):/.test(hostRoot)) {
      counts.dependencies++
      if (hostRoot !== version)
        findings.push(`dependency ${name}: ${version} here, ${hostRoot} in the Host's root package`)
      continue
    }
    // An npm alias resolves to `target@version`.
    const [target, resolved] = /^@?[^@]+@/.test(version) ? splitSpecifier(version) : [name, version]
    const hostVersions = host.versions.get(target)
    if (!hostVersions) continue
    counts.dependencies++
    if (!hostVersions.has(resolved))
      findings.push(`dependency ${name}: ${version} here; the Host resolves ${listed(hostVersions)}`)
  }

  const comparedCatalog = new Set()
  for (const [name, value] of Object.entries(here.catalog)) {
    if (name in host.catalog) {
      counts.catalog++
      comparedCatalog.add(name)
      if (String(value) !== String(host.catalog[name]))
        findings.push(`catalog ${name}: ${value} here, ${host.catalog[name]} in the Host`)
    } else if (EXACT_VERSION.test(String(value)) && host.versions.has(name)) {
      counts.catalog++
      if (!host.versions.get(name).has(String(value)))
        findings.push(`catalog ${name}: ${value} here; the Host resolves ${listed(host.versions.get(name))}`)
    }
  }

  for (const key of new Set([...Object.keys(here.overrides), ...Object.keys(host.overrides)])) {
    const target = overrideTarget(key)
    const mine = key in here.overrides ? effective(here.overrides[key], target, here.catalog) : undefined
    const theirs = key in host.overrides ? effective(host.overrides[key], target, host.catalog) : undefined
    if (mine !== undefined && theirs !== undefined) {
      counts.overrides++
      const throughCatalog = [here.overrides[key], host.overrides[key]].every((value) =>
        ["catalog:", "catalog:default"].includes(value)
      )
      // Both read the catalog entry, whose difference is already reported.
      if (throughCatalog && comparedCatalog.has(target)) continue
      if (String(mine) !== String(theirs))
        findings.push(`override ${key}: ${mine} here, ${theirs} in the Host`)
    } else if (theirs !== undefined) {
      if (!here.versions.has(target)) continue
      counts.overrides++
      findings.push(`override ${key}: the Host sets ${theirs}; this repository resolves ${target} without it`)
    } else {
      // A `catalog:` value whose entry the catalog comparison already covered.
      if (["catalog:", "catalog:default"].includes(here.overrides[key]) && comparedCatalog.has(target)) continue
      if (!EXACT_VERSION.test(String(mine)) || !host.versions.has(target)) continue
      counts.overrides++
      if (!host.versions.get(target).has(String(mine)))
        findings.push(`override ${key}: ${mine} here; the Host resolves ${listed(host.versions.get(target))}`)
    }
  }

  for (const [key, file] of Object.entries(host.patches)) {
    const [name, version] = splitSpecifier(key)
    const present = here.versions.get(name)
    if (!present || (version !== undefined && !present.has(version))) continue
    counts.patches++
    if (!(key in here.patches)) {
      findings.push(`patch ${key}: the Host applies ${file}; this repository does not`)
      continue
    }
    const mine = fs.readFileSync(path.join(here.directory, here.patches[key]))
    const theirs = fs.readFileSync(path.join(host.directory, file))
    if (!mine.equals(theirs)) findings.push(`patch ${key}: ${here.patches[key]} differs from the Host's ${file}`)
  }
  for (const key of Object.keys(here.patches))
    if (!(key in host.patches)) {
      counts.patches++
      findings.push(`patch ${key}: applied here, but the Host does not apply it`)
    }

  return { findings, counts }
}

export function checkHostDependencies({ root = ROOT, hostDirectory }) {
  return compareWithHost(readDependencyState(root), readDependencyState(hostDirectory))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const hostDirectory = process.argv[2]
  if (!hostDirectory) {
    console.error("usage: node scripts/check-host-dependencies.mjs <host directory>")
    process.exit(2)
  }
  const { findings, counts } = checkHostDependencies({ hostDirectory: path.resolve(hostDirectory) })
  const compared = `${counts.dependencies} dependencies, ${counts.overrides} overrides, ${counts.catalog} catalog entries, ${counts.patches} patches`
  if (findings.length) {
    console.error(`[host-dependencies] ${findings.length} difference(s) from the Host (${compared} compared):`)
    for (const finding of findings) console.error(`  - ${finding}`)
    console.error(
      "[host-dependencies] align package.json and pnpm-workspace.yaml with the Host, run pnpm install, then produce and compare the set again"
    )
    process.exit(1)
  }
  console.log(`[host-dependencies] matches the Host: ${compared} compared`)
}
