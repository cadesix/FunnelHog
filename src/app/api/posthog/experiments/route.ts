import { NextResponse } from "next/server";

// --- Types ---

type FlagVariant = {
  key: string;
  rollout_percentage: number | null;
  name?: string;
};

type PostHogFlag = {
  id: number;
  key: string;
  name?: string;
  active: boolean;
  rollout_percentage?: number | null;
  filters?: {
    multivariate?: {
      variants?: FlagVariant[];
    };
    groups?: Array<{ rollout_percentage?: number | null }>;
  };
};

type PostHogExperiment = {
  id: number;
  name: string;
  feature_flag_key: string;
  description?: string;
  start_date?: string | null;
  end_date?: string | null;
  // PostHog returns archived/completed via different fields by version.
  // We surface what we have rather than normalizing here.
  archived?: boolean;
  parameters?: {
    feature_flag_variants?: FlagVariant[];
  };
};

type ExperimentsResponse = {
  flags: Array<{
    key: string;
    name: string;
    active: boolean;
    variants: FlagVariant[];
  }>;
  experiments: Array<{
    id: number;
    name: string;
    feature_flag_key: string;
    description: string | null;
    start_date: string | null;
    end_date: string | null;
    archived: boolean;
    variants: FlagVariant[];
  }>;
  cached: boolean;
};

// --- Cache ---

let cached: { data: ExperimentsResponse; expires: number } | null = null;
const CACHE_TTL_MS = 5 * 60 * 1000;

// GET /api/posthog/experiments
// Returns metadata about feature flags + experiments. No funnel data — that
// comes from N parallel calls to /api/posthog/funnel keyed by variantKey.
export async function GET() {
  const apiKey = process.env.POSTHOG_API_KEY;
  const projectId = process.env.POSTHOG_PROJECT_ID;
  const host = process.env.POSTHOG_HOST || "https://us.posthog.com";

  if (!apiKey || !projectId) {
    return NextResponse.json(
      { error: "POSTHOG_API_KEY and POSTHOG_PROJECT_ID must be set" },
      { status: 503 },
    );
  }

  if (cached && Date.now() < cached.expires) {
    return NextResponse.json({ ...cached.data, cached: true });
  }

  try {
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };

    const [flagsRes, experimentsRes] = await Promise.all([
      fetch(`${host}/api/projects/${projectId}/feature_flags/?limit=200`, { headers }),
      fetch(`${host}/api/projects/${projectId}/experiments/?limit=100`, { headers }),
    ]);

    if (!flagsRes.ok) {
      const text = await flagsRes.text().catch(() => "unknown");
      return NextResponse.json(
        { error: `PostHog flags query failed (${flagsRes.status}): ${text.slice(0, 200)}` },
        { status: 502 },
      );
    }
    if (!experimentsRes.ok) {
      const text = await experimentsRes.text().catch(() => "unknown");
      return NextResponse.json(
        { error: `PostHog experiments query failed (${experimentsRes.status}): ${text.slice(0, 200)}` },
        { status: 502 },
      );
    }

    const flagsJson = await flagsRes.json();
    const experimentsJson = await experimentsRes.json();

    const flagsRaw: PostHogFlag[] = flagsJson.results ?? flagsJson ?? [];
    const experimentsRaw: PostHogExperiment[] = experimentsJson.results ?? experimentsJson ?? [];

    const flags = flagsRaw.map((f) => ({
      key: f.key,
      name: f.name ?? f.key,
      active: !!f.active,
      variants: f.filters?.multivariate?.variants ?? [],
    }));

    const experiments = experimentsRaw.map((e) => ({
      id: e.id,
      name: e.name,
      feature_flag_key: e.feature_flag_key,
      description: e.description ?? null,
      start_date: e.start_date ?? null,
      end_date: e.end_date ?? null,
      archived: !!e.archived,
      variants: e.parameters?.feature_flag_variants ?? [],
    }));

    const data: ExperimentsResponse = { flags, experiments, cached: false };
    cached = { data, expires: Date.now() + CACHE_TTL_MS };

    return NextResponse.json(data);
  } catch (err) {
    return NextResponse.json(
      { error: `PostHog request failed: ${err instanceof Error ? err.message : "unknown"}` },
      { status: 502 },
    );
  }
}
