# Public skills

Tableau MCP serves skills from `tableau-mcp-skills/general/` in
[`tableau/tableau-ai-utilities`](https://github.com/tableau/tableau-ai-utilities). Clients can
discover skills and read their instructions and supporting resources.

Each MCP process loads one snapshot when skills are first needed. All client sessions use that
snapshot without further repository requests. Restart the server to pick up changes. There is no
periodic refresh or offline fallback. Cache expiration and recovery without a process restart are
planned follow-up work.

If the repository cannot be loaded, skills requests return `Skills repository unavailable.` The
client determines how to display that error. Other Tableau tools remain available after the initial
loading attempt finishes; that attempt can delay client initialization by the configured download
timeout, plus processing time. Restart the server to retry a failed load.

## Deployment budgets

The following environment variables override the initial input budgets. Unset variables use the
defaults below; each override is independent. Configured values must be positive decimal integers.
Sizes are in bytes and the timeout is in milliseconds. Empty or invalid overrides are rejected.

| Variable                     | Default               | Controls                                                          |
| ---------------------------- | --------------------- | ----------------------------------------------------------------- |
| `SKILLS_MAX_DOWNLOAD_BYTES`  | `33554432` (32 MiB)   | Compressed download size, checked while reading the response      |
| `SKILLS_MAX_ARCHIVE_BYTES`   | `134217728` (128 MiB) | Entire decompressed tar size, including content outside `general` |
| `SKILLS_MAX_SKILL_BYTES`     | `16777216` (16 MiB)   | Total selected file bytes for each skill                          |
| `SKILLS_MAX_SKILL_FILES`     | `512`                 | Selected file count for each skill                                |
| `SKILLS_DOWNLOAD_TIMEOUT_MS` | `30000` (30 seconds)  | Combined API request, redirect and response download wait         |

These are provisional input safeguards, not MCP limits or a ceiling on process memory. They were
initially engineering-selected; subsequent local boundary and synthetic full-HTTP load tests checked
enforcement and resource costs, but do not establish optimal values or Hosted capacity. Archive
size, resource count and concurrent requests all affect memory use. Before Hosted enablement,
explicitly configure and validate budgets against the deployment's resource budget and
representative workloads. The timeout must not exceed 2,147,483,647 milliseconds, because Node
clamps larger timer durations to 1 millisecond. Decompression, parsing and registration take
additional time.

Configuration is validated when the process first loads skills, before making a repository request.
Invalid overrides make skills unavailable with a configuration error in the server log; other tools
remain available. No configuration is required while `skills-over-mcp` is disabled. Restart the
process after changing these variables, since both snapshots and load failures are cached for its
lifetime. Environment changes do not update a running process automatically.

The server needs outbound HTTPS access to `api.github.com` and `codeload.github.com`. No GitHub
token is required. Fetching once per process and serving subsequent requests from memory minimizes
API calls, though processes sharing an outbound IP also share
[GitHub’s unauthenticated API rate limit](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).

The snapshot follows `main`: write access and review controls in `tableau-ai-utilities` are a trust
boundary for the instructions served to agents. Skill updates do not require an MCP release, but
running processes currently need a restart to fetch them; reconnecting a client is insufficient.

Malformed skills and skills containing symbolic links are skipped with a warning. Unsafe paths,
unexpected archive entry types, and exceeded size or file-count limits reject the snapshot.
Downloaded files are never extracted to disk or executed.
