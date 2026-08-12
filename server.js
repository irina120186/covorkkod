import http from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";

// Load `.env` for local runs. On the deployed server there is no `.env`
// (excluded from the deploy archive) — the managed variables arrive via the
// process environment, so this block is a no-op there. Existing process.env
// values always win over `.env`.
try {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile();
  } else {
    const text = readFileSync(path.join(process.cwd(), ".env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
    }
  }
} catch {
  // No `.env` on disk — variables already in process.env.
}

const PORT = process.env.PORT || 3000;
const BASE = (process.env.BITRIX_API_BASE_URL || "").replace(/\/+$/, "");
const KEY = process.env.BITRIX_API_KEY || "";
const DOMAIN = process.env.BITRIX_PORTAL_DOMAIN || "";
const PUBLIC_DIR = path.join(process.cwd(), "public");

// ---------------------------------------------------------------------------
// Portal proxy (server-side only — the key never leaves the server)
// ---------------------------------------------------------------------------
async function portal(pathname, { method = "GET", body, params } = {}) {
  if (!KEY || !BASE) {
    const err = new Error("portal_not_connected");
    err.status = 503;
    throw err;
  }
  let url = `${BASE}${pathname}`;
  if (params) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, v);
    }
    const s = qs.toString();
    if (s) url += `?${s}`;
  }
  const res = await fetch(url, {
    method,
    headers: {
      "X-Api-Key": KEY,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `portal_error_${res.status}`);
    err.status = res.status;
    err.code = data?.error?.code;
    throw err;
  }
  return data?.data ?? data;
}

// ---------------------------------------------------------------------------
// Small TTL cache: a single portal key is shared with the user's workspace,
// so fanning out several calls per render trips the rate limit fast.
// ---------------------------------------------------------------------------
const cache = new Map();
async function cached(key, ttlMs, produce) {
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < ttlMs) return hit.value;
  const value = await produce();
  cache.set(key, { at: now, value });
  return value;
}

// ---------------------------------------------------------------------------
// Deal metadata: authoritative field names (esp. the created-date filter field)
// ---------------------------------------------------------------------------
async function dealFields() {
  return cached("deal_fields", 10 * 60_000, async () => {
    const raw = await portal("/deals/fields", { params: { limit: 200 } });
    // Normalise to a plain map: key -> info
    const map = {};
    const list = Array.isArray(raw)
      ? raw
      : raw?.items ?? raw?.fields ?? Object.values(raw ?? {});
    for (const f of Array.isArray(list) ? list : []) {
      if (f && f.name) map[f.name] = f;
    }
    // Some proxies return a keyed object: { NAME: {...}, ... }
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const k of Object.keys(raw)) {
        const f = raw[k];
        if (f && typeof f === "object" && (f.name || f.title)) {
          map[f.name || k] = f;
        } else if (typeof f === "string") {
          map[k] = { name: k, title: f };
        }
      }
    }
    return map;
  });
}

// Find the deal "created at" date field. The proxy's canonical input is
// `createdAt` (alias `createdTime`); fall back to whatever /fields calls it.
async function dealCreatedField() {
  const fields = await dealFields();
  const candidates = ["createdAt", "createdTime", "dateCreate"];
  for (const c of candidates) if (fields[c]) return c;
  return "createdAt";
}

