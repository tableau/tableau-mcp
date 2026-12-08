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
loading attempt finishes; that attempt can delay client initialization by up to the 30-second
download timeout, plus processing time. Restart the server to retry a failed load.

The server needs outbound HTTPS access to `api.github.com` and `codeload.github.com`. No GitHub
token is required. Fetching once per process and serving subsequent requests from memory minimizes
API calls, though processes sharing an outbound IP also share
[GitHub’s unauthenticated API rate limit](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).

The snapshot follows `main`: write access and review controls in `tableau-ai-utilities` are a trust
boundary for the instructions served to agents. Skill updates do not require an MCP release, but
running processes currently need a restart to fetch them; reconnecting a client is insufficient.

Malformed skills and skills containing symbolic links are skipped with a warning. Unsafe paths,
duplicate files, unexpected archive entry types, and exceeded size or file-count limits reject the
snapshot. Downloaded files are never extracted to disk or executed.
