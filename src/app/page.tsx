"use client";

import { useState, useEffect, useRef, useCallback } from "react";

// --- Types ---

type StepMeta = {
  index: number;
  id: string;
  type: string;
  label: string;
};

type WsMessage =
  | { type: "steps"; steps: StepMeta[] }
  | { type: "branch"; branch: string }
  | { type: "prompt-status"; stepIndex: number; status: "received" | "processing" | "queued" | "done" | "error"; message?: string }
  | { type: "claude-stream"; stepIndex: number; chunk: string }
  | { type: "queue-update"; length: number; processing: boolean }
  | { type: "file-changed"; target?: string };

type Toast = {
  id: number;
  message: string;
  variant: "success" | "error" | "info";
};

type Tab = "funnelhog" | "ultrawall";

// --- Constants ---

const QUIZ_ORIGIN = process.env.NEXT_PUBLIC_QUIZ_ORIGIN || "http://localhost:3021";
const WS_URL = "ws://localhost:3003";
const FRAME_GAP = 24;
const PAYWALL_STEP_INDEX = 38;

type DevicePreset = { label: string; w: number; h: number };

const DEVICES: DevicePreset[] = [
  { label: "iPhone SE", w: 375, h: 667 },
  { label: "iPhone 14", w: 390, h: 844 },
  { label: "iPhone 14 Pro Max", w: 430, h: 932 },
  { label: "iPhone 15 Pro", w: 393, h: 852 },
  { label: "iPhone 16 Pro Max", w: 440, h: 956 },
  { label: "Pixel 7", w: 412, h: 915 },
  { label: "Galaxy S24", w: 360, h: 780 },
];

const DEFAULT_DEVICE = DEVICES[1]; // iPhone 14

// --- Main Page ---

export default function App() {
  const [activeTab, setActiveTab] = useState<Tab>("funnelhog");

  return (
    <div className="h-full flex flex-col">
      {/* Tab bar */}
      <div className="flex items-center gap-0 border-b border-white/10 bg-white/[0.02]">
        <TabButton
          label="FunnelHog"
          active={activeTab === "funnelhog"}
          onClick={() => setActiveTab("funnelhog")}
        />
        <TabButton
          label="UltraWall"
          active={activeTab === "ultrawall"}
          onClick={() => setActiveTab("ultrawall")}
        />
      </div>

      {/* Tab content */}
      <div className="flex-1 min-h-0">
        {activeTab === "funnelhog" ? <FunnelHog /> : <UltraWall />}
      </div>
    </div>
  );
}

function TabButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`px-6 py-3 text-sm font-semibold tracking-tight transition-colors relative ${
        active
          ? "text-white"
          : "text-white/35 hover:text-white/60"
      }`}
    >
      {label}
      {active && (
        <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-white" />
      )}
    </button>
  );
}

// =============================================================================
// FunnelHog
// =============================================================================

