#!/usr/bin/env node
// Build the plugin marketplace that Cognia's Discover page subscribes to, and
// publish it to its own branch.
//
//   node scripts/marketplace.mjs build --out <dir>
//   node scripts/marketplace.mjs publish --dir <dir> [--branch marketplace] [--remote origin]
//
// Cognia installs a catalog entry by copying a directory of the repository
// without building it. `plugins/<name>` holds TypeScript sources, so a catalog
// over them would install plugins that cannot start. `build` therefore writes a
// tree of its own: a `marketplace.json`, and one built package per plugin that
// `marketplace-plugins.json` lists.
//
// `publish` commits that tree on top of the branch and never rewrites it. An
// installed plugin's origin names the commit it came from, which has to stay
// reachable.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KIT_DIR, readKitPin } from "./bootstrap.mjs";
import { listSet } from "./release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_FILE = "marketplace-plugins.json";
export const CATALOG_FILE = "marketplace.json";
export const MARKETPLACE_BRANCH = "marketplace";

/**
 * What Cognia's GitHub installer accepts (`lib/plugin/convert/source-snapshot.ts`
 * and `crates/cognia-plugin-runtime/src/github/installer.rs` in the Host). A
 * package past one of these would be listed and then refused, or installed
 * incomplete.
 */
export const INSTALL_LIMITS = {
  entries: 2_000,
  textBytes: 1_000_000,
  textFile:
    /\.(?:md|markdown|txt|json|jsonc|toml|ya?ml|js|mjs|cjs|ts|tsx|jsx|sh|bash|zsh|py|rs|css|html)$/i,
  skippedDirectories: [".git", ".github", "node_modules", "target"],
};

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** Tracked frontend plugins as `directory -> manifest`. Untracked work in progress is not ours to judge. */
function trackedFrontendPlugins(root) {
  const tracked = execFileSync("git", ["ls-files", "plugins/*/plugin.json"], {
    cwd: root,
    encoding: "utf8",
  });
  const plugins = new Map();
  for (const file of tracked.split("\n").filter(Boolean)) {
    const [, directory, ...rest] = file.split("/");
    if (rest.length !== 1 || !fs.existsSync(path.join(root, file))) continue;
    const manifest = readJson(path.join(root, file));
    if (manifest.type === "frontend") plugins.set(directory, manifest);
  }
  return plugins;
}

/** Problems in `config`: every unshipped frontend plugin is listed, or unlisted with a reason. */
export function configProblems({ config, plugins, shippedDirectories }) {
  const problems = [];
  const listed = new Set(config.listed);
  const unlisted = new Map(Object.entries(config.unlisted));
  if (listed.size !== config.listed.length)
    problems.push("`listed` repeats a plugin");
  for (const directory of [...listed, ...unlisted.keys()]) {
    if (!plugins.has(directory))
      problems.push(`${directory} is not a frontend plugin of this repository`);
    else if (shippedDirectories.has(directory))
      problems.push(`${directory} already ships with the app`);
    if (listed.has(directory) && unlisted.has(directory))
      problems.push(`${directory} is both listed and unlisted`);
  }
  for (const [directory, reason] of unlisted)
    if (typeof reason !== "string" || !reason.trim())
      problems.push(`${directory} is unlisted without a reason`);
  for (const directory of plugins.keys())
    if (
      !shippedDirectories.has(directory) &&
      !listed.has(directory) &&
      !unlisted.has(directory)
    )
      problems.push(
        `${directory} does not ship with the app: list it, or say why not`,
      );
  return [...new Set(problems)];
}

