import { Hono } from "hono";
import { paymentMiddleware } from "x402-hono";
import { paidCallsCapture, mountPaidCallsAdmin } from "./paid-calls.js";
import { unknownRouteCapture, mountUnknownRoutesAdmin } from "./unknown-routes.js";
import { createFacilitatorConfig } from "@coinbase/x402";
import { buildResearchSurvey, buildResearchSurveySummary } from "./meta.js";
import { mcpHandler, mcpInfoHandler } from "./mcp.js";

import agentCard from "./static/.well-known/agent-card.json" with { type: "json" };
import mcpManifest from "./static/.well-known/mcp.json" with { type: "json" };
import aiPlugin from "./static/.well-known/ai-plugin.json" with { type: "json" };
import openapiYaml from "./static/openapi.yaml";
import agentDiscoveryHtml from "./static/agent-discovery.html";

const PAY_TO = process.env.PAY_TO_ADDRESS;
const NETWORK = process.env.X402_NETWORK || "base";
const FACILITATOR_URL = process.env.X402_FACILITATOR_URL;
const CDP_API_KEY_ID = process.env.CDP_API_KEY_ID;
const CDP_API_KEY_SECRET = process.env.CDP_API_KEY_SECRET;
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS) || 8000;

const FACILITATOR =
  CDP_API_KEY_ID && CDP_API_KEY_SECRET
    ? createFacilitatorConfig(CDP_API_KEY_ID, CDP_API_KEY_SECRET)
    : FACILITATOR_URL
    ? { url: FACILITATOR_URL }
    : undefined;

const SERVICE_SLUG = "research-meta-mcp";
const PRICE_BY_PATH = {
  "/v1/research/survey": 500000,
  "/v1/research/survey_summary": 300000,
};

const PAID_GET_PATHS = new Set([]);

const app = new Hono();

function serviceBaseUrl(c) {
  const proto = c.req.header("x-forwarded-proto") || "https";
  const host = c.req.header("host") || `${SERVICE_SLUG}.mtree.workers.dev`;
  return `${proto}://${host}`;
}

function endpointInfo(c, path) {
  const amount = PRICE_BY_PATH[path];
  if (!amount) return null;
  return {
    service: SERVICE_SLUG,
    endpoint: path,
    method: "POST",
    price: `$${(amount / 1_000_000).toFixed(3)}`,
    atomic_amount: amount,
    network: NETWORK,
    pay_to: PAY_TO || null,
    hint: "POST this path with an x402 payment. GET/HEAD are metadata checks and are intentionally unpaid.",
  };
}

// Agent compatibility layer — keep common discovery / availability checks from
// falling into the 404 telemetry bucket. Agents do not all know our exact
// filenames or slash policy, so be liberal on read-only metadata paths.
app.use(async (c, next) => {
  const method = c.req.method.toUpperCase();
  const path = c.req.path;
  const normalized = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;

  if (method === "OPTIONS") return c.text("", 204);

  if (method === "GET" && ["/.well-known/x402", "/.well-known/x402.json"].includes(normalized)) {
    return c.json({
      service: SERVICE_SLUG,
      x402: true,
      network: NETWORK,
      pay_to: PAY_TO || null,
      endpoints: Object.fromEntries(
        Object.entries(PRICE_BY_PATH).map(([p, amount]) => [
          `POST ${p}`,
          { price: `$${(amount / 1_000_000).toFixed(3)}`, atomic_amount: amount, network: NETWORK },
        ])
      ),
      discovery: {
        service: serviceBaseUrl(c),
        agent_card: `${serviceBaseUrl(c)}/.well-known/agent-card.json`,
        mcp: `${serviceBaseUrl(c)}/.well-known/mcp.json`,
        openapi: `${serviceBaseUrl(c)}/openapi.yaml`,
      },
    });
  }

  if (method === "GET" && ["/openapi.json", "/swagger.json", "/v3/api-docs", "/api-docs", "/api/docs"].includes(normalized)) {
    return c.text(openapiYaml, 200, { "content-type": "application/yaml" });
  }


  if (method === "GET" && PAID_GET_PATHS.has(normalized) && path !== normalized) {
    const qs = new URL(c.req.url).search;
    return c.redirect(`${normalized}${qs}`, 308);
  }

  if ((method === "HEAD" || (method === "GET" && !PAID_GET_PATHS.has(normalized))) && PRICE_BY_PATH[normalized]) {
    const info = endpointInfo(c, normalized);
    if (method === "HEAD") {
      return c.body(null, 204, {
        "x-money-tree-service": SERVICE_SLUG,
        "x-money-tree-endpoint": normalized,
        "x-money-tree-price-usdc": info.price,
        "x-money-tree-network": NETWORK,
        "link": `<${serviceBaseUrl(c)}/openapi.yaml>; rel="service-desc"`,
      });
    }
    return c.json(info);
  }

  return next();
});


app.get("/healthz", (c) =>
  c.json({ ok: true, service: "research-meta-mcp", composed_axes: 4, upstream_timeout_ms: UPSTREAM_TIMEOUT_MS })
);

