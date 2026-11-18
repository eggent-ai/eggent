import fs from "fs/promises";
import { NextRequest, NextResponse } from "next/server";
import { checkTerminalRequest, guardStatus } from "@/lib/terminal/guard";
import { mcpSignedIn, mcpSignOut, scopesUsingMcpServer } from "@/lib/mcp/sign-in";
import {
  deleteProjectMcpServer,
  getProject,
  getProjectMcpServersPath,
  isOrchestratorScope,
  loadProjectMcpServers,
  saveProjectMcpServersContent,
} from "@/lib/storage/project-store";

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return "code" in error && (error as { code?: string }).code === "ENOENT";
}

/** The orchestrator owns a .mcp.json too, and it has no project.json to look up. */
async function scopeExists(id: string): Promise<boolean> {
  if (isOrchestratorScope(id)) return true;
  return Boolean(await getProject(id));
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (!(await scopeExists(id))) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  try {
    const filePath = getProjectMcpServersPath(id);
    const [content, normalized] = await Promise.all([
      fs.readFile(filePath, "utf-8"),
      loadProjectMcpServers(id),
    ]);
    const servers = normalized?.servers ?? [];
    // Whether each HTTP server is signed in: the page offers "Sign out" only where it is.
    const signedIn: Record<string, boolean | null> = {};
    await Promise.all(
      servers.filter((server) => server.transport === "http").map(async (server) => {
        signedIn[server.id] = await mcpSignedIn(server.id);
      })
    );
    return NextResponse.json({ content, servers, signedIn });
  } catch (error) {
    if (isNotFoundError(error)) {
      return NextResponse.json({ content: null, servers: [] });
    }
    return NextResponse.json(
      { error: "Failed to load MCP servers configuration" },
      { status: 500 }
    );
  }
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (!(await scopeExists(id))) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const content =
    body && typeof body === "object" && "content" in body
      ? (body as { content?: unknown }).content
      : undefined;
  if (typeof content !== "string") {
    return NextResponse.json(
      { error: 'Field "content" must be a string.' },
      { status: 400 }
    );
  }

  const result = await saveProjectMcpServersContent(id, content);
  if (!result.success) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  return NextResponse.json({
    content: result.content,
    servers: result.servers,
  });
}

/**
 * POST /api/projects/<scope>/mcp  { action: "sign-out" | "remove", server }
 *
 * "sign-out" forgets the server's sign-in (shared by every project that names a
 * server so); "remove" takes it out of this scope's .mcp.json and, when no other
 * scope uses that name, signs it out too.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const failure = await checkTerminalRequest(req, { write: true });
  if (failure) return NextResponse.json({ error: failure }, { status: guardStatus(failure) });
  const { id } = await params;
  if (!(await scopeExists(id))) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  let body: { action?: unknown; server?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
  }
  const server = typeof body.server === "string" ? body.server.trim() : "";
  if (!server) return NextResponse.json({ error: "server is required" }, { status: 400 });

  if (body.action === "sign-out") {
    const ok = await mcpSignOut(server);
    return ok
      ? NextResponse.json({ ok: true, signedOut: true })
      : NextResponse.json({ error: "Could not sign out" }, { status: 500 });
  }

  if (body.action === "remove") {
    const result = await deleteProjectMcpServer(id, server);
    if (!result.success) return NextResponse.json({ error: result.error }, { status: 400 });
    const sharedWith = await scopesUsingMcpServer(server, id);
    const signedOut = sharedWith.length === 0 ? await mcpSignOut(server) : false;
    return NextResponse.json({ ok: true, removed: true, signedOut, sharedWith });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
