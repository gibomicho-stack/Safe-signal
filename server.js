// SafeSignal server: no dependencies, needs Node 18 or newer.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "public");
const UA = "SafeSignal/1.0 (personal safety dashboard)";
const cache = new Map();

async function getJSON(url, ttlMs = 300000) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!res.ok) throw new Error(res.status + " " + url);
  const v = await res.json();
  cache.set(url, { t: Date.now(), v });
  return v;
}

function km(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

async function weather(lat, lon) {
  const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=apparent_temperature,wind_gusts_10m,precipitation&timezone=auto`;
  const j = await getJSON(u);
  return {
    source: "Open-Meteo",
    feelsLike: j.current.apparent_temperature,
    gusts: j.current.wind_gusts_10m,
    rain: j.current.precipitation
  };
}

// US only: National Weather Service active alerts for a point.
async function nwsAlerts(lat, lon) {
  const j = await getJSON(`https://api.weather.gov/alerts/active?point=${lat},${lon}`, 120000);
  return (j.features || []).map(f => ({
    source: "US National Weather Service",
    title: f.properties.event,
    severity: f.properties.severity,
    text: f.properties.headline
  }));
}

// Worldwide: USGS earthquakes magnitude 4.5+ in the past day within 300 km.
async function quakes(lat, lon) {
  const j = await getJSON("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson", 300000);
  return (j.features || []).map(f => {
    const [x, y] = f.geometry.coordinates;
    return { f, d: km(lat, lon, y, x) };
  }).filter(o => o.d <= 300).map(o => ({
    source: "USGS",
    title: `Magnitude ${o.f.properties.mag} earthquake`,
    severity: o.f.properties.mag >= 6 ? "Severe" : "Moderate",
    text: `${o.f.properties.place}, about ${Math.round(o.d)} km away`
  }));
}

async function status(lat, lon) {
  const sources = [], alerts = [];
  const jobs = [
    ["Open-Meteo weather", weather(lat, lon)],
    ["USGS earthquakes", quakes(lat, lon)],
    ["US National Weather Service", nwsAlerts(lat, lon)]
  ];
  const out = await Promise.allSettled(jobs.map(j => j[1]));
  let now = null;
  out.forEach((r, i) => {
    const name = jobs[i][0];
    if (r.status === "fulfilled") {
      sources.push({ name, ok: true });
      if (i === 0) now = r.value; else alerts.push(...r.value);
    } else {
      // NWS returns an error outside the US; that is expected, not a failure.
      sources.push({ name, ok: false, note: i === 2 ? "Covers the US only" : "Unavailable" });
    }
  });
  let level = "unknown";
  if (now) {
    level = "ok";
    if (now.gusts >= 60 || now.rain >= 10 || now.feelsLike >= 38 || now.feelsLike <= -20) level = "watch";
  }
  if (alerts.some(a => ["Moderate", "Severe", "Extreme"].includes(a.severity))) level = "watch";
  if (alerts.some(a => ["Severe", "Extreme"].includes(a.severity))) level = "warning";
  return { level, alerts, now, sources, checkedAt: new Date().toISOString() };
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (code, body, type = "application/json") => {
    res.writeHead(code, { "Content-Type": type });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  try {
    if (url.pathname === "/api/geocode") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return send(400, { error: "Type a city name." });
      const j = await getJSON(`https://geocoding-api.open-meteo.com/v1/search?count=5&name=${encodeURIComponent(q)}`, 3600000);
      return send(200, (j.results || []).map(r => ({
        name: [r.name, r.admin1, r.country].filter(Boolean).join(", "), lat: r.latitude, lon: r.longitude
      })));
    }
    if (url.pathname === "/api/status") {
      const lat = Number(url.searchParams.get("lat")), lon = Number(url.searchParams.get("lon"));
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
        return send(400, { error: "Bad location." });
      return send(200, await status(lat.toFixed(2), lon.toFixed(2)));
    }
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const full = path.normalize(path.join(PUBLIC, file));
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full)) return send(404, "Not found", "text/plain");
    send(200, fs.readFileSync(full), TYPES[path.extname(full)] || "application/octet-stream");
  } catch (e) {
    send(502, { error: "Could not reach a data source." });
  }
}).listen(PORT, () => console.log(`SafeSignal running at http://localhost:${PORT}`));