// ---------------------------------------------------------------------------
// Stage catalogue: human labels for every deal stage across all pipelines
// ---------------------------------------------------------------------------
async function stageCatalog() {
  return cached("stage_catalog", 15 * 60_000, async () => {
    const out = new Map(); // statusId -> { name, semantics, color? }
    const categoryCodes = ["DEAL_STAGE"];
    // Probe additional funnels
    try {
      const cats = await portal("/deal-categories", { params: { limit: 50 } });
      const items = Array.isArray(cats) ? cats : cats?.items ?? [];
      for (const c of items) {
        if (c && c.id != null) categoryCodes.push(`DEAL_STAGE_${c.id}`);
      }
    } catch {
      /* categories unavailable — default funnel only */
    }
    for (const entityId of categoryCodes) {
      try {
        const list = await portal("/statuses/search", {
          method: "POST",
          body: { filter: { entityId }, limit: 200 },
        });
        const items = Array.isArray(list) ? list : list?.items ?? [];
        for (const s of items) {
          if (s && s.statusId) {
            out.set(s.statusId, {
              name: s.name || s.statusId,
              semantics: s.semantics || s.semanticId || "",
              sort: s.sort != null ? Number(s.sort) : 0,
              color: s.color || "",
            });
          }
        }
      } catch {
        /* skip an unavailable funnel */
      }
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// With a raw stageId code like "C7:NEW", strip the pipeline prefix so we can
// join against the catalogue; keep the code itself to look up exact entries.
// ---------------------------------------------------------------------------
function stageInfo(code, catalog) {
  const exact = catalog.get(code);
  if (exact) return { ...exact, code };
  // Custom pipeline code "C<n>:NAME" — try to match by suffix against the map.
  if (typeof code === "string" && code.includes(":")) {
    const suffix = code.slice(code.indexOf(":") + 1);
    for (const [k, v] of catalog) {
      if (k.includes(":") && k.endsWith(`:${suffix}`)) {
        return { ...v, code, suffix };
      }
    }
  }
  return { name: code || "Без стадии", semantics: "", code, fallback: true };
}

// ---------------------------------------------------------------------------
// Period helpers
// ---------------------------------------------------------------------------
function toISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
// ---------------------------------------------------------------------------
// Aggregate that is honest about truncation.
// Live response shape (measured):
//   {
//     count: 578,
//     aggregates: { amount: { sum: 6581749, avg: … } },
//     groups: [ { stageId: "C58:NEW", count: 12, aggregates: { amount: { sum: 0 } } }, … ],
//     meta: { totalRecords, recordsProcessed, truncated, groupTotal, groupsTruncated }
//   }
// One call may carry several aggregate functions; they come back nested under
// `aggregates.<field>.<function>` at both the top level and per group.
// ---------------------------------------------------------------------------
function groupSum(g) {
  return Number(g?.aggregates?.amount?.sum ?? 0);
}
function groupCount(g) {
  return Number(g?.count ?? 0);
}

async function dealsAggregate({ aggregate = [], groupBy, filter = {}, ttl = 60000, keyName }) {
  const result = await cached(
    `agg_${keyName}`,
    ttl,
    () =>
      portal("/deals/aggregate", {
        method: "POST",
        body: { aggregate, groupBy, filter },
      }),
  );
  const groups = Array.isArray(result)
    ? result
    : result?.groups ?? result?.items ?? [];
  const meta = result?.meta || {};
  const totalRecords = Number(meta.totalRecords ?? result?.count ?? 0);
  const processed = Number(meta.recordsProcessed ?? totalRecords);
  const truncated =
    Boolean(meta.truncated) ||
    Boolean(meta.groupsTruncated) ||
    (processed < totalRecords && totalRecords > 0);
  return {
    count: Number(result?.count ?? totalRecords),
    totalSum: Number(result?.aggregates?.amount?.sum ?? 0),
    groups,
    truncated,
    recordsProcessed: processed,
  };
}

// ---------------------------------------------------------------------------
// The dashboard payload
// ---------------------------------------------------------------------------
async function loadDashboard({ from, to }) {
  const createdField = await dealCreatedField();
  const fromIso = `${from}T00:00:00.000Z`;
  const toIso = `${to}T23:59:59.999Z`;
  const periodFilter = { [createdField]: { $gte: fromIso, $lte: toIso } };
  const key = `${from}|${to}`;

  const catalog = await stageCatalog();

  // Funnel: group the whole period by stage, summing amount + counting.
  const funnelAgg = await dealsAggregate({
    aggregate: [
      { field: "amount", function: "sum" },
      { field: "*", function: "count" },
    ],
    groupBy: "stageId",
    filter: periodFilter,
    keyName: `funnel_${key}`,
  });

  // Open deals (in-progress) in the period: sum + count.
  const openAgg = await dealsAggregate({
    aggregate: [
      { field: "amount", function: "sum" },
      { field: "*", function: "count" },
    ],
    groupBy: "stageId",
    filter: { ...periodFilter, stageSemanticId: "P" },
    keyName: `open_${key}`,
  });

  // Won deals in the period: count.
  const wonAgg = await dealsAggregate({
    aggregate: [{ field: "*", function: "count" }],
    groupBy: "stageId",
    filter: { ...periodFilter, stageSemanticId: "S" },
    keyName: `won_${key}`,
  });

  const funnel = funnelAgg.groups
    .map((g) => {
      const info = stageInfo(g.stageId, catalog);
      return {
        stageId: g.stageId,
        name: info.name,
        semantics: info.semantics,
        color: info.color || "",
        count: groupCount(g),
        sum: groupSum(g),
      };
    })
    .sort((a, b) => b.count - a.count);

  const totalDeals = funnel.reduce((acc, s) => acc + s.count, 0);
  const openDealsSum = openAgg.totalSum;
  const openDealsCount = openAgg.count;
  const wonDealsCount = wonAgg.count;
  // Average: sum of per-stage avgs is not a true overall avg; recompute overall
  // from the funnel sums/counts which we already have for the whole period.
  const avg = totalDeals ? funnelAgg.totalSum / totalDeals : 0;

  // Recent deals (created newest-first within the period).
  const recentRaw = await cached(
    `recent_${key}`,
    60_000,
    () =>
      portal("/deals/search", {
        method: "POST",
        body: {
          filter: periodFilter,
          sort: { [createdField]: "desc" },
          select: ["id", "title", "amount", "currency", "stageId", "assignedById", createdField],
          limit: 20,
        },
      }),
  );
  const recentItems = Array.isArray(recentRaw) ? recentRaw : recentRaw?.items ?? [];
  const recentTotal = recentRaw?.total ?? recentItems.length;

  // Resolve responsible names for the recent list (batch up to 50 ids).
  const responsibleIds = [...new Set(recentItems.map((d) => Number(d.assignedById)).filter(Boolean))];
  const userNames = new Map();
  if (responsibleIds.length) {
    let usersPayload = [];
    try {
      usersPayload = await portal("/users/search", {
        method: "POST",
        body: { filter: { id: { $in: responsibleIds } }, limit: 50 },
      });
    } catch {
      usersPayload = [];
    }
    const userList = Array.isArray(usersPayload) ? usersPayload : usersPayload?.items ?? [];
    for (const u of userList) {
      if (u && u.id != null) {
        userNames.set(Number(u.id), `${u.name || ""} ${u.lastName || ""}`.trim() || String(u.id));
      }
    }
  }

  const recent = recentItems.map((d) => ({
    id: d.id,
    title: d.title || "Без названия",
    amount: Number(d.amount) || 0,
    currency: d.currency || "RUB",
    stageId: d.stageId,
    stageName: stageInfo(d.stageId, catalog).name,
    stageSemantics: stageInfo(d.stageId, catalog).semantics,
    responsibleId: d.assignedById,
    responsible: userNames.get(Number(d.assignedById)) || "",
    createdAt: d[createdField] || "",
  }));

  return {
    period: { from, to, createdField },
    meta: {
      truncated:
        funnelAgg.truncated ||
        openAgg.truncated ||
        wonAgg.truncated,
      stageCount: funnel.length,
    },
    kpi: {
      openSum: openDealsSum,
      openCount: openDealsCount,
      wonCount: wonDealsCount,
      avgCheck: avg,
      totalDeals,
    },
    funnel,
    recentTotal,
    recent,
    domain: DOMAIN,
  };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
function json(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

// Map structured Vibe API errors to a safe, human message. Sensitive details
// (raw codes, stack) never reach the client or the logs.
function friendlyError(err) {
  const code = err?.code;
  const status = err?.status || 500;
  if (status === 503 || err?.message === "portal_not_connected") {
    return { status: 503, code: "PORTAL_NOT_CONNECTED", error: "Портал не подключён" };
  }
  switch (code) {
    case "RATE_LIMITED":
      return { status: 429, code, error: "Превышен лимит запросов к порталу. Попробуйте чуть позже." };
    case "ACCESS_DENIED":
      return { status: 403, code, error: "Недостаточно прав для доступа к этим данным. Обратитесь к администратору." };
    case "KEY_EXPIRED":
      return { status: 401, code, error: "Срок действия ключа доступа истёк. Обновите ключ портала." };
    case "BITRIX_UNAVAILABLE":
    case "BITRIX_ACCESS_DENIED":
      return { status, code, error: "Портал временно недоступен. Попробуйте позже." };
    default:
      return { status, code: code || "ERROR", error: "Не удалось загрузить данные. Попробуйте сменить период или обновить страницу." };
  }
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    res.writeHead(400).end("Bad request");
    return;
  }

  // ---- API -------------------------------------------------------------
  if (url.pathname === "/api/health") {
    return json(res, 200, { ok: true, connected: Boolean(KEY && BASE) });
  }

  if (url.pathname === "/api/me") {
    try {
      // Gateway identity headers take priority (deployed behind the gate).
      const gwId = req.headers["x-vibe-user-id"];
      let name = req.headers["x-vibe-user-name-encoded"]
        ? decodeURIComponent(req.headers["x-vibe-user-name-encoded"])
        : "";
      let id = /^\d+$/.test(gwId || "") ? Number(gwId) : null;
      if (!id) {
        const me = await cached("me", 60_000, () => portal("/users/me"));
        id = me?.id ?? null;
        if (!name) name = `${me?.name || ""} ${me?.lastName || ""}`.trim();
      }
      return json(res, 200, { id, name, domain: DOMAIN });
    } catch (err) {
      const e = friendlyError(err);
      return json(res, e.status, { error: e.error, code: e.code });
    }
  }

  if (url.pathname === "/api/dashboard") {
    // Validate the period input strictly (Раздел 5 п.6 — don't trust input).
    const today = new Date();
    const defaultFrom = toISODate(new Date(today.getFullYear(), today.getMonth() - 2, 1));
    const fromStr = url.searchParams.get("from") || "";
    const toStr = url.searchParams.get("to") || "";
    const from = /^\d{4}-\d{2}-\d{2}$/.test(fromStr) ? fromStr : defaultFrom;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(toStr) ? toStr : toISODate(today);
    // Sanity: to must be >= from; clamp to today.
    const toClamped = to < from ? from : to <= toISODate(today) ? to : toISODate(today);
    try {
      const data = await cached(`dash_${from}|${toClamped}`, 45_000, () => loadDashboard({ from, to: toClamped }));
      return json(res, 200, data);
    } catch (err) {
      const e = friendlyError(err);
      return json(res, e.status, { error: e.error, code: e.code });
    }
  }

  // ---- Static: only from public/ ---------------------------------------
  const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const isDotfile = rel.split("/").some((seg) => seg.startsWith("."));
  const filePath = path.resolve(PUBLIC_DIR, rel);
  const insidePublic = filePath === PUBLIC_DIR || filePath.startsWith(PUBLIC_DIR + path.sep);
  if (isDotfile || !insidePublic) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const file = await readFile(filePath);
    const ext = path.extname(filePath);
    const type =
      ext === ".html" ? "text/html; charset=utf-8"
      : ext === ".js" ? "text/javascript; charset=utf-8"
      : ext === ".css" ? "text/css; charset=utf-8"
      : ext === ".svg" ? "image/svg+xml"
      : ext === ".png" ? "image/png"
      : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
      : ext === ".json" ? "application/json"
      : "application/octet-stream";
    res.writeHead(200, { "Content-Type": type });
    res.end(file);
  } catch {
    res.writeHead(404).end("Not found");
  }
});

server.listen(PORT, () => console.log(`CRM dashboard listening on ${PORT}`));
