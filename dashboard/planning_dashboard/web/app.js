"use strict";

const DOT_COLOR = "#1976d2";

const map = L.map("map").setView([51.83, -2.15], 10); // Gloucestershire
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

const clusterLayer = L.markerClusterGroup();
map.addLayer(clusterLayer);

// --- Designation overlay layers (togglable, lazy-loaded) --------------------
// Drop the .geojson files into planning_dashboard/web/layers/ (served at
// /map/static/layers/). Each layer is fetched the first time it is switched on,
// so large files don't slow the initial map load. Missing files are skipped.
const LAYERS_BASE = "layers/";
const OVERLAY_DEFS = [
  { file: "Ancient Woodlands.geojson", label: "Ancient Woodland", color: "#1b5e20", fill: 0.35 },
  { file: "GlosSac.geojson", label: "Special Areas of Conservation (SAC)", color: "#6a1b9a", fill: 0.30 },
  { file: "SSSI.geojson", label: "SSSIs", color: "#ef6c00", fill: 0.30 },
  { file: "LWS layer.geojson", label: "Local Wildlife Sites", color: "#00838f", fill: 0.30 },
  { file: "borders.geojson", label: "Council borders", color: "#000", fill: 0.0, weight: 4 },
];

// Property keys commonly holding a feature's name in UK designation datasets.
const NAME_KEYS = [
  "name", "NAME", "Name", "SITE_NAME", "SITENAME", "SNAME", "sname",
  "SSSI_NAME", "LWS_NAME", "WOODNAME", "NNR_NAME", "SAC_NAME", "DESCRIPT",
  "Site_Name", "site_name", "REFERENCE", "ref",
];
function featureName(props) {
  if (!props) return null;
  for (const k of NAME_KEYS) if (props[k]) return props[k];
  return null;
}

const overlayGroups = {}; // label -> { group, def, loaded }
const overlays = { "Planning applications": clusterLayer };
for (const def of OVERLAY_DEFS) {
  const group = L.layerGroup();
  overlayGroups[def.label] = { group, def, loaded: false };
  overlays[def.label] = group;
}

const layerControl = L.control.layers(null, overlays, { collapsed: false }).addTo(map);

async function loadOverlay(entry) {
  if (entry.loaded) return;
  entry.loaded = true; // guard against re-entry while fetching
  const { def, group } = entry;
  try {
    const resp = await fetch(LAYERS_BASE + encodeURIComponent(def.file));
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const gj = await resp.json();
    const style = {
      color: def.color,
      weight: def.weight ?? 1,
      fillColor: def.color,
      fillOpacity: def.fill ?? 0.3,
      dashArray: def.dashArray,
    };
    const gjLayer = L.geoJSON(gj, {
      style,
      pointToLayer: (f, latlng) =>
        L.circleMarker(latlng, { radius: 5, color: def.color, fillColor: def.color, fillOpacity: 0.6, weight: 1 }),
      onEachFeature: (f, lyr) => {
        const nm = featureName(f.properties);
        lyr.bindPopup(
          `<div class="popup"><strong>${esc(def.label)}</strong>${nm ? "<br>" + esc(nm) : ""}</div>`
        );
      },
    });
    group.addLayer(gjLayer);
  } catch (e) {
    entry.loaded = false; // allow a retry on next toggle
    console.warn(`Overlay "${def.label}" could not be loaded (${e.message}). ` +
      `Place "${def.file}" in planning_dashboard/web/layers/.`);
  }
}

map.on("overlayadd", (e) => {
  const entry = overlayGroups[e.name];
  if (entry) loadOverlay(entry);
});

// Expose for debugging/inspection in the browser console.
window._dash = { map, clusterLayer, layerControl, overlayGroups };

