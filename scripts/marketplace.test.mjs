import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  configProblems,
  INSTALL_LIMITS,
  marketplaceCatalog,
  packageProblems,
  publishMarketplace,
  readMarketplaceConfig,
  sameVersionChanges,
} from "./marketplace.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function scratch(t, files = {}) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "cognia-marketplace-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  write(directory, files);
  return directory;
}

function write(directory, files) {
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, relative)), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(directory, relative),
      typeof content === "string" ? content : JSON.stringify(content),
    );
  }
}

test("this repository's configuration places every plugin the app does not ship", () => {
  assert.ok(readMarketplaceConfig(root).listed.length > 0);
});

test("a plugin nobody placed, a shipped one and a missing reason are refused", () => {
  const plugins = new Map(
    ["new", "shipped", "listed", "quiet"].map((directory) => [directory, {}]),
  );
  const problems = configProblems({
    config: {
      listed: ["listed", "shipped", "gone"],
      unlisted: { quiet: " ", listed: "Also here." },
    },
    plugins,
    shippedDirectories: new Set(["shipped"]),
  });
  assert.deepEqual(problems.sort(), [
    "gone is not a frontend plugin of this repository",
    "listed is both listed and unlisted",
    "new does not ship with the app: list it, or say why not",
    "quiet is unlisted without a reason",
    "shipped already ships with the app",
  ]);
});

test("a built package installs; sources and oversized or skipped files do not", (t) => {
  const built = {
    "plugin.json": {
      id: "a",
      main: "dist/index.js",
      styles: "dist/plugin.css",
    },
    "dist/index.js": "",
    "dist/plugin.css": "",
  };
  assert.deepEqual(packageProblems(scratch(t, built)), []);

  // What a catalog over plugins/<name> would have pointed at.
  const source = scratch(t, {
    "plugin.json": { id: "a", main: "src/index.ts" },
    "src/index.ts": "",
  });
  assert.deepEqual(packageProblems(source), [
    "its main entry src/index.ts is not built",
  ]);

  assert.deepEqual(
    packageProblems(
      scratch(t, { "plugin.json": { id: "a", main: "dist/index.js" } }),
    ),
    ['its main entry "dist/index.js" is not in the package'],
  );
  assert.deepEqual(packageProblems(scratch(t, { "dist/index.js": "" })), [
    "plugin.json is missing",
  ]);

  const large = scratch(t, {
    ...built,
    "dist/index.js": "x".repeat(INSTALL_LIMITS.textBytes + 1),
    "assets/photo.png": "x".repeat(INSTALL_LIMITS.textBytes + 1),
    "vendor/node_modules/a.js": "",
  });
  const problems = packageProblems(large);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /dist\/index\.js has 1000001 bytes/);
  assert.match(
    problems[1],
    /node_modules\/a\.js is in a directory the installer skips/,
  );

  const many = scratch(t, built);
  for (let index = 0; index < INSTALL_LIMITS.entries; index++)
    fs.writeFileSync(path.join(many, `f${index}.md`), "");
  assert.match(packageProblems(many).join(), /entries, more than 2000/);
});

test("the catalog is sorted, names its owner and refuses a repeated id or name", () => {
  const config = { name: "Store", owner: "Acme" };
  const provenance = { revision: "r", kitSha256: "k" };
  const plugin = (id, name) => ({
    manifest: { id, name, version: "1.0.0" },
    source: `plugins/${id}`,
  });
  assert.deepEqual(
    marketplaceCatalog({
      config,
      provenance,
      plugins: [plugin("b", "B"), plugin("a", "A")],
    }),
    {
      name: "Store",
      owner: "Acme",
      builtFrom: provenance,
      plugins: [
        { name: "A", id: "a", source: "plugins/a", version: "1.0.0" },
        { name: "B", id: "b", source: "plugins/b", version: "1.0.0" },
      ],
    },
  );
  const repeated = (plugins) => () =>
    marketplaceCatalog({ config, provenance, plugins });
  assert.throws(
    repeated([plugin("a", "A"), plugin("a", "B")]),
    /share the id a/,
  );
  assert.throws(
    repeated([plugin("a", "A"), plugin("b", "A")]),
    /share the name A/,
  );
  assert.throws(repeated([plugin("a", "")]), /plugins\/a has no name/);
});

test("files that change under an unchanged version are reported", () => {
  const catalog = (versions) => ({
    plugins: Object.entries(versions).map(([id, version]) => ({
      id,
      version,
      source: `plugins/${id}`,
    })),
  });
  assert.deepEqual(
    sameVersionChanges(
      catalog({ kept: "1.0.0", bumped: "1.0.0", same: "1.0.0" }),
      catalog({
        kept: "1.0.0",
        bumped: "1.1.0",
        same: "1.0.0",
        added: "1.0.0",
      }),
      new Set(["plugins/kept", "plugins/bumped", "plugins/added"]),
    ),
    ["kept 1.0.0"],
  );
});

test("publishing appends to the branch, keeps built files and leaves the checkout alone", (t) => {
  const remote = scratch(t);
  const checkout = scratch(t, {
    ".gitignore": "dist\n",
    "README.md": "sources",
  });
  const git = (...args) =>
    execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "--quiet", "--bare", remote]);
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("add", ".");
  git("commit", "--quiet", "-m", "sources");
  git("remote", "add", "origin", remote);

  const tree = (version, code) => ({
    "marketplace.json": {
      builtFrom: { revision: "abc" },
      plugins: [{ id: "a", version, source: "plugins/a" }],
    },
    "plugins/a/plugin.json": { id: "a", version },
    "plugins/a/dist/index.js": code,
  });
  const dir = scratch(t, tree("1.0.0", "one"));
  fs.chmodSync(path.join(dir, "plugins/a/dist/index.js"), 0o755);
  const first = publishMarketplace({ root: checkout, dir });
  assert.equal(first.published, true);
  assert.deepEqual(publishMarketplace({ root: checkout, dir }), {
    published: false,
    commit: first.commit,
    unversioned: [],
  });

  write(dir, tree("1.0.0", "two"));
  fs.writeFileSync(path.join(dir, "extra.md"), "");
  const second = publishMarketplace({ root: checkout, dir });
  assert.deepEqual(second.unversioned, ["a 1.0.0"]);

  fs.rmSync(path.join(dir, "extra.md"));
  write(dir, tree("1.1.0", "three"));
  const third = publishMarketplace({ root: checkout, dir });
  assert.deepEqual(third.unversioned, []);

  const bare = (...args) =>
    execFileSync("git", args, { cwd: remote, encoding: "utf8" }).trim();
  assert.deepEqual(bare("rev-list", "marketplace").split("\n"), [
    third.commit,
    second.commit,
    first.commit,
  ]);
  assert.deepEqual(
    bare("ls-tree", "-r", "--name-only", "marketplace").split("\n"),
    ["marketplace.json", "plugins/a/dist/index.js", "plugins/a/plugin.json"],
  );
  assert.match(
    bare("ls-tree", first.commit, "plugins/a/dist/index.js"),
    /^100755 /,
  );
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("rev-parse", "--abbrev-ref", "HEAD"), "main");
});