function FunnelHog() {
  const [steps, setSteps] = useState<StepMeta[]>([]);
  const [selectedStep, setSelectedStep] = useState<number | null>(null);
  const [prompt, setPrompt] = useState("");
  const [promptHistory, setPromptHistory] = useState<Record<number, { prompt: string; status: string; timestamp: number }[]>>({});
  const [wsConnected, setWsConnected] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [sending, setSending] = useState(false);
  const [device, setDevice] = useState<DevicePreset>(DEFAULT_DEVICE);
  const [branch, setBranch] = useState<string | null>(null);
  const [queueLength, setQueueLength] = useState(0);
  const [streamOutput, setStreamOutput] = useState<Record<number, string>>({});
  const wsRef = useRef<WebSocket | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const stepsRegistered = useRef(false);
  const toastId = useRef(0);

  function addToast(message: string, variant: Toast["variant"] = "info") {
    const id = ++toastId.current;
    setToasts((t) => [...t, { id, message, variant }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }

  // Connect to WebSocket bridge
  useEffect(() => {
    function connect() {
      const ws = new WebSocket(WS_URL);
      wsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
        addToast("Bridge connected", "success");
      };
      ws.onclose = () => {
        setWsConnected(false);
        setTimeout(connect, 2000);
      };
      ws.onerror = () => {
        addToast("Bridge connection failed — is the bridge server running?", "error");
      };
      ws.onmessage = (e) => {
        const msg: WsMessage = JSON.parse(e.data);
        if (msg.type === "steps") {
          setSteps(msg.steps);
        } else if (msg.type === "branch") {
          setBranch(msg.branch);
        } else if (msg.type === "claude-stream") {
          setStreamOutput((prev) => ({
            ...prev,
            [msg.stepIndex]: (prev[msg.stepIndex] || "") + msg.chunk,
          }));
        } else if (msg.type === "prompt-status") {
          const statusLabel =
            msg.status === "processing" ? "Claude is editing..." :
            msg.status === "done" ? "Changes applied" :
            msg.status === "error" ? "Error" : msg.status;

          setPromptHistory((prev) => ({
            ...prev,
            [msg.stepIndex]: (prev[msg.stepIndex] || []).map((entry, i, arr) =>
              i === arr.length - 1
                ? {
                    ...entry,
                    status: msg.status,
                    ...(msg.status === "done" || msg.status === "error"
                      ? { claudeOutput: (prev[msg.stepIndex]?.length ? undefined : undefined) }
                      : {}),
                  }
                : entry
            ),
          }));

          if (msg.status === "processing") {
            setStreamOutput((prev) => ({ ...prev, [msg.stepIndex]: "" }));
            setSending(false);
            addToast(`Step ${msg.stepIndex}: ${statusLabel}`, "info");
          } else if (msg.status === "done") {
            setPromptHistory((prev) => ({
              ...prev,
              [msg.stepIndex]: (prev[msg.stepIndex] || []).map((entry, i, arr) =>
                i === arr.length - 1 ? { ...entry, status: "done" } : entry
              ),
            }));
            addToast(`Step ${msg.stepIndex}: ${statusLabel}`, "success");
          } else if (msg.status === "error") {
            addToast(`Step ${msg.stepIndex}: ${msg.message || "Error"}`, "error");
          }
        } else if (msg.type === "queue-update") {
          setQueueLength(msg.length);
        } else if (msg.type === "file-changed" && (msg.target === "steps" || !msg.target)) {
          setRefreshKey((k) => k + 1);
          addToast("File changed — refreshing previews", "info");
        }
      };
    }
    connect();
    return () => wsRef.current?.close();
  }, []);

  // Listen for step metadata from quiz iframe
  useEffect(() => {
    function handleMessage(e: MessageEvent) {
      if (e.data?.type === "funnel-builder:step-meta" && e.data.steps && !stepsRegistered.current) {
        stepsRegistered.current = true;
        setSteps(e.data.steps);
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: "register-steps", steps: e.data.steps }));
        }
      }
    }
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  // Auto-scroll when stream output updates
  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [streamOutput]);

  const sendPrompt = useCallback(() => {
    if (selectedStep === null || !prompt.trim() || !wsRef.current) return;
    const step = steps[selectedStep];
    if (!step) return;

    if (wsRef.current.readyState !== WebSocket.OPEN) {
      addToast("Not connected to bridge — prompt not sent", "error");
      return;
    }

    setSending(true);

    const message = {
      type: "prompt",
      stepIndex: selectedStep,
      stepId: step.id,
      stepType: step.type,
      stepLabel: step.label,
      prompt: prompt.trim(),
    };

    wsRef.current.send(JSON.stringify(message));
    addToast(`Sending prompt for step ${selectedStep} (${step.id})...`, "info");

    setPromptHistory((prev) => ({
      ...prev,
      [selectedStep]: [...(prev[selectedStep] || []), { prompt: prompt.trim(), status: "sending", timestamp: Date.now() }],
    }));
    setPrompt("");
  }, [selectedStep, prompt, steps]);

  const frameScale = 0.75;
  const scaledW = device.w * frameScale;
  const scaledH = device.h * frameScale;

  return (
    <div className="h-full flex flex-col relative">
      {/* Toast notifications */}
      <div className="fixed top-4 right-4 z-50 flex flex-col gap-2 pointer-events-none">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`pointer-events-auto px-4 py-2.5 rounded-lg text-sm font-medium shadow-lg animate-fade-up ${
              toast.variant === "success" ? "bg-emerald-500 text-white" :
              toast.variant === "error" ? "bg-red-500 text-white" :
              "bg-white/90 text-gray-900 backdrop-blur"
            }`}
          >
            {toast.message}
          </div>
        ))}
      </div>

      {/* Top bar */}
      <header className="flex items-center justify-between px-6 py-3 border-b border-white/10">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-semibold tracking-tight">FunnelHog</h1>
          <span className="text-xs text-white/40">{steps.length} steps</span>
          {branch && (
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-500/15 border border-amber-500/25">
              <svg className="w-3.5 h-3.5 text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 3v12M18 9a3 3 0 100-6 3 3 0 000 6zM6 21a3 3 0 100-6 3 3 0 000 6zM18 9a9 9 0 01-9 9" />
              </svg>
              <span className="text-xs font-mono text-amber-300">{branch}</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-4">
          {queueLength > 0 && (
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-blue-500/15 border border-blue-500/25">
              <div className="w-2 h-2 rounded-full bg-blue-400 animate-pulse" />
              <span className="text-xs text-blue-300">{queueLength} queued</span>
            </span>
          )}
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1.5">
              <div className={`w-2 h-2 rounded-full ${wsConnected ? "bg-emerald-400" : "bg-red-400"}`} />
              <span className="text-xs text-white/50">Bridge</span>
            </div>
            <div className="flex items-center gap-1.5">
              <div className={`w-2 h-2 rounded-full ${steps.length > 0 ? "bg-emerald-400" : "bg-amber-400"}`} />
              <span className="text-xs text-white/50">Quiz</span>
            </div>
          </div>
          <DeviceSelector device={device} onChange={setDevice} />
          <button
            onClick={() => { setRefreshKey((k) => k + 1); addToast("Refreshing all previews", "info"); }}
            className="text-xs px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 transition"
          >
            Refresh All
          </button>
        </div>
      </header>

      <div className="flex-1 flex min-h-0">
        {/* Canvas */}
        <div className="flex-1 overflow-x-auto overflow-y-hidden hide-scrollbar" ref={scrollRef}>
          <div
            className="flex items-start gap-6 p-8 h-full"
            style={{ minWidth: steps.length * (scaledW + FRAME_GAP) + 40 }}
          >
            {steps.map((step, i) => (
              <StepFrame
                key={`${step.id}-${i}`}
                step={step}
                index={i}
                isSelected={selectedStep === i}
                onClick={() => setSelectedStep(selectedStep === i ? null : i)}
                refreshKey={refreshKey}
                device={device}
                frameScale={frameScale}
                hasPrompts={(promptHistory[i]?.length || 0) > 0}
                lastStatus={promptHistory[i]?.[promptHistory[i].length - 1]?.status}
              />
            ))}
            {steps.length === 0 && (
              <div className="flex-1 flex items-center justify-center text-white/30 text-sm">
                <div className="text-center">
                  <p className="mb-2">Waiting for quiz-funnel...</p>
                  <p className="text-xs text-white/20">Make sure the quiz app is running</p>
                  <p className="text-xs text-white/20 mt-1">
                    {wsConnected ? "Bridge connected, waiting for step data" : "Bridge disconnected — start with npm run dev:bridge"}
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Annotation Panel */}
        {selectedStep !== null && steps[selectedStep] && (
          <div className="w-[380px] border-l border-white/10 flex flex-col bg-white/[0.03]">
            <div className="px-5 py-4 border-b border-white/10">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-mono text-white/40">
                  Step {selectedStep} &middot; {steps[selectedStep].type}
                </span>
                <button
                  onClick={() => setSelectedStep(null)}
                  className="text-white/30 hover:text-white/60 transition"
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <h2 className="text-sm font-medium leading-snug">{steps[selectedStep].label}</h2>
              <span className="text-xs font-mono text-white/30">id: {steps[selectedStep].id}</span>
            </div>

            {/* Prompt history + Claude output */}
            <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
              {(promptHistory[selectedStep] || []).length === 0 && !streamOutput[selectedStep] && (
                <p className="text-xs text-white/20 text-center py-8">
                  No prompts yet. Describe what you want to change below.
                </p>
              )}
              {(promptHistory[selectedStep] || []).map((entry, i) => (
                <div key={i} className="rounded-lg bg-white/5 px-3 py-2.5">
                  <p className="text-sm text-white/80">{entry.prompt}</p>
                  <div className="flex items-center gap-2 mt-1.5">
                    <StatusIndicator status={entry.status} />
                    <span className="text-[10px] text-white/20">
                      {new Date(entry.timestamp).toLocaleTimeString()}
                    </span>
                  </div>
                </div>
              ))}

              {/* Live Claude output */}
              {streamOutput[selectedStep] && (
                <div className="rounded-lg bg-white/[0.03] border border-white/10 px-3 py-2.5">
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
                    <span className="text-xs font-medium text-amber-400">Claude</span>
                  </div>
                  <pre className="text-xs text-white/60 whitespace-pre-wrap break-words font-mono max-h-[400px] overflow-y-auto">
                    {streamOutput[selectedStep]}
                  </pre>
                  <div ref={streamEndRef} />
                </div>
              )}
            </div>

            {/* Prompt input */}
            <div className="p-4 border-t border-white/10">
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.metaKey) {
                    e.preventDefault();
                    sendPrompt();
                  }
                }}
                placeholder={`Describe changes to "${steps[selectedStep].id}"...`}
                className="w-full h-24 px-3 py-2.5 rounded-lg bg-white/5 border border-white/10 text-sm text-white placeholder:text-white/20 resize-none focus:outline-none focus:border-white/20 transition"
              />
              <div className="flex items-center justify-between mt-2">
                <span className="text-xs text-white/20">Cmd+Enter to send</span>
                <button
                  onClick={sendPrompt}
                  disabled={!prompt.trim() || !wsConnected || sending}
                  className="px-4 py-1.5 rounded-lg bg-white text-black text-sm font-medium hover:bg-white/90 disabled:opacity-30 disabled:cursor-not-allowed transition flex items-center gap-2"
                >
                  {sending && (
                    <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                  )}
                  Send to Claude
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// =============================================================================
// UltraWall
// =============================================================================

function UltraWall() {
  const [refreshKey, setRefreshKey] = useState(0);
  const [prompt, setPrompt] = useState("");
  const [promptHistory, setPromptHistory] = useState<{ prompt: string; status: string; timestamp: number }[]>([]);
  const [streamOutput, setStreamOutput] = useState("");
  const [wsConnected, setWsConnected] = useState(false);
  const [sending, setSending] = useState(false);
  const [branch, setBranch] = useState<string | null>(null);
  const [queueLength, setQueueLength] = useState(0);
  const [device, setDevice] = useState<DevicePreset>(DEFAULT_DEVICE);
  const wsRef = useRef<WebSocket | null>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function connect() {
      const ws = new WebSocket(WS_URL);
      wsRef.current = ws;
      ws.onopen = () => setWsConnected(true);
      ws.onclose = () => { setWsConnected(false); setTimeout(connect, 2000); };
      ws.onmessage = (e) => {
        const msg: WsMessage = JSON.parse(e.data);
        if (msg.type === "branch") {
          setBranch(msg.branch);
        } else if (msg.type === "claude-stream" && msg.stepIndex === PAYWALL_STEP_INDEX) {
          setStreamOutput((prev) => prev + msg.chunk);
        } else if (msg.type === "prompt-status" && msg.stepIndex === PAYWALL_STEP_INDEX) {
          setPromptHistory((prev) =>
            prev.map((entry, i) =>
              i === prev.length - 1 ? { ...entry, status: msg.status } : entry
            )
          );
          if (msg.status === "processing") {
            setStreamOutput("");
            setSending(false);
          }
        } else if (msg.type === "queue-update") {
          setQueueLength(msg.length);
        } else if (msg.type === "file-changed" && (msg.target === "paywall" || !msg.target)) {
          setRefreshKey((k) => k + 1);
        }
      };
    }
    connect();
    return () => wsRef.current?.close();
  }, []);

  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [streamOutput]);

  const sendPrompt = useCallback(() => {
    if (!prompt.trim() || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;

    setSending(true);
    wsRef.current.send(JSON.stringify({
      type: "prompt",
      target: "paywall",
      stepIndex: PAYWALL_STEP_INDEX,
      stepId: "paywall",
      stepType: "paywall",
      stepLabel: "Paywall",
      prompt: prompt.trim(),
    }));

    setPromptHistory((prev) => [...prev, { prompt: prompt.trim(), status: "sending", timestamp: Date.now() }]);
    setPrompt("");
  }, [prompt]);

  return (
    <div className="h-full flex flex-col">
      {/* Top bar */}
      <header className="flex items-center justify-between px-6 py-3 border-b border-white/10">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-semibold tracking-tight">UltraWall</h1>
          <span className="text-xs text-white/40">Paywall Editor</span>
          {branch && (
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-500/15 border border-amber-500/25">
              <svg className="w-3.5 h-3.5 text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 3v12M18 9a3 3 0 100-6 3 3 0 000 6zM6 21a3 3 0 100-6 3 3 0 000 6zM18 9a9 9 0 01-9 9" />
              </svg>
              <span className="text-xs font-mono text-amber-300">{branch}</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-4">
          {queueLength > 0 && (
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-blue-500/15 border border-blue-500/25">
              <div className="w-2 h-2 rounded-full bg-blue-400 animate-pulse" />
              <span className="text-xs text-blue-300">{queueLength} queued</span>
            </span>
          )}
          <div className="flex items-center gap-1.5">
            <div className={`w-2 h-2 rounded-full ${wsConnected ? "bg-emerald-400" : "bg-red-400"}`} />
            <span className="text-xs text-white/50">Bridge</span>
          </div>
          <DeviceSelector device={device} onChange={setDevice} />
          <button
            onClick={() => setRefreshKey((k) => k + 1)}
            className="text-xs px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 transition"
          >
            Refresh
          </button>
        </div>
      </header>

      {/* Main layout: phone preview + chat sidebar */}
      <div className="flex-1 flex min-h-0">
        {/* Phone preview — centered */}
        <div className="flex-1 flex items-center justify-center">
          <div
            className="relative rounded-[2rem] overflow-hidden ring-1 ring-white/10 shadow-2xl"
            style={{ width: device.w, height: device.h }}
          >
            <iframe
              src={`${QUIZ_ORIGIN}/quiz?preview=true&step=${PAYWALL_STEP_INDEX}&_r=${refreshKey}`}
              style={{ width: device.w, height: device.h, border: "none" }}
              title="Paywall Preview"
            />
          </div>
        </div>

        {/* Chat sidebar — always visible */}
        <div className="w-[420px] border-l border-white/10 flex flex-col bg-white/[0.03]">
          <div className="px-5 py-4 border-b border-white/10">
            <h2 className="text-sm font-semibold">Paywall Chat</h2>
            <p className="text-xs text-white/30 mt-0.5">Describe changes to the paywall screen</p>
          </div>

          {/* Chat history + stream */}
          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
            {promptHistory.length === 0 && !streamOutput && (
              <p className="text-xs text-white/20 text-center py-12">
                Describe what you want to change about the paywall.
              </p>
            )}
            {promptHistory.map((entry, i) => (
              <div key={i} className="rounded-lg bg-white/5 px-3 py-2.5">
                <p className="text-sm text-white/80">{entry.prompt}</p>
                <div className="flex items-center gap-2 mt-1.5">
                  <StatusIndicator status={entry.status} />
                  <span className="text-[10px] text-white/20">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                </div>
              </div>
            ))}

            {streamOutput && (
              <div className="rounded-lg bg-white/[0.03] border border-white/10 px-3 py-2.5">
                <div className="flex items-center gap-2 mb-2">
                  <div className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
                  <span className="text-xs font-medium text-amber-400">Claude</span>
                </div>
                <pre className="text-xs text-white/60 whitespace-pre-wrap break-words font-mono max-h-[400px] overflow-y-auto">
                  {streamOutput}
                </pre>
                <div ref={streamEndRef} />
              </div>
            )}
          </div>

          {/* Prompt input */}
          <div className="p-4 border-t border-white/10">
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.metaKey) {
                  e.preventDefault();
                  sendPrompt();
                }
              }}
              placeholder="Describe changes to the paywall..."
              className="w-full h-24 px-3 py-2.5 rounded-lg bg-white/5 border border-white/10 text-sm text-white placeholder:text-white/20 resize-none focus:outline-none focus:border-white/20 transition"
            />
            <div className="flex items-center justify-between mt-2">
              <span className="text-xs text-white/20">Cmd+Enter to send</span>
              <button
                onClick={sendPrompt}
                disabled={!prompt.trim() || !wsConnected || sending}
                className="px-4 py-1.5 rounded-lg bg-white text-black text-sm font-medium hover:bg-white/90 disabled:opacity-30 disabled:cursor-not-allowed transition flex items-center gap-2"
              >
                {sending && (
                  <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                )}
                Send to Claude
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// Shared Components
// =============================================================================

function DeviceSelector({ device, onChange }: { device: DevicePreset; onChange: (d: DevicePreset) => void }) {
  return (
    <select
      value={device.label}
      onChange={(e) => {
        const d = DEVICES.find((d) => d.label === e.target.value);
        if (d) onChange(d);
      }}
      className="text-xs px-2 py-1.5 rounded-lg bg-white/10 border border-white/10 text-white/70 cursor-pointer focus:outline-none focus:border-white/20 transition"
    >
      {DEVICES.map((d) => (
        <option key={d.label} value={d.label} className="bg-gray-900 text-white">
          {d.label} ({d.w}&times;{d.h})
        </option>
      ))}
    </select>
  );
}

function StatusIndicator({ status }: { status: string }) {
  const config = {
    sending: { color: "text-white/40", bg: "bg-white/20", label: "Sending..." },
    sent: { color: "text-blue-400", bg: "bg-blue-400", label: "Sent to bridge" },
    queued: { color: "text-blue-400", bg: "bg-blue-400", label: "Queued" },
    received: { color: "text-emerald-400", bg: "bg-emerald-400", label: "Prompt saved — run in Claude" },
    processing: { color: "text-amber-400", bg: "bg-amber-400", label: "Claude is editing..." },
    done: { color: "text-emerald-400", bg: "bg-emerald-400", label: "Changes applied" },
    error: { color: "text-red-400", bg: "bg-red-400", label: "Error" },
  }[status] || { color: "text-white/30", bg: "bg-white/30", label: status };

  return (
    <div className="flex items-center gap-1.5">
      <div className={`w-1.5 h-1.5 rounded-full ${config.bg} ${
        status === "sending" || status === "processing" ? "animate-pulse" : ""
      }`} />
      <span className={`text-xs ${config.color}`}>{config.label}</span>
    </div>
  );
}

function StepFrame({
  step,
  index,
  isSelected,
  onClick,
  refreshKey,
  device,
  frameScale,
  hasPrompts,
  lastStatus,
}: {
  step: StepMeta;
  index: number;
  isSelected: boolean;
  onClick: () => void;
  refreshKey: number;
  device: DevicePreset;
  frameScale: number;
  hasPrompts: boolean;
  lastStatus?: string;
}) {
  const scaledW = device.w * frameScale;
  const scaledH = device.h * frameScale;
  const [loaded, setLoaded] = useState(false);
  const [isVisible, setIsVisible] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => setIsVisible(entry.isIntersecting),
      { rootMargin: "200px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={containerRef}
      className="flex-shrink-0 cursor-pointer group"
      style={{ width: scaledW }}
      onClick={onClick}
    >
      <div className="flex items-center gap-2 mb-2 px-1">
        <span className="text-[10px] font-mono text-white/30">{index}</span>
        <span className="text-[11px] text-white/50 truncate">{step.id}</span>
        {hasPrompts && (
          <div className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
            lastStatus === "done" ? "bg-emerald-400" :
            lastStatus === "error" ? "bg-red-400" :
            lastStatus === "processing" ? "bg-amber-400 animate-pulse" :
            lastStatus === "received" ? "bg-blue-400" :
            "bg-amber-400"
          }`} />
        )}
      </div>

      <div
        className={`relative rounded-2xl overflow-hidden transition-all duration-150 ${
          isSelected
            ? "ring-2 ring-white shadow-lg shadow-white/10"
            : "ring-1 ring-white/10 group-hover:ring-white/25"
        }`}
        style={{ width: scaledW, height: scaledH }}
      >
        {isVisible ? (
          <>
            {!loaded && (
              <div className="absolute inset-0 bg-white/5 animate-pulse flex items-center justify-center">
                <span className="text-xs text-white/20">Loading...</span>
              </div>
            )}
            <iframe
              src={`${QUIZ_ORIGIN}/quiz?preview=true&step=${index}&_r=${refreshKey}`}
              style={{
                width: device.w,
                height: device.h,
                transform: `scale(${frameScale})`,
                transformOrigin: "top left",
                border: "none",
              }}
              onLoad={() => setLoaded(true)}
              title={`Step ${index}: ${step.id}`}
            />
          </>
        ) : (
          <div className="absolute inset-0 bg-white/5 flex items-center justify-center">
            <span className="text-xs text-white/20">{step.type}</span>
          </div>
        )}
      </div>

      <div className="mt-2 px-1">
        <span className={`text-[10px] px-2 py-0.5 rounded-full ${
          step.type === "radio" ? "bg-blue-500/20 text-blue-300" :
          step.type === "multi" ? "bg-purple-500/20 text-purple-300" :
          step.type === "interstitial" ? "bg-amber-500/20 text-amber-300" :
          step.type === "emoji" ? "bg-pink-500/20 text-pink-300" :
          step.type === "slider" ? "bg-cyan-500/20 text-cyan-300" :
          step.type === "input" ? "bg-green-500/20 text-green-300" :
          "bg-white/10 text-white/40"
        }`}>
          {step.type}
        </span>
      </div>
    </div>
  );
}
