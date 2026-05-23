"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";

// --- Types ---

type StepMeta = {
  index: number;
  id: string;
  type: string;
  label: string;
};

type VariantInfo = {
  key: string;
  label: string;
  file: string;
  steps: StepMeta[];
};

type WsMessage =
  | { type: "steps"; steps: StepMeta[] } // legacy — kept for backwards compat, ignored
  | { type: "variants"; variants: VariantInfo[] }
  | { type: "branch"; branch: string }
  | { type: "prompt-status"; stepIndex: number; variantKey?: string; requestId?: string; status: "received" | "processing" | "queued" | "done" | "error"; message?: string }
  | { type: "claude-stream"; stepIndex: number; variantKey?: string; requestId?: string; chunk: string }
  | { type: "queue-update"; length: number; processing: boolean }
  | { type: "file-changed"; target?: string; variantKey?: string }
  | { type: "git-branches"; current: string; branches: string[] }
  | { type: "git-switch-result"; ok: boolean; branch?: string; error?: string }
  | { type: "git-create-result"; ok: boolean; branch?: string; error?: string }
  | { type: "branch-external-change"; branch: string; message: string };

function variantStepKey(variantKey: string, stepIndex: number): string {
  return `${variantKey}:${stepIndex}`;
}

// The PostHog feature flag that routes variants in production. Must match
// FLAG_KEY in ScaleShot's variant-resolver.ts. If you rename it in PostHog,
// rename it in both places.
const ONBOARDING_FLAG_KEY = "onboarding-funnel";

type VariantStatus = "live" | "in-flag" | "registered-only";

type HistoryEntry = {
  requestId: string;
  prompt: string;          // raw prompt text (sent to backend as history)
  displayPrompt: string;   // prompt + annotation/image suffix (shown in sidebar)
  response: string | null; // null while streaming/pending/error
  status: string;
  timestamp: number;
};

type Toast = {
  id: number;
  message: string;
  variant: "success" | "error" | "info";
};

type AttachedImage = {
  id: string;
  name: string;
  dataUrl: string; // base64 data URL
  size: number;
};

type Annotation = {
  id: string;
  comment: string;
  element: string;
  elementPath: string;
  selectedText?: string;
  reactComponents?: string;
  sourceFile?: string;
  cssClasses?: string;
  nearbyText?: string;
  computedStyles?: string;
  boundingBox?: { x: number; y: number; width: number; height: number };
};

type Tab = "funnelhog" | "ultrawall";

// --- Constants ---

const QUIZ_ORIGIN = process.env.NEXT_PUBLIC_QUIZ_ORIGIN || "http://localhost:3021";
const WS_URL = "ws://localhost:3003";
const FRAME_GAP = 24;
// Default paywall index for the control funnel. Overridden per-variant once
// the bridge sends the variants registry — variants with different step counts
// will have different paywall indices, and the UI uses the active variant's
// values for iframe URLs and metric queries.
const DEFAULT_PAYWALL_STEP_INDEX = 38;
const DEFAULT_CHECKOUT_STEP_INDEX = 39;

// --- Funnel Metrics ---

const TIME_RANGES = [
  { label: "24h", days: 1 },
  { label: "3d", days: 3 },
  { label: "7d", days: 7 },
  { label: "14d", days: 14 },
  { label: "1m", days: 30 },
] as const;

type StepMetric = {
  count: number;
  survivalPct: number;
  dropOffPct: number;
};

type FunnelMetricsData = {
  quizStarted: number;
  steps: Map<number, StepMetric>;
  medianDropOff: number;
};

// Auth step (35) is skipped for already-authenticated users, so its count is
// artificially near-zero. We exclude it from the drop-off chain so the step
// after auth compares against the step before auth instead.
const SKIPPED_STEPS = new Set([35]);

function computeMetrics(raw: { quizStarted: number; steps: Record<number, number> }, stepCount: number): FunnelMetricsData {
  const { quizStarted, steps: rawSteps } = raw;
  const steps = new Map<number, StepMetric>();
  const dropOffs: number[] = [];

  if (quizStarted === 0) return { quizStarted, steps, medianDropOff: 0 };

  // Find the previous non-skipped step's count for drop-off calculation
  function prevStepCount(index: number): number {
    for (let j = index - 1; j >= 0; j--) {
      if (!SKIPPED_STEPS.has(j)) return rawSteps[j] ?? 0;
    }
    return quizStarted; // step 0 compares against total starts
  }

  for (let i = 0; i < stepCount; i++) {
    const count = rawSteps[i] ?? 0;
    const survivalPct = (count / quizStarted) * 100;

    let dropOffPct = 0;
    if (!SKIPPED_STEPS.has(i)) {
      const prevCount = i === 0 ? quizStarted : prevStepCount(i);
      const prevSurvival = (prevCount / quizStarted) * 100;
      dropOffPct = Math.max(0, prevSurvival - survivalPct);
    }

    steps.set(i, { count, survivalPct, dropOffPct });
    if (dropOffPct > 0 && !SKIPPED_STEPS.has(i)) dropOffs.push(dropOffPct);
  }

  // Compute median drop-off for outlier detection
  dropOffs.sort((a, b) => a - b);
  const medianDropOff = dropOffs.length > 0
    ? dropOffs[Math.floor(dropOffs.length / 2)]
    : 0;

  return { quizStarted, steps, medianDropOff };
}

