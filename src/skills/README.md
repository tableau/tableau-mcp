# Public skills

Tableau MCP serves `tableau-mcp-skills/general/` from
[`tableau/tableau-ai-utilities`](https://github.com/tableau/tableau-ai-utilities). The first skill
or skill-resource request loads one snapshot from `main`; subsequent requests in that process reuse
it. Restart the process to update skills or retry a failed load.

Loading skills does not block MCP initialization or ordinary tools. If loading fails, skill requests
return `Skills repository unavailable.` The client controls how that error is displayed.

Resource enumeration starts loading in the background and omits skill files until they are ready, so
pending or failed loading does not hide other resources. Connected sessions that received an
incomplete resource list are notified when skill files become available. Subsequent enumeration
includes those files; skill discovery and reads still wait for loading and report failures
explicitly.

## Configuration

Each environment variable independently overrides its default. Sizes are bytes and the timeout is
milliseconds. Overrides must be positive decimal integers; empty or invalid values are rejected.
Restart the process after changing configuration.

| Variable                     | Default               | Limit                          |
| ---------------------------- | --------------------- | ------------------------------ |
| `SKILLS_MAX_DOWNLOAD_BYTES`  | `33554432` (32 MiB)   | Compressed download            |
| `SKILLS_MAX_ARCHIVE_BYTES`   | `134217728` (128 MiB) | Entire decompressed archive    |
| `SKILLS_MAX_SKILL_BYTES`     | `16777216` (16 MiB)   | File bytes per skill           |
| `SKILLS_MAX_SKILL_FILES`     | `512`                 | Files per skill                |
| `SKILLS_DOWNLOAD_TIMEOUT_MS` | `30000` (30 seconds)  | Network wait; excludes parsing |

These are input safeguards, not a process-memory limit. Exceeding a limit rejects the snapshot.
Malformed skills and skills containing symlinks are skipped with a warning.

Outbound HTTPS access to `api.github.com` and `codeload.github.com` is required. No token is
required; processes sharing an IP share
[GitHub's unauthenticated rate limit](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
For an authorized proxy, Node 22.21+ supports `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` and
`NO_PROXY`. Skills follow the public repository's `main` branch and its contribution/review
controls.
