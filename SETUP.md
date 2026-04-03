# FunnelHog

Visual editor for ScaleShot quiz funnels and paywall. Edit quiz steps and paywall copy/layout via Claude Code with live phone-frame previews.

## Prerequisites

- **Node.js** 18+
- **Claude Code CLI** — `npm install -g @anthropic-ai/claude-code`
- **ScaleShot repo** cloned at `~/Desktop/scaleshot` (sibling directory)

## Setup

### 1. Install FunnelHog

```bash
cd ~/Desktop/FunnelHog
npm install
```

### 2. Install & run the ScaleShot frontend

FunnelHog embeds the ScaleShot quiz in iframes, so the frontend dev server must be running.

```bash
cd ~/Desktop/scaleshot
pnpm install                   # if not already installed
pnpm --filter frontend dev     # starts on port 3021 (configured in .env)
```

Make sure the ScaleShot frontend is on a branch that includes the `preview` query param support (e.g. `cje/funnel-builder-preview`). This allows FunnelHog to render individual quiz steps in isolation without auth/paywall guards.

### 3. Start FunnelHog

```bash
cd ~/Desktop/FunnelHog
npm run dev
```

This starts both services with a single command:
- **FunnelHog UI** — http://localhost:3004
- **Bridge server** — ws://localhost:3003

### 4. Verify

1. Open http://localhost:3004
2. Top-right should show a green **Bridge** dot
3. Step previews should render in the phone frames
4. The branch badge in the header shows which git branch Claude will edit

## Apps

FunnelHog has two tabs:

### FunnelHog (Quiz Editor)
- Displays all quiz steps as scrollable phone-frame previews
- Click a step to open the editing sidebar
- Send a prompt to have Claude edit that step in `steps.tsx`
- Previews auto-refresh when the file changes

### UltraWall (Paywall Editor)
- Full-size phone preview of the paywall screen
- Persistent chat sidebar for iterating on paywall copy, pricing, testimonials, FAQ, layout
- Claude edits `paywall-step.tsx` directly

Both tabs share the same prompt queue — only one Claude process runs at a time.

## Architecture

```
FunnelHog/                         ScaleShot repo
├── src/app/page.tsx  ──iframe──►  /quiz?preview=true&step=N
├── server/bridge.mts ──watches──► src/routes/-quiz/steps.tsx
│                     ──watches──► src/routes/-quiz/paywall-step.tsx
│                     ──spawns──►  claude CLI (edits files)
```

The bridge server:
1. Parses step metadata from `steps.tsx` on startup
2. Watches both `steps.tsx` and `paywall-step.tsx` for changes
3. Queues prompts and spawns `claude -p` to make edits
4. Streams Claude's output back to the UI in real time
5. Broadcasts file-change events so previews auto-refresh

## Configuration

The bridge defaults to looking for the ScaleShot repo at `../../scaleshot/packages/frontend` relative to `server/`. Override with env vars:

```bash
# Point at a different repo location
QUIZ_DIR=/path/to/scaleshot/packages/frontend npm run dev
```

To change the quiz app origin for iframes, create `.env.local`:

```env
NEXT_PUBLIC_QUIZ_ORIGIN=http://localhost:3021
```

## Services & Ports

| Service          | Port | Description                                  |
| ---------------- | ---- | -------------------------------------------- |
| FunnelHog UI     | 3004 | Next.js dashboard with previews + chat       |
| Bridge Server    | 3003 | WebSocket bridge, file watcher, Claude spawner |
| ScaleShot Frontend | 3021 | Quiz app (run separately from scaleshot repo) |

## Scripts

| Command              | What it does                      |
| -------------------- | --------------------------------- |
| `npm run dev`        | Starts bridge + UI together       |
| `npm run dev:ui`     | Starts only the Next.js UI        |
| `npm run dev:bridge` | Starts only the bridge server     |
| `npm run build`      | Production build                  |

## Troubleshooting

- **Iframes show blank/broken** — Make sure the ScaleShot frontend is running on the expected port and the branch has preview mode support
- **"fetch failed" in paywall preview** — The paywall uses a client-only wrapper in preview mode to avoid SSR API calls. If you still see this, the ScaleShot frontend may need a restart
- **Bridge disconnected** — Check that nothing else is using port 3003
- **Claude edits wrong branch** — Check the branch badge in the header. The bridge edits whatever branch is checked out in the ScaleShot repo
