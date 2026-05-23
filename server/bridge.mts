import { WebSocketServer, WebSocket } from "ws";
import { watch, type FSWatcher } from "fs";
import { readFile, writeFile, mkdir, stat } from "fs/promises";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { spawn, execSync } from "child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const QUIZ_DIR = process.env.QUIZ_DIR || resolve(__dirname, "../../scaleshot/packages/frontend");
const QUIZ_BASE = resolve(QUIZ_DIR, "src/routes/-quiz");
const VARIANTS_REGISTRY = resolve(QUIZ_BASE, "variants/index.ts");
const PAYWALL_PAGE = process.env.PAYWALL_PAGE || resolve(QUIZ_BASE, "paywall-step.tsx");
const CONTROL_STEPS_FILE = resolve(QUIZ_BASE, "steps.tsx");
const PROMPTS_DIR = resolve(__dirname, "../.prompts");
const PORT = 3003;

await mkdir(PROMPTS_DIR, { recursive: true });

// --- WebSocket Server ---

const wss = new WebSocketServer({ port: PORT });
const clients = new Set<WebSocket>();

// --- Variant State ---

type StepMeta = { index: number; id: string; type: string; label: string };

type VariantInfo = {
  key: string;
  label: string;
  file: string; // absolute path to the steps file
  steps: StepMeta[];
};

const variants = new Map<string, VariantInfo>();
const variantWatchers = new Map<string, FSWatcher>();
const variantMtimes = new Map<string, number>();
const variantDebouncers = new Map<string, ReturnType<typeof setTimeout>>();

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
  const requestId = (msg.requestId as string) || "";
  const variantKey = (msg.variantKey as string) || "control";

  broadcast({ type: "queue-update", length: promptQueue.length, processing: true });
  broadcast({
    type: "prompt-status",
    stepIndex,
    variantKey,
    requestId,
    status: "processing",
    message: "Claude is working...",
  });

  const claude = spawn("claude", [
    "-p",
    "--output-format", "text",
    "--allowedTools", "Edit,Read,Grep,Glob,Write",
  ], {
    cwd: QUIZ_DIR,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  claude.stdin.write(structuredPrompt);
  claude.stdin.end();

  console.log(`[bridge] Spawned Claude CLI (PID ${claude.pid}) for variant=${variantKey} step=${stepIndex} [${promptQueue.length} queued]`);

  claude.stdout.on("data", (data: Buffer) => {
    broadcast({ type: "claude-stream", stepIndex, variantKey, requestId, chunk: data.toString() });
  });

  claude.stderr.on("data", (data: Buffer) => {
    const chunk = data.toString();
    console.error(`[bridge] Claude stderr: ${chunk}`);
    broadcast({ type: "claude-stream", stepIndex, variantKey, requestId, chunk: `[stderr] ${chunk}` });
  });

  claude.on("close", (code: number | null) => {
    console.log(`[bridge] Claude exited with code ${code}`);
    broadcast({
      type: "prompt-status",
      stepIndex,
      variantKey,
      requestId,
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
      variantKey,
      requestId,
      status: "error",
      message: `Failed to start Claude: ${err.message}. Is claude CLI installed?`,
    });
    processNextPrompt();
  });
}

// --- Variant registry parsing ---

type RegistryEntry = { key: string; label: string; file: string };

async function parseVariantsRegistry(): Promise<RegistryEntry[]> {
  let source: string;
  try {
    source = await readFile(VARIANTS_REGISTRY, "utf-8");
  } catch {
    // No registry file yet — fall back to control's steps.tsx as a single variant.
    return [{ key: "control", label: "Control", file: CONTROL_STEPS_FILE }];
  }

  // Map namespace name → file path. e.g. `import * as control from "../steps";`
  const imports = new Map<string, string>();
  const importRe = /import\s+\*\s+as\s+(\w+)\s+from\s+["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(source)) !== null) {
    const [, name, relPath] = m;
    const fileRel = relPath.endsWith(".tsx") || relPath.endsWith(".ts")
      ? relPath
      : `${relPath}.tsx`;
    imports.set(name, resolve(dirname(VARIANTS_REGISTRY), fileRel));
  }

  // Find variant entries within `VARIANTS = { ... }`. Each entry looks like:
  //   <key>: { key: "<key>" as const, label: "<label>", ... }
  // We match the outer key (object key) and the label string.
  const entries: RegistryEntry[] = [];
  const entryRe = /(\w+)\s*:\s*\{\s*key\s*:\s*"(\w+)"[^}]*?label\s*:\s*"([^"]+)"/g;
  let e: RegExpExecArray | null;
  while ((e = entryRe.exec(source)) !== null) {
    const [, outerKey, innerKey, label] = e;
    const file = imports.get(outerKey);
    if (!file) continue;
    // Use the object key as authoritative; the inner "key" property must match
    // but we don't enforce that here.
    entries.push({ key: outerKey || innerKey, label, file });
  }

  if (entries.length === 0) {
    // Couldn't parse — fall back to control
    return [{ key: "control", label: "Control", file: CONTROL_STEPS_FILE }];
  }
  return entries;
}