/** Why Cognia could not install the package in `directory`; empty when it can. */
export function packageProblems(directory) {
  const problems = [];
  const files = listSet(directory);
  const directories = new Set();
  for (const { path: file } of files) {
    const segments = file.split("/").slice(0, -1);
    segments.forEach((segment, index) => {
      directories.add(segments.slice(0, index + 1).join("/"));
      if (INSTALL_LIMITS.skippedDirectories.includes(segment))
        problems.push(`${file} is in a directory the installer skips`);
    });
    const { size } = fs.statSync(path.join(directory, file));
    if (INSTALL_LIMITS.textFile.test(file) && size > INSTALL_LIMITS.textBytes)
      problems.push(
        `${file} has ${size} bytes, more than the ${INSTALL_LIMITS.textBytes} a text file may have`,
      );
  }
  if (files.length + directories.size > INSTALL_LIMITS.entries)
    problems.push(
      `it has ${files.length + directories.size} entries, more than ${INSTALL_LIMITS.entries}`,
    );
  const manifestFile = path.join(directory, "plugin.json");
  if (!fs.existsSync(manifestFile))
    return [...problems, "plugin.json is missing"];
  const manifest = readJson(manifestFile);
  for (const field of ["main", "styles"]) {
    const entry = manifest[field];
    if (entry === undefined && field === "styles") continue;
    if (
      typeof entry !== "string" ||
      !fs.existsSync(path.join(directory, entry))
    )
      problems.push(
        `its ${field} entry ${JSON.stringify(entry)} is not in the package`,
      );
    else if (/\.[cm]?tsx?$/.test(entry))
      problems.push(`its ${field} entry ${entry} is not built`);
  }
  return problems;
}

/** The catalog Cognia reads. `plugins` are `{ manifest, source }`. */
export function marketplaceCatalog({ config, plugins, provenance }) {
  const entries = plugins
    .map(({ manifest, source }) => ({
      name: manifest.name,
      id: manifest.id,
      source,
      version: manifest.version,
      ...(manifest.description ? { description: manifest.description } : {}),
    }))
    .sort((left, right) => (left.id < right.id ? -1 : 1));
  // A catalog addresses its plugins by name in presets, and by id once installed.
  for (const field of ["id", "name"]) {
    const seen = new Set();
    for (const entry of entries) {
      if (typeof entry[field] !== "string" || !entry[field].trim())
        throw new Error(`${entry.source} has no ${field}`);
      if (seen.has(entry[field]))
        throw new Error(
          `Two listed plugins share the ${field} ${entry[field]}`,
        );
      seen.add(entry[field]);
    }
  }
  return {
    name: config.name,
    owner: config.owner,
    builtFrom: provenance,
    plugins: entries,
  };
}

function shippedPlugins(root) {
  const profile = readJson(
    path.join(root, KIT_DIR, "contract/product-profile.json"),
  );
  return new Set([
    ...profile.browser.map((plugin) => plugin.directory),
    ...Object.keys(profile.desktop),
    ...profile.companions.map((plugin) => plugin.directory),
  ]);
}

/** The marketplace configuration, checked against this checkout's plugins. */
export function readMarketplaceConfig(root = ROOT) {
  const config = readJson(path.join(root, CONFIG_FILE));
  const problems = configProblems({
    config,
    plugins: trackedFrontendPlugins(root),
    shippedDirectories: shippedPlugins(root),
  });
  if (problems.length)
    throw new Error(`${CONFIG_FILE}:\n  ${problems.join("\n  ")}`);
  return config;
}

