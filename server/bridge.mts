import { WebSocketServer, WebSocket } from "ws";
import { watch } from "fs";
import { readFile, writeFile, mkdir } from "fs/promises";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { spawn, execSync } from "child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const QUIZ_DIR = process.env.QUIZ_DIR || resolve(__dirname, "../../scaleshot/packages/frontend");
const QUIZ_PAGE = process.env.QUIZ_PAGE || resolve(QUIZ_DIR, "src/routes/-quiz/steps.tsx");
const PAYWALL_PAGE = process.env.PAYWALL_PAGE || resolve(QUIZ_DIR, "src/routes/-quiz/paywall-step.tsx");
const PROMPTS_DIR = resolve(__dirname, "../.prompts");
const PORT = 3003;

// Ensure prompts directory exists
await mkdir(PROMPTS_DIR, { recursive: true });

// --- WebSocket Server ---

const wss = new WebSocketServer({ port: PORT });
const clients = new Set<WebSocket>();
let registeredSteps: Array<{ index: number; id: string; type: string; label: string }> = [];

// --- Prompt Queue ---
type QueuedPrompt = { msg: Record<string, unknown>; quizSource: string; structuredPrompt: string };
const promptQueue: QueuedPrompt[] = [];
let isProcessing = false;

function enqueuePrompt(item: QueuedPrompt) {
  promptQueue.push(item);
  broadcast({ type: "queue-update", length: promptQueue.length, processing: isProcessing });
  if (!isProcessing) processNextPrompt();
}