function esc(s) {
  return (s == null ? "" : String(s)).replace(/[&<>"]/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])
  );
}

function isWebUrl(u) {
  return /^https?:\/\//i.test(u || "");
}

function popupHtml(p) {
  const links = [];
  if (isWebUrl(p.official_url))
    links.push(`<a href="${esc(p.official_url)}" target="_blank" rel="noopener">Official council page &rarr;</a>`);
  if (isWebUrl(p.planit_url))
    links.push(`<a href="${esc(p.planit_url)}" target="_blank" rel="noopener">PlanIt</a>`);
  return `<div class="popup">
    <h3>${esc(p.ref || "Application")}</h3>
    <div class="meta">${esc(p.authority)}</div>
    <div class="meta">${esc(p.address || "")}</div>
    <div class="desc">${esc(p.description || "")}</div>
    <div class="meta">Status: ${esc(p.status || "?")}</div>
    <div class="meta">Received: ${esc(p.received_date || "?")}${
    p.decision_date ? " &middot; Decided: " + esc(p.decision_date) : ""
  }</div>
    <div style="margin-top:6px">${links.join(" &nbsp;|&nbsp; ")}</div>
  </div>`;
}

// All applications are loaded once from a file, then filtered in the browser.
// A GitHub Actions job (.github/workflows/update-map-data.yml) refreshes the
// file daily on the `map-data` branch. The copy shipped with the site is only a
// fallback for when that one can't be loaded.
const DATA_URL =
  "https://raw.githubusercontent.com/jwgibbs2026/planning-wiki/map-data/applications.geojson";
const FALLBACK_DATA_URL = "applications.geojson";
const STALE_AFTER_DAYS = 3;

let dataPromise = null; // resolves to { features, note }

function isoDaysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
}

async function fetchJson(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  return resp.json();
}

async function fetchData() {
  let data;
  try {
    data = await fetchJson(DATA_URL);
  } catch (e) {
    console.warn("Daily data could not be loaded, using the bundled copy:", e);
    data = await fetchJson(FALLBACK_DATA_URL);
  }
  return { features: data.features, note: freshnessNote(data) };
}

function loadData() {
  if (!dataPromise) {
    dataPromise = fetchData().catch((e) => {
      dataPromise = null; // allow a retry
      throw e;
    });
  }
  return dataPromise;
}

function freshnessNote(data) {
  const updated =
    data.fetched_at ||
    data.features.reduce((max, f) => {
      const received = f.properties.received_date || "";
      return received > max ? received : max;
    }, "");
  const when = new Date(updated).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  return updated.slice(0, 10) < isoDaysAgo(STALE_AFTER_DAYS)
    ? `Data was last updated on ${when}, so newer applications are missing.`
    : `Updated ${when}.`;
}

function render({ features, note }) {
  const authority = document.getElementById("filter-authority").value;
  const status = document.getElementById("filter-status").value;
  const days = parseInt(document.getElementById("filter-days").value, 10);
  const cutoff = days ? isoDaysAgo(days) : null;

  const markers = [];
  for (const f of features) {
    const p = f.properties;
    if (!f.geometry) continue;
    if (authority && p.authority !== authority) continue;
    if (status && p.status !== status) continue;
    // received_date is an ISO 'YYYY-MM-DD' string; lexical compare is safe.
    if (cutoff && !(p.received_date >= cutoff)) continue;

    // Plot every application as a dot (use the point, or a polygon's centre).
    let lat, lng;
    if (f.geometry.type === "Point") {
      [lng, lat] = f.geometry.coordinates;
    } else {
      ({ lat, lng } = L.geoJSON(f.geometry).getBounds().getCenter());
    }
    const marker = L.circleMarker([lat, lng], {
      radius: 6,
      color: "#fff",
      weight: 1,
      fillColor: DOT_COLOR,
      fillOpacity: 0.9,
    });
    marker.bindPopup(() => popupHtml(p));
    markers.push(marker);
  }
  clusterLayer.clearLayers();
  clusterLayer.addLayers(markers);

  const n = markers.length;
  document.getElementById("count").textContent =
    `${n} application${n === 1 ? "" : "s"} shown. ${note}`;
}

async function load() {
  const countEl = document.getElementById("count");
  countEl.textContent = "Loading…";
  try {
    const data = await loadData();
    populateStatusFilter(data.features);
    render(data);
  } catch (e) {
    console.warn("Applications could not be loaded:", e);
    countEl.textContent = "Applications could not be loaded. Please try again later.";
  }
}

function populateStatusFilter(features) {
  const sel = document.getElementById("filter-status");
  if (sel.options.length > 1) return; // already filled
  const statuses = new Set(features.map((f) => f.properties.status).filter(Boolean));
  for (const s of [...statuses].sort()) sel.add(new Option(s, s));
}

async function loadAuthorities() {
  try {
    const resp = await fetch("authorities.json");
    const list = await resp.json();
    const sel = document.getElementById("filter-authority");
    list.forEach((a) => {
      const opt = document.createElement("option");
      opt.value = a.name;
      opt.textContent = a.name;
      sel.appendChild(opt);
    });
  } catch (e) {
    /* non-fatal */
  }
}

document.getElementById("apply").addEventListener("click", load);
loadAuthorities().then(load);
