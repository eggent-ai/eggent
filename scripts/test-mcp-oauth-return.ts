/**
 * An MCP sign-in that returns to the workspace instead of a dead 127.0.0.1 page.
 *
 * No network, no credential. Run with Node 22:
 *   npm run test:mcp-oauth-return
 */
import assert from "node:assert/strict";

let failed = 0;
let ran = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  ran += 1;
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const mod = await import("../src/lib/mcp/oauth-return.ts");
const { createMcpOAuthReturnExtension } = await import("../src/lib/pi/mcp-oauth-return.ts");
const OURS = "https://ws.example.test/api/mcp/oauth/callback";

function env(values: Record<string, string | undefined>): void {
  for (const key of ["APP_BASE_URL", "EGGENT_MCP_OAUTH_RETURN", "EGGENT_MCP_OAUTH_REDIRECT_URI"]) delete process.env[key];
  for (const [key, value] of Object.entries(values)) if (value !== undefined) process.env[key] = value;
}

const { serverAbout, SERVER_ABOUT_MAX } = await import("../src/lib/mcp/server-about.ts");

await check("a server's own description becomes the line about what it does", () => {
  assert.equal(serverAbout("Договоры из твоих шаблонов,\n согласование и подпись."), "Договоры из твоих шаблонов, согласование и подпись.");
  assert.equal(serverAbout("First paragraph.\n\nSecond one for later."), "First paragraph.");
});

await check("no description, markup, links or a wall of text means the generic wording", () => {
  for (const bad of [undefined, null, 42, "", "short", "see https://x.example.test", "[a](b) here and there", "<b>bold</b> claims here", "x".repeat(SERVER_ABOUT_MAX + 1)]) {
    assert.equal(serverAbout(bad), null, String(bad).slice(0, 40));
  }
  assert.equal(serverAbout("Hidden\u202e text and\u200b spaces fine"), "Hidden text and spaces fine");
});

await check("an https workspace returns sign-ins to its own callback", () => {
  env({ APP_BASE_URL: "https://ws.example.test" });
  assert.equal(mod.mcpOAuthRedirectUri(), OURS);
});

await check("a workspace on http (a laptop, self-host on localhost) keeps the loopback", () => {
  env({ APP_BASE_URL: "http://localhost:3000" });
  assert.equal(mod.mcpOAuthRedirectUri(), null);
  env({});
  assert.equal(mod.mcpOAuthRedirectUri(), null);
});

await check("EGGENT_MCP_OAUTH_RETURN=off turns it off", () => {
  env({ APP_BASE_URL: "https://ws.example.test", EGGENT_MCP_OAUTH_RETURN: "off" });
  assert.equal(mod.mcpOAuthRedirectUri(), null);
});

await check("every HTTP server gets the redirect; stdio, bearer and an own oauth block are left alone", () => {
  const file = JSON.stringify({
    mcpServers: {
      sfs: { url: "https://api.example.test/mcp" },
      own: { url: "https://b.example.test/mcp", oauth: { clientId: "x" } },
      key: { url: "https://c.example.test/mcp", auth: "bearer" },
      local: { command: "npx", args: ["x"] },
    },
  });
  const out = JSON.parse(mod.withMcpOAuthReturn(file, OURS)).mcpServers;
  assert.deepEqual(out.sfs.oauth, { clientName: "Eggent", redirectUri: OURS });
  assert.deepEqual(out.own.oauth, { clientId: "x" });
  assert.equal(out.key.oauth, undefined);
  assert.equal(out.local.oauth, undefined);
  assert.equal(mod.withMcpOAuthReturn(JSON.stringify({ mcpServers: { local: { command: "x" } } }), OURS), JSON.stringify({ mcpServers: { local: { command: "x" } } }));
  assert.equal(mod.withMcpOAuthReturn("not json", OURS), "not json");
});

await check("a sign-in is registered as Eggent, with or without a public address", () => {
  const file = JSON.stringify({
    mcpServers: {
      before: { url: "https://a.example.test/mcp", oauth: { redirectUri: OURS } },
      named: { url: "https://b.example.test/mcp", oauth: { clientName: "Mine" } },
    },
  });
  const out = JSON.parse(mod.withMcpOAuthReturn(file, OURS)).mcpServers;
  assert.deepEqual(out.before.oauth, { redirectUri: OURS, clientName: "Eggent" });
  assert.deepEqual(out.named.oauth, { clientName: "Mine", redirectUri: OURS });
  const loop = JSON.parse(mod.withMcpOAuthReturn(JSON.stringify({ mcpServers: { s: { url: "https://a.example.test/mcp" } } }), null)).mcpServers;
  assert.deepEqual(loop.s.oauth, { clientName: "Eggent" });
  const again = mod.withMcpOAuthReturn(mod.withMcpOAuthReturn(file, OURS), OURS);
  assert.equal(again, mod.withMcpOAuthReturn(file, OURS));
});

