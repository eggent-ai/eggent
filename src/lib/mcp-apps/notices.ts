/**
 * pi-mcp-adapter talks about its own local viewer (a browser tab or a desktop
 * window on 127.0.0.1) through the session's notify: "MCP UI window
 * suppressed ... Open manually: http://127.0.0.1:...", an ssh port-forward
 * hint, "MCP UI browser open failed". Here the view is drawn in the chat
 * instead, and a localhost link shown to the person leads nowhere - so these
 * notices are dropped before they become a card.
 */
const ADAPTER_VIEWER_NOTICE =
  /^(?:MCP UI window suppressed|MCP UI opened on this host|This looks like a remote session - if no MCP UI appeared|Couldn't open MCP UI here|MCP UI browser open failed)/;

export function isAdapterViewerNotice(message: unknown): boolean {
  return typeof message === "string" && ADAPTER_VIEWER_NOTICE.test(message.trim());
}
