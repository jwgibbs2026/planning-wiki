// Build web/lnrs.json: the names, grouping, colours and pop-ups of the LNRS
// layers, copied from GCER's published "Glos LNRS" web map. The geometry itself
// is NOT copied; the map streams it from GCER's services when a layer is ticked.
//
// Re-run when GCER publish a new version of their map (from the repo root):
//   node dashboard/scripts/build_lnrs_config.mjs
// Needs wiki-src's packages (`cd wiki-src && npm ci`) for image conversion.
import { promises as fs } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "../planning_dashboard/web/lnrs.json");
const sharp = createRequire(path.join(HERE, "../../wiki-src/package.json"))("sharp");

const APP_ID = "a9c40a55e53a4f75a90fbff670fbefd2"; // GCER's Experience Builder app
const ITEMS = "https://www.arcgis.com/sharing/rest/content/items/";

// Left out: council boundaries, and one layer far too large to stream (tens of
// megabytes even for a single village).
const EXCLUDE = new Set([
  "Gloucestershire and surrounding counties",
  "Gloucestershire districts",
  "Gloucestershire parishes",
  "Nature Recovery Network (detail - zoom in to see)",
]);

// Groups shown under a different name from GCER's. With the council boundaries
// left out, this one holds only National Landscapes and National Character Areas.
const RENAME_GROUPS = { "Administrative boundaries": "Landscapes" };

const PX_PER_PT = 4 / 3;
const TILE_SCALE = 2; // extra pattern resolution, for high-density screens

async function getJson(url) {
  const resp = await fetch(url);
  const data = await resp.json();
  if (!resp.ok || data.error) throw new Error(`${url}: ${JSON.stringify(data.error ?? resp.status)}`);
  return data;
}

const round = (n) => Math.round(n * 1000) / 1000;
const rgba = ([r, g, b, a]) => `rgba(${r},${g},${b},${round(a / 255)})`;
const svgPaint = (attr, [r, g, b, a]) => `${attr}="rgb(${r},${g},${b})" ${attr}-opacity="${round(a / 255)}"`;

// --- Symbols ----------------------------------------------------------------

function simpleStyle(s) {
  const style = {
    fill: rgba(s.color),
    stroke: rgba(s.outline?.color ?? [0, 0, 0, 0]),
    width: round((s.outline?.width ?? 0) * PX_PER_PT),
  };
  if (s.type === "esriSMS") style.radius = round((s.size * PX_PER_PT) / 2);
  return style;
}

function hatchSvg(layer, size) {
  const line = layer.lineSymbol.symbolLayers[0];
  const attrs = `fill="none" ${svgPaint("stroke", line.color)} stroke-width="${line.width}"`;
  const wave = line.effects?.find((e) => e.type === "CIMGeometricEffectWave");
  let d = "";
  if (layer.rotation) {
    // Diagonal: `size` is a multiple of separation * sqrt(2), so it tiles.
    const step = layer.separation * Math.SQRT2;
    for (let c = -size; c <= 2 * size + 0.01; c += step) {
      d += layer.rotation === 45
        ? `M${c - size},${size}L${c + size},${-size}`
        : `M${c - size},${-size}L${c + size},${size}`;
    }
  } else {
    for (let y = 0; y <= size + 0.01; y += layer.separation) {
      for (let x = -1; x <= size + 1; x += 0.25) {
        const dy = wave ? (wave.amplitude / 2) * Math.sin((2 * Math.PI * x) / wave.period) : 0;
        d += `${x === -1 ? "M" : "L"}${round(x)},${round(y + dy)}`;
      }
    }
  }
  return `<path d="${d}" ${attrs}/>`;
}

