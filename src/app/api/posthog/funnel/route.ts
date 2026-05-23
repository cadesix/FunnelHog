import { NextResponse } from "next/server";

// --- Types ---

type HogQLResult = {
  results: [string, number | null, number][]; // [event_type, step_index, unique_users]
};

type FunnelResponse = {
  quizStarted: number;
  steps: Record<number, number>; // step_index → unique users
  days: number;
  variantKey: string | null;
  cached: boolean;
};

// --- Cache ---

const cache = new Map<string, { data: FunnelResponse; expires: number }>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function cacheKey(params: {
  days: number;
  variantKey: string | null;
  paywallStepIndex: number;
  checkoutStepIndex: number;
}): string {
  return `${params.days}|${params.variantKey ?? "_default"}|${params.paywallStepIndex}|${params.checkoutStepIndex}`;
}

// --- Query builder ---

function variantFilter(variantKey: string | null): string {
  // When a specific variant is requested, scope to its tagged events.
  if (variantKey) {
    return `AND properties.variant = '${variantKey.replace(/'/g, "''")}'`;
  }
  // Default view: include the control variant AND pre-experiment historical
  // traffic (events emitted before the variant property existed). HogQL's
  // JSON access returns either NULL or '' for missing keys depending on
  // PostHog version, so we cover both. Phase 0 audit recommends probing
  // your instance to confirm which predicate matches.
  return `AND (properties.variant = 'control' OR properties.variant = '' OR properties.variant IS NULL)`;
}

function buildQuery(
  days: number,
  variantKey: string | null,
  paywallStepIndex: number,
  checkoutStepIndex: number,
): string {
  const vf = variantFilter(variantKey);
  return `
SELECT
  'started' AS event_type,
  -1 AS step_index,
  COUNT(DISTINCT person_id) AS unique_users
FROM events
WHERE event = 'quiz_started'
  AND timestamp >= now() - INTERVAL ${days} DAY
  ${vf}

UNION ALL

SELECT
  'step_completed' AS event_type,
  toInt(properties.step_index) AS step_index,
  COUNT(DISTINCT person_id) AS unique_users
FROM events
WHERE event = 'quiz_step_completed'
  AND timestamp >= now() - INTERVAL ${days} DAY
  ${vf}
GROUP BY step_index

UNION ALL

SELECT
  'paywall_selected' AS event_type,
  ${paywallStepIndex} AS step_index,
  COUNT(DISTINCT person_id) AS unique_users
FROM events
WHERE event = 'paywall_plan_selected'
  AND timestamp >= now() - INTERVAL ${days} DAY
  ${vf}

UNION ALL

SELECT
  'paywall_completed' AS event_type,
  ${checkoutStepIndex} AS step_index,
  COUNT(DISTINCT person_id) AS unique_users
FROM events
WHERE event = 'paywall_payment_completed'
  AND timestamp >= now() - INTERVAL ${days} DAY
  ${vf}
`.trim();
}

// GET /api/posthog/funnel?days=30&variantKey=v2&paywallStepIndex=38&checkoutStepIndex=39
export async function GET(req: Request) {
  const apiKey = process.env.POSTHOG_API_KEY;
  const projectId = process.env.POSTHOG_PROJECT_ID;
  const host = process.env.POSTHOG_HOST || "https://us.posthog.com";

  if (!apiKey || !projectId) {
    return NextResponse.json(
      { error: "POSTHOG_API_KEY and POSTHOG_PROJECT_ID must be set" },
      { status: 503 },
    );
  }

  const url = new URL(req.url);
  const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "30", 10) || 30, 1), 365);

  const rawVariantKey = url.searchParams.get("variantKey");
  // Validate variant key shape — same regex used by the bridge. Reject anything
  // weird before it reaches HogQL, even though variantFilter also escapes.
  const variantKey = rawVariantKey && /^[a-z][a-zA-Z0-9_]*$/.test(rawVariantKey) ? rawVariantKey : null;

  const paywallStepIndex = parseInt(url.searchParams.get("paywallStepIndex") || "38", 10) || 38;
  const checkoutStepIndex = parseInt(url.searchParams.get("checkoutStepIndex") || "39", 10) || 39;

  const key = cacheKey({ days, variantKey, paywallStepIndex, checkoutStepIndex });
  const cached = cache.get(key);
  if (cached && Date.now() < cached.expires) {
    return NextResponse.json({ ...cached.data, cached: true });
  }

  try {
    const res = await fetch(`${host}/api/projects/${projectId}/query/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: {
          kind: "HogQLQuery",
          query: buildQuery(days, variantKey, paywallStepIndex, checkoutStepIndex),
        },
      }),
    });

    if (res.status === 429) {
      return NextResponse.json(
        { error: "PostHog rate limit exceeded, try again later" },
        { status: 502 },
      );
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "unknown error");
      return NextResponse.json(
        { error: `PostHog query failed (${res.status}): ${text.slice(0, 200)}` },
        { status: 502 },
      );
    }

    const json = (await res.json()) as HogQLResult;

    let quizStarted = 0;
    const steps: Record<number, number> = {};

    for (const row of json.results) {
      const [eventType, stepIndex, uniqueUsers] = row;
      if (eventType === "started") {
        quizStarted = uniqueUsers;
      } else if (stepIndex != null) {
        steps[stepIndex] = uniqueUsers;
      }
    }

    const data: FunnelResponse = { quizStarted, steps, days, variantKey, cached: false };

    cache.set(key, { data, expires: Date.now() + CACHE_TTL_MS });

    return NextResponse.json(data);
  } catch (err) {
    return NextResponse.json(
      { error: `PostHog request failed: ${err instanceof Error ? err.message : "unknown"}` },
      { status: 502 },
    );
  }
}
