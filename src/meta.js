// Cross-research META over MT's 4 already-shipped research/reports services.
// Pattern lifted from wallet-intel-meta-mcp + dex-router-best-quote-mcp.

const AXES = [
  {
    axis: "preprints",
    url: "https://arxiv-mcp.mtree.workers.dev/v1/search",
    body: ({ query }) => ({ q: query, limit: 5 }),
    description: "arXiv — STEM preprint full-text metadata search across cs/physics/math/q-bio/q-fin etc.",
    domain: "stem",
  },
  {
    axis: "biomedical_grants",
    url: "https://nih-reporter-mcp.mtree.workers.dev/v1/projects/search",
    body: ({ query }) => ({ q: query, limit: 5 }),
    description: "NIH RePORTER — biomedical research grants by query/PI/institution.",
    domain: "biomedical",
  },
  {
    axis: "clinical_trials",
    url: "https://clinicaltrials-mcp.mtree.workers.dev/v1/studies/search",
    body: ({ query }) => ({ q: query, limit: 5 }),
    description: "ClinicalTrials.gov — registered clinical studies by condition/intervention.",
    domain: "clinical",
  },
  {
    axis: "gao_reports",
    url: "https://gao-reports-mcp.mtree.workers.dev/v1/reports/search",
    body: ({ query }) => ({ q: query, limit: 5 }),
    description: "GAO — Government Accountability Office reports + audits.",
    domain: "policy",
  },
];

function isQuery(s) {
  return typeof s === "string" && s.trim().length >= 2 && s.length < 200;
}

async function fetchAxis(axis, payload, timeoutMs, paymentHeader) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let body, status, ok, errMsg;
  try {
    const r = await fetch(axis.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(paymentHeader ? { "x-payment": paymentHeader } : {}), "user-agent": "research-meta-mcp/0.1.0" },
      body: JSON.stringify(axis.body(payload)),
      signal: controller.signal,
    });
    status = r.status;
    const txt = await r.text();
    try { body = JSON.parse(txt); } catch { body = { raw: txt.slice(0, 4000) }; }
    ok = r.status >= 200 && r.status < 300;
  } catch (e) {
    status = 0;
    ok = false;
    errMsg = e?.name === "AbortError" ? `timeout_after_${timeoutMs}ms` : String(e?.message || e);
    body = { error: errMsg };
  } finally {
    clearTimeout(timer);
  }
  return {
    axis: axis.axis,
    domain: axis.domain,
    source_url: axis.url,
    description: axis.description,
    status_code: status,
    ok,
    latency_ms: Date.now() - start,
    error: errMsg || null,
    data: body,
  };
}

export async function buildResearchSurvey({ query, timeoutMs, paymentHeader }) {
  if (!isQuery(query)) {
    const e = new Error("`query` is required (research topic / keyword string, ≥2 chars)");
    e.status = 400;
    throw e;
  }
  const t = Number(timeoutMs) || 8000;
  const payload = { query };
  const t0 = Date.now();
  const settled = await Promise.allSettled(AXES.map((a) => fetchAxis(a, payload, t, paymentHeader)));
  const axes = {};
  let okCount = 0;
  for (const r of settled) {
    if (r.status === "fulfilled") {
      const a = r.value;
      axes[a.axis] = a;
      if (a.ok) okCount += 1;
    } else {
      axes[`__rejected_${Math.random().toString(36).slice(2, 6)}`] = {
        ok: false,
        error: String(r.reason?.message || r.reason),
      };
    }
  }
  return {
    service: "research-meta-mcp",
    version: "0.1.0",
    query,
    composed_axes: AXES.length,
    ok_axes: okCount,
    failed_axes: AXES.length - okCount,
    total_latency_ms: Date.now() - t0,
    timeout_ms_per_axis: t,
    axes,
    note:
      "v0.1 fan-out captures upstream 402 envelopes (per-axis source_url + ok=false). Settle X-PAYMENT against each source_url for live data; v0.2 forwards caller X-PAYMENT to upstream MT services when present.",
  };
}

function pickSummary(axes, query) {
  const lines = [];
  lines.push(`Cross-research survey for "${query}" — fanned to 4 axes (arXiv preprints, NIH grants, ClinicalTrials.gov, GAO reports).`);
  const ok = Object.values(axes).filter((a) => a?.ok);
  if (ok.length === 0) {
    lines.push("No deterministic signal yet — most upstream axes returned 402 (payment required). v0.1 returns axis envelopes only; settle each axis's X-PAYMENT or wait for v0.2 meta-payment-passthrough.");
  } else {
    for (const a of ok) {
      const inner = a?.data?.data ?? a?.data ?? {};
      const count = Array.isArray(inner.results) ? inner.results.length : (typeof inner.count === "number" ? inner.count : null);
      if (count !== null) {
        lines.push(`${a.axis} (${a.domain}): ${count} hits via ${a.source_url}.`);
      } else {
        lines.push(`${a.axis} (${a.domain}): data returned via ${a.source_url}.`);
      }
    }
  }
  const half = Math.ceil(lines.length / 2);
  return [lines.slice(0, half).join(" "), lines.slice(half).join(" ")].filter(Boolean).join("\n\n");
}

export async function buildResearchSurveySummary(opts) {
  const data = await buildResearchSurvey(opts);
  return {
    service: "research-meta-mcp",
    version: "0.1.0",
    query: data.query,
    summary: pickSummary(data.axes, data.query),
    composed_axes: data.composed_axes,
    ok_axes: data.ok_axes,
    failed_axes: data.failed_axes,
    total_latency_ms: data.total_latency_ms,
    axes_used: Object.keys(data.axes),
  };
}