/** Build every listed plugin into `outDir` with its catalog. `outDir` must not exist or be empty. */
export async function buildMarketplace({ root = ROOT, outDir }) {
  outDir = path.resolve(outDir);
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length)
    throw new Error(`${outDir} is not empty; stale files would be published`);
  const config = readMarketplaceConfig(root);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  // Loaded here: `publish` runs in a job without the packager's dependencies.
  const { buildAll } = await import("./build.mjs");
  const staging = fs.mkdtempSync(
    path.join(os.tmpdir(), "cognia-marketplace-packages-"),
  );
  try {
    const packages = await buildAll({
      root,
      requested: config.listed,
      outDir: staging,
    });
    const plugins = [];
    for (const { id, directory } of packages) {
      const source = `plugins/${id}`;
      const target = path.join(outDir, source);
      fs.cpSync(path.join(staging, id), target, { recursive: true });
      // Shown before installing. Most packages leave them out.
      for (const name of ["README.md", "LICENSE"]) {
        const original = path.join(root, "plugins", directory, name);
        if (fs.existsSync(original) && !fs.existsSync(path.join(target, name)))
          fs.copyFileSync(original, path.join(target, name));
      }
      const problems = packageProblems(target);
      if (problems.length)
        throw new Error(
          `Cognia could not install ${id}:\n  ${problems.join("\n  ")}`,
        );
      plugins.push({
        manifest: readJson(path.join(target, "plugin.json")),
        source,
      });
    }
    const catalog = marketplaceCatalog({
      config,
      plugins,
      provenance: { revision, kitSha256: readKitPin(root).sha256 },
    });
    fs.copyFileSync(path.join(root, "LICENSE"), path.join(outDir, "LICENSE"));
    fs.writeFileSync(
      path.join(outDir, CATALOG_FILE),
      JSON.stringify(catalog, null, 2) + "\n",
    );
    return catalog;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Plugins whose published files change while their version stays. Someone who
 * installed that version has no way to notice.
 */
export function sameVersionChanges(previous, next, changedSources) {
  const before = new Map(previous.plugins.map((plugin) => [plugin.id, plugin]));
  return next.plugins
    .filter(
      (plugin) =>
        before.get(plugin.id)?.version === plugin.version &&
        changedSources.has(plugin.source),
    )
    .map((plugin) => `${plugin.id} ${plugin.version}`);
}

/** Commit the tree in `dir` on top of `branch` and push it. Never rewrites the branch. */
export function publishMarketplace({
  root = ROOT,
  dir,
  branch = MARKETPLACE_BRANCH,
  remote = "origin",
  message,
}) {
  dir = path.resolve(dir);
  const catalog = readJson(path.join(dir, CATALOG_FILE));
  const scratch = fs.mkdtempSync(
    path.join(os.tmpdir(), "cognia-marketplace-index-"),
  );
  const git = (args, env = {}) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, ...env },
    }).trim();
  const ref = `refs/heads/${branch}`;
  try {
    const published = git(["ls-remote", remote, ref]).split(/\s/)[0];
    if (published) git(["fetch", "--quiet", "--no-tags", remote, published]);
    const index = {
      GIT_INDEX_FILE: path.join(scratch, "index"),
      GIT_WORK_TREE: dir,
      GIT_DIR: git(["rev-parse", "--absolute-git-dir"]),
    };
    // Built files live under dist/, which ignore rules may name.
    execFileSync("git", ["add", "--all", "--force", "."], {
      cwd: dir,
      env: { ...process.env, ...index },
      stdio: "inherit",
    });
    const tree = git(["write-tree"], index);
    if (published && git(["rev-parse", `${published}^{tree}`]) === tree)
      return { published: false, commit: published, unversioned: [] };
    let unversioned = [];
    if (published) {
      const changed = git(["diff", "--name-only", published, tree])
        .split("\n")
        .filter(Boolean);
      const sources = new Set(
        changed.map((file) => file.split("/").slice(0, 2).join("/")),
      );
      unversioned = sameVersionChanges(
        JSON.parse(git(["show", `${published}:${CATALOG_FILE}`])),
        catalog,
        sources,
      );
    }
    const commit = git([
      "commit-tree",
      tree,
      ...(published ? ["-p", published] : []),
      "-m",
      message ??
        `build: publish the marketplace from ${catalog.builtFrom.revision}`,
    ]);
    git(["push", "--quiet", remote, `${commit}:${ref}`]);
    return { published: true, commit, unversioned };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function argument(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "build" && argument(rest, "--out")) {
    const catalog = await buildMarketplace({ outDir: argument(rest, "--out") });
    console.log(
      `[marketplace] ${catalog.plugins.length} plugin(s) in ${argument(rest, "--out")}`,
    );
  } else if (command === "publish" && argument(rest, "--dir")) {
    const result = publishMarketplace({
      dir: argument(rest, "--dir"),
      branch: argument(rest, "--branch"),
      remote: argument(rest, "--remote"),
    });
    for (const plugin of result.unversioned)
      console.log(
        `::warning::${plugin} was published with changed files under the same version`,
      );
    console.log(
      `[marketplace] ${result.published ? "published" : "unchanged at"} ${result.commit}`,
    );
  } else {
    console.error(
      "usage: marketplace.mjs build --out <dir>\n       marketplace.mjs publish --dir <dir> [--branch <name>] [--remote <name>]",
    );
    process.exit(2);
  }
}