function markerSvg(layer, width, height) {
  const { stepX, stepY, shiftOddRows } = layer.markerPlacement;
  const f = layer.frame;
  const scale = layer.size / (f.ymax - f.ymin);
  let graphics = "";
  for (const g of layer.markerGraphics) {
    const d = g.geometry.rings.map((r) => "M" + r.map((p) => p.join(",")).join("L") + "Z").join("");
    for (const s of [...g.symbol.symbolLayers].reverse()) {
      graphics += s.type === "CIMSolidFill"
        ? `<path d="${d}" fill-rule="evenodd" ${svgPaint("fill", s.color)}/>`
        : `<path d="${d}" fill="none" ${svgPaint("stroke", s.color)} stroke-width="${s.width / scale}"/>`;
    }
  }
  const place = `scale(${scale},${-scale}) translate(${-(f.xmin + f.xmax) / 2},${-(f.ymin + f.ymax) / 2})`;
  let uses = "";
  for (let row = -1; row <= Math.round(height / stepY); row++) {
    for (let col = -1; col <= Math.round(width / stepX); col++) {
      const x = (col + 0.5 + (shiftOddRows && row & 1 ? 0.5 : 0)) * stepX + (layer.offsetX ?? 0);
      const y = (row + 0.5) * stepY - (layer.offsetY ?? 0);
      uses += `<g transform="translate(${x},${y}) rotate(${-(layer.rotation ?? 0)}) ${place}">${graphics}</g>`;
    }
  }
  return uses;
}

async function cimStyle(cim) {
  // Symbol layers are listed top first.
  const layers = cim.symbolLayers.filter((l) => l.enable);
  const strokeLayer = layers.find((l) => l.type === "CIMSolidStroke");
  const style = {
    fill: "rgba(0,0,0,0)",
    stroke: rgba(strokeLayer?.color ?? [0, 0, 0, 0]),
    width: round((strokeLayer?.width ?? 0) * PX_PER_PT),
  };
  const fills = layers.filter((l) => l.type !== "CIMSolidStroke").reverse();
  const patterned = fills.filter((l) => l.type !== "CIMSolidFill");
  if (!patterned.length) {
    if (fills[0]) style.fill = rgba(fills[0].color);
    return style;
  }

  // Size of the smallest repeating tile, in points.
  let w, h;
  const marker = patterned.find((l) => l.type === "CIMVectorMarker");
  if (marker) {
    const { stepX, stepY } = marker.markerPlacement;
    const repeat = Math.max(1, 2 * Math.ceil(6 / stepX)); // tiny dots: repeat, evenly
    w = stepX * (stepX < 12 ? repeat : 1);
    h = stepY * (stepX < 12 ? repeat : 1);
  } else if (patterned.some((l) => l.rotation)) {
    w = h = Math.max(...patterned.map((l) => l.separation)) * Math.SQRT2;
  } else {
    w = h = 24; // waves: a multiple of both the period (6) and separations (3, 8)
  }

  let body = "";
  for (const l of fills) {
    if (l.type === "CIMSolidFill") body += `<rect width="${w}" height="${h}" ${svgPaint("fill", l.color)}/>`;
    else if (l.type === "CIMHatchFill") body += hatchSvg(l, w);
    else if (l.type === "CIMVectorMarker") body += markerSvg(l, w, h);
    else throw new Error("Unsupported fill: " + l.type);
  }
  const cssW = w * PX_PER_PT;
  const cssH = h * PX_PER_PT;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(cssW * TILE_SCALE)}" height="${Math.round(cssH * TILE_SCALE)}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${body}</svg>`;
  const png = await sharp(Buffer.from(svg)).png({ palette: true, colours: 32 }).toBuffer();
  style.pattern = { src: "data:image/png;base64," + png.toString("base64"), w: round(cssW), h: round(cssH) };
  return style;
}

const symbolStyle = (s) =>
  s.type === "CIMSymbolReference" ? cimStyle(s.symbol) : simpleStyle(s);

async function layerStyle(layer) {
  const renderer =
    layer.layerDefinition?.drawingInfo?.renderer ??
    (await getJson(layer.url + "?f=json")).drawingInfo.renderer;
  if (renderer.type === "simple") return { style: await symbolStyle(renderer.symbol) };
  if (renderer.type !== "uniqueValue") throw new Error(`${layer.title}: renderer ${renderer.type}`);
  const classes = {};
  for (const c of renderer.uniqueValueGroups.flatMap((g) => g.classes)) {
    const style = await symbolStyle(c.symbol);
    for (const [value] of c.values) classes[value] = { label: c.label, style };
  }
  return { styleField: renderer.field1, classes };
}

// --- Pop-ups ----------------------------------------------------------------

// Keep only plain paragraphs, line breaks, emphasis and web links.
function cleanHtml(html) {
  return html
    .replace(/<(\/?)([a-z0-9]+)([^>]*)>/gi, (_, close, tag, attrs) => {
      tag = tag.toLowerCase();
      if (tag === "a") {
        if (close) return "</a>";
        const href = attrs.match(/href=(["'])(https?:\/\/[^"']+)\1/i)?.[2];
        return `<a href="${href ?? "#"}" target="_blank" rel="noopener">`;
      }
      return ["p", "br", "strong", "em", "ul", "li"].includes(tag) ? `<${close}${tag}>` : "";
    })
    .replace(/<p>(\s|&nbsp;|<br>)*<\/p>/g, "")
    .trim();
}

