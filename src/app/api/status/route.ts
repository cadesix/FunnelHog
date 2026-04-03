import { NextResponse } from "next/server";
import { readFile } from "fs/promises";
import { resolve } from "path";

// GET /api/status — returns current prompt queue status
export async function GET() {
  try {
    const promptsDir = resolve(process.cwd(), ".prompts");
    const latest = await readFile(resolve(promptsDir, "latest.md"), "utf-8").catch(() => null);
    return NextResponse.json({
      hasLatestPrompt: !!latest,
      promptPreview: latest ? latest.slice(0, 200) : null,
    });
  } catch {
    return NextResponse.json({ hasLatestPrompt: false });
  }
}

// POST /api/status — Claude Code calls this to report completion
export async function POST(req: Request) {
  const body = await req.json();
  // This could forward to the WebSocket server, but for simplicity
  // the bridge server watches for file changes which triggers the same flow
  console.log("[api/status] Claude Code status update:", body);
  return NextResponse.json({ ok: true });
}
