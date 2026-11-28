## Eggent v0.9.0 - MCP Views and Voice Calls

MCP tools with an interactive view draw it in the chat, and OAuth sign-in to MCP servers finishes in the workspace by itself. Each answer says what it cost, and a scheduled task that keeps finding nothing pauses and asks what to change. Where a deployment offers it, you can call the agent and talk.

### Highlights

- **MCP views.** A tool that ships a view (MCP Apps, `_meta.ui.resourceUri`) has it drawn under the answer in a sandbox; the view can call its server's tools (changes ask first), go full screen or beside the chat. `EGGENT_MCP_APPS_ORIGIN` gives views an origin of their own; `EGGENT_MCP_APPS=off` turns them off.
- **MCP sign-in.** OAuth comes back to `/api/mcp/oauth/callback` and finishes by itself; tokens in an encrypted file on Linux; one refresh per token; Sign out and Remove in Settings -> MCP.
- **What an answer cost.** Under each answer, at the model's published rates; nothing for a model without a price or a plan sign-in. A cache rewrite after a pause is named.
- **Scheduled tasks that find nothing** pause after five empty runs or three that could not reach their source, and ask what to change (`EGGENT_SCHEDULE_PAUSE_AFTER_EMPTY`, `_UNREACHED`).
- **Voice calls** where a deployment offers them (`EGGENT_VOICE_API_URL`): talk, and the work goes to the chat's agent.
- **Projects:** chats grouped under projects in the sidebar, an unread mark, a project on top of the orchestrator, `kb_search` over a shared project's documents, public links served by the workspace.
- **Organization hooks** (inert without settings): `EGGENT_SSO_LOGIN_URL`, read-only `origin: company` skills, `EGGENT_AUDIT_API_URL`.
- **Fixes:** large chat requests no longer fail with 500 behind the Node middleware; an endless answer is stopped; Telegram files over 20 MB; upload progress; React #185.

### Upgrade Notes

- Migration: none.
- Docker: pull `ghcr.io/eggent-ai/eggent:0.9.0` (or `latest`) and recreate the container. From source: `npm install`, then rebuild.

### Links

- Full notes: `docs/releases/0.9.0-mcp-views-and-voice-calls.md`
- README: `README.md`