function processNextPrompt() {
  if (promptQueue.length === 0) {
    isProcessing = false;
    broadcast({ type: "queue-update", length: 0, processing: false });
    return;
  }

  isProcessing = true;
  const item = promptQueue.shift()!;
  const { msg, structuredPrompt } = item;
  const stepIndex = msg.stepIndex as number;

  broadcast({ type: "queue-update", length: promptQueue.length, processing: true });
  broadcast({
    type: "prompt-status",
    stepIndex,
    status: "processing",
    message: "Claude is working...",
  });

  const claude = spawn("claude", [
    "-p",
    "--output-format", "text",
    "--allowedTools", "Edit,Read,Grep,Glob",
  ], {
    cwd: QUIZ_DIR,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  claude.stdin.write(structuredPrompt);
  claude.stdin.end();

  console.log(`[bridge] Spawned Claude CLI (PID ${claude.pid}) for step ${stepIndex} [${promptQueue.length} queued]`);

  claude.stdout.on("data", (data: Buffer) => {
    broadcast({ type: "claude-stream", stepIndex, chunk: data.toString() });
  });

  claude.stderr.on("data", (data: Buffer) => {
    const chunk = data.toString();
    console.error(`[bridge] Claude stderr: ${chunk}`);
    broadcast({ type: "claude-stream", stepIndex, chunk: `[stderr] ${chunk}` });
  });

  claude.on("close", (code: number | null) => {
    console.log(`[bridge] Claude exited with code ${code}`);
    broadcast({
      type: "prompt-status",
      stepIndex,
      status: code === 0 ? "done" : "error",
      message: code === 0 ? "Changes applied" : `Claude exited with code ${code}`,
    });
    processNextPrompt();
  });

  claude.on("error", (err: Error) => {
    console.error(`[bridge] Failed to spawn Claude:`, err);
    broadcast({
      type: "prompt-status",
      stepIndex,
      status: "error",
      message: `Failed to start Claude: ${err.message}. Is claude CLI installed?`,
    });
    processNextPrompt();
  });
}

console.log(`[bridge] WebSocket server running on ws://localhost:${PORT}`);

// Parse steps from source on startup
try {
  const source = await readFile(QUIZ_PAGE, "utf-8");
  const parsed = parseStepMetadata(source);
  if (parsed && parsed.length > 0) {
    registeredSteps = parsed;
    console.log(`[bridge] Parsed ${registeredSteps.length} steps from source on startup`);
  }
} catch (err) {
  console.error("[bridge] Could not parse steps on startup:", err);
}

function getGitBranch(): string {
  try {
    return execSync("git branch --show-current", { cwd: QUIZ_DIR, encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
}

wss.on("connection", (ws) => {
  clients.add(ws);
  console.log(`[bridge] Client connected (${clients.size} total)`);

  // Send current branch and steps immediately
  ws.send(JSON.stringify({ type: "branch", branch: getGitBranch() }));
  if (registeredSteps.length > 0) {
    ws.send(JSON.stringify({ type: "steps", steps: registeredSteps }));
  }

  ws.on("message", async (data) => {
    try {
      const msg = JSON.parse(data.toString());

      if (msg.type === "register-steps") {
        // Only update if step count changed
        if (msg.steps.length !== registeredSteps.length) {
          registeredSteps = msg.steps;
          broadcast({ type: "steps", steps: registeredSteps });
          console.log(`[bridge] Registered ${registeredSteps.length} steps`);
        }
      }

      if (msg.type === "prompt") {
        const isPaywall = msg.target === "paywall";
        const targetFile = isPaywall ? PAYWALL_PAGE : QUIZ_PAGE;
        console.log(`[bridge] Prompt for ${isPaywall ? "paywall" : `step ${msg.stepIndex}`} (${msg.stepId}): ${msg.prompt}`);

        // Read the current source for context
        const source = await readFile(targetFile, "utf-8");

        // Build a structured prompt
        const timestamp = Date.now();
        const promptFile = resolve(PROMPTS_DIR, `prompt-${timestamp}.md`);
        const structuredPrompt = isPaywall
          ? buildPaywallPrompt(msg, source)
          : buildPrompt(msg, source);

        await writeFile(promptFile, structuredPrompt);
        console.log(`[bridge] Wrote prompt to ${promptFile}`);

        const latestFile = resolve(PROMPTS_DIR, "latest.md");
        await writeFile(latestFile, structuredPrompt);

        // Add to queue
        broadcast({
          type: "prompt-status",
          stepIndex: msg.stepIndex,
          status: isProcessing ? "queued" : "processing",
          message: isProcessing ? `Queued (${promptQueue.length + 1} in line)` : "Claude is working...",
        });

        enqueuePrompt({ msg, quizSource: source, structuredPrompt });
      }
    } catch (err) {
      console.error("[bridge] Error processing message:", err);
    }
  });

  ws.on("close", () => {
    clients.delete(ws);
    console.log(`[bridge] Client disconnected (${clients.size} total)`);
  });
});

function broadcast(msg: object) {
  const data = JSON.stringify(msg);
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  }
}

// --- Build Structured Prompt ---

function buildPrompt(
  msg: {
    stepIndex: number;
    stepId: string;
    stepType: string;
    stepLabel: string;
    prompt: string;
  },
  quizSource: string
): string {
  // Extract the specific step definition from source
  const stepSnippet = extractStepSource(quizSource, msg.stepIndex);

  // Make the path relative for the prompt
  const relPath = QUIZ_PAGE.replace(QUIZ_DIR + "/", "");

  return `# Funnel Builder Edit Request

## Target
- **File**: \`${relPath}\`
- **Step Index**: ${msg.stepIndex}
- **Step ID**: \`${msg.stepId}\`
- **Step Type**: \`${msg.stepType}\`
- **Step Label**: ${msg.stepLabel}

## User Request
${msg.prompt}

## Current Step Definition
\`\`\`typescript
${stepSnippet}
\`\`\`

## Instructions
Edit the step definition in \`${relPath}\` according to the user request above.
The step is at index ${msg.stepIndex} in the \`steps\` array (id: "${msg.stepId}").
Only modify what the user asked for. Keep the step type and id unless explicitly asked to change them.
If the request involves styling or component behavior changes, look at the step view components in the same directory and modify the relevant one.
`;
}

function buildPaywallPrompt(
  msg: { prompt: string },
  paywallSource: string
): string {
  const relPath = PAYWALL_PAGE.replace(QUIZ_DIR + "/", "");

  return `# UltraWall Edit Request

## Target
- **File**: \`${relPath}\`
- **Component**: PaywallStepView

## User Request
${msg.prompt}

## Current Source
\`\`\`typescript
${paywallSource}
\`\`\`

## Instructions
Edit the paywall component in \`${relPath}\` according to the user request above.
This file contains the PaywallStepView component and all its sub-components (CheckoutForm, CountdownBar, TrustRow, FAQSection, etc.), plan definitions (PLANS), testimonials, and FAQ content.
Only modify what the user asked for. Preserve existing functionality unless explicitly asked to change it.
You may also read and modify other files in the same directory (e.g. step-views.tsx, types.ts) if the change requires it.
`;
}

function extractStepSource(source: string, stepIndex: number): string {
  // Find the steps array and extract the specific step object
  const marker = "const steps: Step[] = [";
  const markerIdx = source.indexOf(marker);
  if (markerIdx === -1) return "(could not find steps array)";
  const arrayStart = markerIdx + marker.length; // right after the "["

  let depth = 0;
  let stepCount = -1;
  let currentStepStart = -1;
  let currentStepEnd = -1;

  for (let i = arrayStart; i < source.length; i++) {
    const ch = source[i];

    if (ch === "{" && depth === 0) {
      stepCount++;
      if (stepCount === stepIndex) {
        currentStepStart = i;
      }
      depth++;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}" && depth === 1) {
      depth = 0;
      if (stepCount === stepIndex) {
        currentStepEnd = i + 1;
        break;
      }
    } else if (ch === "}") {
      depth--;
    } else if (ch === "]" && depth === 0) {
      break; // End of steps array
    }
  }

  if (currentStepStart === -1 || currentStepEnd === -1) {
    return `(could not extract step at index ${stepIndex})`;
  }

  return source.slice(currentStepStart, currentStepEnd);
}

// --- File Watcher ---

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

watch(QUIZ_PAGE, () => {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    console.log("[bridge] steps.tsx changed, notifying clients");
    broadcast({ type: "file-changed", target: "steps" });

    // Also re-read and check for step count changes
    readFile(QUIZ_PAGE, "utf-8").then((source) => {
      const newSteps = parseStepMetadata(source);
      if (newSteps && newSteps.length !== registeredSteps.length) {
        registeredSteps = newSteps;
        broadcast({ type: "steps", steps: registeredSteps });
        console.log(`[bridge] Step count changed to ${registeredSteps.length}`);
      }
    }).catch(() => {});
  }, 300);
});

function parseStepMetadata(source: string): Array<{ index: number; id: string; type: string; label: string }> | null {
  // Use brace-counting to extract each step object, then regex within each
  const marker = "const steps: Step[] = [";
  const markerIdx = source.indexOf(marker);
  if (markerIdx === -1) return null;
  // Start scanning from the opening bracket of the array value (skip past "Step[] = [")
  const stepsStart = markerIdx + marker.length - 1; // points to the "[" in "= ["

  const steps: Array<{ index: number; id: string; type: string; label: string }> = [];
  let depth = 0;
  let inArray = false;
  let stepStart = -1;
  let stepIndex = 0;

  for (let i = stepsStart; i < source.length; i++) {
    const ch = source[i];

    if (!inArray && ch === "[") { inArray = true; continue; }
    if (!inArray) continue;

    if (ch === "{" && depth === 0) {
      stepStart = i;
      depth++;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}" && depth === 1) {
      depth = 0;
      const stepSrc = source.slice(stepStart, i + 1);
      const typeMatch = stepSrc.match(/type:\s*"(\w+)"/);
      const idMatch = stepSrc.match(/id:\s*"(\w+)"/);
      const labelMatch = stepSrc.match(/(?:question|headline|statement):\s*"([^"]*?)"/);
      if (typeMatch && idMatch) {
        steps.push({
          index: stepIndex++,
          type: typeMatch[1],
          id: idMatch[1],
          label: labelMatch ? labelMatch[1] : idMatch[1],
        });
      }
    } else if (ch === "}") {
      depth--;
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }

  return steps.length > 0 ? steps : null;
}

// --- Paywall File Watcher ---

let paywallDebounce: ReturnType<typeof setTimeout> | null = null;

try {
  watch(PAYWALL_PAGE, () => {
    if (paywallDebounce) clearTimeout(paywallDebounce);
    paywallDebounce = setTimeout(() => {
      console.log("[bridge] paywall-step.tsx changed, notifying clients");
      broadcast({ type: "file-changed", target: "paywall" });
    }, 300);
  });
  console.log(`[bridge] Watching ${PAYWALL_PAGE} for changes`);
} catch {
  console.warn(`[bridge] Could not watch ${PAYWALL_PAGE}`);
}

console.log(`[bridge] Watching ${QUIZ_PAGE} for changes`);
