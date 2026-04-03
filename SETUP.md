# Funnel Builder

Visual editor for ScaleShot quiz funnels. Renders each quiz step in a phone-frame iframe and lets you edit steps via Claude Code.

## Prerequisites

- **Node.js** 18+
- **Claude Code CLI** (`npm install -g @anthropic-ai/claude-code`)
- The **scaleshot** repo cloned as a sibling directory, with its frontend dev server running

## Quick Start

```bash
cd FunnelBuilder
npm install
npm run dev
```

This starts both:
- **Funnel Builder UI** at http://localhost:3004
- **Bridge WebSocket server** at ws://localhost:3003

In a separate terminal, start the scaleshot frontend (default: http://localhost:3021).

## Configuration

By default the bridge looks for the scaleshot repo at `../../scaleshot/packages/frontend` (relative to `server/`). Override via env vars:

```bash
QUIZ_DIR=/path/to/frontend npm run dev
```

To change the quiz app origin for iframes, create `.env.local`:

```env
NEXT_PUBLIC_QUIZ_ORIGIN=http://localhost:3021
```

## Services

| Service        | Port | Description                           |
| -------------- | ---- | ------------------------------------- |
| Funnel Builder | 3004 | Next.js UI with step previews         |
| Bridge Server  | 3003 | WebSocket bridge + Claude CLI spawner |

## Scripts

| Command              | What it does                      |
| -------------------- | --------------------------------- |
| `npm run dev`        | Starts bridge + UI together       |
| `npm run dev:ui`     | Starts only the Next.js UI        |
| `npm run dev:bridge` | Starts only the bridge server     |
| `npm run build`      | Production build                  |

## How It Works

1. **Bridge** watches the target `steps.tsx` for changes and parses step metadata
2. **Funnel Builder** embeds the quiz app in iframes (`/quiz?preview=true&step=N`) and shows an editing sidebar
3. When you send a prompt, the bridge queues it and spawns `claude -p` to edit the step file
4. Claude's output streams back to the UI in real time
5. When the file changes, all iframe previews auto-refresh
