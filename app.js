(() => {
  "use strict";

  // =========================================================
  // 1. Data & Constants
  // =========================================================
  // Station tuple: [idx, code, name, lng, lat, type(0=hsr,1=conv,2=mixed), prov, hsrCnt, convCnt, destCnt, linesStr]
  const META = window.RAIL_META || {};
  const STATIONS = window.RAIL_STATIONS || [];
  const LINES = window.RAIL_LINES || [];
  const DIRECTS = window.RAIL_DIRECTS || [];
  const GEO = window.GEO_LABELS || { cities: [], mountains: [], waters: [], scenics: [] };

  const STATION_TYPE_META = {
    0: { label: "高铁站", shortLabel: "高铁站", color: "#ef4444", darkColor: "#f87171", badge: "🔴" },
    1: { label: "普速站", shortLabel: "普速站", color: "#2563eb", darkColor: "#60a5fa", badge: "🔵" },
    2: { label: "高铁/普速混合站", shortLabel: "混合站", color: "#9333ea", darkColor: "#c084fc", badge: "🟣" },
  };

  // Station name -> index lookup (first/largest hub wins for duplicates)
  const STATION_BY_NAME = new Map();
  STATIONS.forEach((s) => {
    if (!STATION_BY_NAME.has(s[2])) STATION_BY_NAME.set(s[2], s[0]);
  });

  // =========================================================
  // 2. Application State
  // =========================================================
  const state = {
    engine: "leaflet", // 'leaflet' | 'amap'
    basemapStyle: "clean", // 'clean' | 'amap_std' | 'amap_sat' | 'dark'
    showStationTypes: { 0: true, 1: true, 2: true },
    showLinesHsr: true,
    showLinesConv: true,
    showLabels: {
      cities: true,
      mountains: true,
      waters: true,
      scenics: true,
      stations: true,
    },

    // Selection & Direct Destinations
    selectedStationIdx: null,
    stationHistory: [],
    hoveredStationIdx: null,
    hoveredDestIdx: null,
    destFilter: {
      query: "",
      mode: "all", // 'all' | 'hsr' | 'conv'
      maxMinutes: 0,
      sort: "freq", // 'freq' | 'fast'
    },
    currentDirectMap: new Map(), // destIdx -> [destIdx, hsrCnt, convCnt, minMin]
    filteredDirects: [],

    // Highlighted Railway Line
    activeLineIdx: null,

    // Nearby Probe (Scenic / Custom Point)
    pickMode: false,
    probePoint: null, // { name, lng, lat, radiusKm, tip }
    probeResults: [], // [{ idx, distKm }]

    // Open-Jaw Compare (进出站对比)
    compareA: null, // stationIdx
    compareB: null, // stationIdx
    compareCommon: [], // [{ idx, toA, toB }]
    compareReachA: new Set(),
    compareReachB: new Set(),
    compareCommonSet: new Set(),

    // Screen cache for fast hit-testing
    screenStations: [], // [{ idx, x, y, r }]
    screenScenics: [], // [{ i, x, y }]
  };

  // =========================================================
  // 3. Utilities
  // =========================================================
  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function formatDuration(mins) {
    if (!mins || mins <= 0) return "—";
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h === 0) return `${m}分`;
    if (m === 0) return `${h}小时`;
    return `${h}小时${m}分`;
  }

  function formatDurationShort(mins) {
    if (!mins || mins <= 0) return "";
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h === 0 ? `${m}m` : m === 0 ? `${h}h` : `${h}h${m}m`;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function isDarkVisual() {
    if (state.basemapStyle === "dark" || state.basemapStyle === "amap_sat") return true;
    if (state.engine === "amap") {
      const cfg = loadAmapConfig();
      if (cfg && cfg.style && cfg.style.includes("dark")) return true;
    }
    return false;
  }

  // =========================================================
  // 4. Unified Map Adapter (Leaflet+Amap Tiles OR Native AMap JS API 2.0)
  // =========================================================
  let mapAdapter = null;
  const AMAP_CFG_KEY = "rail_atlas_amap_cfg_v1";

  function loadAmapConfig() {
    try {
      const raw = localStorage.getItem(AMAP_CFG_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function saveAmapConfig(cfg) {
    if (!cfg) localStorage.removeItem(AMAP_CFG_KEY);
    else localStorage.setItem(AMAP_CFG_KEY, JSON.stringify(cfg));
  }

  function createLeafletAdapter(initialCenter, initialZoom, styleId) {
    const container = document.getElementById("map");
    container.innerHTML = "";
    container.className = "";

    const map = L.map("map", {
      center: [initialCenter[1], initialCenter[0]],
      zoom: initialZoom,
      minZoom: 4,
      maxZoom: 16,
      zoomControl: false,
      preferCanvas: true,
      worldCopyJump: false,
    });

    const tileConfigs = {
      clean: {
        // Amap ltype=3: background (land/mountains/rivers/parks) + roads/railways, ZERO commercial POIs!
        url: "https://wprd0{s}.is.autonavi.com/appmaptile?x={x}&y={y}&z={z}&lang=zh_cn&size=1&scl=1&style=7&ltype=3",
        subdomains: ["1", "2", "3", "4"],
        attribution: "高德纯净底图 (已屏蔽商业POI) · 12306/GTFS 铁路数据",
        mapClass: "clean-soft",
      },
      amap_std: {
        url: "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
        subdomains: ["1", "2", "3", "4"],
        attribution: "高德标准地图 · 12306/GTFS 铁路数据",
        mapClass: "",
      },
      amap_sat: {
        url: "https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}",
        subdomains: ["1", "2", "3", "4"],
        attribution: "高德卫星影像 · 12306/GTFS 铁路数据",
        mapClass: "",
      },
      dark: {
        url: "https://wprd0{s}.is.autonavi.com/appmaptile?x={x}&y={y}&z={z}&lang=zh_cn&size=1&scl=1&style=7&ltype=3",
        subdomains: ["1", "2", "3", "4"],
        attribution: "高德暗夜纯净底图 · 12306/GTFS 铁路数据",
        mapClass: "dark-filter",
      },
    };

    let currentTileLayer = null;
    function applyStyle(sid) {
      const cfg = tileConfigs[sid] || tileConfigs.clean;
      if (currentTileLayer) map.removeLayer(currentTileLayer);
      container.className = cfg.mapClass;
      currentTileLayer = L.tileLayer(cfg.url, {
        subdomains: cfg.subdomains,
        maxZoom: 16,
        minZoom: 4,
        attribution: cfg.attribution,
        crossOrigin: true,
      }).addTo(map);
    }

    applyStyle(styleId);

    // Event forwarding
    let viewportCbs = [];
    let moveCbs = [];
    let clickCbs = [];
    let ctxCbs = [];

    const fireViewport = () => viewportCbs.forEach((fn) => fn());
    map.on("move zoom resize viewreset zoomanim", fireViewport);

    map.on("mousemove", (e) => {
      const pt = map.latLngToContainerPoint(e.latlng);
      moveCbs.forEach((fn) => fn(pt.x, pt.y, e.latlng.lng, e.latlng.lat, e.originalEvent));
    });

    map.on("click", (e) => {
      const pt = map.latLngToContainerPoint(e.latlng);
      clickCbs.forEach((fn) => fn(pt.x, pt.y, e.latlng.lng, e.latlng.lat));
    });

    map.on("contextmenu", (e) => {
      e.originalEvent.preventDefault();
      const pt = map.latLngToContainerPoint(e.latlng);
      ctxCbs.forEach((fn) => fn(pt.x, pt.y, e.latlng.lng, e.latlng.lat));
    });

    return {
      kind: "leaflet",
      lngLatToPoint(lng, lat) {
        const pt = map.latLngToContainerPoint([lat, lng]);
        return { x: pt.x, y: pt.y };
      },
      pointToLngLat(x, y) {
        const ll = map.containerPointToLatLng([x, y]);
        return { lng: ll.lng, lat: ll.lat };
      },
      getZoom() {
        return map.getZoom();
      },
      getCenter() {
        const c = map.getCenter();
        return [c.lng, c.lat];
      },
      setView(lng, lat, zoom) {
        map.flyTo([lat, lng], zoom != null ? zoom : Math.max(map.getZoom(), 8), {
          duration: 0.6,
        });
      },
      fitBounds(lngLatList) {
        if (!lngLatList.length) return;
        const bounds = L.latLngBounds(lngLatList.map(([lng, lat]) => [lat, lng]));
        map.fitBounds(bounds, { paddingTopLeft: [375, 50], paddingBottomRight: [390, 80], maxZoom: 10 });
      },
      zoomIn() {
        map.zoomIn();
      },
      zoomOut() {
        map.zoomOut();
      },
      setBasemapStyle(sid) {
        applyStyle(sid);
      },
      onViewportChange(fn) {
        viewportCbs.push(fn);
      },
      onMouseMove(fn) {
        moveCbs.push(fn);
      },
      onClick(fn) {
        clickCbs.push(fn);
      },
      onContextMenu(fn) {
        ctxCbs.push(fn);
      },
      destroy() {
        map.remove();
      },
    };
  }

  function loadAmapScript(key, securityJsCode) {
    return new Promise((resolve, reject) => {
      if (window.AMap && window.__AMAP_LOADED_KEY === key) {
        resolve(window.AMap);
        return;
      }
      window._AMapSecurityConfig = { securityJsCode: securityJsCode || "" };
      const script = document.createElement("script");
      script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(key)}`;
      script.async = true;
      script.onload = () => {
        if (window.AMap) {
          window.__AMAP_LOADED_KEY = key;
          resolve(window.AMap);
        } else {
          reject(new Error("AMap 脚本加载后未初始化"));
        }
      };
      script.onerror = () => reject(new Error("高德 JS API 2.0 加载失败，请检查 Key 与网络"));
      document.head.appendChild(script);
    });
  }

  async function createAmapAdapter(cfg, initialCenter, initialZoom) {
    await loadAmapScript(cfg.key, cfg.secret);
    const container = document.getElementById("map");
    container.innerHTML = "";
    container.className = "";

    const styleVal = cfg.style || "amap://styles/whitesmoke";
    const isCustomStyle = cfg.isCustomStyle;
    // When using standard preset style, hide 'point' & 'building' to eliminate commercial POIs while keeping bg (rivers/mountains) & roads!
    const features = isCustomStyle ? ["bg", "road", "point"] : ["bg", "road"];

    const map = new window.AMap.Map("map", {
      zoom: initialZoom,
      center: initialCenter,
      mapStyle: styleVal,
      features,
      viewMode: "2D",
      showLabel: isCustomStyle,
    });

    let satLayer = null;
    let viewportCbs = [];
    let moveCbs = [];
    let clickCbs = [];
    let ctxCbs = [];

    const fireViewport = () => viewportCbs.forEach((fn) => fn());
    map.on("mapmove", fireViewport);
    map.on("zoomchange", fireViewport);
    map.on("resize", fireViewport);
    map.on("complete", fireViewport);

    map.on("mousemove", (e) => {
      const pt = map.lngLatToContainer(e.lnglat);
      moveCbs.forEach((fn) => fn(pt.x, pt.y, e.lnglat.lng, e.lnglat.lat, e.originEvent));
    });

    map.on("click", (e) => {
      const pt = map.lngLatToContainer(e.lnglat);
      clickCbs.forEach((fn) => fn(pt.x, pt.y, e.lnglat.lng, e.lnglat.lat));
    });

    map.on("rightclick", (e) => {
      const pt = map.lngLatToContainer(e.lnglat);
      ctxCbs.forEach((fn) => fn(pt.x, pt.y, e.lnglat.lng, e.lnglat.lat));
    });

    return {
      kind: "amap",
      lngLatToPoint(lng, lat) {
        const pt = map.lngLatToContainer(new window.AMap.LngLat(lng, lat));
        return { x: pt.x, y: pt.y };
      },
      pointToLngLat(x, y) {
        const ll = map.containerToLngLat(new window.AMap.Pixel(x, y));
        return { lng: ll.lng, lat: ll.lat };
      },
      getZoom() {
        return map.getZoom();
      },
      getCenter() {
        const c = map.getCenter();
        return [c.lng, c.lat];
      },
      setView(lng, lat, zoom) {
        map.setZoomAndCenter(zoom != null ? zoom : Math.max(map.getZoom(), 8), [lng, lat], false, 500);
      },
      fitBounds(lngLatList) {
        if (!lngLatList.length) return;
        let minLng = 999,
          maxLng = -999,
          minLat = 999,
          maxLat = -999;
        lngLatList.forEach(([lng, lat]) => {
          if (lng < minLng) minLng = lng;
          if (lng > maxLng) maxLng = lng;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        });
        const bounds = new window.AMap.Bounds([minLng, minLat], [maxLng, maxLat]);
        map.setBounds(bounds, false, [60, 390, 80, 375]);
      },
      zoomIn() {
        map.zoomIn();
      },
      zoomOut() {
        map.zoomOut();
      },
      setBasemapStyle(sid) {
        if (satLayer) {
          map.remove(satLayer);
          satLayer = null;
        }
        if (sid === "amap_sat") {
          satLayer = new window.AMap.TileLayer.Satellite();
          map.add(satLayer);
        } else if (sid === "dark") {
          map.setMapStyle("amap://styles/darkblue");
          map.setFeatures(["bg", "road"]);
        } else if (sid === "amap_std") {
          map.setMapStyle("amap://styles/normal");
          map.setFeatures(["bg", "road", "point"]);
        } else {
          map.setMapStyle(styleVal);
          map.setFeatures(features);
        }
      },
      onViewportChange(fn) {
        viewportCbs.push(fn);
      },
      onMouseMove(fn) {
        moveCbs.push(fn);
      },
      onClick(fn) {
        clickCbs.push(fn);
      },
      onContextMenu(fn) {
        ctxCbs.push(fn);
      },
      destroy() {
        map.destroy();
      },
    };
  }

  // =========================================================
  // 5. High-DPI Canvas Renderer
  // =========================================================
  const canvas = document.getElementById("rail-canvas");
  const ctx = canvas.getContext("2d");
  let renderPending = false;
  let pulsePhase = 0;

  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
  }

  function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
      renderPending = false;
      render();
    });
  }

  function drawQuadraticArc(x1, y1, x2, y2, curveDir) {
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dist = Math.hypot(dx, dy);
    const offset = Math.min(dist * 0.18, 95) * (curveDir || 1);
    const cx = mx - (dy / (dist || 1)) * offset;
    const cy = my + (dx / (dist || 1)) * offset;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.quadraticCurveTo(cx, cy, x2, y2);
    ctx.stroke();
    return { cx, cy };
  }

  function render() {
    if (!mapAdapter) return;
    resizeCanvas();
    const dpr = window.devicePixelRatio || 1;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const zoom = mapAdapter.getZoom();
    const dark = isDarkVisual();

    document.getElementById("zoom-indicator").textContent = `缩放 Z${Math.round(zoom)}`;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    // Pre-project all stations once per frame
    const projX = new Float32Array(STATIONS.length);
    const projY = new Float32Array(STATIONS.length);
    for (let i = 0; i < STATIONS.length; i++) {
      const s = STATIONS[i];
      const pt = mapAdapter.lngLatToPoint(s[3], s[4]);
      projX[i] = pt.x;
      projY[i] = pt.y;
    }

    const hasSelection = state.selectedStationIdx !== null;
    const hasCompare = state.compareA !== null && state.compareB !== null;
    const hasActiveLine = state.activeLineIdx !== null;

    // -----------------------------------------
    // LAYER 1: Railway Lines (HSR & Conventional)
    // -----------------------------------------
    const lineDimFactor = hasSelection || hasCompare || hasActiveLine ? 0.25 : 1.0;

    if (state.showLinesConv) {
      ctx.save();
      ctx.strokeStyle = dark
        ? `rgba(56, 189, 248, ${0.42 * lineDimFactor})`
        : `rgba(2, 132, 199, ${0.42 * lineDimFactor})`;
      ctx.lineWidth = zoom >= 8 ? 1.8 : zoom >= 6 ? 1.3 : 1.0;
      ctx.setLineDash(zoom >= 7 ? [6, 3] : [4, 2]);
      ctx.beginPath();
      for (let i = 0; i < LINES.length; i++) {
        const ln = LINES[i];
        if (ln[1] !== 1) continue;
        const idxs = ln[2];
        for (let k = 0; k < idxs.length; k++) {
          const si = idxs[k];
          if (k === 0) ctx.moveTo(projX[si], projY[si]);
          else ctx.lineTo(projX[si], projY[si]);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    if (state.showLinesHsr) {
      ctx.save();
      ctx.strokeStyle = dark
        ? `rgba(251, 146, 60, ${0.65 * lineDimFactor})`
        : `rgba(234, 88, 12, ${0.58 * lineDimFactor})`;
      ctx.lineWidth = zoom >= 8 ? 2.4 : zoom >= 6 ? 1.8 : 1.3;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      for (let i = 0; i < LINES.length; i++) {
        const ln = LINES[i];
        if (ln[1] !== 0) continue;
        const idxs = ln[2];
        for (let k = 0; k < idxs.length; k++) {
          const si = idxs[k];
          if (k === 0) ctx.moveTo(projX[si], projY[si]);
          else ctx.lineTo(projX[si], projY[si]);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // Active Highlighted Railway Line
    if (hasActiveLine && LINES[state.activeLineIdx]) {
      const ln = LINES[state.activeLineIdx];
      const idxs = ln[2];
      const isHsr = ln[1] === 0;
      ctx.save();
      ctx.strokeStyle = isHsr ? "rgba(239, 68, 68, 0.28)" : "rgba(37, 99, 235, 0.28)";
      ctx.lineWidth = 10;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      idxs.forEach((si, k) => (k === 0 ? ctx.moveTo(projX[si], projY[si]) : ctx.lineTo(projX[si], projY[si])));
      ctx.stroke();

      ctx.strokeStyle = isHsr ? "#ef4444" : "#2563eb";
      ctx.lineWidth = 3.5;
      ctx.stroke();
      ctx.restore();
    }

    // -----------------------------------------
    // LAYER 2: Nearby Probe Circle & Spokes
    // -----------------------------------------
    if (state.probePoint) {
      const p = state.probePoint;
      const centerPt = mapAdapter.lngLatToPoint(p.lng, p.lat);
      // Approximate pixel radius for p.radiusKm using 1 deg lat ≈ 111.32 km
      const edgePt = mapAdapter.lngLatToPoint(p.lng, p.lat + p.radiusKm / 111.32);
      const radPx = Math.max(12, Math.abs(centerPt.y - edgePt.y));

      ctx.save();
      ctx.fillStyle = "rgba(15, 118, 110, 0.09)";
      ctx.strokeStyle = "rgba(15, 118, 110, 0.72)";
      ctx.lineWidth = 2;
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      ctx.arc(centerPt.x, centerPt.y, radPx, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);

      // Draw spokes to top 10 closest stations
      state.probeResults.slice(0, 10).forEach((item) => {
        ctx.strokeStyle = "rgba(15, 118, 110, 0.35)";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(centerPt.x, centerPt.y);
        ctx.lineTo(projX[item.idx], projY[item.idx]);
        ctx.stroke();
      });

      // Center marker
      ctx.fillStyle = "#0f766e";
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(centerPt.x, centerPt.y, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // -----------------------------------------
    // LAYER 3: Direct Destination Arcs / Open-Jaw Compare Arcs
    // -----------------------------------------
    if (hasCompare) {
      const ax = projX[state.compareA];
      const ay = projY[state.compareA];
      const bx = projX[state.compareB];
      const by = projY[state.compareB];

      // Draw arcs from common reachable cities to both A and B (limit top 80 for crispness)
      ctx.save();
      state.compareCommon.slice(0, 80).forEach((item) => {
        const cx = projX[item.idx];
        const cy = projY[item.idx];
        ctx.strokeStyle = dark ? "rgba(248, 113, 113, 0.36)" : "rgba(239, 68, 68, 0.28)";
        ctx.lineWidth = 1.3;
        drawQuadraticArc(cx, cy, ax, ay, 1);
        ctx.strokeStyle = dark ? "rgba(56, 189, 248, 0.36)" : "rgba(2, 132, 199, 0.28)";
        drawQuadraticArc(cx, cy, bx, by, -1);
      });
      ctx.restore();
    } else if (hasSelection) {
      const ox = projX[state.selectedStationIdx];
      const oy = projY[state.selectedStationIdx];

      ctx.save();
      const maxArcs = Math.min(state.filteredDirects.length, 320);
      for (let i = 0; i < maxArcs; i++) {
        const [destIdx, hc, cc] = state.filteredDirects[i];
        const dx = projX[destIdx];
        const dy = projY[destIdx];
        const isHighlighted = destIdx === state.hoveredDestIdx || destIdx === state.hoveredStationIdx;
        if (isHighlighted) continue; // draw hovered arc on top later

        const hasH = hc > 0;
        const hasC = cc > 0;
        const alpha = state.filteredDirects.length > 150 ? 0.32 : 0.48;
        if (hasH && hasC) {
          ctx.strokeStyle = dark ? `rgba(192, 132, 252, ${alpha})` : `rgba(147, 51, 234, ${alpha})`;
        } else if (hasH) {
          ctx.strokeStyle = dark ? `rgba(248, 113, 113, ${alpha})` : `rgba(239, 68, 68, ${alpha})`;
        } else {
          ctx.strokeStyle = dark ? `rgba(96, 165, 250, ${alpha})` : `rgba(37, 99, 235, ${alpha})`;
        }
        ctx.lineWidth = Math.min(2.2, 0.9 + Math.log10((hc + cc) + 1) * 0.7);
        drawQuadraticArc(ox, oy, dx, dy, destIdx % 2 === 0 ? 1 : -1);
      }

      // Highlighted Hovered Direct Arc
      const hlIdx = state.hoveredDestIdx !== null ? state.hoveredDestIdx : state.hoveredStationIdx;
      if (hlIdx !== null && state.currentDirectMap.has(hlIdx)) {
        const entry = state.currentDirectMap.get(hlIdx);
        const dx = projX[hlIdx];
        const dy = projY[hlIdx];
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 3.4;
        const ctrl = drawQuadraticArc(ox, oy, dx, dy, hlIdx % 2 === 0 ? 1 : -1);

        // Midpoint duration badge
        const durText = formatDurationShort(entry[3]);
        if (durText) {
          const midX = 0.25 * ox + 0.5 * ctrl.cx + 0.25 * dx;
          const midY = 0.25 * oy + 0.5 * ctrl.cy + 0.25 * dy;
          ctx.font = "700 11px sans-serif";
          const tw = ctx.measureText(durText).width + 12;
          ctx.fillStyle = "#0f172a";
          ctx.beginPath();
          ctx.roundRect(midX - tw / 2, midY - 10, tw, 20, 10);
          ctx.fill();
          ctx.fillStyle = "#fde68a";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(durText, midX, midY);
        }
      }
      ctx.restore();
    }

    // -----------------------------------------
    // LAYER 4: Railway Stations (3,285 stations!)
    // -----------------------------------------
    const activeLineSet =
      hasActiveLine && LINES[state.activeLineIdx] ? new Set(LINES[state.activeLineIdx][2]) : null;
    const filteredDirectSet = hasSelection
      ? new Set(state.filteredDirects.map((d) => d[0]))
      : null;

    const screenStations = [];
    // Draw from lowest importance (end of STATIONS) to highest (index 0) so major hubs stay on top
    for (let i = STATIONS.length - 1; i >= 0; i--) {
      const s = STATIONS[i];
      const stype = s[5];
      if (!state.showStationTypes[stype]) continue;

      const x = projX[i];
      const y = projY[i];
      if (x < -20 || x > W + 20 || y < -20 || y > H + 20) continue;

      const totalTrains = s[7] + s[8];
      const isSelected = i === state.selectedStationIdx;
      const isHovered = i === state.hoveredStationIdx || i === state.hoveredDestIdx;
      const isCompareEnd = i === state.compareA || i === state.compareB;
      const isCompareCommon = hasCompare && state.compareCommonSet.has(i);
      const isReachable = hasSelection && filteredDirectSet.has(i);
      const isOnActiveLine = activeLineSet && activeLineSet.has(i);

      // Base radius by zoom & volume
      let baseR = zoom < 6 ? 2.5 : zoom < 8 ? 3.5 : zoom < 10 ? 4.6 : 5.6;
      if (totalTrains >= 150) baseR += 2.2;
      else if (totalTrains >= 40) baseR += 1.1;
      if (stype === 2) baseR += 0.4; // slight boost for mixed hubs

      // Dimming logic when focusing on a station / compare / line
      let alpha = 1.0;
      if (hasCompare) {
        if (!isCompareEnd && !isCompareCommon) alpha = 0.16;
      } else if (hasSelection) {
        if (!isSelected && !isReachable && !isHovered) alpha = 0.18;
      } else if (hasActiveLine) {
        if (!isOnActiveLine) alpha = 0.22;
      }

      if (isSelected || isCompareEnd) baseR = Math.max(baseR + 3, 8.5);
      else if (isHovered || isCompareCommon || isOnActiveLine) baseR += 1.6;

      screenStations.push({ idx: i, x, y, r: Math.max(baseR + 4, 9) });

      ctx.save();
      ctx.globalAlpha = alpha;

      // Pulsing ring for selected or compare endpoints
      if (isSelected || isCompareEnd) {
        const ringColor =
          i === state.compareA ? "#ef4444" : i === state.compareB ? "#0284c7" : "#f59e0b";
        ctx.strokeStyle = ringColor;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(x, y, baseR + 5 + Math.sin(pulsePhase) * 2.5, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Common hub golden halo in Open-Jaw compare mode
      if (isCompareCommon) {
        ctx.fillStyle = "rgba(245, 158, 11, 0.32)";
        ctx.beginPath();
        ctx.arc(x, y, baseR + 4.5, 0, Math.PI * 2);
        ctx.fill();
      }

      const meta = STATION_TYPE_META[stype];
      ctx.fillStyle = dark ? meta.darkColor : meta.color;
      ctx.beginPath();
      ctx.arc(x, y, baseR, 0, Math.PI * 2);
      ctx.fill();

      // White / dark stroke border for crisp legibility
      if (zoom >= 6 || totalTrains >= 40 || isSelected || isReachable || isHovered || isCompareCommon) {
        ctx.strokeStyle = isHovered ? "#f59e0b" : dark ? "#0f172a" : "#ffffff";
        ctx.lineWidth = isSelected || isHovered ? 2.4 : zoom >= 8 ? 1.5 : 1.0;
        ctx.stroke();
      }
      ctx.restore();
    }
    state.screenStations = screenStations;

    // -----------------------------------------
    // LAYER 5: Cartographic Labels (Collision-Avoidant!)
    // -----------------------------------------
    const isDesktop = W > 768;
    const leftSafe = isDesktop && !document.body.classList.contains("left-collapsed") ? 372 : 8;
    const rightSafe = isDesktop && !document.getElementById("right-drawer").classList.contains("hidden") ? W - 392 : W - 8;
    const placedBoxes = [];
    function canPlaceBox(x, y, w, h) {
      if (x < leftSafe || y < 8 || x + w > rightSafe || y + h > H - 48) return false;
      for (let i = 0; i < placedBoxes.length; i++) {
        const b = placedBoxes[i];
        if (x < b.x + b.w && x + w > b.x && y < b.y + b.h && y + h > b.y) return false;
      }
      placedBoxes.push({ x, y, w, h });
      return true;
    }

    function drawPillBadge(text, cx, cy, bg, fg) {
      ctx.font = "800 12.5px sans-serif";
      const tw = ctx.measureText(text).width + 14;
      const bx = Math.max(leftSafe, Math.min(rightSafe - tw, cx - tw / 2));
      const by = cy - 28;
      placedBoxes.push({ x: bx - 2, y: by - 2, w: tw + 4, h: 24 });
      ctx.fillStyle = bg;
      ctx.beginPath();
      ctx.roundRect(bx, by, tw, 20, 6);
      ctx.fill();
      ctx.fillStyle = fg;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, bx + tw / 2, by + 10);
    }

    function drawHaloText(text, x, y, font, fill, halo, align = "center") {
      ctx.font = font;
      ctx.textAlign = align;
      ctx.textBaseline = "middle";
      ctx.lineWidth = 3.2;
      ctx.lineJoin = "round";
      ctx.strokeStyle = halo;
      ctx.strokeText(text, x, y);
      ctx.fillStyle = fill;
      ctx.fillText(text, x, y);
    }

    const haloColor = dark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.92)";

    // 5a. Priority Labels: Selected station / Compare A&B
    if (state.selectedStationIdx !== null) {
      const s = STATIONS[state.selectedStationIdx];
      drawPillBadge(`${s[2]}站`, projX[state.selectedStationIdx], projY[state.selectedStationIdx], "#0f172a", "#ffffff");
    }

    if (state.compareA !== null) {
      const s = STATIONS[state.compareA];
      drawPillBadge(`进 · ${s[2]}`, projX[state.compareA], projY[state.compareA], "#dc2626", "#ffffff");
    }
    if (state.compareB !== null) {
      const s = STATIONS[state.compareB];
      drawPillBadge(`出 · ${s[2]}`, projX[state.compareB], projY[state.compareB], "#0284c7", "#ffffff");
    }

    // 5b. Tier-1 Major Cities first (so Beijing/Shanghai/Guangzhou/Chengdu are always visible at national zoom)
    if (state.showLabels.cities) {
      for (let i = 0; i < GEO.cities.length; i++) {
        const [name, lng, lat, level] = GEO.cities[i];
        if (level !== 1) continue;
        const pt = mapAdapter.lngLatToPoint(lng, lat);
        if (pt.x < leftSafe || pt.x > rightSafe || pt.y < 8 || pt.y > H - 48) continue;
        const font = "700 12.5px sans-serif";
        ctx.font = font;
        const tw = ctx.measureText(name).width + 6;
        if (canPlaceBox(pt.x - tw / 2, pt.y - 8, tw, 16)) {
          drawHaloText(name, pt.x, pt.y, font, dark ? "#f8fafc" : "#0f172a", haloColor);
        }
      }
    }

    // 5c. Scenic Spots Badges (toggleable)
    const screenScenics = [];
    if (state.showLabels.scenics && zoom >= 5) {
      for (let i = 0; i < GEO.scenics.length; i++) {
        const sc = GEO.scenics[i];
        const pt = mapAdapter.lngLatToPoint(sc[2], sc[3]);
        if (pt.x < -10 || pt.x > W + 10 || pt.y < -10 || pt.y > H + 10) continue;
        screenScenics.push({ i, x: pt.x, y: pt.y });

        // Small emerald diamond icon
        ctx.save();
        ctx.fillStyle = dark ? "#2dd4bf" : "#0f766e";
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y - 5);
        ctx.lineTo(pt.x + 5, pt.y);
        ctx.lineTo(pt.x, pt.y + 5);
        ctx.lineTo(pt.x - 5, pt.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();

        const font = "600 11px sans-serif";
        ctx.font = font;
        const tw = ctx.measureText(sc[0]).width + 6;
        if (canPlaceBox(pt.x + 7, pt.y - 7, tw, 14)) {
          drawHaloText(sc[0], pt.x + 7, pt.y, font, dark ? "#5eead4" : "#0f766e", haloColor, "left");
        }
      }
    }
    state.screenScenics = screenScenics;

    // 5d. Tier-2 & Tier-3 Prefecture Cities & Counties Labels
    if (state.showLabels.cities) {
      for (let i = 0; i < GEO.cities.length; i++) {
        const [name, lng, lat, level] = GEO.cities[i];
        if (level === 1) continue;
        if (level === 2 && zoom < 5.6) continue;
        if (level === 3 && zoom < 7.2) continue;
        const pt = mapAdapter.lngLatToPoint(lng, lat);
        if (pt.x < leftSafe || pt.x > rightSafe || pt.y < 8 || pt.y > H - 48) continue;
        const font = level === 2 ? "600 11.5px sans-serif" : "500 10.5px sans-serif";
        ctx.font = font;
        const tw = ctx.measureText(name).width + 6;
        if (canPlaceBox(pt.x - tw / 2, pt.y - 8, tw, 16)) {
          const col = dark
            ? "#cbd5e1"
            : level === 2
            ? "#334155"
            : "#475569";
          drawHaloText(name, pt.x, pt.y, font, col, haloColor);
        }
      }
    }

    // 5d. Mountains & Mountain Ranges (山川)
    if (state.showLabels.mountains) {
      for (let i = 0; i < GEO.mountains.length; i++) {
        const [name, lng, lat, level] = GEO.mountains[i];
        if (level === 2 && zoom < 5.8) continue;
        const pt = mapAdapter.lngLatToPoint(lng, lat);
        if (pt.x < 0 || pt.x > W || pt.y < 0 || pt.y > H) continue;
        const text = `▲ ${name}`;
        const font = level === 1 ? "italic 600 11.5px serif" : "italic 600 10.5px serif";
        ctx.font = font;
        const tw = ctx.measureText(text).width + 6;
        if (canPlaceBox(pt.x - tw / 2, pt.y - 7, tw, 15)) {
          drawHaloText(text, pt.x, pt.y, font, dark ? "#fcd34d" : "#78532a", haloColor);
        }
      }
    }

    // 5e. Rivers & Lakes (河流湖泊)
    if (state.showLabels.waters) {
      for (let i = 0; i < GEO.waters.length; i++) {
        const [name, lng, lat, level] = GEO.waters[i];
        if (level === 2 && zoom < 5.8) continue;
        const pt = mapAdapter.lngLatToPoint(lng, lat);
        if (pt.x < 0 || pt.x > W || pt.y < 0 || pt.y > H) continue;
        const font = level === 1 ? "italic 600 11.5px serif" : "italic 500 10.5px serif";
        ctx.font = font;
        const tw = ctx.measureText(name).width + 6;
        if (canPlaceBox(pt.x - tw / 2, pt.y - 7, tw, 15)) {
          drawHaloText(name, pt.x, pt.y, font, dark ? "#7dd3fc" : "#0369a1", haloColor);
        }
      }
    }

    // 5f. Railway Station Names (smart zoom-tiered + priority for reachable / active line / nearby probe)
    if (state.showLabels.stations && zoom >= 5.5) {
      const probeSet = state.probePoint ? new Set(state.probeResults.slice(0, 15).map((r) => r.idx)) : null;
      const font = zoom >= 9 ? "600 11px sans-serif" : "600 10.5px sans-serif";
      ctx.font = font;

      // Priority pass first (reachable / compare common / active line / probe results)
      for (let i = 0; i < STATIONS.length; i++) {
        const s = STATIONS[i];
        if (!state.showStationTypes[s[5]]) continue;
        const isPriority =
          (hasSelection && filteredDirectSet.has(i)) ||
          (hasCompare && state.compareCommonSet.has(i)) ||
          (activeLineSet && activeLineSet.has(i)) ||
          (probeSet && probeSet.has(i));
        if (!isPriority) continue;

        const x = projX[i];
        const y = projY[i];
        if (x < 0 || x > W || y < 0 || y > H) continue;
        const tw = ctx.measureText(s[2]).width + 4;
        if (canPlaceBox(x + 7, y - 7, tw, 14)) {
          const meta = STATION_TYPE_META[s[5]];
          drawHaloText(s[2], x + 7, y, font, dark ? meta.darkColor : meta.color, haloColor, "left");
        }
      }

      // General station labels when zoomed in
      const minTrainsForLabel = zoom >= 10 ? 0 : zoom >= 8.5 ? 6 : zoom >= 7.2 ? 35 : 160;
      for (let i = 0; i < STATIONS.length; i++) {
        const s = STATIONS[i];
        if (!state.showStationTypes[s[5]]) continue;
        if (s[7] + s[8] < minTrainsForLabel) continue;
        const x = projX[i];
        const y = projY[i];
        if (x < 0 || x > W || y < 0 || y > H) continue;
        const tw = ctx.measureText(s[2]).width + 4;
        if (canPlaceBox(x + 7, y - 7, tw, 14)) {
          const meta = STATION_TYPE_META[s[5]];
          drawHaloText(s[2], x + 7, y, font, dark ? meta.darkColor : meta.color, haloColor, "left");
        }
      }
    }

    ctx.restore();
  }

  // Gentle pulse animation only when a station or compare endpoint is active
  setInterval(() => {
    if (state.selectedStationIdx !== null || state.compareA !== null || state.compareB !== null) {
      pulsePhase = (pulsePhase + 0.22) % (Math.PI * 2);
      scheduleRender();
    }
  }, 90);

  // =========================================================
  // 6. Hit-Testing & Map Interactions
  // =========================================================
  const tooltipEl = document.getElementById("map-tooltip");

  function findStationAt(x, y) {
    // screenStations was drawn from low->high priority; iterate backwards to pick topmost hub first
    let best = null;
    let bestDist = Infinity;
    for (let i = state.screenStations.length - 1; i >= 0; i--) {
      const item = state.screenStations[i];
      const d = Math.hypot(item.x - x, item.y - y);
      if (d <= item.r && d < bestDist) {
        bestDist = d;
        best = item.idx;
      }
    }
    return best;
  }

  function findScenicAt(x, y) {
    for (let i = 0; i < state.screenScenics.length; i++) {
      const item = state.screenScenics[i];
      if (Math.hypot(item.x - x, item.y - y) <= 10) return item.i;
    }
    return null;
  }

  function handleMapMouseMove(x, y, lng, lat, origEvent) {
    const mapEl = document.getElementById("map");
    if (state.pickMode) {
      mapEl.style.cursor = "crosshair";
      tooltipEl.classList.add("hidden");
      return;
    }

    const hitStation = findStationAt(x, y);
    if (hitStation !== state.hoveredStationIdx) {
      state.hoveredStationIdx = hitStation;
      scheduleRender();
    }

    if (hitStation !== null) {
      mapEl.style.cursor = "pointer";
      const s = STATIONS[hitStation];
      const meta = STATION_TYPE_META[s[5]];
      let extraHtml = "";
      if (state.selectedStationIdx !== null && state.selectedStationIdx !== hitStation) {
        const directInfo = state.currentDirectMap.get(hitStation);
        const selName = STATIONS[state.selectedStationIdx][2];
        if (directInfo) {
          extraHtml = `<div class="tt-sub" style="color:#fde68a;font-weight:600;">✓ ${escapeHtml(selName)}直达：最快 ${formatDuration(directInfo[3])}（高铁${directInfo[1]}班 / 普速${directInfo[2]}班）</div>`;
        } else {
          extraHtml = `<div class="tt-sub" style="color:#94a3b8;">× 与 ${escapeHtml(selName)} 无直达列车</div>`;
        }
      }
      tooltipEl.innerHTML = `
        <div class="tt-title">${meta.badge} ${escapeHtml(s[2])}站 <span style="font-weight:400;font-size:11px;color:#94a3b8;">${escapeHtml(s[6])}</span></div>
        <div class="tt-sub">${meta.label} · 直达全国 <b>${s[9]}</b> 站</div>
        <div class="tt-sub">高铁/动车 ${s[7]} 班 · 普速 ${s[8]} 班</div>
        ${extraHtml}
      `;
      showTooltipAt(x, y);
      return;
    }

    const hitScenic = findScenicAt(x, y);
    if (hitScenic !== null) {
      mapEl.style.cursor = "pointer";
      const sc = GEO.scenics[hitScenic];
      tooltipEl.innerHTML = `
        <div class="tt-title">◆ ${escapeHtml(sc[0])}</div>
        <div class="tt-sub">${escapeHtml(sc[1])} · 点击探测周边 ${sc[4]}km 内落脚火车站</div>
      `;
      showTooltipAt(x, y);
      return;
    }

    mapEl.style.cursor = "";
    tooltipEl.classList.add("hidden");
  }

  function showTooltipAt(x, y) {
    tooltipEl.classList.remove("hidden");
    const pad = 14;
    const rect = tooltipEl.getBoundingClientRect();
    let left = x + pad;
    let top = y + pad;
    if (left + rect.width > window.innerWidth - 10) left = x - rect.width - pad;
    if (top + rect.height > window.innerHeight - 10) top = y - rect.height - pad;
    tooltipEl.style.left = `${left}px`;
    tooltipEl.style.top = `${top}px`;
  }

  function handleMapClick(x, y, lng, lat) {
    if (state.pickMode) {
      setPickMode(false);
      runNearbyProbe({
        name: `自定义景点 (${lat.toFixed(3)}, ${lng.toFixed(3)})`,
        lng,
        lat,
        radiusKm: Number(document.getElementById("probe-radius-slider").value) || 80,
        tip: "点击下方任意车站可立刻查看其全国直达网络",
      });
      switchTab("scenic");
      return;
    }

    const hitStation = findStationAt(x, y);
    if (hitStation !== null) {
      selectStation(hitStation, true);
      return;
    }

    const hitScenic = findScenicAt(x, y);
    if (hitScenic !== null) {
      probeScenicByIndex(hitScenic);
      return;
    }
  }

  function handleMapContextMenu(x, y, lng, lat) {
    runNearbyProbe({
      name: `地图选点 (${lat.toFixed(3)}°N, ${lng.toFixed(3)}°E)`,
      lng,
      lat,
      radiusKm: Number(document.getElementById("probe-radius-slider").value) || 80,
      tip: "右键任意地点即可快速探测周边落脚火车站",
    });
    switchTab("scenic");
  }

  // =========================================================
  // 7. Station Selection & Direct Destinations Drawer
  // =========================================================
  function selectStation(idx, pushHistory = true, flyTo = false) {
    if (idx == null || !STATIONS[idx]) return;
    if (pushHistory && state.selectedStationIdx !== null && state.selectedStationIdx !== idx) {
      state.stationHistory.push(state.selectedStationIdx);
      if (state.stationHistory.length > 20) state.stationHistory.shift();
    }

    // Exit compare mode highlight so direct arcs are crystal clear
    state.selectedStationIdx = idx;
    state.hoveredDestIdx = null;

    const rawDirects = DIRECTS[idx] || [];
    state.currentDirectMap = new Map();
    rawDirects.forEach((d) => state.currentDirectMap.set(d[0], d));

    const s = STATIONS[idx];
    const meta = STATION_TYPE_META[s[5]];

    // Populate Drawer Header
    const drawer = document.getElementById("right-drawer");
    drawer.classList.remove("hidden");
    document.getElementById("btn-station-back").classList.toggle("hidden", state.stationHistory.length === 0);

    const dot = document.getElementById("drawer-type-dot");
    dot.className = `swatch lg ${s[5] === 0 ? "swatch-hsr" : s[5] === 1 ? "swatch-conv" : "swatch-mixed"}`;
    document.getElementById("drawer-station-name").textContent = `${s[2]}站`;
    document.getElementById("drawer-station-meta").textContent = `${s[6]} · ${meta.label} · 电报码 ${s[1]}`;

    document.getElementById("stat-direct-count").textContent = s[9];
    document.getElementById("stat-hsr-trains").textContent = s[7];
    document.getElementById("stat-conv-trains").textContent = s[8];

    // Passing railway lines chips
    const linesWrap = document.getElementById("drawer-lines-tags");
    if (s[10]) {
      linesWrap.innerHTML = s[10]
        .split("、")
        .filter(Boolean)
        .map((lname) => `<span class="line-tag-chip" data-lname="${escapeHtml(lname)}">${escapeHtml(lname)}</span>`)
        .join("");
      linesWrap.querySelectorAll(".line-tag-chip").forEach((el) => {
        el.addEventListener("click", () => {
          const targetName = el.dataset.lname;
          const lidx = LINES.findIndex((x) => x[0] === targetName);
          if (lidx >= 0) {
            highlightLine(lidx, true);
            switchTab("lines");
          }
        });
      });
    } else {
      linesWrap.innerHTML = "";
    }

    // Reset search text when switching station
    document.getElementById("dest-search").value = "";
    state.destFilter.query = "";
    applyDestFilterAndRender();

    if (flyTo && mapAdapter) {
      mapAdapter.setView(s[3], s[4], Math.max(mapAdapter.getZoom(), 7));
    }
    scheduleRender();
  }

  function closeStationDrawer() {
    state.selectedStationIdx = null;
    state.hoveredDestIdx = null;
    state.currentDirectMap = new Map();
    state.filteredDirects = [];
    document.getElementById("right-drawer").classList.add("hidden");
    scheduleRender();
  }

  function applyDestFilterAndRender() {
    if (state.selectedStationIdx === null) return;
    const raw = DIRECTS[state.selectedStationIdx] || [];
    const { query, mode, maxMinutes, sort } = state.destFilter;
    const q = query.trim().toLowerCase();

    let list = raw.filter(([destIdx, hc, cc, minMin]) => {
      if (mode === "hsr" && hc <= 0) return false;
      if (mode === "conv" && cc <= 0) return false;
      if (maxMinutes > 0 && (minMin <= 0 || minMin > maxMinutes)) return false;
      if (q) {
        const ds = STATIONS[destIdx];
        if (!ds[2].toLowerCase().includes(q) && !ds[6].toLowerCase().includes(q)) return false;
      }
      return true;
    });

    list = list.slice();
    if (sort === "fast") {
      list.sort((a, b) => {
        const ma = a[3] > 0 ? a[3] : 999999;
        const mb = b[3] > 0 ? b[3] : 999999;
        return ma - mb || b[1] + b[2] - (a[1] + a[2]);
      });
    } else {
      list.sort((a, b) => b[1] + b[2] - (a[1] + a[2]) || (a[3] || 999999) - (b[3] || 999999));
    }

    state.filteredDirects = list;
    document.getElementById("dest-filtered-summary").textContent = `直达目的地 (${list.length} / ${raw.length})`;

    const container = document.getElementById("dest-list");
    if (!list.length) {
      container.innerHTML = `<div class="empty-hint">当前筛选条件下暂无直达车站</div>`;
      scheduleRender();
      return;
    }

    const displaySlice = list.slice(0, 220);
    container.innerHTML = displaySlice
      .map(([destIdx, hc, cc, minMin]) => {
        const ds = STATIONS[destIdx];
        const swClass = ds[5] === 0 ? "swatch-hsr" : ds[5] === 1 ? "swatch-conv" : "swatch-mixed";
        return `
          <div class="dest-row" data-idx="${destIdx}">
            <div class="dest-left">
              <span class="swatch ${swClass}"></span>
              <div>
                <div class="dest-name">${escapeHtml(ds[2])}</div>
                <div class="dest-prov">${escapeHtml(ds[6])}</div>
              </div>
            </div>
            <div class="dest-right">
              <div class="dest-dur">${formatDuration(minMin)}</div>
              <div class="dest-badges">
                ${hc > 0 ? `<span class="mode-pill hsr">高铁 ${hc}</span>` : ""}
                ${cc > 0 ? `<span class="mode-pill conv">普速 ${cc}</span>` : ""}
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    if (list.length > 220) {
      container.innerHTML += `<div class="empty-hint">仅展示前 220 站，可使用上方搜索或时长过滤精确定位</div>`;
    }

    container.querySelectorAll(".dest-row").forEach((el) => {
      const di = Number(el.dataset.idx);
      el.addEventListener("mouseenter", () => {
        state.hoveredDestIdx = di;
        scheduleRender();
      });
      el.addEventListener("mouseleave", () => {
        if (state.hoveredDestIdx === di) {
          state.hoveredDestIdx = null;
          scheduleRender();
        }
      });
      el.addEventListener("click", () => {
        selectStation(di, true, true);
      });
    });

    scheduleRender();
  }

  // =========================================================
  // 8. Scenic / Point Nearby Station Probe
  // =========================================================
  function setPickMode(on) {
    state.pickMode = on;
    document.getElementById("pick-mode-banner").classList.toggle("hidden", !on);
    document.getElementById("map").style.cursor = on ? "crosshair" : "";
  }

  function runNearbyProbe(point, fly = false) {
    state.probePoint = point;
    const results = [];
    for (let i = 0; i < STATIONS.length; i++) {
      const s = STATIONS[i];
      if (!state.showStationTypes[s[5]]) continue;
      const distKm = haversineKm(point.lat, point.lng, s[4], s[3]);
      if (distKm <= point.radiusKm) {
        results.push({ idx: i, distKm });
      }
    }
    results.sort((a, b) => a.distKm - b.distKm);
    state.probeResults = results;

    document.getElementById("btn-clear-probe").classList.remove("hidden");
    const box = document.getElementById("probe-results-box");
    box.classList.remove("hidden");
    document.getElementById("probe-title").textContent = point.name;
    document.getElementById("probe-subtitle").textContent = point.tip || "";
    document.getElementById("probe-count-badge").textContent = `${results.length} 站`;

    const listEl = document.getElementById("probe-station-list");
    if (!results.length) {
      listEl.innerHTML = `<div class="empty-hint">半径 ${point.radiusKm}km 内暂无客运车站，可调大搜索半径。</div>`;
    } else {
      listEl.innerHTML = results
        .slice(0, 40)
        .map(({ idx, distKm }) => {
          const s = STATIONS[idx];
          const sw = s[5] === 0 ? "swatch-hsr" : s[5] === 1 ? "swatch-conv" : "swatch-mixed";
          const tlabel = STATION_TYPE_META[s[5]].shortLabel;
          return `
            <div class="nearby-row" data-idx="${idx}">
              <div class="nearby-left">
                <span class="swatch ${sw}"></span>
                <div>
                  <div class="nearby-name">${escapeHtml(s[2])}站</div>
                  <div class="nearby-sub">${tlabel} · 直达 ${s[9]} 站</div>
                </div>
              </div>
              <div class="nearby-right">
                <div class="dist-tag">${distKm.toFixed(1)} km</div>
                <div class="nearby-sub">高铁${s[7]} / 普速${s[8]}</div>
              </div>
            </div>
          `;
        })
        .join("");

      listEl.querySelectorAll(".nearby-row").forEach((el) => {
        el.addEventListener("click", () => {
          selectStation(Number(el.dataset.idx), true, false);
        });
      });
    }

    if (fly && mapAdapter) {
      const targetZoom = point.radiusKm <= 60 ? 9 : point.radiusKm <= 120 ? 8 : 7;
      mapAdapter.setView(point.lng, point.lat, targetZoom);
    }
    scheduleRender();
  }

  function probeScenicByIndex(scenicIdx) {
    const sc = GEO.scenics[scenicIdx];
    if (!sc) return;
    if (state.selectedStationIdx !== null) closeStationDrawer();
    const slider = document.getElementById("probe-radius-slider");
    slider.value = sc[4];
    document.getElementById("probe-radius-val").textContent = `${sc[4]} km`;
    switchTab("scenic");
    runNearbyProbe(
      { name: sc[0], lng: sc[2], lat: sc[3], radiusKm: sc[4], tip: sc[5] },
      true
    );
  }

  function renderScenicList(filterText = "") {
    const q = filterText.trim().toLowerCase();
    const el = document.getElementById("scenic-list");
    const items = GEO.scenics
      .map((sc, i) => ({ sc, i }))
      .filter(({ sc }) => !q || sc[0].toLowerCase().includes(q) || sc[1].toLowerCase().includes(q) || sc[5].toLowerCase().includes(q));

    el.innerHTML = items
      .map(
        ({ sc, i }) => `
        <div class="scenic-card" data-sidx="${i}">
          <div class="scenic-top">
            <strong>◆ ${escapeHtml(sc[0])}</strong>
            <span>${escapeHtml(sc[1])}</span>
          </div>
          <div class="scenic-desc">${escapeHtml(sc[5])}</div>
        </div>
      `
      )
      .join("");

    el.querySelectorAll(".scenic-card").forEach((card) => {
      card.addEventListener("click", () => probeScenicByIndex(Number(card.dataset.sidx)));
    });
  }

  // =========================================================
  // 9. Open-Jaw Compare (从哪进 · 从哪出 对比)
  // =========================================================
  function setCompareSlot(slot, stationIdx) {
    if (slot === "A") state.compareA = stationIdx;
    else state.compareB = stationIdx;
    updateCompareUI();
  }

  function updateCompareUI() {
    const aEl = document.getElementById("slot-a-name");
    const bEl = document.getElementById("slot-b-name");
    const clrA = document.getElementById("btn-clear-a");
    const clrB = document.getElementById("btn-clear-b");

    if (state.compareA !== null) {
      const s = STATIONS[state.compareA];
      aEl.className = "slot-filled";
      aEl.textContent = `${STATION_TYPE_META[s[5]].badge} ${s[2]}站 (${s[6]})`;
      clrA.classList.remove("hidden");
    } else {
      aEl.className = "slot-empty";
      aEl.textContent = "未选择（点选车站后点击「设为进站 A」）";
      clrA.classList.add("hidden");
    }

    if (state.compareB !== null) {
      const s = STATIONS[state.compareB];
      bEl.className = "slot-filled";
      bEl.textContent = `${STATION_TYPE_META[s[5]].badge} ${s[2]}站 (${s[6]})`;
      clrB.classList.remove("hidden");
    } else {
      bEl.className = "slot-empty";
      bEl.textContent = "未选择（点选车站后点击「设为出站 B」）";
      clrB.classList.add("hidden");
    }

    const resArea = document.getElementById("openjaw-result-area");
    state.compareCommon = [];
    state.compareReachA = new Set();
    state.compareReachB = new Set();
    state.compareCommonSet = new Set();

    if (state.compareA === null || state.compareB === null) {
      resArea.innerHTML = `<div class="empty-hint">选定 A（进站）与 B（出站）两座车站后，自动计算全国同时直达两地的出发/返程城市。</div>`;
      scheduleRender();
      return;
    }

    // Close single station drawer so compare view shines
    if (state.selectedStationIdx !== null) {
      state.selectedStationIdx = null;
      document.getElementById("right-drawer").classList.add("hidden");
    }

    // Build reverse/symmetric direct connectivity maps:
    // Cities C that can go direct C -> A AND return direct B -> C
    const mapToA = new Map(); // fromIdx -> [hsr, conv, minMin]
    const listB = DIRECTS[state.compareB] || [];
    const mapFromB = new Map();
    listB.forEach((d) => {
      mapFromB.set(d[0], d);
      state.compareReachB.add(d[0]);
    });

    // For fast lookup of C -> A, check DIRECTS[c] for all c in mapFromB
    const common = [];
    for (const [cIdx, fromBInfo] of mapFromB.entries()) {
      if (cIdx === state.compareA || cIdx === state.compareB) continue;
      const cList = DIRECTS[cIdx] || [];
      const toAInfo = cList.find((d) => d[0] === state.compareA);
      if (toAInfo) {
        state.compareReachA.add(cIdx);
        state.compareCommonSet.add(cIdx);
        common.push({
          idx: cIdx,
          toA: toAInfo,
          fromB: fromBInfo,
          score: toAInfo[1] + toAInfo[2] + fromBInfo[1] + fromBInfo[2],
        });
      }
    }

    common.sort((x, y) => y.score - x.score);
    state.compareCommon = common;

    const sA = STATIONS[state.compareA];
    const sB = STATIONS[state.compareB];
    const distAB = haversineKm(sA[4], sA[3], sB[4], sB[3]).toFixed(0);

    if (!common.length) {
      resArea.innerHTML = `
        <div class="openjaw-summary">
          <strong>${escapeHtml(sA[2])}</strong> 进 → <strong>${escapeHtml(sB[2])}</strong> 出（直线相距 ${distAB} km）<br/>
          未找到同时直达两站的出发城市，建议在省会枢纽中转一次。
        </div>
      `;
    } else {
      resArea.innerHTML = `
        <div class="openjaw-summary">
          <strong>${escapeHtml(sA[2])}</strong> 进 → <strong>${escapeHtml(sB[2])}</strong> 出（两站直线 ${distAB} km）<br/>
          全国共有 <strong>${common.length}</strong> 座车站可实现<strong>去程直达 ${escapeHtml(sA[2])}、返程从 ${escapeHtml(sB[2])} 直达回家</strong>！
        </div>
        <div>
          ${common
            .slice(0, 60)
            .map(({ idx, toA, fromB }) => {
              const cs = STATIONS[idx];
              const sw = cs[5] === 0 ? "swatch-hsr" : cs[5] === 1 ? "swatch-conv" : "swatch-mixed";
              return `
                <div class="common-row" data-idx="${idx}">
                  <div class="nearby-left">
                    <span class="swatch ${sw}"></span>
                    <div>
                      <strong>${escapeHtml(cs[2])}</strong>
                      <div class="nearby-sub">${escapeHtml(cs[6])}</div>
                    </div>
                  </div>
                  <div class="common-times">
                    <div>去→${escapeHtml(sA[2])}: <b>${formatDurationShort(toA[3]) || "直达"}</b> (${toA[1] + toA[2]}班)</div>
                    <div>${escapeHtml(sB[2])}→返: <b>${formatDurationShort(fromB[3]) || "直达"}</b> (${fromB[1] + fromB[2]}班)</div>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>
      `;

      resArea.querySelectorAll(".common-row").forEach((el) => {
        el.addEventListener("click", () => {
          selectStation(Number(el.dataset.idx), true, true);
        });
      });
    }

    if (mapAdapter) {
      mapAdapter.fitBounds([
        [sA[3], sA[4]],
        [sB[3], sB[4]],
      ]);
    }
    scheduleRender();
  }

  // =========================================================
  // 10. Railway Lines Browser
  // =========================================================
  let currentLineFilter = "all";

  function renderLinesBrowser(query = "") {
    const q = query.trim().toLowerCase();
    const listEl = document.getElementById("line-browser-list");
    const items = [];
    for (let i = 0; i < LINES.length; i++) {
      const ln = LINES[i];
      if (ln[0].startsWith("新开") || ln[0].startsWith("普速支线")) continue;
      if (currentLineFilter !== "all" && String(ln[1]) !== currentLineFilter) continue;
      if (q && !ln[0].toLowerCase().includes(q)) continue;
      items.push({ idx: i, ln });
    }
    items.sort((a, b) => b.ln[2].length - a.ln[2].length);

    listEl.innerHTML = items
      .slice(0, 120)
      .map(({ idx, ln }) => {
        const isHsr = ln[1] === 0;
        const firstSt = STATIONS[ln[2][0]][2];
        const lastSt = STATIONS[ln[2][ln[2].length - 1]][2];
        return `
          <div class="line-item ${state.activeLineIdx === idx ? "active" : ""}" data-lidx="${idx}">
            <div>
              <strong>${escapeHtml(ln[0])}</strong>
              <div class="nearby-sub">${escapeHtml(firstSt)} — ${escapeHtml(lastSt)} · ${ln[2].length} 站</div>
            </div>
            <span class="line-badge ${isHsr ? "hsr" : "conv"}">${isHsr ? "高铁/城际" : "普速"}</span>
          </div>
        `;
      })
      .join("");

    listEl.querySelectorAll(".line-item").forEach((el) => {
      el.addEventListener("click", () => highlightLine(Number(el.dataset.lidx), true));
    });
  }

  function highlightLine(lidx, fit = true) {
    state.activeLineIdx = lidx;
    const ln = LINES[lidx];
    document.getElementById("btn-clear-line").classList.remove("hidden");

    const box = document.getElementById("line-detail-box");
    box.classList.remove("hidden");
    const isHsr = ln[1] === 0;
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong>${escapeHtml(ln[0])}</strong>
        <span class="line-badge ${isHsr ? "hsr" : "conv"}">${isHsr ? "高铁/城际" : "普速"} · ${ln[2].length} 站</span>
      </div>
      <div class="line-stations-chain">
        ${ln[2]
          .map(
            (si) =>
              `<button class="chain-station-btn" data-sidx="${si}">${STATION_TYPE_META[STATIONS[si][5]].badge} ${escapeHtml(STATIONS[si][2])}</button>`
          )
          .join("")}
      </div>
    `;
    box.querySelectorAll(".chain-station-btn").forEach((btn) => {
      btn.addEventListener("click", () => selectStation(Number(btn.dataset.sidx), true, true));
    });

    if (fit && mapAdapter) {
      mapAdapter.fitBounds(ln[2].map((si) => [STATIONS[si][3], STATIONS[si][4]]));
    }
    renderLinesBrowser(document.getElementById("line-search-input").value);
    scheduleRender();
  }

  function clearActiveLine() {
    state.activeLineIdx = null;
    document.getElementById("btn-clear-line").classList.add("hidden");
    document.getElementById("line-detail-box").classList.add("hidden");
    renderLinesBrowser(document.getElementById("line-search-input").value);
    scheduleRender();
  }

  // =========================================================
  // 11. Universal Search (Stations + Railway Lines + Scenics)
  // =========================================================
  function setupGlobalSearch() {
    const input = document.getElementById("global-search");
    const dropdown = document.getElementById("search-results");
    const clearBtn = document.getElementById("btn-clear-search");

    function updateSearch() {
      const q = input.value.trim().toLowerCase();
      clearBtn.classList.toggle("hidden", !q);
      if (!q) {
        dropdown.classList.add("hidden");
        return;
      }

      const results = [];
      // 1. Scenics
      GEO.scenics.forEach((sc, i) => {
        if (sc[0].toLowerCase().includes(q) || sc[1].toLowerCase().includes(q)) {
          results.push({ kind: "scenic", idx: i, title: `◆ ${sc[0]}`, sub: sc[1], tag: "景点" });
        }
      });
      // 2. Stations (exact start match first)
      const stHits = [];
      for (let i = 0; i < STATIONS.length; i++) {
        const s = STATIONS[i];
        const nameLow = s[2].toLowerCase();
        if (nameLow.includes(q) || s[1].toLowerCase() === q) {
          stHits.push({
            score: nameLow === q ? 0 : nameLow.startsWith(q) ? 1 : 2,
            idx: i,
            s,
          });
        }
      }
      stHits.sort((a, b) => a.score - b.score || b.s[7] + b.s[8] - (a.s[7] + a.s[8]));
      stHits.slice(0, 12).forEach(({ idx, s }) => {
        results.push({
          kind: "station",
          idx,
          title: `${STATION_TYPE_META[s[5]].badge} ${s[2]}站`,
          sub: `${s[6]} · 直达${s[9]}站`,
          tag: STATION_TYPE_META[s[5]].label,
        });
      });
      // 3. Railway lines
      let lcnt = 0;
      for (let i = 0; i < LINES.length && lcnt < 6; i++) {
        const ln = LINES[i];
        if (!ln[0].startsWith("新开") && !ln[0].startsWith("普速支线") && ln[0].toLowerCase().includes(q)) {
          results.push({
            kind: "line",
            idx: i,
            title: ln[0],
            sub: `${ln[2].length} 站`,
            tag: ln[1] === 0 ? "高铁线" : "普速线",
          });
          lcnt++;
        }
      }

      if (!results.length) {
        dropdown.innerHTML = `<div class="search-item"><span class="search-item-sub">未找到匹配的车站、线路或景点</span></div>`;
      } else {
        dropdown.innerHTML = results
          .slice(0, 18)
          .map(
            (r, k) => `
            <div class="search-item" data-k="${k}">
              <div class="search-item-left">
                <span class="search-item-title">${escapeHtml(r.title)}</span>
                <span class="search-item-sub">${escapeHtml(r.sub)}</span>
              </div>
              <span class="search-kind-tag">${escapeHtml(r.tag)}</span>
            </div>
          `
          )
          .join("");

        dropdown.querySelectorAll(".search-item").forEach((el) => {
          const item = results[Number(el.dataset.k)];
          if (!item) return;
          el.addEventListener("click", () => {
            dropdown.classList.add("hidden");
            if (item.kind === "station") {
              selectStation(item.idx, true, true);
            } else if (item.kind === "scenic") {
              probeScenicByIndex(item.idx);
            } else if (item.kind === "line") {
              highlightLine(item.idx, true);
              switchTab("lines");
            }
          });
        });
      }
      dropdown.classList.remove("hidden");
    }

    input.addEventListener("input", updateSearch);
    input.addEventListener("focus", updateSearch);
    clearBtn.addEventListener("click", () => {
      input.value = "";
      updateSearch();
      input.focus();
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".search-box-wrap")) dropdown.classList.add("hidden");
    });
  }

  // =========================================================
  // 12. Tabs, UI Bindings & Engine Switching
  // =========================================================
  function switchTab(tabName) {
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabName);
    });
    document.querySelectorAll(".tab-pane").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${tabName}`);
    });
  }

  function updateVisibleStationCount() {
    let n = 0;
    for (let i = 0; i < STATIONS.length; i++) {
      if (state.showStationTypes[STATIONS[i][5]]) n++;
    }
    document.getElementById("visible-station-count").textContent = `${n.toLocaleString()} 站`;
  }

  function bindAdapterEvents(adapter) {
    adapter.onViewportChange(scheduleRender);
    adapter.onMouseMove(handleMapMouseMove);
    adapter.onClick(handleMapClick);
    adapter.onContextMenu(handleMapContextMenu);
  }

  async function initMapEngine(useAmapCfg = null) {
    const prevCenter = mapAdapter ? mapAdapter.getCenter() : [107.5, 34.2];
    const prevZoom = mapAdapter ? mapAdapter.getZoom() : 5;
    if (mapAdapter) {
      mapAdapter.destroy();
      mapAdapter = null;
    }

    const dot = document.getElementById("engine-status-dot");
    const text = document.getElementById("engine-status-text");

    if (useAmapCfg && useAmapCfg.key) {
      try {
        mapAdapter = await createAmapAdapter(useAmapCfg, prevCenter, prevZoom);
        state.engine = "amap";
        dot.classList.add("native");
        text.textContent = "高德 JS API 2.0";
      } catch (err) {
        alert(`${err.message}\n\n已自动回退到免 Key 高德纯净底图模式。`);
        mapAdapter = createLeafletAdapter(prevCenter, prevZoom, state.basemapStyle);
        state.engine = "leaflet";
        dot.classList.remove("native");
        text.textContent = "高德纯净底图";
      }
    } else {
      mapAdapter = createLeafletAdapter(prevCenter, prevZoom, state.basemapStyle);
      state.engine = "leaflet";
      dot.classList.remove("native");
      text.textContent = "高德纯净底图";
    }

    bindAdapterEvents(mapAdapter);
    scheduleRender();
  }

  function bindAllUI() {
    // Stats counts from META
    document.getElementById("cnt-hsr").textContent = (META.hsrStations || 0).toLocaleString();
    document.getElementById("cnt-conv").textContent = (META.convStations || 0).toLocaleString();
    document.getElementById("cnt-mixed").textContent = (META.mixedStations || 0).toLocaleString();
    if (META.updatedAt) {
      document.getElementById("data-updated-tag").textContent = `数据 ${META.updatedAt}`;
    }
    updateVisibleStationCount();

    // Tabs
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    // Left panel collapse/reopen
    const leftPanel = document.getElementById("left-panel");
    const reopenBtn = document.getElementById("btn-reopen-left");
    document.getElementById("btn-toggle-left").addEventListener("click", () => {
      leftPanel.classList.add("collapsed");
      document.body.classList.add("left-collapsed");
      reopenBtn.classList.remove("hidden");
      scheduleRender();
    });
    reopenBtn.addEventListener("click", () => {
      leftPanel.classList.remove("collapsed");
      document.body.classList.remove("left-collapsed");
      reopenBtn.classList.add("hidden");
      scheduleRender();
    });

    // Station type checkboxes
    [
      ["chk-hsr", 0],
      ["chk-conv", 1],
      ["chk-mixed", 2],
    ].forEach(([id, t]) => {
      const cb = document.getElementById(id);
      cb.addEventListener("change", () => {
        state.showStationTypes[t] = cb.checked;
        cb.closest(".station-chip").classList.toggle("active", cb.checked);
        updateVisibleStationCount();
        if (state.probePoint) runNearbyProbe(state.probePoint, false);
        scheduleRender();
      });
    });

    // Railway line toggles
    document.getElementById("chk-line-hsr").addEventListener("change", (e) => {
      state.showLinesHsr = e.target.checked;
      scheduleRender();
    });
    document.getElementById("chk-line-conv").addEventListener("change", (e) => {
      state.showLinesConv = e.target.checked;
      scheduleRender();
    });

    // Geo label toggles
    [
      ["chk-lbl-cities", "cities"],
      ["chk-lbl-mountains", "mountains"],
      ["chk-lbl-waters", "waters"],
      ["chk-lbl-scenics", "scenics"],
      ["chk-lbl-stations", "stations"],
    ].forEach(([id, key]) => {
      const cb = document.getElementById(id);
      cb.addEventListener("change", () => {
        state.showLabels[key] = cb.checked;
        cb.closest(".pill-toggle").classList.toggle("active", cb.checked);
        scheduleRender();
      });
    });

    // Basemap style buttons
    document.querySelectorAll(".basemap-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".basemap-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.basemapStyle = btn.dataset.style;
        if (mapAdapter) mapAdapter.setBasemapStyle(state.basemapStyle);
        scheduleRender();
      });
    });

    // Drawer controls
    document.getElementById("btn-close-drawer").addEventListener("click", closeStationDrawer);
    document.getElementById("btn-station-back").addEventListener("click", () => {
      if (state.stationHistory.length > 0) {
        const prev = state.stationHistory.pop();
        selectStation(prev, false, true);
      }
    });
    document.getElementById("btn-set-slot-a").addEventListener("click", () => {
      if (state.selectedStationIdx !== null) {
        setCompareSlot("A", state.selectedStationIdx);
        switchTab("openjaw");
      }
    });
    document.getElementById("btn-set-slot-b").addEventListener("click", () => {
      if (state.selectedStationIdx !== null) {
        setCompareSlot("B", state.selectedStationIdx);
        switchTab("openjaw");
      }
    });
    document.getElementById("btn-probe-around-station").addEventListener("click", () => {
      if (state.selectedStationIdx !== null) {
        const s = STATIONS[state.selectedStationIdx];
        const r = Number(document.getElementById("probe-radius-slider").value) || 80;
        runNearbyProbe({
          name: `${s[2]}站周边`,
          lng: s[3],
          lat: s[4],
          radiusKm: r,
          tip: `查看 ${s[2]}站周边 ${r}km 内的其他替代落脚车站`,
        }, true);
        switchTab("scenic");
      }
    });

    // Direct destination filters
    document.getElementById("dest-search").addEventListener("input", (e) => {
      state.destFilter.query = e.target.value;
      applyDestFilterAndRender();
    });
    document.querySelectorAll("#dest-mode-filter .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#dest-mode-filter .seg-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.destFilter.mode = btn.dataset.mode;
        applyDestFilterAndRender();
      });
    });
    document.getElementById("dest-time-filter").addEventListener("change", (e) => {
      state.destFilter.maxMinutes = Number(e.target.value);
      applyDestFilterAndRender();
    });
    document.getElementById("dest-sort").addEventListener("change", (e) => {
      state.destFilter.sort = e.target.value;
      applyDestFilterAndRender();
    });

    // Scenic & Probe controls
    document.getElementById("btn-pick-point").addEventListener("click", () => setPickMode(true));
    document.getElementById("btn-cancel-pick").addEventListener("click", () => setPickMode(false));
    document.getElementById("btn-clear-probe").addEventListener("click", () => {
      state.probePoint = null;
      state.probeResults = [];
      document.getElementById("probe-results-box").classList.add("hidden");
      document.getElementById("btn-clear-probe").classList.add("hidden");
      scheduleRender();
    });
    const slider = document.getElementById("probe-radius-slider");
    slider.addEventListener("input", () => {
      const val = Number(slider.value);
      document.getElementById("probe-radius-val").textContent = `${val} km`;
      if (state.probePoint) {
        state.probePoint.radiusKm = val;
        runNearbyProbe(state.probePoint, false);
      }
    });
    document.getElementById("scenic-filter").addEventListener("input", (e) => {
      renderScenicList(e.target.value);
    });

    // Open-Jaw compare controls
    document.getElementById("btn-clear-a").addEventListener("click", () => setCompareSlot("A", null));
    document.getElementById("btn-clear-b").addEventListener("click", () => setCompareSlot("B", null));
    document.querySelectorAll(".preset-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idxA = STATION_BY_NAME.get(btn.dataset.a);
        const idxB = STATION_BY_NAME.get(btn.dataset.b);
        if (idxA != null && idxB != null) {
          state.compareA = idxA;
          state.compareB = idxB;
          updateCompareUI();
        }
      });
    });

    // Lines browser controls
    document.getElementById("line-search-input").addEventListener("input", (e) => {
      renderLinesBrowser(e.target.value);
    });
    document.querySelectorAll(".line-filter-pills .mini-pill[data-lfilter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".line-filter-pills .mini-pill[data-lfilter]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        currentLineFilter = btn.dataset.lfilter;
        renderLinesBrowser(document.getElementById("line-search-input").value);
      });
    });
    document.getElementById("btn-clear-line").addEventListener("click", clearActiveLine);

    // Map FABs
    document.getElementById("btn-zoom-in").addEventListener("click", () => mapAdapter && mapAdapter.zoomIn());
    document.getElementById("btn-zoom-out").addEventListener("click", () => mapAdapter && mapAdapter.zoomOut());
    document.getElementById("btn-reset-view").addEventListener("click", () => {
      if (mapAdapter) mapAdapter.setView(107.5, 34.2, 5);
    });

    // Amap JS API 2.0 Config Modal
    const modal = document.getElementById("amap-modal");
    const styleSel = document.getElementById("select-amap-style");
    const customStyleInput = document.getElementById("input-amap-custom-style");

    document.getElementById("btn-amap-config").addEventListener("click", () => {
      const cfg = loadAmapConfig();
      if (cfg) {
        document.getElementById("input-amap-key").value = cfg.key || "";
        document.getElementById("input-amap-secret").value = cfg.secret || "";
        if (cfg.isCustomStyle) {
          styleSel.value = "custom";
          customStyleInput.classList.remove("hidden");
          customStyleInput.value = cfg.style || "";
        } else {
          styleSel.value = cfg.style || "amap://styles/whitesmoke";
          customStyleInput.classList.add("hidden");
        }
      }
      modal.classList.remove("hidden");
    });

    styleSel.addEventListener("change", () => {
      customStyleInput.classList.toggle("hidden", styleSel.value !== "custom");
    });

    document.getElementById("btn-close-modal").addEventListener("click", () => modal.classList.add("hidden"));
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal.classList.add("hidden");
    });

    document.getElementById("btn-use-default-engine").addEventListener("click", () => {
      saveAmapConfig(null);
      modal.classList.add("hidden");
      initMapEngine(null);
    });

    document.getElementById("btn-save-amap-config").addEventListener("click", () => {
      const key = document.getElementById("input-amap-key").value.trim();
      const secret = document.getElementById("input-amap-secret").value.trim();
      if (!key) {
        alert("请输入高德地图 Web 端 JS API 2.0 Key，或点击「切回免 Key 纯净底图」。");
        return;
      }
      const isCustom = styleSel.value === "custom";
      const style = isCustom ? customStyleInput.value.trim() || "amap://styles/whitesmoke" : styleSel.value;
      const cfg = { key, secret, style, isCustomStyle: isCustom };
      saveAmapConfig(cfg);
      modal.classList.add("hidden");
      initMapEngine(cfg);
    });

    window.addEventListener("resize", scheduleRender);
    setupGlobalSearch();
    renderScenicList("");
    renderLinesBrowser("");
  }

  // =========================================================
  // 13. Boot
  // =========================================================
  bindAllUI();
  const savedCfg = loadAmapConfig();
  initMapEngine(savedCfg && savedCfg.key ? savedCfg : null);
})();
