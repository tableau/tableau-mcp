# Public skills

Tableau MCP serves skills from `tableau-mcp-skills/general/` in
[`tableau/tableau-ai-utilities`](https://github.com/tableau/tableau-ai-utilities). Clients can
discover skills and read their instructions and supporting resources.

Each MCP process loads one snapshot when skills are first needed. All client sessions use that
snapshot without further repository requests. Restart the server to pick up changes. There is no
periodic refresh or offline fallback.

If the repository cannot be loaded, skills requests return `Skills repository unavailable.` The
client determines how to display that error. Other Tableau tools remain available after the initial
loading attempt finishes; that attempt can delay client initialization by up to the 30-second
download timeout, plus processing time. Restart the server to retry a failed load.

The server needs outbound HTTPS access to `api.github.com` and `codeload.github.com`. No GitHub
token is required. Downloads exceeding the server's size or file-count limits, or containing invalid
archive entries, are rejected. Downloaded files are not executed.
