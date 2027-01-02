const SNAPSHOT = "{{ $node['snapshot'].output }}"
const OID = "(?:[0-9a-f]{40}|[0-9a-f]{64})"

export const SNAPSHOT_PATTERN = `^${OID} ${OID} ${OID}$`

// The dock sends a single line. The snapshot branch accepts only three Git
// object identifiers before they can be interpolated as command arguments.
function command(steps: string[], withSnapshot = false): string {
  const argumentsText = withSnapshot ? ` refactor '${SNAPSHOT}'` : ""
  return `sh -ec '${steps.join("; ")}'${argumentsText}`
}

const REPOSITORY = [
  "root=$(git rev-parse --show-toplevel)",
  'cd "$root"',
  "base=$(git rev-parse --verify HEAD)",
  "branch=$(git symbolic-ref HEAD)",
  'location=$(printf "%s\\0%s" "$root" "$branch" | git hash-object --stdin)',
  "index=$(git rev-parse --path-format=absolute --git-path index)",
  'tmp=$(mktemp -d "$index.refactor.XXXXXXXX")',
  'cleanup() { rm -f -- "$tmp/paths" "$tmp/index" "$tmp/index.lock" "$tmp/diff" "$tmp/stats" "$tmp/HEAD" "$tmp/COMMIT_EDITMSG" "$tmp/config.worktree" "$tmp/commondir" "$tmp/logs/HEAD"; if test -d "$tmp/logs"; then rmdir "$tmp/logs"; fi; rmdir "$tmp"; }',
  "trap cleanup EXIT",
]

// Use the same literal path list logic before and after approval. Neither
// step stages changes in the user's index.
const CANDIDATE = [
  'export GIT_INDEX_FILE="$tmp/index"',
  'cp -p "$index" "$GIT_INDEX_FILE"',
  'git diff --cached --quiet "$base" -- || { echo "Staged changes require a new review" >&2; exit 1; }',
  'git ls-files --modified --others --exclude-standard -z > "$tmp/paths"',
  'test -s "$tmp/paths" || { echo "No pending changes to commit" >&2; exit 1; }',
  'git --literal-pathspecs add --pathspec-from-file="$tmp/paths" --pathspec-file-nul',
  "tree=$(git write-tree)",
]

export const SNAPSHOT_COMMAND = command([
  ...REPOSITORY,
  ...CANDIDATE,
  'printf "%s %s %s\\n" "$base" "$tree" "$location"',
])

const APPROVED_REPOSITORY = [
  ...REPOSITORY,
  "set -- $1",
  'test "$1" = "$base" && test "$3" = "$location" || { echo "Repository or revision changed. Review again." >&2; exit 1; }',
]

export const SUMMARY_COMMAND = command(
  [
    ...APPROVED_REPOSITORY,
    'git --no-pager diff --no-ext-diff --no-textconv --numstat "$base" "$2" -- > "$tmp/stats"',
    'if grep -q "^-[[:space:]]" "$tmp/stats"; then echo "Review binary changes manually" >&2; exit 1; fi',
    'git --no-pager diff --no-color --no-ext-diff --no-textconv --stat --patch --full-index "$base" "$2" -- > "$tmp/diff"',
    'test "$(wc -c < "$tmp/diff")" -le 200000 || { echo "Review this large patch manually" >&2; exit 1; }',
    'printf "%s\\n" "$branch"',
    'cat "$tmp/diff"',
  ],
  true
)

// Reserve the real index only during final verification and publication.
// Failed hooks leave it untouched. Later edits remain in the working tree.
export const COMMIT_COMMAND = command(
  [
    ...APPROVED_REPOSITORY,
    '(set -C; : > "$index.lock")',
    'unlock() { rm -f -- "$index.lock"; cleanup; }',
    "trap unlock EXIT",
    ...CANDIDATE,
    'test "$tree" = "$2" && test "$(git rev-parse HEAD)" = "$base" && test "$(git symbolic-ref HEAD)" = "$branch" || { echo "Changes since approval. Review again." >&2; exit 1; }',
    "common=$(git rev-parse --path-format=absolute --git-common-dir)",
    "config=$(git rev-parse --path-format=absolute --git-path config.worktree)",
    'if test -f "$config"; then cp "$config" "$tmp/config.worktree"; fi',
    'printf "%s\\n" "$common" > "$tmp/commondir"',
    'printf "%s\\n" "$base" > "$tmp/HEAD"',
    'GIT_DIR="$tmp" GIT_WORK_TREE="$root" git commit -m "refactor: automated Go backend refactor pass"',
    'candidate=$(git --git-dir="$tmp" rev-parse --verify HEAD)',
    'test "$(git show -s --format=%P "$candidate")" = "$base" && test "$(git rev-parse "$candidate^{tree}")" = "$tree" && test "$(git write-tree)" = "$tree" || { echo "A hook changed the approved commit. Review again." >&2; exit 1; }',
    'test "$(git symbolic-ref HEAD)" = "$branch" || { echo "Branch changed since approval. Review again." >&2; exit 1; }',
    'git update-ref -m "commit: refactor: automated Go backend refactor pass" "$branch" "$candidate" "$base"',
    'mv "$GIT_INDEX_FILE" "$index"',
  ],
  true
)