function popup(layer) {
  const info = layer.popupInfo;
  if (!info || layer.disablePopup) return undefined;
  const out = { title: info.title };
  for (const el of info.popupElements) {
    if (el.type === "text") out.html = (out.html ?? "") + cleanHtml(el.text);
    else if (el.type === "fields") {
      out.fields = (el.fieldInfos ?? info.fieldInfos)
        .filter((f) => f.visible)
        .map((f) => ({ name: f.fieldName, label: f.label || f.fieldName }));
    } else throw new Error(`${layer.title}: pop-up element ${el.type}`);
  }
  return out;
}

// The "click to list" grid: its pop-up is one long HTML table with a row per
// measure, each shown only when the matching field on the grid square is set.
function measuresGrid(layer) {
  const info = layer.popupInfo;
  const html = info.popupElements[0].text;
  const fieldOf = {};
  for (const e of info.expressionInfos) fieldOf[e.name] = e.expression.match(/\$feature\.(\w+)/)[1];
  const sections = [];
  const token =
    /background-color:(#[0-9a-f]{6});\s*padding:10px;'><p><span[^>]*><strong>(.*?)<\/strong>|<tr style='display:(?:\{expression\/(\w+)\}|block);'><td[^>]*>(\d+)<\/td><td[^>]*><a[^>]*href='(https:[^']+)'[^>]*>([^<]+)<\/a>(.*?)<\/td>/gi;
  for (const [, color, heading, expr, code, url, title, note] of html.matchAll(token)) {
    if (heading) sections.push({ title: heading.replace(/&nbsp;/g, " ").trim(), color, measures: [] });
    else {
      const m = { code, title, url };
      if (expr) m.field = fieldOf[expr]; // no field: always listed
      if (note) m.note = note.replace(/<[^>]+>/g, "").trim();
      sections.at(-1).measures.push(m);
    }
  }
  const found = sections.reduce((n, s) => n + s.measures.length, 0);
  const expected = (html.match(/<tr/g) ?? []).length;
  if (found !== expected) throw new Error(`Read ${found} of ${expected} Potential Measures`);
  return { title: layer.title, url: layer.url, sections };
}

// --- Main -------------------------------------------------------------------

const app = await getJson(`${ITEMS}${APP_ID}/data?f=json`);
const mapId = Object.values(app.dataSources).find((d) => d.type === "WEB_MAP").itemId;
const webmap = await getJson(`${ITEMS}${mapId}/data?f=json`);

const config = {
  source: `https://experience.arcgis.com/experience/${APP_ID}`,
  webmap: mapId,
  groups: [],
};
for (const item of webmap.operationalLayers) {
  if (!item.layers) {
    config.grid = measuresGrid(item);
    continue;
  }
  const layers = [];
  for (const l of item.layers) {
    if (EXCLUDE.has(l.title)) continue;
    layers.push({ title: l.title, url: l.url, ...(await layerStyle(l)), popup: popup(l) });
  }
  // The web map lists layers bottom first; its layer panel shows them top first.
  config.groups.unshift({ title: RENAME_GROUPS[item.title] ?? item.title, layers: layers.reverse() });
}
await fs.writeFile(OUT, JSON.stringify(config, null, 1));
const count = config.groups.reduce((n, g) => n + g.layers.length, 0);
console.log(`Wrote ${count} layers and ${config.grid.sections.flatMap((s) => s.measures).length} measures to ${path.relative(process.cwd(), OUT)}`);