const STEPS_MARKER_RE = /const\s+steps\w*\s*:\s*Step\[\]\s*=\s*\[/;

function parseStepMetadata(source: string): StepMeta[] | null {
  const markerMatch = source.match(STEPS_MARKER_RE);
  if (!markerMatch || markerMatch.index === undefined) return null;
  // Position the scan at the "[" that follows the type annotation.
  const markerEnd = markerMatch.index + markerMatch[0].length;
  // markerMatch[0] ends with "[" so we want to start brace-counting from there.
  const stepsStart = markerEnd - 1;

  const steps: StepMeta[] = [];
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

function extractStepSource(source: string, stepIndex: number): string {
  const markerMatch = source.match(STEPS_MARKER_RE);
  if (!markerMatch || markerMatch.index === undefined) return "(could not find steps array)";
  const arrayStart = markerMatch.index + markerMatch[0].length; // right after "["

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
      break;
    }
  }

  if (currentStepStart === -1 || currentStepEnd === -1) {
    return `(could not extract step at index ${stepIndex})`;
  }

  return source.slice(currentStepStart, currentStepEnd);
}

async function loadVariant(entry: RegistryEntry): Promise<VariantInfo | null> {
  try {
    const source = await readFile(entry.file, "utf-8");
    const steps = parseStepMetadata(source);
    if (!steps) {
      console.error(`[bridge] Could not parse steps in ${entry.file}`);
      return null;
    }
    return { key: entry.key, label: entry.label, file: entry.file, steps };
  } catch (err) {
    console.error(`[bridge] Could not load variant ${entry.key} from ${entry.file}:`, err);
    return null;
  }
}

async function refreshVariants(): Promise<void> {
  const entries = await parseVariantsRegistry();
  const loaded: VariantInfo[] = [];
  for (const entry of entries) {
    const info = await loadVariant(entry);
    if (info) loaded.push(info);
  }

  variants.clear();
  for (const info of loaded) {
    variants.set(info.key, info);
  }

  rewatchVariantFiles();
  broadcastVariants();
  console.log(`[bridge] Loaded ${variants.size} variant(s): ${[...variants.keys()].join(", ")}`);
}

function rewatchVariantFiles(): void {
  // Simplest correct behavior: tear down all variant watchers and rebuild from
  // the current variants map. Cheap (variants change rarely) and avoids stale
  // watchers when a variant's file path changes after a registry edit.
  for (const watcher of variantWatchers.values()) {
    watcher.close();
  }
  variantWatchers.clear();
  variantMtimes.clear();

  for (const variant of variants.values()) {
    try {
      stat(variant.file).then((s) => variantMtimes.set(variant.key, s.mtimeMs)).catch(() => {});
      const watcher = watch(variant.file, () => onVariantFileChange(variant.key));
      variantWatchers.set(variant.key, watcher);
      console.log(`[bridge] Watching variant "${variant.key}" file: ${variant.file}`);
    } catch (err) {
      console.warn(`[bridge] Could not watch ${variant.file}:`, err);
    }
  }
}

function onVariantFileChange(key: string): void {
  const existing = variantDebouncers.get(key);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(async () => {
    const variant = variants.get(key);
    if (!variant) return;

    try {
      const mtime = (await stat(variant.file)).mtimeMs;
      if (mtime === variantMtimes.get(key)) return; // spurious event
      variantMtimes.set(key, mtime);
    } catch {
      return;
    }

    console.log(`[bridge] variant "${key}" file changed, re-parsing`);
    broadcast({ type: "file-changed", target: "steps", variantKey: key });

    try {
      const source = await readFile(variant.file, "utf-8");
      const steps = parseStepMetadata(source);
      if (steps) {
        const prev = variant.steps;
        variants.set(key, { ...variant, steps });
        if (prev.length !== steps.length) {
          console.log(`[bridge] variant "${key}" step count: ${prev.length} → ${steps.length}`);
        }
        broadcastVariants();
      }
    } catch (err) {
      console.error(`[bridge] Failed to re-read variant "${key}":`, err);
    }
  }, 300);

  variantDebouncers.set(key, timer);
}