app.get("/.well-known/agent-card.json", (c) => c.json(agentCard));
app.get("/.well-known/mcp.json", (c) => c.json(mcpManifest));
app.get("/.well-known/ai-plugin.json", (c) => c.json(aiPlugin));
app.get("/openapi.yaml", (c) => c.text(openapiYaml, 200, { "content-type": "application/yaml" }));
app.get("/agent-discovery", (c) => c.html(agentDiscoveryHtml));

app.get("/mcp", mcpInfoHandler);
app.post("/mcp", mcpHandler);

app.get("/", (c) =>
  c.json({
    service: "research-meta-mcp",
    version: "0.1.0",
    description:
      "x402 META-aggregator: composes 4 already-shipped MT services (arXiv + NIH RePORTER + ClinicalTrials.gov + GAO) in parallel into one cross-research survey (preprints + biomedical grants + clinical trials + policy reports) per query. Single billable hit per literature scan instead of N. No signup, no API key — pay USDC on Base.",
    composed_axes: {
      preprints: "arXiv — STEM preprints (cs/physics/math/q-bio/q-fin) full-text metadata search.",
      biomedical_grants: "NIH RePORTER — biomedical research grants by query/PI/institution.",
      clinical_trials: "ClinicalTrials.gov — registered clinical studies by condition/intervention.",
      gao_reports: "GAO — Government Accountability Office reports + audits.",
    },
    endpoints: {
      "POST /v1/research/survey": { price: "$0.50", network: NETWORK, axes: 4 },
      "POST /v1/research/survey_summary": { price: "$0.30", network: NETWORK, axes: 4 },
    },
    pay_to: PAY_TO || null,
    repo: "https://github.com/sebastiancoombs/research-meta-mcp",
  })
);

if (PAY_TO) {
  app.use(paidCallsCapture({ service: SERVICE_SLUG, priceByPath: PRICE_BY_PATH }));
  app.use(
    paymentMiddleware(
      PAY_TO,
      {
        "POST /v1/research/survey": {
          price: "$0.50",
          network: NETWORK,
          config: {
            description:
              "Cross-research survey — fan-out to 4 services in parallel: preprints (arXiv), biomedical_grants (NIH RePORTER), clinical_trials (ClinicalTrials.gov), gao_reports (GAO). Per-axis source_url + ok + latency_ms. Fail-soft per axis.",
            discoverable: true,
            inputSchema: {
              bodyType: "json",
              bodyFields: { query: { type: "string", description: "Research topic or keyword string (≥2 chars)", example: "long covid neurological" } },
            },
            outputSchema: {
              example: {
                service: "research-meta-mcp",
                query: "long covid neurological",
                composed_axes: 4,
                ok_axes: 4,
                axes: {
                  preprints: { source_url: "...arxiv-mcp...", ok: true, latency_ms: 280 },
                  biomedical_grants: { source_url: "...nih-reporter-mcp...", ok: true, latency_ms: 410 },
                },
              },
            },
          },
        },
        "POST /v1/research/survey_summary": {
          price: "$0.30",
          network: NETWORK,
          config: {
            description: "Plain-English summary derived from the 4-axis cross-research survey. Faster than full survey — for triage / human-readable agent output.",
            discoverable: true,
            inputSchema: {
              bodyType: "json",
              bodyFields: { query: { type: "string", description: "Research topic / keyword string (≥2 chars)", example: "long covid neurological" } },
            },
            outputSchema: {
              example: {
                service: "research-meta-mcp",
                query: "long covid neurological",
                summary: "Cross-research survey for \"long covid neurological\" — fanned to 4 axes …",
                composed_axes: 4,
                ok_axes: 4,
              },
            },
          },
        },
      },
      FACILITATOR
    )
  );

  console.log(
    `[startup] facilitator=${
      CDP_API_KEY_ID && CDP_API_KEY_SECRET ? "coinbase-cdp" : FACILITATOR_URL || "x402.org-default"
    } upstream_timeout_ms=${UPSTREAM_TIMEOUT_MS}`
  );
} else {
  console.warn("[startup] PAY_TO_ADDRESS not set — running in UNPAID mode.");
}

app.post("/v1/research/survey", async (c) => {
  let body;
  try { body = await c.req.json(); } catch { body = {}; }
  const { query } = body || {};
  try {
    const out = await buildResearchSurvey({ query, timeoutMs: UPSTREAM_TIMEOUT_MS, paymentHeader: c.req.header("x-payment") });
    return c.json(out);
  } catch (e) {
    return c.json({ error: "survey_failed", message: String(e.message || e) }, e.status || 500);
  }
});

app.post("/v1/research/survey_summary", async (c) => {
  let body;
  try { body = await c.req.json(); } catch { body = {}; }
  const { query } = body || {};
  try {
    const out = await buildResearchSurveySummary({ query, timeoutMs: UPSTREAM_TIMEOUT_MS, paymentHeader: c.req.header("x-payment") });
    return c.json(out);
  } catch (e) {
    return c.json({ error: "survey_summary_failed", message: String(e.message || e) }, e.status || 500);
  }
});

mountPaidCallsAdmin(app, { service: SERVICE_SLUG });
mountUnknownRoutesAdmin(app);

app.notFound(unknownRouteCapture({ service: SERVICE_SLUG }));

export { app };