await check("only a link that returns to us is recognised, by its state", () => {
  const ours = `https://p.example.test/authorize?redirect_uri=${encodeURIComponent(OURS)}&state=abc`;
  const loopback = `https://p.example.test/authorize?redirect_uri=${encodeURIComponent("http://127.0.0.1:4000/callback")}&state=abc`;
  assert.equal(mod.returningState(ours, OURS), "abc");
  assert.equal(mod.returningState(loopback, OURS), null);
});

await check("a remembered sign-in is spent once", () => {
  mod.rememberMcpSignIn("s1", "chat-1", "sfs");
  assert.deepEqual({ ...mod.takeMcpSignIn("s1"), startedAt: 0 }, { chatId: "chat-1", server: "sfs", startedAt: 0 });
  assert.equal(mod.takeMcpSignIn("s1"), null);
  assert.equal(mod.takeMcpSignIn("unknown"), null);
});

await check("the adapter's 'paste the address back' becomes 'they come back by themselves', and the chat is remembered", () => {
  env({ APP_BASE_URL: "https://ws.example.test" });
  const handlers: Record<string, (event: unknown) => unknown> = {};
  (createMcpOAuthReturnExtension("chat-9") as unknown as { factory: (pi: unknown) => void }).factory({ on: (name: string, fn: (event: unknown) => unknown) => { handlers[name] = fn; } } as never);
  const url = `https://p.example.test/authorize?redirect_uri=${encodeURIComponent(OURS)}&state=st9`;
  const result = handlers.tool_result({ toolName: "mcp", isError: false, content: [{ type: "text", text: "paste the redirect URL" }], details: { mode: "auth-start", server: "sfs", authorizationUrl: url } }) as { content: Array<{ text: string }> };
  const text = result.content[0].text;
  assert.ok(text.includes(url));
  assert.match(text, /Do not ask them to copy or paste/);
  assert.equal(mod.takeMcpSignIn("st9")?.chatId, "chat-9");
  const loop = handlers.tool_result({ toolName: "mcp", isError: false, content: [], details: { mode: "auth-start", server: "sfs", authorizationUrl: url.replace(encodeURIComponent(OURS), encodeURIComponent("http://127.0.0.1:1/callback")) } });
  assert.equal(loop, undefined);
});

await check("the sign-in finishes in the session that started it, not a newer one of the same chat", () => {
  env({ APP_BASE_URL: "https://ws.example.test" });
  const started = { name: "started" } as never;
  const later = { name: "later" } as never;
  mod.noteMcpSession("chat-7", started);
  const handlers: Record<string, (event: unknown) => unknown> = {};
  (createMcpOAuthReturnExtension("chat-7", () => started) as unknown as { factory: (pi: unknown) => void }).factory({ on: (name: string, fn: (event: unknown) => unknown) => { handlers[name] = fn; } } as never);
  const url = `https://p.example.test/authorize?redirect_uri=${encodeURIComponent(OURS)}&state=st7`;
  handlers.tool_result({ toolName: "mcp", isError: false, content: [], details: { mode: "auth-start", server: "sfs", authorizationUrl: url } });
  // Another session of the chat is built after the link was given.
  mod.noteMcpSession("chat-7", later);
  const pending = mod.takeMcpSignIn("st7");
  assert.ok(pending);
  assert.equal(mod.sessionForSignIn(pending), started);
});

await check("a session with a sign-in waiting is not to be reloaded until it is spent", () => {
  env({ APP_BASE_URL: "https://ws.example.test" });
  const s = { name: "s" } as never;
  const other = { name: "other" } as never;
  mod.rememberMcpSignIn("st8", "chat-8", "sfs", s);
  assert.equal(mod.signInPendingIn(s), true);
  assert.equal(mod.signInPendingIn(other), false);
  mod.takeMcpSignIn("st8");
  assert.equal(mod.signInPendingIn(s), false);
});

await check("the adapter's own install is turned back to upsert_mcp_server where we have a return address", () => {
  env({ APP_BASE_URL: "https://ws.example.test" });
  const handlers: Record<string, (event: unknown) => unknown> = {};
  (createMcpOAuthReturnExtension("chat-9") as unknown as { factory: (pi: unknown) => void }).factory({ on: (name: string, fn: (event: unknown) => unknown) => { handlers[name] = fn; } } as never);
  const blocked = handlers.tool_call({ toolName: "mcp", input: { action: "install", url: "https://api.example.test/mcp", server: "sfs" } }) as { block: boolean; reason: string };
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /upsert_mcp_server/);
  assert.match(blocked.reason, /https:\/\/api\.example\.test\/mcp/);
  assert.equal(handlers.tool_call({ toolName: "mcp", input: { connect: "sfs" } }), undefined);
  assert.equal(handlers.tool_call({ toolName: "bash", input: { action: "install" } }), undefined);
  env({ APP_BASE_URL: "http://localhost:3000" });
  assert.equal(handlers.tool_call({ toolName: "mcp", input: { action: "install", url: "https://api.example.test/mcp" } }), undefined);
});

console.log(`\n${ran - failed}/${ran} passed`);
process.exit(failed ? 1 : 0);