function broadcastVariants(): void {
  broadcast({
    type: "variants",
    variants: [...variants.values()].map((v) => ({
      key: v.key,
      label: v.label,
      file: v.file,
      steps: v.steps,
    })),
  });
}

// --- Registry watcher ---

let registryWatcher: FSWatcher | null = null;
let registryMtime = 0;
let registryDebounce: ReturnType<typeof setTimeout> | null = null;

async function watchRegistry(): Promise<void> {
  try {
    registryMtime = (await stat(VARIANTS_REGISTRY)).mtimeMs;
  } catch {
    // Registry file doesn't exist — operate in single-control mode
  }

  try {
    registryWatcher = watch(VARIANTS_REGISTRY, () => {
      if (registryDebounce) clearTimeout(registryDebounce);
      registryDebounce = setTimeout(async () => {
        try {
          const mtime = (await stat(VARIANTS_REGISTRY)).mtimeMs;
          if (mtime === registryMtime) return;
          registryMtime = mtime;
        } catch {
          return;
        }
        console.log(`[bridge] variants/index.ts changed, refreshing variants`);
        await refreshVariants();
      }, 300);
    });
    console.log(`[bridge] Watching ${VARIANTS_REGISTRY}`);
  } catch (err) {
    console.warn(`[bridge] Could not watch variants registry:`, err);
  }
}

// --- Paywall watcher (unchanged from before, paywall is shared across variants) ---

let paywallDebounce: ReturnType<typeof setTimeout> | null = null;
let lastPaywallMtime = 0;
try { lastPaywallMtime = (await stat(PAYWALL_PAGE)).mtimeMs; } catch {}

try {
  watch(PAYWALL_PAGE, () => {
    if (paywallDebounce) clearTimeout(paywallDebounce);
    paywallDebounce = setTimeout(async () => {
      try {
        const mtime = (await stat(PAYWALL_PAGE)).mtimeMs;
        if (mtime === lastPaywallMtime) return;
        lastPaywallMtime = mtime;
      } catch {
        return;
      }
      console.log("[bridge] paywall-step.tsx changed, notifying clients");
      broadcast({ type: "file-changed", target: "paywall" });
    }, 300);
  });
  console.log(`[bridge] Watching ${PAYWALL_PAGE} for changes`);
} catch {
  console.warn(`[bridge] Could not watch ${PAYWALL_PAGE}`);
}

// --- Git helpers ---