function useFunnelMetrics(
  stepCount: number,
  days: number,
  variantKey: string | null,
  paywallStepIndex: number,
  checkoutStepIndex: number,
) {
  const [raw, setRaw] = useState<{ quizStarted: number; steps: Record<number, number> } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      params.set("days", String(days));
      if (variantKey) params.set("variantKey", variantKey);
      params.set("paywallStepIndex", String(paywallStepIndex));
      params.set("checkoutStepIndex", String(checkoutStepIndex));
      const res = await fetch(`/api/posthog/funnel?${params.toString()}`);
      if (res.status === 503) {
        setRaw(null);
        return;
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: "unknown" }));
        setError(body.error || `HTTP ${res.status}`);
        return;
      }
      const data = await res.json();
      setRaw({ quizStarted: data.quizStarted, steps: data.steps });
    } catch (err) {
      setError(err instanceof Error ? err.message : "fetch failed");
    } finally {
      setLoading(false);
    }
  }, [days, variantKey, paywallStepIndex, checkoutStepIndex]);

  useEffect(() => {
    refresh();
    const interval = setInterval(refresh, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [refresh]);

  const metrics = useMemo(
    () => (raw ? computeMetrics(raw, stepCount) : null),
    [raw, stepCount],
  );

  return { metrics, loading, error, refresh };
}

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

      {/* Tab content — both always mounted so chat state persists */}
      <div className={`flex-1 min-h-0 ${activeTab === "funnelhog" ? "" : "hidden"}`}>
        <FunnelHog />
      </div>
      <div className={`flex-1 min-h-0 ${activeTab === "ultrawall" ? "" : "hidden"}`}>
        <UltraWall />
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
  const [variants, setVariants] = useState<VariantInfo[]>([]);
  const [selectedVariantKey, setSelectedVariantKey] = useState<string>("control");
  const [selectedStep, setSelectedStep] = useState<number | null>(null);
  const [prompt, setPrompt] = useState("");
  // Keyed by `${variantKey}:${stepIndex}` so two variants can't collide on the
  // same step index.
  const [promptHistory, setPromptHistory] = useState<Record<string, { prompt: string; status: string; timestamp: number }[]>>({});
  const [wsConnected, setWsConnected] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [sending, setSending] = useState(false);
  const [device, setDevice] = useState<DevicePreset>(DEFAULT_DEVICE);
  const [branch, setBranch] = useState<string | null>(null);
  const [branchWarning, setBranchWarning] = useState<string | null>(null);
  const [queueLength, setQueueLength] = useState(0);
  const [streamOutput, setStreamOutput] = useState<Record<string, string>>({});
  const [showMetrics, setShowMetrics] = useState(true);
  const [metricsDays, setMetricsDays] = useState(1);
  const [experimentsPanelOpen, setExperimentsPanelOpen] = useState(false);
  const experiments = useExperiments();

  const activeVariant = useMemo(
    () => variants.find((v) => v.key === selectedVariantKey) ?? variants[0] ?? null,
    [variants, selectedVariantKey],
  );
  const steps = useMemo(() => activeVariant?.steps ?? [], [activeVariant]);
  const paywallStepIndex = useMemo(() => {
    const idx = steps.findIndex((s) => s.type === "paywall");
    return idx >= 0 ? idx : DEFAULT_PAYWALL_STEP_INDEX;
  }, [steps]);
  const checkoutStepIndex = useMemo(() => {
    const idx = steps.findIndex((s) => s.type === "checkout");
    return idx >= 0 ? idx : DEFAULT_CHECKOUT_STEP_INDEX;
  }, [steps]);
  const activeVariantKey = activeVariant?.key ?? "control";

  const { metrics, loading: metricsLoading, refresh: refreshMetrics } = useFunnelMetrics(
    steps.length,
    metricsDays,
    activeVariantKey,
    paywallStepIndex,
    checkoutStepIndex,
  );
  const wsRef = useRef<WebSocket | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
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
        if (msg.type === "variants") {
          setVariants(msg.variants);
          // If the currently selected variant disappeared from the registry,
          // fall back to the first available one.
          setSelectedVariantKey((prev) => {
            if (msg.variants.some((v) => v.key === prev)) return prev;
            return msg.variants[0]?.key ?? "control";
          });
        } else if (msg.type === "steps") {
          // Legacy single-funnel message — ignored. Variants is the source of truth.
        } else if (msg.type === "branch") {
          setBranch(msg.branch);
          setBranchWarning(null);
        } else if (msg.type === "branch-external-change") {
          setBranch(msg.branch);
          setBranchWarning(msg.message);
          addToast(msg.message, "error");
        } else if (msg.type === "claude-stream") {
          const vk = msg.variantKey ?? "control";
          const k = variantStepKey(vk, msg.stepIndex);
          setStreamOutput((prev) => ({
            ...prev,
            [k]: (prev[k] || "") + msg.chunk,
          }));
        } else if (msg.type === "prompt-status") {
          const vk = msg.variantKey ?? "control";
          const k = variantStepKey(vk, msg.stepIndex);
          const statusLabel =
            msg.status === "processing" ? "Claude is editing..." :
            msg.status === "done" ? "Changes applied" :
            msg.status === "error" ? "Error" : msg.status;

          setPromptHistory((prev) => ({
            ...prev,
            [k]: (prev[k] || []).map((entry, i, arr) =>
              i === arr.length - 1 ? { ...entry, status: msg.status } : entry,
            ),
          }));

          if (msg.status === "processing") {
            setStreamOutput((prev) => ({ ...prev, [k]: "" }));
            setSending(false);
            addToast(`${vk}/${msg.stepIndex}: ${statusLabel}`, "info");
          } else if (msg.status === "done") {
            addToast(`${vk}/${msg.stepIndex}: ${statusLabel}`, "success");
          } else if (msg.status === "error") {
            addToast(`${vk}/${msg.stepIndex}: ${msg.message || "Error"}`, "error");
          }
        } else if (msg.type === "queue-update") {
          setQueueLength(msg.length);
        } else if (msg.type === "file-changed" && (msg.target === "steps" || !msg.target)) {
          // Refresh previews. If the change was scoped to a specific variant,
          // only bump the refresh key when it matches what's currently visible —
          // refreshing iframes for the inactive variant would still be a no-op
          // since they're not mounted, but the toast is misleading.
          if (!msg.variantKey || msg.variantKey === activeVariantKey) {
            setRefreshKey((k) => k + 1);
            addToast(`File changed${msg.variantKey ? ` (${msg.variantKey})` : ""} — refreshing previews`, "info");
          }
        }
      };
    }
    connect();
    return () => wsRef.current?.close();
  }, [activeVariantKey]);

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
      variantKey: activeVariantKey,
      stepIndex: selectedStep,
      stepId: step.id,
      stepType: step.type,
      stepLabel: step.label,
      prompt: prompt.trim(),
      expectedBranch: branch,
    };

    wsRef.current.send(JSON.stringify(message));
    addToast(`Sending prompt for ${activeVariantKey}/${selectedStep} (${step.id})...`, "info");

    const k = variantStepKey(activeVariantKey, selectedStep);
    setPromptHistory((prev) => ({
      ...prev,
      [k]: [...(prev[k] || []), { prompt: prompt.trim(), status: "sending", timestamp: Date.now() }],
    }));
    setPrompt("");
  }, [selectedStep, prompt, steps, activeVariantKey, branch]);

  // The flag we treat as authoritative for variant routing. If you rename the
  // PostHog flag, change this here too — and remember to update FLAG_KEY in
  // ScaleShot's variant-resolver.ts.
  const onboardingFlag = useMemo(
    () => experiments.data?.flags.find((f) => f.key === ONBOARDING_FLAG_KEY) ?? null,
    [experiments.data],
  );
  const activeExperiment = useMemo(
    () =>
      experiments.data?.experiments.find(
        (e) => e.feature_flag_key === ONBOARDING_FLAG_KEY && !e.archived,
      ) ?? null,
    [experiments.data],
  );

  // Per-variant rollout status: live (in flag with rollout > 0), in-flag (in
  // flag but zero rollout, "shipped but paused"), or registered-only (in code
  // but missing from the flag — needs to be added in PostHog).
  const variantStatus = useMemo(() => {
    const map = new Map<string, VariantStatus>();
    for (const v of variants) {
      const inFlag = onboardingFlag?.variants.find((fv) => fv.key === v.key);
      if (inFlag && (inFlag.rollout_percentage ?? 0) > 0) {
        map.set(v.key, "live");
      } else if (inFlag) {
        map.set(v.key, "in-flag");
      } else {
        map.set(v.key, "registered-only");
      }
    }
    return map;
  }, [variants, onboardingFlag]);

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
          <VariantSelector
            variants={variants}
            selectedKey={activeVariantKey}
            status={variantStatus}
            onChange={(k) => {
              setSelectedVariantKey(k);
              setSelectedStep(null);
            }}
          />
          <span className="text-xs text-white/40">{steps.length} steps</span>
          <BranchSwitcher branch={branch} wsRef={wsRef} onToast={addToast} />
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
          {metrics && (
            <div className="flex items-center gap-2">
              <button
                onClick={() => setShowMetrics((v) => !v)}
                className={`text-xs px-3 py-1.5 rounded-lg transition ${
                  showMetrics ? "bg-white/15 text-white" : "bg-white/5 text-white/40"
                }`}
              >
                Analytics
              </button>
              {showMetrics && (
                <div className="flex items-center gap-0.5 rounded-lg bg-white/[0.04] p-0.5">
                  {TIME_RANGES.map((range) => (
                    <button
                      key={range.days}
                      onClick={() => setMetricsDays(range.days)}
                      className={`text-[11px] px-2 py-1 rounded-md transition ${
                        metricsDays === range.days
                          ? "bg-white/15 text-white"
                          : "text-white/35 hover:text-white/60"
                      }`}
                    >
                      {range.label}
                    </button>
                  ))}
                </div>
              )}
              <button
                onClick={() => { refreshMetrics(); addToast("Refreshing analytics", "info"); }}
                className="text-xs px-2 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 transition text-white/50 hover:text-white/80"
                title="Refresh analytics"
              >
                {metricsLoading ? (
                  <div className="w-3 h-3 rounded-full border border-white/30 border-t-white/80 animate-spin" />
                ) : (
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                )}
              </button>
              <span className="text-[10px] text-white/25">n={metrics.quizStarted.toLocaleString()}</span>
            </div>
          )}
          <button
            onClick={() => setExperimentsPanelOpen((v) => !v)}
            className={`text-xs px-3 py-1.5 rounded-lg transition ${
              experimentsPanelOpen
                ? "bg-white/15 text-white"
                : "bg-white/10 text-white/70 hover:bg-white/15"
            }`}
            title="View PostHog experiments + per-variant funnel performance"
          >
            Experiments
          </button>
          <button
            onClick={() => { setRefreshKey((k) => k + 1); addToast("Refreshing all previews", "info"); }}
            className="text-xs px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 transition"
          >
            Refresh All
          </button>
        </div>
      </header>

      {branchWarning && (
        <div className="flex items-center justify-between px-4 py-2 bg-red-500/15 border-b border-red-500/30">
          <div className="flex items-center gap-2">
            <svg className="w-4 h-4 text-red-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <span className="text-sm text-red-300">{branchWarning}</span>
          </div>
          <button
            onClick={() => setBranchWarning(null)}
            className="text-red-400 hover:text-red-300 transition text-xs px-2 py-1"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="flex-1 flex min-h-0">
        {/* Canvas */}
        <div className="flex-1 overflow-x-auto overflow-y-hidden hide-scrollbar" ref={scrollRef}>
          <div
            className="flex items-start gap-6 p-8 h-full"
            style={{ minWidth: steps.length * (scaledW + FRAME_GAP) + 40 }}
          >
            {steps.map((step, i) => {
              const k = variantStepKey(activeVariantKey, i);
              const history = promptHistory[k];
              return (
                <StepFrame
                  key={`${activeVariantKey}-${step.id}-${i}`}
                  step={step}
                  index={i}
                  variantKey={activeVariantKey}
                  isSelected={selectedStep === i}
                  onClick={() => setSelectedStep(selectedStep === i ? null : i)}
                  refreshKey={refreshKey}
                  device={device}
                  frameScale={frameScale}
                  hasPrompts={(history?.length || 0) > 0}
                  lastStatus={history?.[history.length - 1]?.status}
                  metric={showMetrics && metrics ? metrics.steps.get(i) ?? null : null}
                  medianDropOff={metrics?.medianDropOff ?? 0}
                />
              );
            })}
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
            {steps.length > 0 && (
              <div className="flex-shrink-0 self-center w-56 ml-4">
                <ListicleTeasingCard />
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
              {(() => {
                const k = variantStepKey(activeVariantKey, selectedStep);
                const history = promptHistory[k] || [];
                const stream = streamOutput[k];
                return (
                  <>
                    {history.length === 0 && !stream && (
                      <p className="text-xs text-white/20 text-center py-8">
                        No prompts yet. Describe what you want to change below.
                      </p>
                    )}
                    {history.map((entry, i) => (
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

                    {stream && (
                      <div className="rounded-lg bg-white/[0.03] border border-white/10 px-3 py-2.5">
                        <div className="flex items-center gap-2 mb-2">
                          <div className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
                          <span className="text-xs font-medium text-amber-400">Claude</span>
                        </div>
                        <pre className="text-xs text-white/60 whitespace-pre-wrap break-words font-mono max-h-[400px] overflow-y-auto">
                          {stream}
                        </pre>
                        <div ref={streamEndRef} />
                      </div>
                    )}
                  </>
                );
              })()}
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

      <ExperimentsPanel
        open={experimentsPanelOpen}
        onClose={() => setExperimentsPanelOpen(false)}
        variants={variants}
        variantStatus={variantStatus}
        days={metricsDays}
        experiments={experiments}
        onboardingFlag={onboardingFlag}
        activeExperiment={activeExperiment}
      />
    </div>
  );
}

// =============================================================================
// UltraWall
// =============================================================================

function UltraWall() {
  const [refreshKey, setRefreshKey] = useState(0);
  const [prompt, setPrompt] = useState("");
  const [promptHistory, setPromptHistory] = useState<HistoryEntry[]>([]);
  const [streamOutput, setStreamOutput] = useState("");
  const [wsConnected, setWsConnected] = useState(false);
  const [sending, setSending] = useState(false);
  const [branch, setBranch] = useState<string | null>(null);
  const [branchWarning, setBranchWarning] = useState<string | null>(null);
  const [queueLength, setQueueLength] = useState(0);
  const [device, setDevice] = useState<DevicePreset>(DEFAULT_DEVICE);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [images, setImages] = useState<AttachedImage[]>([]);
  const [dragging, setDragging] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const toastId = useRef(0);
  const streamOutputRef = useRef<string>("");
  const promptHistoryRef = useRef<HistoryEntry[]>([]);
  const branchRef = useRef<string | null>(null);

  // Keep refs in sync with state so firePrompt / event handlers can read latest values
  useEffect(() => {
    promptHistoryRef.current = promptHistory;
  }, [promptHistory]);

  function addToast(message: string, variant: Toast["variant"] = "info") {
    const id = ++toastId.current;
    setToasts((t) => [...t, { id, message, variant }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }

  function handleFiles(files: FileList | File[]) {
    const imageFiles = Array.from(files).filter((f) => f.type.startsWith("image/"));
    if (imageFiles.length === 0) return;
    for (const file of imageFiles) {
      const reader = new FileReader();
      reader.onload = () => {
        setImages((prev) => [
          ...prev,
          {
            id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: file.name,
            dataUrl: reader.result as string,
            size: file.size,
          },
        ]);
        addToast(`Attached: ${file.name}`, "info");
      };
      reader.readAsDataURL(file);
    }
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
    handleFiles(e.dataTransfer.files);
  }

  function handlePaste(e: React.ClipboardEvent) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageItems = Array.from(items).filter((item) => item.type.startsWith("image/"));
    if (imageItems.length === 0) return;
    const files = imageItems.map((item) => item.getAsFile()).filter(Boolean) as File[];
    handleFiles(files);
  }

  useEffect(() => {
    function connect() {
      const ws = new WebSocket(WS_URL);
      wsRef.current = ws;
      ws.onopen = () => setWsConnected(true);
      ws.onclose = () => { setWsConnected(false); setTimeout(connect, 2000); };
      ws.onmessage = (e) => {
        const msg: WsMessage = JSON.parse(e.data);
        if (msg.type === "branch") {
          // Only reset history if branch actually changed (not on initial connect or redundant broadcast)
          if (branchRef.current !== null && branchRef.current !== msg.branch) {
            setPromptHistory([]);
            promptHistoryRef.current = [];
          }
          branchRef.current = msg.branch;
          setBranch(msg.branch);
          setBranchWarning(null);
        } else if (msg.type === "branch-external-change") {
          if (branchRef.current !== null && branchRef.current !== msg.branch) {
            setPromptHistory([]);
            promptHistoryRef.current = [];
          }
          branchRef.current = msg.branch;
          setBranch(msg.branch);
          setBranchWarning(msg.message);
          addToast(msg.message, "error");
        } else if (msg.type === "claude-stream" && msg.stepIndex === DEFAULT_PAYWALL_STEP_INDEX) {
          streamOutputRef.current += msg.chunk;
          setStreamOutput((prev) => prev + msg.chunk);
        } else if (msg.type === "prompt-status" && msg.stepIndex === DEFAULT_PAYWALL_STEP_INDEX) {
          const incomingId = msg.requestId;
          setPromptHistory((prev) =>
            prev.map((entry) => {
              // Match by requestId if provided, otherwise fall back to last entry for backwards compat
              const isMatch = incomingId ? entry.requestId === incomingId : entry === prev[prev.length - 1];
              if (!isMatch) return entry;
              if (msg.status === "done") {
                return { ...entry, status: "done", response: streamOutputRef.current };
              }
              if (msg.status === "error") {
                return { ...entry, status: "error", response: null };
              }
              return { ...entry, status: msg.status };
            })
          );
          if (msg.status === "processing") {
            streamOutputRef.current = "";
            setStreamOutput("");
            setSending(false);
          } else if (msg.status === "done" || msg.status === "error") {
            streamOutputRef.current = "";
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

  function buildAnnotationContext(items: Annotation[]): string {
    if (items.length === 0) return "";
    return "\n\n## Annotated Components\n" +
      items.map((a, i) => {
        let ctx = `### ${i + 1}. ${a.element}`;
        if (a.sourceFile) ctx += ` (${a.sourceFile})`;
        ctx += `\n**Path:** ${a.elementPath}`;
        if (a.reactComponents) ctx += `\n**React:** ${a.reactComponents}`;
        if (a.selectedText) ctx += `\n**Selected text:** "${a.selectedText}"`;
        if (a.cssClasses) ctx += `\n**Classes:** ${a.cssClasses}`;
        if (a.comment) ctx += `\n**Note:** ${a.comment}`;
        return ctx;
      }).join("\n\n");
  }

  const firePrompt = useCallback((text: string, items: Annotation[], imgs?: AttachedImage[]) => {
    if (!text.trim() || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;

    const rawPrompt = text.trim();
    const annotationContext = buildAnnotationContext(items);
    const imageData = (imgs || []).map((img) => ({ name: img.name, dataUrl: img.dataUrl }));
    const requestId = crypto.randomUUID();

    // Build conversation history from completed entries (read from ref to avoid stale closure)
    const history = promptHistoryRef.current
      .filter((e) => e.status === "done" && e.response)
      .map((e) => ({ prompt: e.prompt, response: e.response! }));

    setSending(true);
    wsRef.current.send(JSON.stringify({
      type: "prompt",
      target: "paywall",
      stepIndex: DEFAULT_PAYWALL_STEP_INDEX,
      stepId: "paywall",
      stepType: "paywall",
      stepLabel: "Paywall",
      requestId,
      prompt: rawPrompt,
      annotationContext,
      images: imageData.length > 0 ? imageData : undefined,
      expectedBranch: branch,
      history,
    }));

    const parts: string[] = [];
    if (items.length > 0) parts.push(`${items.length} annotation(s)`);
    if (imageData.length > 0) parts.push(`${imageData.length} image(s)`);
    const suffix = parts.length > 0 ? ` [${parts.join(", ")}]` : "";
    setPromptHistory((prev) => [...prev, {
      requestId,
      prompt: rawPrompt,
      displayPrompt: rawPrompt + suffix,
      response: null,
      status: "sending",
      timestamp: Date.now(),
    }]);
  }, [branch]);

  const sendPrompt = useCallback(() => {
    if (!prompt.trim()) return;
    firePrompt(prompt.trim(), annotations, images);
    setPrompt("");
    setAnnotations([]);
    setImages([]);
  }, [prompt, annotations, images, firePrompt]);

  // Listen for annotation messages from the paywall iframe
  useEffect(() => {
    function handleMessage(e: MessageEvent) {
      if (e.data?.type === "funnelhog:annotation") {
        if (e.data.action === "add") {
          const annotation = e.data.annotation as Annotation;
          if (annotation.comment?.trim()) {
            firePrompt(annotation.comment.trim(), [annotation]);
            addToast(`Sent to Claude: ${annotation.element} — "${annotation.comment}"`, "success");
          } else {
            setAnnotations((prev) => [...prev, annotation]);
            addToast(`Pinned: ${annotation.element} — type a prompt to send`, "info");
          }
        } else if (e.data.action === "delete") {
          setAnnotations((prev) => prev.filter((a) => a.id !== e.data.annotation.id));
        }
      } else if (e.data?.type === "funnelhog:annotations-submit") {
        const submitted = e.data.annotations as Annotation[];
        const withComments = submitted.filter((a: Annotation) => a.comment?.trim());
        if (withComments.length > 0) {
          const combinedPrompt = withComments.map((a: Annotation) => `${a.element}: ${a.comment}`).join("\n");
          firePrompt(combinedPrompt, withComments);
          addToast(`Sent ${withComments.length} annotation(s) to Claude`, "success");
        } else {
          setAnnotations(submitted);
          addToast(`${submitted.length} annotation(s) pinned — type a prompt`, "info");
        }
      }
    }
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [firePrompt]);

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
          <h1 className="text-lg font-semibold tracking-tight">UltraWall</h1>
          <span className="text-xs text-white/40">Paywall Editor</span>
          <BranchSwitcher branch={branch} wsRef={wsRef} onToast={addToast} />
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

      {branchWarning && (
        <div className="flex items-center justify-between px-4 py-2 bg-red-500/15 border-b border-red-500/30">
          <div className="flex items-center gap-2">
            <svg className="w-4 h-4 text-red-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <span className="text-sm text-red-300">{branchWarning}</span>
          </div>
          <button
            onClick={() => setBranchWarning(null)}
            className="text-red-400 hover:text-red-300 transition text-xs px-2 py-1"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main layout: phone preview + chat sidebar */}
      <div className="flex-1 flex min-h-0">
        {/* Phone preview — centered and scaled to fit */}
        <div className="flex-1 flex items-center justify-center p-6">
          <div
            className="relative rounded-[2rem] overflow-hidden ring-1 ring-white/10 shadow-2xl"
            style={{
              width: device.w * 0.85,
              height: device.h * 0.85,
            }}
          >
            <iframe
              src={`${QUIZ_ORIGIN}/quiz?preview=true&variant=control&step=${DEFAULT_PAYWALL_STEP_INDEX}&_r=${refreshKey}`}
              style={{
                width: device.w,
                height: device.h,
                border: "none",
                transform: "scale(0.85)",
                transformOrigin: "top left",
              }}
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
            {promptHistory.map((entry) => (
              <div key={entry.requestId} className="rounded-lg bg-white/5 px-3 py-2.5">
                <p className="text-sm text-white/80">{entry.displayPrompt}</p>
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

          {/* Annotation chips */}
          {annotations.length > 0 && (
            <div className="px-4 pt-3 pb-1 border-t border-white/10">
              <div className="flex items-center gap-2 mb-2">
                <span className="text-xs font-medium text-violet-300">
                  {annotations.length} annotation{annotations.length > 1 ? "s" : ""} pinned
                </span>
                <button
                  onClick={() => setAnnotations([])}
                  className="text-[10px] text-white/30 hover:text-white/60 transition"
                >
                  Clear all
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {annotations.map((a) => (
                  <span
                    key={a.id}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-violet-500/15 border border-violet-500/25 text-xs text-violet-300"
                  >
                    {a.element}
                    {a.comment && <span className="text-violet-400/60 truncate max-w-[120px]">: {a.comment}</span>}
                    <button
                      onClick={() => setAnnotations((prev) => prev.filter((x) => x.id !== a.id))}
                      className="text-violet-400/40 hover:text-violet-300 ml-0.5"
                    >
                      &times;
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Image thumbnails */}
          {images.length > 0 && (
            <div className="px-4 pt-3 pb-1 border-t border-white/10">
              <div className="flex items-center gap-2 mb-2">
                <span className="text-xs font-medium text-sky-300">
                  {images.length} image{images.length > 1 ? "s" : ""} attached
                </span>
                <button
                  onClick={() => setImages([])}
                  className="text-[10px] text-white/30 hover:text-white/60 transition"
                >
                  Clear all
                </button>
              </div>
              <div className="flex gap-2 overflow-x-auto pb-1">
                {images.map((img) => (
                  <div key={img.id} className="relative flex-shrink-0 group/img">
                    <img
                      src={img.dataUrl}
                      alt={img.name}
                      className="h-16 w-auto rounded-md border border-white/10 object-cover"
                    />
                    <button
                      onClick={() => setImages((prev) => prev.filter((x) => x.id !== img.id))}
                      className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-red-500 text-white text-[10px] leading-none flex items-center justify-center opacity-0 group-hover/img:opacity-100 transition"
                    >
                      &times;
                    </button>
                    <span className="text-[9px] text-white/30 truncate block max-w-[80px] mt-0.5">{img.name}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Prompt input */}
          <div
            className={`p-4 border-t transition ${dragging ? "border-sky-500/50 bg-sky-500/5" : "border-white/10"}`}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
          >
            {dragging && (
              <div className="flex items-center justify-center py-4 mb-2 rounded-lg border-2 border-dashed border-sky-500/40 text-sky-300 text-sm">
                Drop images here
              </div>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => { if (e.target.files) handleFiles(e.target.files); e.target.value = ""; }}
            />
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.metaKey) {
                  e.preventDefault();
                  sendPrompt();
                }
              }}
              onPaste={handlePaste}
              placeholder={annotations.length > 0 ? "What should change about the annotated components?" : "Describe changes to the paywall..."}
              className="w-full h-24 px-3 py-2.5 rounded-lg bg-white/5 border border-white/10 text-sm text-white placeholder:text-white/20 resize-none focus:outline-none focus:border-white/20 transition"
            />
            <div className="flex items-center justify-between mt-2">
              <div className="flex items-center gap-3">
                <span className="text-xs text-white/20">Cmd+Enter to send</span>
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="text-xs text-white/30 hover:text-white/60 transition flex items-center gap-1"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                  </svg>
                  Add image
                </button>
              </div>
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

function VariantSelector({
  variants,
  selectedKey,
  status,
  onChange,
}: {
  variants: VariantInfo[];
  selectedKey: string;
  status: Map<string, VariantStatus>;
  onChange: (key: string) => void;
}) {
  const dotFor = (key: string) => {
    const s = status.get(key);
    if (s === "live") return "🟢";
    if (s === "in-flag") return "⚪";
    return "🔵"; // registered-only
  };

  return (
    <div className="flex items-center gap-1">
      <select
        value={selectedKey}
        onChange={(e) => onChange(e.target.value)}
        className="text-xs px-2 py-1.5 rounded-lg bg-white/[0.06] border border-white/10 text-white/80 hover:bg-white/[0.1] transition focus:outline-none focus:border-white/30"
      >
        {variants.length === 0 && <option value="control">Control</option>}
        {variants.map((v) => (
          <option key={v.key} value={v.key}>
            {dotFor(v.key)} {v.label} ({v.key})
          </option>
        ))}
      </select>
    </div>
  );
}

type ExperimentMeta = {
  id: number;
  name: string;
  feature_flag_key: string;
  description: string | null;
  start_date: string | null;
  end_date: string | null;
  archived: boolean;
  variants: Array<{ key: string; rollout_percentage: number | null; name?: string }>;
};

type FlagMeta = {
  key: string;
  name: string;
  active: boolean;
  variants: Array<{ key: string; rollout_percentage: number | null; name?: string }>;
};

type VariantFunnelSummary = {
  variantKey: string;
  quizStarted: number;
  paywallCompleted: number;
  conversionPct: number;
  loading: boolean;
  error: string | null;
};

function useExperiments() {
  const [data, setData] = useState<{ flags: FlagMeta[]; experiments: ExperimentMeta[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/posthog/experiments`);
      if (res.status === 503) {
        setData(null);
        setError("PostHog credentials not configured");
        return;
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: "unknown" }));
        setError(body.error || `HTTP ${res.status}`);
        return;
      }
      const json = await res.json();
      setData({ flags: json.flags ?? [], experiments: json.experiments ?? [] });
    } catch (err) {
      setError(err instanceof Error ? err.message : "fetch failed");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return { data, loading, error, refresh };
}

function useVariantFunnelSummaries(variants: VariantInfo[], days: number, enabled: boolean): VariantFunnelSummary[] {
  const [summaries, setSummaries] = useState<VariantFunnelSummary[]>([]);

  // The lint rule react-hooks/set-state-in-effect flags this pattern, but it's
  // the canonical fetch-on-input-change shape: clear + show loading + fire the
  // async request + setState with the result. Splitting it out doesn't help.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!enabled || variants.length === 0) {
      setSummaries([]);
      return;
    }

    let cancelled = false;
    setSummaries(variants.map((v) => ({
      variantKey: v.key,
      quizStarted: 0,
      paywallCompleted: 0,
      conversionPct: 0,
      loading: true,
      error: null,
    })));

    Promise.all(variants.map(async (v) => {
      const paywallIdx = v.steps.findIndex((s) => s.type === "paywall");
      const checkoutIdx = v.steps.findIndex((s) => s.type === "checkout");
      const params = new URLSearchParams({
        days: String(days),
        variantKey: v.key,
        paywallStepIndex: String(paywallIdx >= 0 ? paywallIdx : DEFAULT_PAYWALL_STEP_INDEX),
        checkoutStepIndex: String(checkoutIdx >= 0 ? checkoutIdx : DEFAULT_CHECKOUT_STEP_INDEX),
      });
      try {
        const res = await fetch(`/api/posthog/funnel?${params.toString()}`);
        if (!res.ok) {
          const body = await res.json().catch(() => ({ error: "unknown" }));
          return { variantKey: v.key, error: body.error || `HTTP ${res.status}` };
        }
        const data = await res.json();
        const checkoutCount = data.steps[checkoutIdx >= 0 ? checkoutIdx : DEFAULT_CHECKOUT_STEP_INDEX] ?? 0;
        return {
          variantKey: v.key,
          quizStarted: data.quizStarted ?? 0,
          paywallCompleted: checkoutCount,
          conversionPct: data.quizStarted > 0 ? (checkoutCount / data.quizStarted) * 100 : 0,
          error: null,
        };
      } catch (err) {
        return { variantKey: v.key, error: err instanceof Error ? err.message : "fetch failed" };
      }
    })).then((results) => {
      if (cancelled) return;
      setSummaries(results.map((r) => ({
        variantKey: r.variantKey,
        quizStarted: "quizStarted" in r ? r.quizStarted : 0,
        paywallCompleted: "paywallCompleted" in r ? r.paywallCompleted : 0,
        conversionPct: "conversionPct" in r && typeof r.conversionPct === "number" ? r.conversionPct : 0,
        loading: false,
        error: r.error ?? null,
      })));
    });

    return () => { cancelled = true; };
  }, [variants, days, enabled]);
  /* eslint-enable react-hooks/set-state-in-effect */

  return summaries;
}

function ExperimentsPanel({
  open,
  onClose,
  variants,
  variantStatus,
  days,
  experiments,
  onboardingFlag,
  activeExperiment,
}: {
  open: boolean;
  onClose: () => void;
  variants: VariantInfo[];
  variantStatus: Map<string, VariantStatus>;
  days: number;
  experiments: ReturnType<typeof useExperiments>;
  onboardingFlag: FlagMeta | null;
  activeExperiment: ExperimentMeta | null;
}) {
  const { loading, error, refresh } = experiments;
  const summaries = useVariantFunnelSummaries(variants, days, open);

  if (!open) return null;

  const posthogHost = process.env.NEXT_PUBLIC_POSTHOG_HOST || "https://us.posthog.com";
  const flagUrl = onboardingFlag
    ? `${posthogHost}/feature_flags/${onboardingFlag.key}`
    : `${posthogHost}/feature_flags/new`;
  const experimentsUrl = `${posthogHost}/experiments`;

  // Variants that are in code but missing from the flag — actionable.
  const missingFromFlag = variants.filter(
    (v) => variantStatus.get(v.key) === "registered-only",
  );
  // Variants that the flag knows about but no longer exist in code — also actionable
  // because they'd silently route users to a fallback at runtime.
  const stale = (onboardingFlag?.variants ?? []).filter(
    (fv) => !variants.some((v) => v.key === fv.key),
  );

  // Best statistical guess at the winning variant (highest paywall conversion
  // among variants with enough sample). Not a significance test — just a
  // pointer at who's leading.
  const leaderboard = [...summaries]
    .filter((s) => !s.loading && !s.error && s.quizStarted >= 30)
    .sort((a, b) => b.conversionPct - a.conversionPct);
  const leader = leaderboard[0];
  const control = summaries.find((s) => s.variantKey === "control");
  const liftPct = leader && control && control.conversionPct > 0
    ? ((leader.conversionPct - control.conversionPct) / control.conversionPct) * 100
    : null;

  return (
    <div className="fixed inset-y-0 right-0 z-40 w-[480px] bg-zinc-950 border-l border-white/10 shadow-2xl flex flex-col">
      <header className="flex items-center justify-between px-5 py-4 border-b border-white/10">
        <div>
          <h2 className="text-sm font-semibold">Experiments</h2>
          <p className="text-[11px] text-white/40">
            Last {days}d · {variants.length} variant{variants.length === 1 ? "" : "s"} in code
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={refresh}
            className="text-xs px-2.5 py-1 rounded-md bg-white/10 hover:bg-white/15 transition text-white/60 hover:text-white"
            title="Refresh PostHog data"
          >
            {loading ? "..." : "↻"}
          </button>
          <button
            onClick={onClose}
            className="text-white/40 hover:text-white/80 transition"
            title="Close"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
        {/* PostHog credentials error */}
        {error && (
          <div className="rounded-lg bg-red-500/10 border border-red-500/30 px-3 py-2.5">
            <p className="text-xs text-red-300 mb-1">PostHog API error</p>
            <p className="text-[11px] text-red-400/70 leading-relaxed">{error}</p>
            <p className="text-[11px] text-white/40 mt-1.5">
              Set <span className="font-mono">POSTHOG_API_KEY</span> and <span className="font-mono">POSTHOG_PROJECT_ID</span> in <span className="font-mono">.env.local</span>.
            </p>
          </div>
        )}

        {/* Setup status — what to do in PostHog next */}
        <section>
          <h3 className="text-[11px] uppercase tracking-wider text-white/40 mb-2">Setup status</h3>

          {/* Flag status */}
          <div className="rounded-lg bg-white/[0.03] border border-white/5 px-3 py-2.5 mb-2">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-white/80">Feature flag</span>
              {onboardingFlag ? (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-mono">
                  exists
                </span>
              ) : (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-mono">
                  not created
                </span>
              )}
            </div>
            <p className="text-[11px] text-white/50 font-mono mb-2">{ONBOARDING_FLAG_KEY}</p>
            {!onboardingFlag && (
              <p className="text-[11px] text-white/40 leading-snug mb-2">
                Create a multivariate flag with this key in PostHog. Add one variant per registered funnel.
              </p>
            )}
            <a
              href={flagUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-block text-[11px] text-blue-300 hover:text-blue-200 transition"
            >
              {onboardingFlag ? "Open flag in PostHog →" : "Create flag in PostHog →"}
            </a>
          </div>

          {/* Variant alignment */}
          <div className="rounded-lg bg-white/[0.03] border border-white/5 px-3 py-2.5 mb-2">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-white/80">Variants in flag</span>
              <span className="text-[10px] font-mono text-white/30">
                {onboardingFlag?.variants.length ?? 0} / {variants.length}
              </span>
            </div>
            <div className="space-y-1">
              {variants.map((v) => {
                const s = variantStatus.get(v.key);
                const flagVariant = onboardingFlag?.variants.find((fv) => fv.key === v.key);
                return (
                  <div key={v.key} className="flex items-center justify-between text-[11px]">
                    <span className="font-mono text-white/70">{v.key}</span>
                    <div className="flex items-center gap-2">
                      {s === "live" && (
                        <span className="text-emerald-300">live · {flagVariant?.rollout_percentage ?? "?"}%</span>
                      )}
                      {s === "in-flag" && (
                        <span className="text-white/40">in flag · 0% rollout</span>
                      )}
                      {s === "registered-only" && (
                        <span className="text-amber-300">add to flag</span>
                      )}
                    </div>
                  </div>
                );
              })}
              {stale.length > 0 && (
                <div className="mt-2 pt-2 border-t border-white/5">
                  <p className="text-[10px] uppercase tracking-wider text-white/30 mb-1">Stale in flag</p>
                  {stale.map((fv) => (
                    <div key={fv.key} className="flex items-center justify-between text-[11px]">
                      <span className="font-mono text-white/50">{fv.key}</span>
                      <span className="text-red-300">no code, remove from flag</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            {missingFromFlag.length > 0 && (
              <p className="text-[11px] text-amber-300/80 mt-2 leading-snug">
                {missingFromFlag.length} variant{missingFromFlag.length === 1 ? " is" : "s are"} in code but missing from the flag. Add {missingFromFlag.map((v) => v.key).join(", ")} in PostHog to start serving traffic.
              </p>
            )}
          </div>

          {/* Suggested primary metric */}
          <div className="rounded-lg bg-white/[0.03] border border-white/5 px-3 py-2.5">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-white/80">Suggested primary metric</span>
            </div>
            <p className="text-[11px] font-mono text-white/60">paywall_payment_completed</p>
            <p className="text-[11px] text-white/40 mt-1 leading-snug">
              Unique users who complete checkout. Tagged with <span className="font-mono">variant</span> on every event.
            </p>
            <a
              href={experimentsUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-block text-[11px] text-blue-300 hover:text-blue-200 transition mt-2"
            >
              Open Experiments in PostHog →
            </a>
          </div>
        </section>

        {/* Active experiment */}
        {activeExperiment && (
          <section>
            <h3 className="text-[11px] uppercase tracking-wider text-white/40 mb-2">Active experiment</h3>
            <div className="rounded-lg bg-emerald-500/[0.05] border border-emerald-500/20 px-3 py-2.5">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-medium text-white/90">{activeExperiment.name}</span>
                <a
                  href={`${posthogHost}/experiments/${activeExperiment.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[10px] text-blue-300 hover:text-blue-200"
                >
                  open →
                </a>
              </div>
              {activeExperiment.description && (
                <p className="text-[11px] text-white/50 mb-2">{activeExperiment.description}</p>
              )}
              <div className="text-[11px] text-white/40 font-mono">
                {activeExperiment.start_date && (
                  <>started {new Date(activeExperiment.start_date).toLocaleDateString()}</>
                )}
                {leader && (
                  <>
                    {" · "}
                    leading: <span className="text-emerald-300">{leader.variantKey}</span>
                    {liftPct != null && leader.variantKey !== "control" && (
                      <> ({liftPct >= 0 ? "+" : ""}{liftPct.toFixed(1)}% vs control)</>
                    )}
                  </>
                )}
              </div>
            </div>
          </section>
        )}

        {/* Variant performance */}
        <section>
          <h3 className="text-[11px] uppercase tracking-wider text-white/40 mb-2">Variant performance</h3>
          {summaries.length === 0 && (
            <p className="text-xs text-white/30">No variants registered yet</p>
          )}
          <div className="space-y-2">
            {summaries.map((s) => {
              const v = variants.find((x) => x.key === s.variantKey);
              const max = Math.max(...summaries.map((x) => x.conversionPct), 0.0001);
              const widthPct = (s.conversionPct / max) * 100;
              const isLeader = leader && s.variantKey === leader.variantKey;
              return (
                <div
                  key={s.variantKey}
                  className={`rounded-lg border px-3 py-2.5 ${
                    isLeader
                      ? "bg-emerald-500/[0.05] border-emerald-500/20"
                      : "bg-white/[0.03] border-white/5"
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <div>
                      <span className="text-xs font-medium text-white/80">{v?.label ?? s.variantKey}</span>
                      <span className="text-[10px] font-mono text-white/30 ml-2">{s.variantKey}</span>
                    </div>
                    {s.loading ? (
                      <span className="text-[10px] text-white/30">loading...</span>
                    ) : s.error ? (
                      <span className="text-[10px] text-red-400">error</span>
                    ) : (
                      <span className="text-xs font-mono text-white/70">{s.conversionPct.toFixed(2)}%</span>
                    )}
                  </div>
                  <div className="h-1.5 rounded-full bg-white/5 overflow-hidden">
                    <div
                      className={`h-full ${isLeader ? "bg-emerald-400/70" : "bg-emerald-500/60"}`}
                      style={{ width: `${widthPct}%` }}
                    />
                  </div>
                  <div className="flex justify-between mt-1.5 text-[10px] text-white/30 font-mono">
                    <span>{s.quizStarted.toLocaleString()} started</span>
                    <span>{s.paywallCompleted.toLocaleString()} paid</span>
                  </div>
                </div>
              );
            })}
          </div>
          {summaries.length > 0 && summaries.every((s) => s.quizStarted < 30) && (
            <p className="text-[11px] text-white/30 mt-2 leading-snug">
              Low sample sizes — wait for more traffic before drawing conclusions.
            </p>
          )}
        </section>
      </div>
    </div>
  );
}

function ListicleTeasingCard() {
  return (
    <div className="px-3 py-3 rounded-xl bg-white/[0.03] border border-dashed border-white/15">
      <div className="flex items-center gap-2 mb-1">
        <span className="text-[10px] uppercase tracking-wider text-white/30">Coming soon</span>
      </div>
      <h3 className="text-xs font-semibold text-white/70 mb-1">Listicle Testing</h3>
      <p className="text-[11px] text-white/40 leading-snug">
        Split-test listicle landing pages that drive into different funnels.
      </p>
    </div>
  );
}

function BranchSwitcher({
  branch,
  wsRef,
  onToast,
}: {
  branch: string | null;
  wsRef: React.RefObject<WebSocket | null>;
  onToast: (message: string, variant: "success" | "error" | "info") => void;
}) {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  // Listen for branch list responses
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws) return;
    function handleMsg(e: MessageEvent) {
      const msg = JSON.parse(e.data);
      if (msg.type === "git-branches") {
        setBranches(msg.branches);
        setLoading(false);
      } else if (msg.type === "git-switch-result") {
        setLoading(false);
        if (msg.ok) {
          onToast(`Switched to ${msg.branch}`, "success");
          setOpen(false);
        } else {
          onToast(msg.error || "Failed to switch", "error");
        }
      } else if (msg.type === "git-create-result") {
        setLoading(false);
        if (msg.ok) {
          onToast(`Created branch ${msg.branch}`, "success");
          setOpen(false);
          setSearch("");
        } else {
          onToast(msg.error || "Failed to create branch", "error");
        }
      }
    }
    ws.addEventListener("message", handleMsg);
    return () => ws.removeEventListener("message", handleMsg);
  }, [wsRef, onToast]);

  function openDropdown() {
    setOpen(true);
    setSearch("");
    setLoading(true);
    wsRef.current?.send(JSON.stringify({ type: "git-list-branches" }));
    setTimeout(() => inputRef.current?.focus(), 50);
  }

  function switchTo(b: string) {
    if (b === branch) { setOpen(false); return; }
    setLoading(true);
    wsRef.current?.send(JSON.stringify({ type: "git-switch-branch", branch: b }));
  }

  function createBranch() {
    const name = search.trim();
    if (!name) return;
    setLoading(true);
    wsRef.current?.send(JSON.stringify({ type: "git-create-branch", branch: name }));
  }

  const filtered = branches.filter((b) =>
    b.toLowerCase().includes(search.toLowerCase())
  );
  const exactMatch = branches.some((b) => b === search.trim());

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        onClick={openDropdown}
        className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-500/15 border border-amber-500/25 hover:bg-amber-500/25 transition cursor-pointer"
      >
        <svg className="w-3.5 h-3.5 text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 3v12M18 9a3 3 0 100-6 3 3 0 000 6zM6 21a3 3 0 100-6 3 3 0 000 6zM18 9a9 9 0 01-9 9" />
        </svg>
        <span className="text-xs font-mono text-amber-300">{branch || "..."}</span>
        <svg className="w-3 h-3 text-amber-400/60" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {open && (
        <div className="absolute top-full right-0 mt-1 w-72 rounded-lg bg-gray-900 border border-white/15 shadow-2xl z-50 overflow-hidden">
          <div className="p-2 border-b border-white/10">
            <input
              ref={inputRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  if (filtered.length === 1) switchTo(filtered[0]);
                  else if (!exactMatch && search.trim()) createBranch();
                }
                if (e.key === "Escape") setOpen(false);
              }}
              placeholder="Search or create branch..."
              className="w-full px-2.5 py-1.5 rounded-md bg-white/5 border border-white/10 text-sm text-white placeholder:text-white/25 focus:outline-none focus:border-white/25"
            />
          </div>

          <div className="max-h-64 overflow-y-auto">
            {loading && branches.length === 0 ? (
              <div className="px-3 py-4 text-xs text-white/30 text-center">Loading branches...</div>
            ) : (
              <>
                {filtered.map((b) => (
                  <button
                    key={b}
                    onClick={() => switchTo(b)}
                    disabled={loading}
                    className={`w-full text-left px-3 py-2 text-sm flex items-center gap-2 hover:bg-white/5 transition disabled:opacity-50 ${
                      b === branch ? "text-amber-300" : "text-white/70"
                    }`}
                  >
                    {b === branch && (
                      <svg className="w-3 h-3 text-amber-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                    )}
                    <span className={`font-mono text-xs truncate ${b === branch ? "" : "ml-5"}`}>{b}</span>
                  </button>
                ))}
                {filtered.length === 0 && !search.trim() && (
                  <div className="px-3 py-4 text-xs text-white/30 text-center">No branches found</div>
                )}
                {search.trim() && !exactMatch && (
                  <button
                    onClick={createBranch}
                    disabled={loading}
                    className="w-full text-left px-3 py-2 text-sm flex items-center gap-2 hover:bg-white/5 transition border-t border-white/10 disabled:opacity-50"
                  >
                    <svg className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                    </svg>
                    <span className="text-xs text-emerald-300">
                      Create <span className="font-mono">{search.trim()}</span>
                    </span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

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
  variantKey,
  isSelected,
  onClick,
  refreshKey,
  device,
  frameScale,
  hasPrompts,
  lastStatus,
  metric,
  medianDropOff,
}: {
  step: StepMeta;
  index: number;
  variantKey: string;
  isSelected: boolean;
  onClick: () => void;
  refreshKey: number;
  device: DevicePreset;
  frameScale: number;
  hasPrompts: boolean;
  lastStatus?: string;
  metric: StepMetric | null;
  medianDropOff: number;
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
              src={`${QUIZ_ORIGIN}/quiz?preview=true&variant=${variantKey}&step=${index}&_r=${refreshKey}`}
              style={{
                width: device.w,
                height: device.h,
                transform: `scale(${frameScale})`,
                transformOrigin: "top left",
                border: "none",
              }}
              onLoad={() => setLoaded(true)}
              title={`${variantKey} step ${index}: ${step.id}`}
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
        {metric && (() => {
          const isRed = metric.dropOffPct > 5;
          return (
            <div className={`flex items-center gap-2 mt-2 px-2.5 py-1.5 rounded-lg ${
              isRed
                ? "bg-red-500/10 border border-red-500/30"
                : "bg-white/[0.04] border border-white/[0.06]"
            }`}>
              <span className="text-xs font-mono text-white/40">
                {metric.count.toLocaleString()}
              </span>
              <span className={`text-xs font-mono font-medium ${
                isRed ? "text-red-300" : "text-white/70"
              }`}>
                {metric.survivalPct.toFixed(1)}%
              </span>
              {metric.dropOffPct > 0 && (
                <span className={`text-xs font-mono ${
                  isRed ? "text-red-400" : "text-white/30"
                }`}>
                  {"\u2193"}{metric.dropOffPct.toFixed(1)}%
                </span>
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
}
