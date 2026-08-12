(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const PRESETS = {
    "30d": () => { const to = new Date(); const from = new Date(); from.setDate(from.getDate() - 29); return { from: iso(from), to: iso(to) }; },
    "90d": () => { const to = new Date(); const from = new Date(); from.setDate(from.getDate() - 89); return { from: iso(from), to: iso(to) }; },
    thisMonth: () => { const n = new Date(); return { from: iso(new Date(n.getFullYear(), n.getMonth(), 1)), to: iso(n) }; },
    lastMonth: () => {
      const n = new Date();
      const first = new Date(n.getFullYear(), n.getMonth() - 1, 1);
      const last = new Date(n.getFullYear(), n.getMonth(), 0);
      return { from: iso(first), to: iso(last) };
    },
  };
  const CURRENCY = { RUB: "₽", USD: "$", EUR: "€", UAH: "₴", BYN: "Br", KZT: "₸", default: "" };
  const COLORS = ["#d7ff3d", "#4dc3ff", "#8f6bff", "#24f2b4", "#ffc24d", "#ff5c5c", "#ff7ad9", "#7ad0ff", "#a4ff6b", "#ff9d4d"];

  let state = { preset: "90d", from: "", to: "", custom: false };

  function iso(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function fmtMoney(v, cur) {
    const n = Math.round(Number(v) || 0);
    const sym = CURRENCY[cur] ?? "";
    return n.toLocaleString("ru-RU").replace(/,/g, " ") + (sym ? " " + sym : "");
  }
  function fmtCount(n) {
    return (Number(n) || 0).toLocaleString("ru-RU");
  }
  function fmtDate(isoStr) {
    if (!isoStr) return "";
    const d = new Date(isoStr);
    if (isNaN(d)) return isoStr;
    return d.toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
  }

  function setViews(which) {
    ["stateUnconnected", "stateError", "stateLoading", "dashboard"].forEach((id) => {
      $(id).hidden = id !== which;
    });
  }

  function initials(name) {
    return String(name || "?")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join("") || "·";
  }

  function monthsBetween(from, to) {
    const a = new Date(from); const b = new Date(to);
    return Math.max(0, (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth()));
  }
  function stageColor(idx) { return COLORS[idx % COLORS.length]; }

  function renderFunnel(funnel) {
    const el = $("funnel");
    const max = Math.max(...funnel.map((s) => s.count), 1);
    if (!funnel.length) {
      el.innerHTML = '<div class="empty">Нет сделок за выбранный период</div>';
      return;
    }
    el.classList.add("funnel-stack");
    el.innerHTML = funnel
      .map((s, i) => {
        const pct = max ? (s.count / max) * 100 : 0;
        const c = s.color || stageColor(i);
        return `
          <div class="funnel-row">
            <div class="funnel-name" title="${esc(s.name)}">${esc(s.name)}</div>
            <div class="funnel-track">
              <div class="funnel-fill" style="--c:${c}" data-w="${pct}"></div>
            </div>
            <div class="funnel-meta">
              <span class="funnel-sum">${fmtMoney(s.sum, "RUB")}</span>
              <span class="funnel-count">${fmtCount(s.count)} шт.</span>
            </div>
          </div>`;
      })
      .join("");
    // Animate widths
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        el.querySelectorAll(".funnel-fill").forEach((f) => {
          f.style.width = f.dataset.w + "%";
        });
      });
    });
  }

  function renderRecent(recent, domain) {
    const el = $("recentList");
    if (!recent.length) {
      el.innerHTML = '<div class="empty">Нет сделок за выбранный период</div>';
      return;
    }
    el.classList.add("recent");
    el.innerHTML = recent
      .map((d, i) => {
        const sem = d.stageSemantics;
        const stageClass = sem === "S" ? "won" : sem === "F" ? "lost" : "";
        const c = d.stageColor || stageColor(i);
        const href = domain ? `https://${domain}/crm/deal/details/${d.id}/` : null;
        const tag = href ? "a" : "div";
        const linkAttr = href ? ` href="${href}" target="_blank" rel="noopener"` : "";
        return `
          <${tag} class="r-row"${linkAttr}>
            <div class="r-avatar" style="--ac:${c}">${initials(d.responsible || "·")}</div>
            <div class="r-main">
              <div class="r-title">${esc(d.title)}</div>
              <div class="r-sub">${esc(d.responsible || "без ответственного")} · создана ${fmtDate(d.createdAt)}</div>
            </div>
            <div class="r-right">
              <div class="r-amount">${fmtMoney(d.amount, d.currency)}</div>
              <div class="r-stage ${stageClass}">${esc(d.stageName)}</div>
            </div>
          </${tag}>`;
      })
      .join("");
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (m) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[m]);
  }

  function applyPresetUI(preset, from, to) {
    document.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c.dataset.preset === preset));
    $("range").hidden = preset !== "custom";
    $("from").value = from;
    $("to").value = to;
    $("periodTitle").textContent = prettyPeriod(from, to);
  }

  function prettyPeriod(from, to) {
    const f = new Date(from + "T00:00:00");
    const t = new Date(to + "T00:00:00");
    const sameMonth = f.getFullYear() === t.getFullYear() && f.getMonth() === t.getMonth();
    const sameYear = f.getFullYear() === t.getFullYear();
    if (sameMonth) {
      const mo = t.toLocaleDateString("ru-RU", { month: "long", year: "numeric" });
      return `${f.getDate()} – ${t.getDate()} ${mo}`;
    }
    if (sameYear) {
      const y = t.getFullYear();
      return `${f.toLocaleDateString("ru-RU", { day: "numeric", month: "short" })} – ${t.toLocaleDateString("ru-RU", { day: "numeric", month: "short" })} ${y} г.`;
    }
    return `${f.toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: "numeric" })} – ${t.toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: "numeric" })}`;
  }

  async function load() {
    setViews("stateLoading");
    try {
      const res = await fetch(`/api/dashboard?from=${encodeURIComponent(state.from)}&to=${encodeURIComponent(state.to)}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 503 || body.error === "Портал не подключён") {
          setViews("stateUnconnected");
          return;
        }
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      render(body);
    } catch (err) {
      $("errorText").textContent = err && err.message ? err.message : "Не удалось получить данные.";
      setViews("stateError");
    }
  }

  function render(body) {
    const { kpi, funnel, recent, meta, domain, recentTotal, period } = body;
    $("kpiOpenSum").textContent = fmtMoney(kpi.openSum, "RUB");
    $("kpiOpenCount").textContent = fmtCount(kpi.openCount) + " сделок в работе";
    $("kpiWon").textContent = fmtCount(kpi.wonCount);
    $("kpiWonSub").textContent = "сделок закрыто успешно";
    $("kpiAvg").textContent = fmtMoney(kpi.avgCheck, "RUB");
    $("kpiTotal").textContent = fmtCount(kpi.totalDeals);

    // assign a stable color per stageId across renders
    const colorMap = new Map();
    funnel.forEach((s, i) => {
      if (!colorMap.has(s.stageId)) colorMap.set(s.stageId, s.color || stageColor(colorMap.size));
    });
    funnel.forEach((s) => { s.stageColor = colorMap.get(s.stageId); });

    renderFunnel(funnel);
    const recentColored = recent.map((d) => ({
      ...d,
      stageColor: colorMap.get(d.stageId) || stageColor(colorMap.size),
    }));
    renderRecent(recentColored, domain);
    $("recentCount").textContent = recentTotal > recent.length ? `первые ${recent.length} из ${recentTotal}` : `${recent.length} сделок`;
    $("recentCount").classList.remove("trunc-badge");
    if (meta.truncated) {
      $("funnelTruncated").hidden = false;
    } else {
      $("funnelTruncated").hidden = true;
    }

    // portal link
    const pl = $("portalLink");
    if (domain) {
      pl.hidden = false;
      pl.href = `https://${domain}/crm/`;
    }
    applyPresetUI(state.preset, state.from, state.to);
    setViews("dashboard");
  }

  async function loadMe() {
    try {
      const res = await fetch("/api/me");
      if (!res.ok) return;
      const body = await res.json();
      if (body && body.name) {
        $("userChip").textContent = body.name;
        $("userChip").hidden = false;
      }
      if (body && body.domain) {
        $("portalLink").hidden = false;
        $("portalLink").href = `https://${body.domain}/crm/`;
      }
    } catch { /* ignore */ }
  }

  // --- events -------------------------------------------------------------
  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const p = chip.dataset.preset;
      if (p === "custom") {
        state.preset = "custom";
        state.custom = true;
        applyPresetUI("custom", state.from, state.to);
        $("from").focus();
        return;
      }
      const r = PRESETS[p]();
      state.preset = p;
      state.from = r.from;
      state.to = r.to;
      load();
    });
  });

  function commitCustom() {
    const f = $("from").value;
    const t = $("to").value;
    if (!f || !t) return;
    if (f > t) { $("to").value = f; state.to = f; } else { state.to = t; }
    state.from = f;
    state.custom = true;
    state.preset = "custom";
    load();
  }
  $("from").addEventListener("change", commitCustom);
  $("to").addEventListener("change", commitCustom);
  $("retryBtn").addEventListener("click", () => {
    const r = state.custom ? { from: state.from, to: state.to } : PRESETS[state.preset]();
    if (!state.custom) { state.from = r.from; state.to = r.to; }
    load();
  });

  // --- boot ---------------------------------------------------------------
  (async function boot() {
    const r = PRESETS[state.preset]();
    state.from = r.from;
    state.to = r.to;
    applyPresetUI(state.preset, state.from, state.to);
    loadMe();
    load();
  })();
})();