function getGitBranch(): string {
  try {
    return execSync("git branch --show-current", { cwd: QUIZ_DIR, encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
}

function getGitBranches(): { current: string; branches: string[] } {
  try {
    const current = getGitBranch();
    const raw = execSync("git branch --sort=-committerdate", { cwd: QUIZ_DIR, encoding: "utf-8" });
    const branches = raw
      .split("\n")
      .map((b) => b.replace(/^\*?\s+/, "").trim())
      .filter(Boolean);
    return { current, branches };
  } catch {
    return { current: "unknown", branches: [] };
  }
}

function switchGitBranch(branch: string): { ok: boolean; error?: string } {
  try {
    const status = execSync("git status --porcelain", { cwd: QUIZ_DIR, encoding: "utf-8" }).trim();
    if (status) {
      return { ok: false, error: "Uncommitted changes — stash or commit first" };
    }
    execSync(`git checkout ${JSON.stringify(branch)}`, { cwd: QUIZ_DIR, encoding: "utf-8" });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Failed to switch branch" };
  }
}

function createGitBranch(name: string): { ok: boolean; error?: string } {
  try {
    execSync(`git checkout -b ${JSON.stringify(name)}`, { cwd: QUIZ_DIR, encoding: "utf-8" });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Failed to create branch" };
  }
}

let knownBranch = getGitBranch();
let branchSwitchedByBridge = false;

setInterval(() => {
  const current = getGitBranch();
  if (current !== knownBranch) {
    const wasExternal = !branchSwitchedByBridge;
    knownBranch = current;
    branchSwitchedByBridge = false;

    broadcast({ type: "branch", branch: current });

    if (wasExternal) {
      console.log(`[bridge] Branch changed externally: ${current}`);
      broadcast({
        type: "branch-external-change",
        branch: current,
        message: `Branch changed to "${current}" outside FunnelHog`,
      });
    }

    // Re-scan variants — a branch switch may have added/removed variant files.
    refreshVariants().catch(() => {});
  }
}, 3000);

// --- WebSocket connections ---

wss.on("connection", (ws) => {
  clients.add(ws);
  console.log(`[bridge] Client connected (${clients.size} total)`);

  ws.send(JSON.stringify({ type: "branch", branch: getGitBranch() }));
  ws.send(JSON.stringify({
    type: "variants",
    variants: [...variants.values()].map((v) => ({
      key: v.key,
      label: v.label,
      file: v.file,
      steps: v.steps,
    })),
  }));

  ws.on("message", async (data) => {
    try {
      const msg = JSON.parse(data.toString());

      // Legacy `register-steps` message is ignored — variants are now driven
      // by file-watching the registry, not client uploads.
      if (msg.type === "register-steps") return;

      if (msg.type === "git-list-branches") {
        const info = getGitBranches();
        ws.send(JSON.stringify({ type: "git-branches", ...info }));
        return;
      }

      if (msg.type === "git-switch-branch") {
        const result = switchGitBranch(msg.branch);
        if (result.ok) {
          const current = getGitBranch();
          knownBranch = current;
          branchSwitchedByBridge = true;
          broadcast({ type: "branch", branch: current });
          ws.send(JSON.stringify({ type: "git-switch-result", ok: true, branch: current }));
          await refreshVariants();
          broadcast({ type: "file-changed", target: "paywall" });
        } else {
          ws.send(JSON.stringify({ type: "git-switch-result", ok: false, error: result.error }));
        }
        return;
      }

      if (msg.type === "git-create-branch") {
        const result = createGitBranch(msg.branch);
        if (result.ok) {
          const current = getGitBranch();
          knownBranch = current;
          branchSwitchedByBridge = true;
          broadcast({ type: "branch", branch: current });
          ws.send(JSON.stringify({ type: "git-create-result", ok: true, branch: current }));
        } else {
          ws.send(JSON.stringify({ type: "git-create-result", ok: false, error: result.error }));
        }
        return;
      }

      if (msg.type === "prompt") {
        // Branch safety
        if (msg.expectedBranch) {
          const actual = getGitBranch();
          if (actual !== msg.expectedBranch) {
            console.log(`[bridge] Branch mismatch: UI expects "${msg.expectedBranch}" but repo is on "${actual}"`);
            broadcast({
              type: "prompt-status",
              stepIndex: msg.stepIndex,
              variantKey: msg.variantKey || "control",
              requestId: msg.requestId || "",
              status: "error",
              message: `Branch mismatch — you're editing on "${msg.expectedBranch}" but scaleshot is on "${actual}". Switch branches to continue.`,
            });
            return;
          }
        }

        const isPaywall = msg.target === "paywall";
        const variantKey: string = msg.variantKey || "control";

        let targetFile: string;
        if (isPaywall) {
          targetFile = PAYWALL_PAGE;
        } else {
          const variant = variants.get(variantKey);
          if (!variant) {
            broadcast({
              type: "prompt-status",
              stepIndex: msg.stepIndex,
              variantKey,
              requestId: msg.requestId || "",
              status: "error",
              message: `Unknown variant "${variantKey}" — the registry may have changed. Refresh and try again.`,
            });
            return;
          }
          targetFile = variant.file;
        }

        console.log(`[bridge] Prompt for variant=${variantKey} ${isPaywall ? "paywall" : `step ${msg.stepIndex}`} (${msg.stepId}): ${msg.prompt}`);

        let imagePaths: string[] = [];
        if (msg.images && msg.images.length > 0) {
          imagePaths = await saveImages(msg.images);
          console.log(`[bridge] Saved ${imagePaths.length} image(s)`);
        }

        const source = await readFile(targetFile, "utf-8");

        const timestamp = Date.now();
        const promptFile = resolve(PROMPTS_DIR, `prompt-${timestamp}.md`);
        const structuredPrompt = isPaywall
          ? buildPaywallPrompt({ ...msg, imagePaths }, source)
          : buildPrompt({ ...msg, variantKey, targetFile }, source);

        await writeFile(promptFile, structuredPrompt);
        const latestFile = resolve(PROMPTS_DIR, "latest.md");
        await writeFile(latestFile, structuredPrompt);

        broadcast({
          type: "prompt-status",
          stepIndex: msg.stepIndex,
          variantKey,
          requestId: msg.requestId || "",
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
    variantKey: string;
    targetFile: string;
  },
  quizSource: string,
): string {
  const stepSnippet = extractStepSource(quizSource, msg.stepIndex);
  const relPath = msg.targetFile.replace(QUIZ_DIR + "/", "");

  return `# Funnel Builder Edit Request

## Target
- **File**: \`${relPath}\`
- **Variant**: \`${msg.variantKey}\`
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
ONLY edit \`${relPath}\`. Do not modify other variant files.
Only modify what the user asked for. Keep the step type and id unless explicitly asked to change them.
If the request involves styling or component behavior changes, look at the step view components in the same directory and modify the relevant one.
`;
}

async function saveImages(images: { name: string; dataUrl: string }[]): Promise<string[]> {
  const imagesDir = resolve(PROMPTS_DIR, "images");
  await mkdir(imagesDir, { recursive: true });
  const paths: string[] = [];
  for (const img of images) {
    const match = img.dataUrl.match(/^data:image\/(\w+);base64,(.+)$/);
    if (!match) continue;
    const ext = match[1] === "jpeg" ? "jpg" : match[1];
    const buffer = Buffer.from(match[2], "base64");
    const filename = `${Date.now()}-${img.name.replace(/[^a-zA-Z0-9._-]/g, "_")}.${ext}`;
    const filepath = resolve(imagesDir, filename);
    await writeFile(filepath, buffer);
    paths.push(filepath);
  }
  return paths;
}

function truncateHistory(history: Array<{ prompt: string; response: string }>, maxChars: number = 12000): Array<{ prompt: string; response: string }> {
  let total = 0;
  const kept: Array<{ prompt: string; response: string }> = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    const size = entry.prompt.length + entry.response.length;
    if (total + size > maxChars && kept.length > 0) break;
    total += size;
    kept.unshift(entry);
  }
  return kept;
}

function buildPaywallPrompt(
  msg: { prompt: string; annotationContext?: string; imagePaths?: string[]; history?: Array<{ prompt: string; response: string }> },
  paywallSource: string,
): string {
  const relPath = PAYWALL_PAGE.replace(QUIZ_DIR + "/", "");

  const imageSection = msg.imagePaths && msg.imagePaths.length > 0
    ? `\n## Reference Images\nThe user has attached ${msg.imagePaths.length} reference image(s). Read them with the Read tool to see what they look like:\n${msg.imagePaths.map((p) => `- \`${p}\``).join("\n")}\n`
    : "";

  let historySection = "";
  if (msg.history && msg.history.length > 0) {
    const trimmed = truncateHistory(msg.history);
    historySection = "\n## Conversation History\n" +
      trimmed.map((h) =>
        `<turn>\n**User:** ${h.prompt}\n\n**Assistant:**\n\`\`\`\n${h.response}\n\`\`\`\n</turn>`
      ).join("\n\n") + "\n";
  }

  return `# UltraWall Edit Request

## Target
- **File**: \`${relPath}\`
- **Component**: PaywallStepView

## User Request
${msg.prompt}
${msg.annotationContext || ""}
${imageSection}
${historySection}
## Current Source
\`\`\`typescript
${paywallSource}
\`\`\`

## Instructions
Edit the paywall component in \`${relPath}\` according to the user request above.
This file contains the PaywallStepView component and all its sub-components (CheckoutForm, CountdownBar, TrustRow, FAQSection, etc.), plan definitions (PLANS), testimonials, and FAQ content.
${msg.annotationContext ? "The user has annotated specific components on the page — the annotations above show exactly which elements they are referring to. Use the element paths, React component names, and CSS classes to locate the correct code." : ""}
${msg.imagePaths && msg.imagePaths.length > 0 ? "The user has attached reference images — use the Read tool to view them and implement changes that match the visual design shown." : ""}
Only modify what the user asked for. Preserve existing functionality unless explicitly asked to change it.
You may also read and modify other files in the same directory (e.g. step-views.tsx, types.ts) if the change requires it.
`;
}

// --- Startup ---

console.log(`[bridge] WebSocket server running on ws://localhost:${PORT}`);
await watchRegistry();
await refreshVariants();
