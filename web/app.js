(() => {
  const MODELS = [
    { name: "宝马M3", key: "m3", cls: "m3", color: "#1c69d4", soft: "rgba(28, 105, 212, 0.16)", gens: "G80 / G81 / F80 / E92" },
    { name: "宝马M4", key: "m4", cls: "m4", color: "#e2231a", soft: "rgba(226, 35, 26, 0.15)", gens: "G82 / G83 / F82 / F83" },
    { name: "保时捷911", key: "911", cls: "p911", color: "#c48d10", soft: "rgba(196, 141, 16, 0.18)", gens: "992.2 / 992.1 / 991 / 997" },
  ];

  const MODEL_META = Object.fromEntries(MODELS.map((m) => [m.name, m]));

  const FALLBACK_SVG =
    "data:image/svg+xml;charset=utf-8," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200">` +
        `<rect width="320" height="200" fill="#1f2937"/>` +
        `<text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#9ca3af" font-family="sans-serif" font-size="14">懂车帝车源实拍</text>` +
      `</svg>`
    );

  const state = {
    page: "overview",
    capturedAt: null,
    records: [],
    history: [],
    overview: {
      yearScope: "all", // all | recent5 | recent3
      city: "ALL",
      rangeMode: "model", // model | generation
      rangeScale: "focus", // focus | full
      bucketMode: "pct", // pct | count
      trendMetric: "price_core", // price_core | price_full | residual
      trendSeries: new Set(["宝马M3", "宝马M4", "保时捷911"]),
    },
    listings: {
      model: "ALL",
      generation: "ALL",
      drivetrain: "ALL",
      bodyStyle: "ALL",
      city: "ALL",
      search: "",
      priceMin: "",
      priceMax: "",
      yearMin: "",
      yearMax: "",
      sort: "price_asc",
      view: "table", // table | cards
      pageNum: 1,
      pageSize: 30,
    },
    compareIds: [],
    peerMedianMap: new Map(), // key: `${target_model}|${car_year}` -> {median, min, max, prices[]}
    refreshPoller: null,
  };

  // ===== Utilities =====
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmt(num, digits = 2) {
    if (num === null || num === undefined || Number.isNaN(Number(num))) return "-";
    return Number(num).toFixed(digits);
  }

  function quantile(sorted, q) {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * q;
    const base = Math.floor(pos);
    const rest = pos - base;
    if (sorted[base + 1] !== undefined) {
      return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
    }
    return sorted[base];
  }

  function computeStats(items) {
    const priced = items.filter((r) => typeof r.sh_price_wan === "number" && !Number.isNaN(r.sh_price_wan));
    if (!priced.length) return null;
    const sortedItems = [...priced].sort((a, b) => a.sh_price_wan - b.sh_price_wan);
    const prices = sortedItems.map((r) => r.sh_price_wan);
    const min = prices[0];
    const max = prices[prices.length - 1];
    const p10 = quantile(prices, 0.1);
    const median = quantile(prices, 0.5);
    const p90 = quantile(prices, 0.9);
    const mean = prices.reduce((a, b) => a + b, 0) / prices.length;
    const spread = max - min;
    const coreSpread = p90 - p10;
    const variance = prices.reduce((acc, p) => acc + (p - mean) ** 2, 0) / prices.length;
    const cvPct = mean > 0 ? (Math.sqrt(variance) / mean) * 100 : 0;

    const residuals = items.map((r) => r.residual_rate_pct).filter((v) => typeof v === "number");
    const avgResidual = residuals.length ? residuals.reduce((a, b) => a + b, 0) / residuals.length : null;

    const mileages = items.map((r) => r.mileage_wan_km).filter((v) => typeof v === "number");
    const avgMileage = mileages.length ? mileages.reduce((a, b) => a + b, 0) / mileages.length : null;

    return {
      count: items.length,
      pricedCount: priced.length,
      min,
      max,
      p10,
      median,
      p90,
      mean,
      spread,
      coreSpread,
      ratio: min > 0 ? max / min : null,
      cvPct,
      avgResidual,
      avgMileage,
      minCar: sortedItems[0],
      maxCar: sortedItems[sortedItems.length - 1],
    };
  }

  function buildPeerIndex(records) {
    const groups = new Map();
    for (const r of records) {
      if (!r.car_year || typeof r.sh_price_wan !== "number") continue;
      const key = `${r.target_model}|${r.car_year}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r.sh_price_wan);
    }
    const idx = new Map();
    for (const [k, arr] of groups.entries()) {
      arr.sort((a, b) => a - b);
      idx.set(k, {
        count: arr.length,
        min: arr[0],
        max: arr[arr.length - 1],
        median: quantile(arr, 0.5),
        prices: arr,
      });
    }
    state.peerMedianMap = idx;
  }

  // ===== Tooltip =====
  const tooltipEl = $("#chart-tooltip");
  function showTooltip(evt, html) {
    tooltipEl.innerHTML = html;
    tooltipEl.classList.remove("hidden");
    const pad = 14;
    let x = evt.clientX + pad;
    let y = evt.clientY + pad;
    const rect = tooltipEl.getBoundingClientRect();
    if (x + rect.width > window.innerWidth - 10) x = evt.clientX - rect.width - pad;
    if (y + rect.height > window.innerHeight - 10) y = evt.clientY - rect.height - pad;
    tooltipEl.style.left = `${Math.max(8, x)}px`;
    tooltipEl.style.top = `${Math.max(8, y)}px`;
  }
  function hideTooltip() {
    tooltipEl.classList.add("hidden");
  }

  // ===== Navigation =====
  function switchPage(page) {
    state.page = page;
    $$(".nav-tab").forEach((btn) => {
      const active = btn.dataset.page === page;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    $("#page-overview").classList.toggle("active", page === "overview");
    $("#page-listings").classList.toggle("active", page === "listings");
    if (window.location.hash !== `#${page}`) {
      history.replaceState(null, "", `#${page}`);
    }
    if (page === "overview") {
      renderOverview();
    } else {
      renderListings();
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function jumpToListings(filters = {}) {
    resetListingFilters(false);
    Object.assign(state.listings, filters, { pageNum: 1 });
    syncListingFilterInputs();
    switchPage("listings");
  }

  // ===== Data Loading & Live Refresh =====
  async function loadData() {
    try {
      const res = await fetch("/api/data");
      const data = await res.json();
      state.capturedAt = data.captured_at;
      state.records = data.records || [];
      state.history = data.history || [];
      buildPeerIndex(state.records);
      populateStaticFilterOptions();

      $("#nav-total-count").textContent = state.records.length.toLocaleString();
      $("#last-updated").textContent = state.capturedAt
        ? `更新于 ${state.capturedAt}`
        : "暂无本地行情快照";

      if (data.refresh && data.refresh.running) {
        startRefreshPolling();
      }

      if (state.page === "overview") {
        renderOverview();
      } else {
        renderListings();
      }
      updateModelPillCounts();
    } catch (err) {
      $("#last-updated").textContent = `数据加载失败: ${err.message}`;
    }
  }

  async function triggerRefresh() {
    const city = state.overview.city === "ALL" ? "全国" : state.overview.city;
    const btn = $("#btn-refresh");
    btn.disabled = true;
    try {
      const res = await fetch("/api/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ city, max_pages: 0 }),
      });
      if (res.ok || res.status === 409) {
        startRefreshPolling();
      }
    } catch (err) {
      alert(`启动更新失败: ${err.message}`);
      btn.disabled = false;
    }
  }

  function startRefreshPolling() {
    $("#btn-refresh").disabled = true;
    $("#sync-dot").classList.add("busy");
    $("#refresh-banner").classList.remove("hidden");

    if (state.refreshPoller) clearInterval(state.refreshPoller);
    state.refreshPoller = setInterval(async () => {
      try {
        const res = await fetch("/api/refresh/status");
        const st = await res.json();
        $("#refresh-message").textContent = st.message || "正在更新...";
        if (!st.running) {
          clearInterval(state.refreshPoller);
          state.refreshPoller = null;
          $("#btn-refresh").disabled = false;
          $("#sync-dot").classList.remove("busy");
          if (st.error) {
            $("#refresh-message").textContent = `更新出错：${st.error}`;
            setTimeout(() => $("#refresh-banner").classList.add("hidden"), 5000);
          } else {
            await loadData();
            setTimeout(() => $("#refresh-banner").classList.add("hidden"), 2500);
          }
        }
      } catch (_) {}
    }, 1200);
  }

  function populateStaticFilterOptions() {
    // Cities sorted by frequency
    const cityCounts = new Map();
    const gens = new Set();
    const drives = new Set();
    const bodies = new Set();

    for (const r of state.records) {
      if (r.city) cityCounts.set(r.city, (cityCounts.get(r.city) || 0) + 1);
      if (r.generation) gens.add(r.generation);
      if (r.drivetrain) drives.add(r.drivetrain);
      if (r.body_style) bodies.add(r.body_style);
    }

    const sortedCities = [...cityCounts.entries()].sort((a, b) => b[1] - a[1]);

    const ovCity = $("#overview-city-select");
    const prevOvCity = state.overview.city;
    ovCity.innerHTML =
      `<option value="ALL">全国全部城市 (${state.records.length}台)</option>` +
      sortedCities.map(([c, n]) => `<option value="${esc(c)}">${esc(c)} (${n}台)</option>`).join("");
    ovCity.value = cityCounts.has(prevOvCity) ? prevOvCity : "ALL";

    const listCity = $("#filter-city");
    listCity.innerHTML =
      `<option value="ALL">全部城市</option>` +
      sortedCities.map(([c, n]) => `<option value="${esc(c)}">${esc(c)} (${n})</option>`).join("");

    const genOrder = ["G80", "G81", "F80", "E92", "E90", "E93", "G82", "G83", "F82", "F83", "992.2", "992.1", "991.2", "991.1", "997", "996/经典"];
    const sortedGens = [...gens].sort((a, b) => {
      const ia = genOrder.indexOf(a);
      const ib = genOrder.indexOf(b);
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
    $("#filter-generation").innerHTML =
      `<option value="ALL">全部底盘世代</option>` +
      sortedGens.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join("");

    $("#filter-drivetrain").innerHTML =
      `<option value="ALL">全部驱动</option>` +
      [...drives].sort().map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join("");

    $("#filter-body").innerHTML =
      `<option value="ALL">全部车身</option>` +
      [...bodies].sort().map((b) => `<option value="${esc(b)}">${esc(b)}</option>`).join("");

    syncListingFilterInputs();
  }

  // ==================== PAGE 1: OVERVIEW ====================
  function getOverviewRecords() {
    return state.records.filter((r) => {
      if (state.overview.city !== "ALL" && r.city !== state.overview.city) return false;
      if (state.overview.yearScope === "recent5" && (!r.car_year || r.car_year < 2021)) return false;
      if (state.overview.yearScope === "recent3" && (!r.car_year || r.car_year < 2023)) return false;
      return true;
    });
  }

  function getSnapshotDelta(modelName) {
    if (state.history.length < 2) return null;
    const prev = state.history[state.history.length - 2]?.models?.[modelName];
    const curr = state.history[state.history.length - 1]?.models?.[modelName];
    if (!prev || !curr || !prev.median || !curr.median) return null;
    const diff = curr.median - prev.median;
    const pct = (diff / prev.median) * 100;
    return { diff, pct };
  }

  function renderOverview() {
    const subset = getOverviewRecords();
    $("#overview-scope-summary").textContent = `当前口径共 ${subset.length.toLocaleString()} 台有效车源`;
    renderHeroCards(subset);
    renderRangeChart(subset);
    renderBucketsChart(subset);
    renderTrendChart(subset);
    renderSnapshotHistory();
  }

  function renderHeroCards(subset) {
    const container = $("#hero-cards");
    if (!state.records.length) {
      container.innerHTML = `<div class="empty-state" style="grid-column:1/-1">暂无车源数据，请点击右上角「实时更新」拉取懂车帝行情。</div>`;
      return;
    }

    const html = MODELS.map((meta) => {
      const items = subset.filter((r) => r.target_model === meta.name);
      const st = computeStats(items);
      if (!st) {
        return `
          <div class="hero-card ${meta.cls}">
            <div class="hero-card-accent"></div>
            <div class="hero-card-body">
              <div class="hero-head">
                <div><div class="hero-name">${meta.name}</div><div class="hero-gen">${meta.gens}</div></div>
                <span class="hero-count-badge">0 台</span>
              </div>
              <div style="color:var(--ink-muted);padding:24px 0;">当前筛选条件下暂无在售车源</div>
            </div>
          </div>`;
      }

      const span = st.max - st.min || 1;
      const leftPct = Math.max(0, Math.min(100, ((st.p10 - st.min) / span) * 100));
      const rightPct = Math.max(leftPct + 3, Math.min(100, ((st.p90 - st.min) / span) * 100));
      const medPct = Math.max(2, Math.min(98, ((st.median - st.min) / span) * 100));

      const snapDelta = state.overview.yearScope === "all" && state.overview.city === "ALL" ? getSnapshotDelta(meta.name) : null;
      let deltaBadge = "";
      if (snapDelta) {
        const cls = snapDelta.diff > 0.05 ? "delta-up" : snapDelta.diff < -0.05 ? "delta-down" : "delta-flat";
        const sign = snapDelta.diff > 0 ? "+" : "";
        deltaBadge = `<span class="delta-pill ${cls}" title="较上一次抓取快照的中位价变化">较上期 ${sign}${fmt(snapDelta.pct, 1)}%</span>`;
      }

      const depPct = st.avgResidual !== null ? fmt(100 - st.avgResidual, 1) : "-";

      return `
        <article class="hero-card ${meta.cls}">
          <div class="hero-card-accent"></div>
          <div class="hero-card-body">
            <div class="hero-head">
              <div>
                <div class="hero-name">${meta.name}</div>
                <div class="hero-gen">${meta.gens}</div>
              </div>
              <span class="hero-count-badge">${st.count} 台在售</span>
            </div>

            <div class="hero-main-metrics">
              <div>
                <div class="metric-label">二手行情中位价 ${deltaBadge}</div>
                <div class="kpi-big">${fmt(st.median, 2)}<span class="kpi-unit">万</span></div>
                <div class="spread-sub">均价 ${fmt(st.mean, 2)}万 · 均残值 ${st.avgResidual !== null ? fmt(st.avgResidual, 1) + "%" : "-"}（较新车跌 ${depPct}%）</div>
              </div>
              <div class="spread-box">
                <div class="metric-label">价格变化幅度 (极差)</div>
                <div class="spread-val num">${fmt(st.spread, 2)} 万</div>
                <div class="spread-sub">高低 ${st.ratio ? fmt(st.ratio, 1) + "×" : "-"} · 离散度 ${fmt(st.cvPct, 0)}%</div>
              </div>
            </div>

            <div class="range-visual">
              <div class="range-caption">
                <span>主流80%区间 (P10–P90): <strong>${fmt(st.p10, 1)} – ${fmt(st.p90, 1)} 万</strong></span>
                <span>跨度 ${fmt(st.coreSpread, 1)} 万</span>
              </div>
              <div class="range-track" title="全量区间 ${fmt(st.min)}~${fmt(st.max)}万，主流P10-P90 ${fmt(st.p10)}~${fmt(st.p90)}万，中位 ${fmt(st.median)}万">
                <div class="range-core" style="left:${leftPct}%;width:${Math.max(2, rightPct - leftPct)}%"></div>
                <div class="range-median-pin" style="left:${medPct}%"></div>
              </div>
            </div>

            <div class="extremes-grid">
              <button class="extreme-btn extreme-min" data-open-sku="${esc(st.minCar.sku_id)}">
                <div class="extreme-tag"><span>▼ 最低价</span><span>${st.minCar.car_year || ""}款 ↗</span></div>
                <div class="extreme-price num">${fmt(st.min, 2)} 万</div>
                <div class="extreme-car" title="${esc(st.minCar.title)}">${esc(st.minCar.car_name || st.minCar.title)} · ${esc(st.minCar.city || "-")}</div>
              </button>
              <button class="extreme-btn extreme-max" data-open-sku="${esc(st.maxCar.sku_id)}">
                <div class="extreme-tag"><span>▲ 最高价</span><span>${st.maxCar.car_year || ""}款 ↗</span></div>
                <div class="extreme-price num">${fmt(st.max, 2)} 万</div>
                <div class="extreme-car" title="${esc(st.maxCar.title)}">${esc(st.maxCar.car_name || st.maxCar.title)} · ${esc(st.maxCar.city || "-")}</div>
              </button>
            </div>

            <div class="hero-footer">
              <span>均表显里程 <strong>${st.avgMileage !== null ? fmt(st.avgMileage, 2) + " 万公里" : "-"}</strong></span>
              <button class="hero-link" data-jump-model="${esc(meta.name)}">查看全部 ${st.count} 台配置 →</button>
            </div>
          </div>
        </article>`;
    }).join("");

    container.innerHTML = html;

    container.querySelectorAll("[data-open-sku]").forEach((btn) => {
      btn.addEventListener("click", () => openDetailModal(btn.dataset.openSku));
    });
    container.querySelectorAll("[data-jump-model]").forEach((btn) => {
      btn.addEventListener("click", () => {
        jumpToListings({
          model: btn.dataset.jumpModel,
          city: state.overview.city,
          yearMin: state.overview.yearScope === "recent5" ? "2021" : state.overview.yearScope === "recent3" ? "2023" : "",
        });
      });
    });
  }

  // ===== Chart 1: Dumbbell / Range Whisker SVG =====
  function renderRangeChart(subset) {
    const el = $("#chart-range");
    let rows = [];

    if (state.overview.rangeMode === "model") {
      rows = MODELS.map((meta) => {
        const items = subset.filter((r) => r.target_model === meta.name);
        const st = computeStats(items);
        return st ? { label: meta.name, sub: `${st.count}台`, color: meta.color, st, filter: { model: meta.name } } : null;
      }).filter(Boolean);
    } else {
      const genBuckets = [
        { model: "宝马M3", gen: "G80", label: "M3 · G80" },
        { model: "宝马M3", gen: "F80", label: "M3 · F80" },
        { model: "宝马M3", gen: "E92", label: "M3 · E92" },
        { model: "宝马M4", gen: "G82", label: "M4 · G82" },
        { model: "宝马M4", gen: "G83", label: "M4 · G83敞篷" },
        { model: "宝马M4", gen: "F82", label: "M4 · F82" },
        { model: "保时捷911", gen: "992.2", label: "911 · 992.2" },
        { model: "保时捷911", gen: "992.1", label: "911 · 992.1" },
        { model: "保时捷911", gen: "991.2", label: "911 · 991.2" },
        { model: "保时捷911", gen: "991.1", label: "911 · 991.1" },
        { model: "保时捷911", gen: "997", label: "911 · 997" },
      ];
      rows = genBuckets.map((g) => {
        const items = subset.filter((r) => r.target_model === g.model && r.generation === g.gen);
        const st = computeStats(items);
        return st && st.count >= 2
          ? { label: g.label, sub: `${st.count}台`, color: MODEL_META[g.model].color, st, filter: { model: g.model, generation: g.gen } }
          : null;
      }).filter(Boolean);
    }

    if (!rows.length) {
      el.innerHTML = `<div class="empty-state">当前条件下暂无足够的分组数据</div>`;
      return;
    }

    const W = 740;
    const rowH = state.overview.rangeMode === "model" ? 68 : 38;
    const padL = 112;
    const padR = 88;
    const padT = 22;
    const padB = 34;
    const H = padT + rows.length * rowH + padB;

    const rawMax = Math.max(...rows.map((r) => r.st.max));
    const maxP90 = Math.max(...rows.map((r) => r.st.p90));
    const focusCap = Math.max(220, Math.ceil((maxP90 * 1.25) / 20) * 20);
    const useFocus = state.overview.rangeScale === "focus" && rawMax > focusCap;
    const maxAxis = useFocus ? focusCap : (Math.ceil(rawMax / 50) * 50 || 100);
    const xScale = (v) => padL + (Math.min(v, maxAxis) / maxAxis) * (W - padL - padR);

    const tickStep = maxAxis <= 120 ? 20 : maxAxis <= 260 ? 40 : 100;
    const ticks = [];
    for (let v = 0; v <= maxAxis; v += tickStep) ticks.push(v);
    if (ticks[ticks.length - 1] < maxAxis) ticks.push(maxAxis);

    const gridSvg = ticks
      .map(
        (v) => `
      <line x1="${xScale(v)}" y1="${padT - 6}" x2="${xScale(v)}" y2="${H - padB}" stroke="#e5e7eb" stroke-dasharray="3 3"/>
      <text x="${xScale(v)}" y="${H - 12}" text-anchor="middle" fill="#6b7280" font-size="11">${v}万</text>`
      )
      .join("");

    const rowsSvg = rows
      .map((row, i) => {
        const cy = padT + i * rowH + rowH / 2;
        const xMin = xScale(row.st.min);
        const xP10 = xScale(row.st.p10);
        const xMed = xScale(row.st.median);
        const xP90 = xScale(row.st.p90);
        const clippedMax = useFocus && row.st.max > maxAxis;
        const xMax = xScale(row.st.max);
        const barH = state.overview.rangeMode === "model" ? 16 : 11;

        return `
        <g class="svg-interactive range-row" data-idx="${i}">
          <rect x="0" y="${cy - rowH / 2 + 2}" width="${W}" height="${rowH - 4}" fill="transparent" rx="6"/>
          <text x="${padL - 12}" y="${cy - 2}" text-anchor="end" fill="#111827" font-size="12.5" font-weight="700">${esc(row.label)}</text>
          <text x="${padL - 12}" y="${cy + 13}" text-anchor="end" fill="#6b7280" font-size="11">${esc(row.sub)}</text>

          <!-- Full min-max whisker -->
          <line x1="${xMin}" y1="${cy}" x2="${xMax}" y2="${cy}" stroke="${row.color}" stroke-width="2" stroke-opacity="0.48" ${clippedMax ? 'stroke-dasharray="5 3"' : ""}/>
          <circle cx="${xMin}" cy="${cy}" r="4.5" fill="#ffffff" stroke="${row.color}" stroke-width="2.2"/>
          ${
            clippedMax
              ? `<polygon points="${xMax + 5},${cy} ${xMax - 3},${cy - 5} ${xMax - 3},${cy + 5}" fill="${row.color}"/>`
              : `<circle cx="${xMax}" cy="${cy}" r="4.5" fill="#ffffff" stroke="${row.color}" stroke-width="2.2"/>`
          }

          <!-- Core P10-P90 bar -->
          <rect x="${xP10}" y="${cy - barH / 2}" width="${Math.max(4, xP90 - xP10)}" height="${barH}" rx="${barH / 2}" fill="${row.color}" fill-opacity="0.84"/>

          <!-- Median diamond -->
          <polygon points="${xMed},${cy - barH / 2 - 3} ${xMed + 5},${cy} ${xMed},${cy + barH / 2 + 3} ${xMed - 5},${cy}" fill="#0f1115" stroke="#ffffff" stroke-width="1.5"/>

          <!-- Min / Max numeric annotations -->
          <text x="${xMin}" y="${cy - barH / 2 - 6}" text-anchor="middle" fill="#059669" font-size="10.5" font-weight="700">${fmt(row.st.min, 1)}</text>
          <text x="${xMax + 8}" y="${cy + 4}" text-anchor="start" fill="#dc2626" font-size="10.5" font-weight="700">${clippedMax ? "▸ " : ""}${fmt(row.st.max, 1)}万</text>
        </g>`;
      })
      .join("");

    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${gridSvg}${rowsSvg}</svg>`;

    el.querySelectorAll(".range-row").forEach((g) => {
      const row = rows[Number(g.dataset.idx)];
      g.addEventListener("mousemove", (evt) => {
        showTooltip(
          evt,
          `<div class="tt-title">${esc(row.label)}（${row.st.count} 台）</div>
           <div class="tt-row"><span>最低价</span><strong>${fmt(row.st.min)} 万</strong></div>
           <div class="tt-row"><span>P10 分位</span><strong>${fmt(row.st.p10)} 万</strong></div>
           <div class="tt-row"><span>中位价</span><strong>${fmt(row.st.median)} 万</strong></div>
           <div class="tt-row"><span>均价</span><strong>${fmt(row.st.mean)} 万</strong></div>
           <div class="tt-row"><span>P90 分位</span><strong>${fmt(row.st.p90)} 万</strong></div>
           <div class="tt-row"><span>最高价</span><strong>${fmt(row.st.max)} 万</strong></div>
           <div class="tt-row"><span>价格极差</span><strong>${fmt(row.st.spread)} 万</strong></div>
           <div style="margin-top:5px;color:#93c5fd;font-size:11px;">点击跳转至第二页查看该分组全部配置</div>`
        );
      });
      g.addEventListener("mouseleave", hideTooltip);
      g.addEventListener("click", () => {
        hideTooltip();
        jumpToListings({
          ...row.filter,
          city: state.overview.city,
        });
      });
    });
  }

  // ===== Chart 2: Price Bucket Distribution SVG =====
  function renderBucketsChart(subset) {
    const el = $("#chart-buckets");
    const isPct = state.overview.bucketMode === "pct";
    const buckets = [
      { label: "<30万", min: 0, max: 30 },
      { label: "30-50万", min: 30, max: 50 },
      { label: "50-70万", min: 50, max: 70 },
      { label: "70-100万", min: 70, max: 100 },
      { label: "100-150万", min: 100, max: 150 },
      { label: "150万+", min: 150, max: 99999 },
    ];

    const totals = {};
    for (const m of MODELS) {
      totals[m.name] = subset.filter((r) => r.target_model === m.name && typeof r.sh_price_wan === "number").length;
    }

    const matrix = buckets.map((b) => {
      const counts = {};
      const pcts = {};
      for (const m of MODELS) {
        const cnt = subset.filter(
          (r) => r.target_model === m.name && typeof r.sh_price_wan === "number" && r.sh_price_wan >= b.min && r.sh_price_wan < b.max
        ).length;
        counts[m.name] = cnt;
        pcts[m.name] = totals[m.name] > 0 ? (cnt / totals[m.name]) * 100 : 0;
      }
      return { ...b, counts, pcts };
    });

    const maxVal = isPct
      ? Math.max(20, Math.ceil(Math.max(...matrix.flatMap((b) => Object.values(b.pcts))) / 10) * 10)
      : Math.max(5, ...matrix.flatMap((b) => Object.values(b.counts)));

    const W = 480;
    const H = 290;
    const padL = 42;
    const padR = 14;
    const padT = 26;
    const padB = 42;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const groupW = plotW / buckets.length;
    const barW = Math.min(18, (groupW - 14) / 3);

    const yScale = (v) => padT + plotH - (v / maxVal) * plotH;
    const yTicks = [0, Math.round(maxVal * 0.5), maxVal];

    const gridSvg = yTicks
      .map(
        (v) => `
      <line x1="${padL}" y1="${yScale(v)}" x2="${W - padR}" y2="${yScale(v)}" stroke="#e5e7eb" stroke-dasharray="3 3"/>
      <text x="${padL - 6}" y="${yScale(v) + 4}" text-anchor="end" fill="#6b7280" font-size="10.5">${v}${isPct ? "%" : ""}</text>`
      )
      .join("");

    const barsSvg = matrix
      .map((b, bi) => {
        const gx = padL + bi * groupW + groupW / 2;
        const inner = MODELS.map((m, mi) => {
          const val = isPct ? b.pcts[m.name] : b.counts[m.name];
          const x = gx + (mi - 1.5) * (barW + 2) + 1;
          const y = yScale(val);
          const h = Math.max(0, padT + plotH - y);
          return `<rect class="svg-interactive bucket-bar" data-bi="${bi}" data-model="${esc(m.name)}" x="${x}" y="${y}" width="${barW}" height="${h}" rx="3" fill="${m.color}" fill-opacity="0.88"/>`;
        }).join("");
        return `
        <g>
          ${inner}
          <text x="${gx}" y="${H - 18}" text-anchor="middle" fill="#4b5563" font-size="10.5" font-weight="600">${b.label}</text>
        </g>`;
      })
      .join("");

    const legendSvg = MODELS.map(
      (m, i) => `
      <g transform="translate(${padL + i * 96}, 10)">
        <rect width="10" height="10" rx="2" fill="${m.color}"/>
        <text x="14" y="9" fill="#374151" font-size="11" font-weight="600">${m.name}</text>
      </g>`
    ).join("");

    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${legendSvg}${gridSvg}${barsSvg}</svg>`;

    el.querySelectorAll(".bucket-bar").forEach((rect) => {
      const b = matrix[Number(rect.dataset.bi)];
      const mName = rect.dataset.model;
      rect.addEventListener("mousemove", (evt) => {
        showTooltip(
          evt,
          `<div class="tt-title">${b.label} 预算带</div>
           ${MODELS.map((m) => `<div class="tt-row"><span style="color:${m.color}">● ${m.name}</span><strong>${b.counts[m.name]} 台 (${fmt(b.pcts[m.name], 1)}%)</strong></div>`).join("")}
           <div style="margin-top:5px;color:#93c5fd;font-size:11px;">点击筛选 ${mName} (${b.label})</div>`
        );
      });
      rect.addEventListener("mouseleave", hideTooltip);
      rect.addEventListener("click", () => {
        hideTooltip();
        jumpToListings({
          model: mName,
          priceMin: b.min > 0 ? String(b.min) : "",
          priceMax: b.max < 99999 ? String(b.max) : "",
          city: state.overview.city,
        });
      });
    });
  }

  // ===== Chart 3: Year-by-Year Price Fluctuation & Band SVG =====
  function renderTrendChart(subset) {
    const el = $("#chart-trend");
    const metric = state.overview.trendMetric; // price_core | price_full | residual
    const isPrice = metric !== "residual";
    const isCoreBand = metric === "price_core";
    const activeModels = MODELS.filter((m) => state.overview.trendSeries.has(m.name));

    const yearsSet = new Set();
    const byModelYear = new Map();

    for (const r of subset) {
      if (!r.car_year || r.car_year < 2005 || r.car_year > 2027) continue;
      if (!state.overview.trendSeries.has(r.target_model)) continue;
      yearsSet.add(r.car_year);
      const key = `${r.target_model}|${r.car_year}`;
      if (!byModelYear.has(key)) byModelYear.set(key, []);
      byModelYear.get(key).push(r);
    }

    const years = [...yearsSet].sort((a, b) => a - b);
    if (!years.length || !activeModels.length) {
      el.innerHTML = `<div class="empty-state">请至少勾选一台车型，或放宽筛选条件以查看年款走势。</div>`;
      return;
    }

    const seriesData = activeModels.map((meta) => {
      const points = [];
      for (const yr of years) {
        const items = byModelYear.get(`${meta.name}|${yr}`) || [];
        const st = computeStats(items);
        if (!st) continue;
        if (!isPrice && st.avgResidual === null) continue;
        points.push({ year: yr, st });
      }
      return { meta, points };
    });

    const lowVal = (st) => (isCoreBand ? st.p10 : st.min);
    const highVal = (st) => (isCoreBand ? st.p90 : st.max);

    const allVals = seriesData.flatMap((s) =>
      s.points.flatMap((p) => (isPrice ? [lowVal(p.st), highVal(p.st)] : [p.st.avgResidual]))
    );
    if (!allVals.length) {
      el.innerHTML = `<div class="empty-state">当前条件下暂无可绘制的曲线数据。</div>`;
      return;
    }

    const rawMaxY = Math.max(...allVals);
    const maxY = isPrice
      ? (isCoreBand
          ? Math.min(240, Math.ceil(rawMaxY / 30) * 30)
          : Math.ceil(rawMaxY / 50) * 50)
      : Math.min(130, Math.ceil(rawMaxY / 10) * 10 + 10);
    const W = 1120;
    const H = 350;
    const padL = 56;
    const padR = 26;
    const padT = 20;
    const padB = 40;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const xScale = (yr) => {
      if (years.length === 1) return padL + plotW / 2;
      const idx = years.indexOf(yr);
      return padL + (idx / (years.length - 1)) * plotW;
    };
    const yScale = (val) => padT + plotH - (Math.max(0, Math.min(val, maxY)) / maxY) * plotH;

    const ySteps = 5;
    const gridSvg = Array.from({ length: ySteps + 1 }, (_, i) => {
      const val = (maxY / ySteps) * i;
      const y = yScale(val);
      return `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#e5e7eb" stroke-dasharray="3 3"/>
        <text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="#6b7280" font-size="11">${Math.round(val)}${isPrice ? "万" : "%"}</text>`;
    }).join("");

    const clipNoteSvg =
      isPrice && isCoreBand && rawMaxY > maxY
        ? `<text x="${W - padR}" y="${padT - 5}" text-anchor="end" fill="#9ca3af" font-size="10.5">纵轴聚焦 0–${maxY}万主流区（极少数限量款超 ${maxY}万，可切「全量极值」查看）</text>`
        : "";

    const xAxisSvg = years
      .map(
        (yr) => `
      <text x="${xScale(yr)}" y="${H - 14}" text-anchor="middle" fill="#4b5563" font-size="11" font-weight="600">${yr}款</text>`
      )
      .join("");

    const bandsSvg = isPrice
      ? seriesData
          .map(({ meta, points }) => {
            if (points.length < 2) return "";
            const upper = points.map((p) => `${xScale(p.year)},${yScale(highVal(p.st))}`).join(" ");
            const lower = [...points].reverse().map((p) => `${xScale(p.year)},${yScale(lowVal(p.st))}`).join(" ");
            return `<polygon points="${upper} ${lower}" fill="${meta.soft}" stroke="none"/>`;
          })
          .join("")
      : "";

    const linesSvg = seriesData
      .map(({ meta, points }) => {
        if (points.length < 2) return "";
        const d = points
          .map((p, idx) => `${idx === 0 ? "M" : "L"}${xScale(p.year)},${yScale(isPrice ? p.st.median : p.st.avgResidual)}`)
          .join(" ");
        return `<path d="${d}" fill="none" stroke="${meta.color}" stroke-width="2.8" stroke-linejoin="round" stroke-linecap="round"/>`;
      })
      .join("");

    const dotsSvg = seriesData
      .map(({ meta, points }) =>
        points
          .map((p) => {
            const cx = xScale(p.year);
            const cy = yScale(isPrice ? p.st.median : p.st.avgResidual);
            const rangeLine =
              isPrice && p.st.count >= 2
                ? `<line x1="${cx}" y1="${yScale(lowVal(p.st))}" x2="${cx}" y2="${yScale(highVal(p.st))}" stroke="${meta.color}" stroke-width="1.5" stroke-opacity="0.55"/>`
                : "";
            return `
            ${rangeLine}
            <circle class="svg-interactive trend-dot" data-model="${esc(meta.name)}" data-year="${p.year}"
              cx="${cx}" cy="${cy}" r="5" fill="#ffffff" stroke="${meta.color}" stroke-width="2.6"/>`;
          })
          .join("")
      )
      .join("");

    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${clipNoteSvg}${gridSvg}${xAxisSvg}${bandsSvg}${linesSvg}${dotsSvg}</svg>`;

    el.querySelectorAll(".trend-dot").forEach((dot) => {
      const mName = dot.dataset.model;
      const yr = Number(dot.dataset.year);
      const items = byModelYear.get(`${mName}|${yr}`) || [];
      const st = computeStats(items);
      dot.addEventListener("mousemove", (evt) => {
        showTooltip(
          evt,
          `<div class="tt-title">${esc(mName)} · ${yr}款（${st.count} 台）</div>
           <div class="tt-row"><span>最低价</span><strong>${fmt(st.min)} 万</strong></div>
           <div class="tt-row"><span>主流 P10–P90</span><strong>${fmt(st.p10, 1)} – ${fmt(st.p90, 1)} 万</strong></div>
           <div class="tt-row"><span>中位价</span><strong>${fmt(st.median)} 万</strong></div>
           <div class="tt-row"><span>最高价</span><strong>${fmt(st.max)} 万</strong></div>
           <div class="tt-row"><span>同年款极差</span><strong>${fmt(st.spread)} 万</strong></div>
           <div class="tt-row"><span>平均残值率</span><strong>${st.avgResidual !== null ? fmt(st.avgResidual, 1) + "%" : "-"}</strong></div>
           <div style="margin-top:5px;color:#93c5fd;font-size:11px;">点击跳转查看该年款详细配置</div>`
        );
      });
      dot.addEventListener("mouseleave", hideTooltip);
      dot.addEventListener("click", () => {
        hideTooltip();
        jumpToListings({
          model: mName,
          yearMin: String(yr),
          yearMax: String(yr),
          city: state.overview.city,
        });
      });
    });
  }

  // ===== Snapshot History Table =====
  function renderSnapshotHistory() {
    const wrap = $("#snapshot-history-wrap");
    const hist = state.history || [];
    $("#snapshot-count-pill").textContent = `已记录 ${hist.length} 期快照`;

    if (!hist.length) {
      wrap.innerHTML = `<div class="snapshot-note">尚未保存快照。点击右上角「实时更新」或运行 <code>python3 scrape_dongchedi.py</code> 后会自动归档。</div>`;
      return;
    }

    const noteHtml =
      hist.length === 1
        ? `<div class="snapshot-note">当前已存档首期基准快照（${esc(hist[0].captured_at)}）。再次点击右上角 <strong>「实时更新」</strong> 或每日定时运行脚本后，此处将自动对比每期涨跌幅度。</div>`
        : "";

    const rowsHtml = [...hist]
      .reverse()
      .map((snap, revIdx, arr) => {
        const prev = arr[revIdx + 1]; // older snapshot
        const cells = MODELS.map((m) => {
          const cur = snap.models?.[m.name];
          if (!cur) return `<td>-</td>`;
          let deltaHtml = "";
          const old = prev?.models?.[m.name];
          if (old && old.median && cur.median) {
            const diff = cur.median - old.median;
            const pct = (diff / old.median) * 100;
            const cls = diff > 0.05 ? "delta-up" : diff < -0.05 ? "delta-down" : "delta-flat";
            const sign = diff > 0 ? "+" : "";
            deltaHtml = `<span class="delta-pill ${cls}">${sign}${fmt(diff, 2)}万 (${sign}${fmt(pct, 1)}%)</span>`;
          }
          return `
            <td class="num">
              <div><strong>中位 ${fmt(cur.median)}万</strong> ${deltaHtml}</div>
              <div class="price-sub">最低 ${fmt(cur.min)} ~ 最高 ${fmt(cur.max)}万 · 极差 ${fmt(cur.spread)}万 (${cur.count}台)</div>
            </td>`;
        }).join("");

        return `
          <tr>
            <td class="num"><strong>${esc(snap.captured_at)}</strong><div class="price-sub">${esc(snap.city)} · 共 ${snap.count} 台</div></td>
            ${cells}
          </tr>`;
      })
      .join("");

    wrap.innerHTML = `
      ${noteHtml}
      <div class="table-wrap">
        <table class="data-table" style="min-width:860px">
          <thead>
            <tr>
              <th>采集时间 / 样本量</th>
              <th style="color:var(--m3)">宝马 M3（中位 / 区间 / 变化）</th>
              <th style="color:var(--m4)">宝马 M4（中位 / 区间 / 变化）</th>
              <th style="color:var(--p911)">保时捷 911（中位 / 区间 / 变化）</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>`;
  }

  // ==================== PAGE 2: DETAILED LISTINGS & CONFIG ====================
  function updateModelPillCounts() {
    const counts = { ALL: state.records.length, "宝马M3": 0, "宝马M4": 0, "保时捷911": 0 };
    for (const r of state.records) {
      if (counts[r.target_model] !== undefined) counts[r.target_model]++;
    }
    $$(".pill-cnt").forEach((sp) => {
      sp.textContent = counts[sp.dataset.cnt] ?? 0;
    });
  }

  function resetListingFilters(rerender = true) {
    Object.assign(state.listings, {
      model: "ALL",
      generation: "ALL",
      drivetrain: "ALL",
      bodyStyle: "ALL",
      city: "ALL",
      search: "",
      priceMin: "",
      priceMax: "",
      yearMin: "",
      yearMax: "",
      sort: "price_asc",
      pageNum: 1,
    });
    syncListingFilterInputs();
    if (rerender) renderListings();
  }

  function syncListingFilterInputs() {
    const L = state.listings;
    $$("#list-model-pills .pill").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.model === L.model);
    });
    $("#filter-generation").value = L.generation;
    $("#filter-drivetrain").value = L.drivetrain;
    $("#filter-body").value = L.bodyStyle;
    $("#filter-city").value = L.city;
    $("#filter-search").value = L.search;
    $("#filter-price-min").value = L.priceMin;
    $("#filter-price-max").value = L.priceMax;
    $("#filter-year-min").value = L.yearMin;
    $("#filter-year-max").value = L.yearMax;
    $("#filter-sort").value = L.sort;
    $$("#view-mode-group .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === L.view);
    });
  }

  function getFilteredListings() {
    const L = state.listings;
    const kw = L.search.trim().toLowerCase();
    const pMin = L.priceMin !== "" ? Number(L.priceMin) : null;
    const pMax = L.priceMax !== "" ? Number(L.priceMax) : null;
    const yMin = L.yearMin !== "" ? Number(L.yearMin) : null;
    const yMax = L.yearMax !== "" ? Number(L.yearMax) : null;

    const list = state.records.filter((r) => {
      if (L.model !== "ALL" && r.target_model !== L.model) return false;
      if (L.generation !== "ALL" && r.generation !== L.generation) return false;
      if (L.drivetrain !== "ALL" && r.drivetrain !== L.drivetrain) return false;
      if (L.bodyStyle !== "ALL" && r.body_style !== L.bodyStyle) return false;
      if (L.city !== "ALL" && r.city !== L.city) return false;
      if (pMin !== null && (r.sh_price_wan === null || r.sh_price_wan < pMin)) return false;
      if (pMax !== null && (r.sh_price_wan === null || r.sh_price_wan > pMax)) return false;
      if (yMin !== null && (!r.car_year || r.car_year < yMin)) return false;
      if (yMax !== null && (!r.car_year || r.car_year > yMax)) return false;
      if (kw) {
        const hay = `${r.title} ${r.car_name} ${r.generation} ${r.engine_spec} ${r.horsepower} ${r.drivetrain} ${r.transmission} ${r.body_style} ${r.trim_level} ${r.city} ${r.tags}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });

    const numVal = (v, fallback) => (typeof v === "number" && !Number.isNaN(v) ? v : fallback);
    list.sort((a, b) => {
      switch (L.sort) {
        case "price_asc":
          return numVal(a.sh_price_wan, 1e9) - numVal(b.sh_price_wan, 1e9);
        case "price_desc":
          return numVal(b.sh_price_wan, -1) - numVal(a.sh_price_wan, -1);
        case "year_desc":
          return numVal(b.car_year, 0) - numVal(a.car_year, 0) || numVal(a.sh_price_wan, 1e9) - numVal(b.sh_price_wan, 1e9);
        case "mileage_asc":
          return numVal(a.mileage_wan_km, 1e9) - numVal(b.mileage_wan_km, 1e9);
        case "residual_asc":
          return numVal(a.residual_rate_pct, 1e9) - numVal(b.residual_rate_pct, 1e9);
        case "discount_desc":
          return numVal(b.discount_wan, -1e9) - numVal(a.discount_wan, -1e9);
        default:
          return 0;
      }
    });

    return list;
  }

  function modelBadgeClass(modelName) {
    if (modelName === "宝马M3") return "badge-m3";
    if (modelName === "宝马M4") return "badge-m4";
    return "badge-911";
  }

  function getPeerDeltaBadge(r) {
    const peer = state.peerMedianMap.get(`${r.target_model}|${r.car_year}`);
    if (!peer || peer.count < 3 || typeof r.sh_price_wan !== "number") return "";
    const diff = r.sh_price_wan - peer.median;
    if (Math.abs(diff) < 0.8) return `<span class="badge badge-neutral">贴近同年款中位</span>`;
    if (diff < 0) return `<span class="badge badge-good">低于同年款中位 ${fmt(Math.abs(diff), 1)}万</span>`;
    return `<span class="badge badge-warn">高于同年款中位 ${fmt(diff, 1)}万</span>`;
  }

  function renderListings() {
    const filtered = getFilteredListings();
    const st = computeStats(filtered);
    const bar = $("#subset-stats-bar");

    if (st) {
      bar.innerHTML = `
        <div class="subset-metrics">
          <div class="subset-metric"><span>匹配车源</span><strong>${st.count} 台</strong></div>
          <div class="subset-metric"><span>最低报价</span><strong style="color:#34d399">${fmt(st.min)} 万</strong></div>
          <div class="subset-metric"><span>中位报价</span><strong>${fmt(st.median)} 万</strong></div>
          <div class="subset-metric"><span>最高报价</span><strong style="color:#f87171">${fmt(st.max)} 万</strong></div>
          <div class="subset-metric"><span>价差跨度</span><strong>${fmt(st.spread)} 万</strong></div>
          <div class="subset-metric"><span>平均残值</span><strong>${st.avgResidual !== null ? fmt(st.avgResidual, 1) + "%" : "-"}</strong></div>
        </div>
        <div style="font-size:12px;color:#9ca3af;">勾选左侧复选框可将最多 3 台车并排对比配置</div>`;
    } else {
      bar.innerHTML = `<div>未找到符合筛选条件的车源，请放宽条件或点击「重置筛选」。</div>`;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / state.listings.pageSize));
    if (state.listings.pageNum > totalPages) state.listings.pageNum = totalPages;
    const start = (state.listings.pageNum - 1) * state.listings.pageSize;
    const pageItems = filtered.slice(start, start + state.listings.pageSize);

    const container = $("#listings-container");
    if (!pageItems.length) {
      container.innerHTML = `<div class="empty-state">当前筛选条件下暂无在售车辆。</div>`;
      $("#pagination").innerHTML = "";
      return;
    }

    if (state.listings.view === "table") {
      renderTableView(container, pageItems);
    } else {
      renderCardsView(container, pageItems);
    }
    renderPagination(totalPages, filtered.length);
  }

  function renderTableView(container, items) {
    const rowsHtml = items
      .map((r) => {
        const checked = state.compareIds.includes(r.sku_id) ? "checked" : "";
        const resPct = r.residual_rate_pct !== null ? Math.min(100, Math.max(4, r.residual_rate_pct)) : 0;
        const mColor = MODEL_META[r.target_model]?.color || "#1c69d4";
        const tagsHtml = (r.tags || "")
          .split("|")
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 2)
          .map((t) => `<span class="badge badge-neutral">${esc(t)}</span>`)
          .join("");

        return `
          <tr>
            <td><input type="checkbox" class="compare-cb" data-sku="${esc(r.sku_id)}" ${checked} aria-label="加入对比"/></td>
            <td>
              <div class="car-cell">
                <img class="car-thumb" src="${esc(r.image_url || FALLBACK_SVG)}" referrerpolicy="no-referrer" loading="lazy" alt="${esc(r.title)}" onerror="this.onerror=null;this.src='${FALLBACK_SVG}'"/>
                <div>
                  <div class="car-title-link" data-open-sku="${esc(r.sku_id)}">${esc(r.title)}</div>
                  <div class="badge-row">
                    <span class="badge ${modelBadgeClass(r.target_model)}">${esc(r.target_model)}</span>
                    ${r.generation ? `<span class="badge badge-gen">${esc(r.generation)}</span>` : ""}
                    ${r.trim_level ? `<span class="badge badge-trim">${esc(r.trim_level)}</span>` : ""}
                  </div>
                </div>
              </div>
            </td>
            <td class="spec-cell">
              <div class="spec-primary">${esc(r.engine_spec || "-")} · ${esc(r.horsepower || "-")}</div>
              <div class="spec-secondary">${esc(r.drivetrain || "-")} · ${esc(r.transmission || "-")} · ${esc(r.body_style || "-")}</div>
            </td>
            <td class="num">
              <div><strong>${r.car_year || "-"}款</strong> · ${esc(r.reg_info || "-")}</div>
              <div class="spec-secondary">${esc(r.mileage_text || "-")} · 过户 ${r.transfer_cnt ?? "-"} 次</div>
            </td>
            <td class="price-cell">
              <div class="price-main">${fmt(r.sh_price_wan)} 万</div>
              <div style="margin-top:4px">${getPeerDeltaBadge(r)}</div>
            </td>
            <td class="num">
              <div>指导价 ${r.official_price_wan ? fmt(r.official_price_wan) + "万" : esc(r.official_price_text || "-")}</div>
              <div class="price-sub">残值 ${r.residual_rate_pct !== null ? fmt(r.residual_rate_pct, 1) + "%" : "-"}${r.discount_wan !== null ? ` · 省 ${fmt(r.discount_wan, 1)}万` : ""}</div>
              ${r.residual_rate_pct !== null ? `<div class="residual-bar-wrap"><div class="residual-bar-fill" style="width:${resPct}%;background:${mColor}"></div></div>` : ""}
            </td>
            <td>
              <div><strong>${esc(r.city || "-")}</strong> · <span style="font-size:12px;color:var(--ink-muted)">${esc(r.car_source_type || "")}</span></div>
              <div class="badge-row">${tagsHtml}</div>
            </td>
            <td>
              <button class="btn-secondary btn-sm" data-open-sku="${esc(r.sku_id)}">配置详情</button>
            </td>
          </tr>`;
      })
      .join("");

    container.innerHTML = `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:36px">对比</th>
              <th>车型与世代</th>
              <th>动力与底盘配置</th>
              <th>年款 / 上牌 / 里程</th>
              <th>二手报价</th>
              <th>新车指导价 &amp; 残值率</th>
              <th>城市 / 标签</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>`;

    bindListingRowEvents(container);
  }

  function renderCardsView(container, items) {
    const cardsHtml = items
      .map((r) => {
        const checked = state.compareIds.includes(r.sku_id) ? "checked" : "";
        return `
          <article class="car-card">
            <div class="car-card-media" data-open-sku="${esc(r.sku_id)}">
              <img src="${esc(r.image_url || FALLBACK_SVG)}" referrerpolicy="no-referrer" loading="lazy" alt="${esc(r.title)}" onerror="this.onerror=null;this.src='${FALLBACK_SVG}'"/>
              <div class="car-card-media-badges">
                <span class="badge ${modelBadgeClass(r.target_model)}">${esc(r.target_model)}</span>
                ${r.generation ? `<span class="badge badge-gen">${esc(r.generation)}</span>` : ""}
              </div>
              <label class="car-card-check" onclick="event.stopPropagation()">
                <input type="checkbox" class="compare-cb" data-sku="${esc(r.sku_id)}" ${checked}/> 对比
              </label>
            </div>
            <div class="car-card-body">
              <div class="car-title-link" data-open-sku="${esc(r.sku_id)}">${esc(r.title)}</div>
              <div class="car-card-price-row">
                <div class="price-main num">${fmt(r.sh_price_wan)} 万</div>
                <div class="price-sub num">指导价 ${r.official_price_wan ? fmt(r.official_price_wan) + "万" : "-"} · 残值 ${r.residual_rate_pct !== null ? fmt(r.residual_rate_pct, 1) + "%" : "-"}</div>
              </div>
              <div>${getPeerDeltaBadge(r)}</div>
              <div class="car-card-specs">
                <div><span>发动机 / 马力</span><strong>${esc(r.engine_spec)} · ${esc(r.horsepower)}</strong></div>
                <div><span>驱动 / 变速箱</span><strong>${esc(r.drivetrain)} · ${esc(r.transmission)}</strong></div>
                <div><span>上牌 / 里程</span><strong>${esc(r.reg_info || "-")} · ${esc(r.mileage_text || "-")}</strong></div>
                <div><span>车身 / 过户</span><strong>${esc(r.body_style || "-")} · 过户${r.transfer_cnt ?? "-"}次</strong></div>
              </div>
              <div class="car-card-footer">
                <span><strong>${esc(r.city || "-")}</strong> · ${esc(r.tags || r.car_source_type || "懂车帝车源")}</span>
                <button class="btn-secondary btn-sm" data-open-sku="${esc(r.sku_id)}">查看详情</button>
              </div>
            </div>
          </article>`;
      })
      .join("");

    container.innerHTML = `<div class="cards-grid">${cardsHtml}</div>`;
    bindListingRowEvents(container);
  }

  function bindListingRowEvents(container) {
    container.querySelectorAll("[data-open-sku]").forEach((el) => {
      el.addEventListener("click", () => openDetailModal(el.dataset.openSku));
    });
    container.querySelectorAll(".compare-cb").forEach((cb) => {
      cb.addEventListener("change", () => toggleCompare(cb.dataset.sku, cb.checked));
    });
  }

  function renderPagination(totalPages, totalItems) {
    const el = $("#pagination");
    if (totalPages <= 1) {
      el.innerHTML = "";
      return;
    }
    const cur = state.listings.pageNum;
    const pages = [];
    const addPage = (p) => {
      if (p >= 1 && p <= totalPages && !pages.includes(p)) pages.push(p);
    };
    addPage(1);
    for (let p = cur - 2; p <= cur + 2; p++) addPage(p);
    addPage(totalPages);
    pages.sort((a, b) => a - b);

    let html = `<button class="page-btn" ${cur === 1 ? "disabled" : ""} data-p="${cur - 1}">上一页</button>`;
    let prev = 0;
    for (const p of pages) {
      if (prev && p - prev > 1) html += `<span style="padding:0 4px;color:var(--ink-muted)">…</span>`;
      html += `<button class="page-btn ${p === cur ? "active" : ""}" data-p="${p}">${p}</button>`;
      prev = p;
    }
    html += `<button class="page-btn" ${cur === totalPages ? "disabled" : ""} data-p="${cur + 1}">下一页</button>`;
    html += `<span style="margin-left:10px;font-size:12.5px;color:var(--ink-muted)">共 ${totalItems} 条 / ${totalPages} 页</span>`;

    el.innerHTML = html;
    el.querySelectorAll("[data-p]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.listings.pageNum = Number(btn.dataset.p);
        renderListings();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });
  }

  // ===== Compare Dock & Modals =====
  function toggleCompare(skuId, checked) {
    if (checked) {
      if (state.compareIds.includes(skuId)) return;
      if (state.compareIds.length >= 3) {
        alert("最多同时对比 3 台车辆，请先移除 1 台后再添加。");
        renderListings();
        return;
      }
      state.compareIds.push(skuId);
    } else {
      state.compareIds = state.compareIds.filter((id) => id !== skuId);
    }
    renderCompareDock();
  }

  function renderCompareDock() {
    const dock = $("#compare-dock");
    if (!state.compareIds.length) {
      dock.classList.add("hidden");
      return;
    }
    dock.classList.remove("hidden");
    $("#compare-count").textContent = String(state.compareIds.length);
    $("#compare-chips").innerHTML = state.compareIds
      .map((id) => {
        const r = state.records.find((x) => x.sku_id === id);
        if (!r) return "";
        return `<span class="compare-chip">${esc(r.target_model)} ${r.car_year || ""}款 · ${fmt(r.sh_price_wan)}万 <button data-rm="${esc(id)}">&times;</button></span>`;
      })
      .join("");
    $("#compare-chips").querySelectorAll("[data-rm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.compareIds = state.compareIds.filter((id) => id !== btn.dataset.rm);
        renderCompareDock();
        if (state.page === "listings") renderListings();
      });
    });
  }

  function openDetailModal(skuId) {
    const r = state.records.find((x) => x.sku_id === skuId);
    if (!r) return;

    const peer = state.peerMedianMap.get(`${r.target_model}|${r.car_year}`);
    let positionHtml = "";
    if (peer && peer.count >= 2 && typeof r.sh_price_wan === "number") {
      const span = peer.max - peer.min || 1;
      const pct = Math.max(0, Math.min(100, ((r.sh_price_wan - peer.min) / span) * 100));
      const medPct = Math.max(0, Math.min(100, ((peer.median - peer.min) / span) * 100));
      const diff = r.sh_price_wan - peer.median;
      const diffTxt = diff < 0 ? `比同年款中位价低 ${fmt(Math.abs(diff))} 万` : diff > 0 ? `比同年款中位价高 ${fmt(diff)} 万` : "与同年款中位价持平";
      positionHtml = `
        <div class="position-box">
          <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:6px">
            <strong>同年款价格分位（${esc(r.target_model)} ${r.car_year}款，共 ${peer.count} 台）</strong>
            <span style="font-weight:700;color:${diff <= 0 ? "var(--good)" : "var(--warn)"}">${diffTxt}</span>
          </div>
          <div class="range-track">
            <div class="range-core" style="left:0;width:100%;background:#dbeafe"></div>
            <div class="range-median-pin" style="left:${medPct}%;background:#6b7280" title="同年款中位价 ${fmt(peer.median)}万"></div>
            <div class="range-median-pin" style="left:${pct}%;width:10px;height:18px;top:-4px;border-radius:5px;background:var(--m4)" title="本车报价 ${fmt(r.sh_price_wan)}万"></div>
          </div>
          <div class="range-caption num">
            <span>最低 ${fmt(peer.min)} 万</span>
            <span>同年款中位 ${fmt(peer.median)} 万</span>
            <span>最高 ${fmt(peer.max)} 万</span>
          </div>
        </div>`;
    }

    $("#detail-modal-body").innerHTML = `
      <div class="detail-top">
        <img class="detail-photo" src="${esc(r.image_url || FALLBACK_SVG)}" referrerpolicy="no-referrer" alt="${esc(r.title)}" onerror="this.onerror=null;this.src='${FALLBACK_SVG}'"/>
        <div>
          <div class="badge-row">
            <span class="badge ${modelBadgeClass(r.target_model)}">${esc(r.target_model)}</span>
            ${r.generation ? `<span class="badge badge-gen">${esc(r.generation)}</span>` : ""}
            ${r.trim_level ? `<span class="badge badge-trim">${esc(r.trim_level)}</span>` : ""}
            ${r.car_source_type ? `<span class="badge badge-neutral">${esc(r.car_source_type)}</span>` : ""}
          </div>
          <h2 class="detail-title">${esc(r.title)}</h2>
          <div style="font-size:13px;color:var(--ink-secondary);margin-bottom:12px;">
            车源城市：<strong>${esc(r.city || "-")}</strong> · ${esc(r.authentication_method || "非官方认证")} · SKU ${esc(r.sku_id)}
          </div>
          <div class="badge-row">${(r.tags || "").split("|").filter(Boolean).map((t) => `<span class="badge badge-neutral">${esc(t.trim())}</span>`).join("")}</div>
        </div>
      </div>

      <div class="detail-price-strip num">
        <div><span>二手车报价</span><strong style="color:var(--m4)">${fmt(r.sh_price_wan)} 万</strong></div>
        <div><span>新车指导价</span><strong>${r.official_price_wan ? fmt(r.official_price_wan) + " 万" : esc(r.official_price_text || "-")}</strong></div>
        <div><span>较新车立省</span><strong style="color:var(--good)">${r.discount_wan !== null ? fmt(r.discount_wan) + " 万" : "-"}</strong></div>
        <div><span>残值率</span><strong>${r.residual_rate_pct !== null ? fmt(r.residual_rate_pct, 1) + "%" : "-"}</strong></div>
      </div>

      ${positionHtml}

      <div style="font-size:13px;font-weight:700;margin-bottom:8px;">核心动力与底盘配置</div>
      <div class="spec-grid-modal">
        <div class="spec-tile"><span>底盘世代</span><strong>${esc(r.generation || "-")}</strong></div>
        <div class="spec-tile"><span>发动机配置</span><strong>${esc(r.engine_spec || "-")}</strong></div>
        <div class="spec-tile"><span>最大马力</span><strong>${esc(r.horsepower || "-")}</strong></div>
        <div class="spec-tile"><span>驱动形式</span><strong>${esc(r.drivetrain || "-")}</strong></div>
        <div class="spec-tile"><span>变速箱</span><strong>${esc(r.transmission || "-")}</strong></div>
        <div class="spec-tile"><span>车身形式</span><strong>${esc(r.body_style || "-")}</strong></div>
        <div class="spec-tile"><span>上牌 / 里程</span><strong>${esc(r.reg_info || "-")} / ${esc(r.mileage_text || "-")}</strong></div>
        <div class="spec-tile"><span>过户次数</span><strong>${r.transfer_cnt ?? "-"} 次</strong></div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--border)">
        <span style="font-size:12px;color:var(--ink-muted)">抓取时间：${esc(r.scraped_at)}</span>
        <div style="display:flex;gap:10px">
          <button class="btn-secondary" id="modal-add-compare">${state.compareIds.includes(r.sku_id) ? "移出对比" : "+ 加入对比"}</button>
          <a class="btn-primary" style="text-decoration:none" href="${esc(r.detail_url)}" target="_blank" rel="noopener noreferrer">前往懂车帝查看原车源 ↗</a>
        </div>
      </div>`;

    $("#modal-add-compare").addEventListener("click", () => {
      const exists = state.compareIds.includes(r.sku_id);
      toggleCompare(r.sku_id, !exists);
      $("#modal-add-compare").textContent = !exists ? "移出对比" : "+ 加入对比";
      if (state.page === "listings") renderListings();
    });

    $("#detail-modal").classList.remove("hidden");
  }

  function openCompareModal() {
    const cars = state.compareIds.map((id) => state.records.find((r) => r.sku_id === id)).filter(Boolean);
    if (!cars.length) return;

    const fields = [
      ["车型全称", (r) => `<strong>${esc(r.title)}</strong>`],
      ["二手报价", (r) => `<strong style="font-size:16px;color:var(--m4)">${fmt(r.sh_price_wan)} 万</strong>`],
      ["新车指导价", (r) => (r.official_price_wan ? `${fmt(r.official_price_wan)} 万` : esc(r.official_price_text || "-"))],
      ["较新车立省", (r) => (r.discount_wan !== null ? `<strong style="color:var(--good)">${fmt(r.discount_wan)} 万</strong>` : "-")],
      ["残值率", (r) => (r.residual_rate_pct !== null ? `${fmt(r.residual_rate_pct, 1)}%` : "-")],
      ["底盘世代 / 版本", (r) => `${esc(r.generation)} · ${esc(r.trim_level)}`],
      ["发动机", (r) => esc(r.engine_spec)],
      ["最大马力", (r) => `<strong>${esc(r.horsepower)}</strong>`],
      ["驱动形式", (r) => esc(r.drivetrain)],
      ["变速箱", (r) => esc(r.transmission)],
      ["车身形式", (r) => esc(r.body_style)],
      ["年款 / 上牌", (r) => `${r.car_year || "-"}款 · ${esc(r.reg_info || "-")}`],
      ["表显里程", (r) => esc(r.mileage_text || "-")],
      ["过户次数", (r) => `${r.transfer_cnt ?? "-"} 次`],
      ["车源城市 / 类型", (r) => `${esc(r.city || "-")} · ${esc(r.car_source_type || "-")}`],
      ["车源标签", (r) => esc(r.tags || "-")],
    ];

    const headCols = cars
      .map(
        (r) => `
      <td style="vertical-align:top">
        <img src="${esc(r.image_url || FALLBACK_SVG)}" referrerpolicy="no-referrer" style="width:100%;max-width:220px;aspect-ratio:16/10;object-fit:cover;border-radius:8px;margin-bottom:6px" onerror="this.onerror=null;this.src='${FALLBACK_SVG}'"/>
        <div><span class="badge ${modelBadgeClass(r.target_model)}">${esc(r.target_model)}</span></div>
      </td>`
      )
      .join("");

    const rows = fields
      .map(([label, fn]) => `<tr><th>${label}</th>${cars.map((c) => `<td class="num">${fn(c)}</td>`).join("")}</tr>`)
      .join("");

    $("#compare-modal-body").innerHTML = `
      <div style="overflow-x:auto">
        <table class="compare-table">
          <tbody>
            <tr><th>车辆实拍</th>${headCols}</tr>
            ${rows}
          </tbody>
        </table>
      </div>`;

    $("#compare-modal").classList.remove("hidden");
  }

  function exportFilteredCsv() {
    const list = getFilteredListings();
    if (!list.length) {
      alert("当前筛选结果为空，无可导出数据。");
      return;
    }
    const cols = [
      ["target_model", "车型"],
      ["title", "车型标题"],
      ["generation", "底盘世代"],
      ["trim_level", "细分版本"],
      ["engine_spec", "发动机"],
      ["horsepower", "马力"],
      ["drivetrain", "驱动形式"],
      ["transmission", "变速箱"],
      ["body_style", "车身形式"],
      ["car_year", "年款"],
      ["reg_info", "上牌信息"],
      ["mileage_wan_km", "里程(万公里)"],
      ["sh_price_wan", "二手报价(万元)"],
      ["official_price_wan", "新车指导价(万元)"],
      ["residual_rate_pct", "残值率(%)"],
      ["city", "城市"],
      ["transfer_cnt", "过户次数"],
      ["tags", "标签"],
      ["detail_url", "链接"],
    ];
    const csvEscape = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [
      cols.map((c) => csvEscape(c[1])).join(","),
      ...list.map((r) => cols.map((c) => csvEscape(r[c[0]])).join(",")),
    ];
    const blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `dongchedi_filtered_${list.length}cars.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ===== Event Binding =====
  function bindEvents() {
    $$(".nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchPage(btn.dataset.page));
    });
    $("#btn-goto-listings").addEventListener("click", () => switchPage("listings"));
    $("#btn-refresh").addEventListener("click", triggerRefresh);

    // Page 1 controls
    $$("#year-scope-group .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.overview.yearScope = btn.dataset.scope;
        $$("#year-scope-group .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderOverview();
      });
    });

    $("#overview-city-select").addEventListener("change", (e) => {
      state.overview.city = e.target.value;
      renderOverview();
    });

    $$("#range-scale-group .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.overview.rangeScale = btn.dataset.scale;
        $$("#range-scale-group .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderRangeChart(getOverviewRecords());
      });
    });

    $$("#range-mode-group .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.overview.rangeMode = btn.dataset.mode;
        $$("#range-mode-group .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderRangeChart(getOverviewRecords());
      });
    });

    $$("#bucket-mode-group .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.overview.bucketMode = btn.dataset.bmode;
        $$("#bucket-mode-group .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderBucketsChart(getOverviewRecords());
      });
    });

    $$("#trend-metric-group .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.overview.trendMetric = btn.dataset.metric;
        $$("#trend-metric-group .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderTrendChart(getOverviewRecords());
      });
    });

    $$("#trend-series-toggles input").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) state.overview.trendSeries.add(cb.value);
        else state.overview.trendSeries.delete(cb.value);
        renderTrendChart(getOverviewRecords());
      });
    });

    // Page 2 controls
    $$("#list-model-pills .pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.listings.model = btn.dataset.model;
        state.listings.pageNum = 1;
        syncListingFilterInputs();
        renderListings();
      });
    });

    $$("#view-mode-group .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.listings.view = btn.dataset.view;
        syncListingFilterInputs();
        renderListings();
      });
    });

    const onFilterChange = (key, el) => {
      el.addEventListener("input", () => {
        state.listings[key] = el.value;
        state.listings.pageNum = 1;
        renderListings();
      });
    };
    onFilterChange("generation", $("#filter-generation"));
    onFilterChange("drivetrain", $("#filter-drivetrain"));
    onFilterChange("bodyStyle", $("#filter-body"));
    onFilterChange("city", $("#filter-city"));
    onFilterChange("search", $("#filter-search"));
    onFilterChange("priceMin", $("#filter-price-min"));
    onFilterChange("priceMax", $("#filter-price-max"));
    onFilterChange("yearMin", $("#filter-year-min"));
    onFilterChange("yearMax", $("#filter-year-max"));
    onFilterChange("sort", $("#filter-sort"));

    $("#btn-reset-filters").addEventListener("click", () => resetListingFilters(true));
    $("#btn-export-filtered").addEventListener("click", exportFilteredCsv);

    // Compare & Modals
    $("#btn-clear-compare").addEventListener("click", () => {
      state.compareIds = [];
      renderCompareDock();
      if (state.page === "listings") renderListings();
    });
    $("#btn-open-compare").addEventListener("click", openCompareModal);

    $("#detail-modal-close").addEventListener("click", () => $("#detail-modal").classList.add("hidden"));
    $("#compare-modal-close").addEventListener("click", () => $("#compare-modal").classList.add("hidden"));
    $("#detail-modal").addEventListener("click", (e) => {
      if (e.target === $("#detail-modal")) $("#detail-modal").classList.add("hidden");
    });
    $("#compare-modal").addEventListener("click", (e) => {
      if (e.target === $("#compare-modal")) $("#compare-modal").classList.add("hidden");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        $("#detail-modal").classList.add("hidden");
        $("#compare-modal").classList.add("hidden");
      }
    });
  }

  // ===== Init =====
  bindEvents();
  if (window.location.hash === "#listings") {
    state.page = "listings";
    $$(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.page === "listings"));
    $("#page-overview").classList.remove("active");
    $("#page-listings").classList.add("active");
  }
  loadData();
})();
