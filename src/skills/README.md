# Public skill registry

The registry downloads a snapshot of
[`tableau/tableau-ai-utilities`](https://github.com/tableau/tableau-ai-utilities) using GitHub's
repository tarball REST endpoint for `main`. It reads only `tableau-mcp-skills/general/`. Each
skill's `SKILL.md`, README and supporting files are exposed as individual `skill://` resources.
Downloaded files are never executed or extracted to disk.

The first enabled registration initializes a shared Promise for the MCP process. Concurrent initial
callers share that download. All later client sessions, `skills/list`, `skills/get` and resource
reads use the same in-memory snapshot and make no additional GitHub requests. Resource bytes remain
consistent with their advertised sizes and SHA-256 digests. Restart the process to pick up
repository changes; there is no periodic refresh or persistent offline cache.

If initialization fails, the process remembers that failure. Skills methods return an internal error
rather than a successful empty catalog, and unrelated Tableau tools can still register. Restart the
server to retry. A valid empty general directory is an empty catalog; malformed individual skill
frontmatter is skipped with a warning, preserving the existing registry behavior.

## Network and archive boundaries

The process requires outbound HTTPS to `api.github.com` and `codeload.github.com`. The REST API
download redirect is permitted only to the Utilities repository on `https://codeload.github.com`. No
GitHub token is required. The download has a 30-second timeout and a 32 MiB compressed limit.
Decompression is limited to 128 MiB; each selected skill is limited to 512 files and 16 MiB. Unsafe
paths, unexpected archive roots, duplicate selected files and non-regular skill files (including
links) fail initialization. Dotfiles are ignored.

## Tests

`repository.test.ts` uses generated tar archives and mocked HTTP responses. Other registry and
protocol tests use in-memory file maps (a test-only helper reads directory fixtures); they must not
access GitHub. End-to-end client testing is separate from these unit tests and must verify skill
discovery plus referenced-resource reads.

Skill directory names must use ASCII letters, digits, dots, underscores or hyphens, starting with a
letter or digit. File path segments are percent-encoded in resource URIs; control characters are
rejected. Invalid UTF-8 text files are served as binary blobs to preserve their advertised digest.

The parsed archive root (including its revision suffix) is logged with the selected file count for
snapshot provenance. The first initialization waits for GitHub; even ordinary client operations can
wait for that initialization to finish. Native fetch proxy behavior depends on the Node runtime
configuration; this loader does not configure an HTTP proxy.
