// Disaster Alert: website + live alert server for Cloudflare Workers.
// No API key needed. /api/alerts gathers live alerts from free public feeds:
//   1. Open-Meteo  - 3-day weather forecast for every Malawi district (rain, wind, heat)
//   2. GDACS       - UN/EU global disaster alerts (cyclones, floods, earthquakes, drought, fires)
//   3. USGS        - recent earthquakes in the Malawi region
// To add a source, write a function that returns a list of alerts and add it to SOURCES.

const CACHE_SECONDS = 900; // upstream data is cached for 15 minutes

const DISTRICTS = {
  "Balaka":[-14.98,34.96],"Blantyre":[-15.79,35.01],"Chikwawa":[-16.03,34.80],"Chiradzulu":[-15.70,35.18],
  "Chitipa":[-9.70,33.27],"Dedza":[-14.38,34.33],"Dowa":[-13.65,33.93],"Karonga":[-9.93,33.93],
  "Kasungu":[-13.03,33.48],"Likoma":[-12.07,34.73],"Lilongwe":[-13.98,33.78],"Machinga":[-14.97,35.52],
  "Mangochi":[-14.48,35.26],"Mchinji":[-13.80,32.90],"Mulanje":[-16.03,35.50],"Mwanza":[-15.60,34.52],
  "Mzimba":[-11.90,33.60],"Neno":[-15.40,34.65],"Nkhata Bay":[-11.60,34.30],"Nkhotakota":[-12.93,34.30],
  "Nsanje":[-16.92,35.26],"Ntcheu":[-14.82,34.64],"Ntchisi":[-13.37,34.00],"Phalombe":[-15.80,35.65],
  "Rumphi":[-11.02,33.86],"Salima":[-13.78,34.45],"Thyolo":[-16.07,35.14],"Zomba":[-15.38,35.33]
};

// Forecast thresholds: [watch, warning, danger]
const RAIN_MM = [30, 60, 100];   // rain per day
const GUST_KMH = [50, 70, 90];   // wind gusts
const HEAT_C = [38, 41, 99];     // daily maximum temperature
const LEVELS = ["watch", "warning", "danger"];

const json = (o, s = 200) => new Response(JSON.stringify(o), {
  status: s, headers: { "content-type": "application/json", "cache-control": "public, max-age=300" }
});
const get = url => fetch(url, { headers: { "user-agent": "DisasterAlertMalawi/1.0" }, cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true } });

function level(value, limits) {
  let sev = null;
  limits.forEach((l, i) => { if (value >= l) sev = LEVELS[i]; });
  return sev;
}

/* ---- Source 1: Open-Meteo forecast ---- */
async function forecastAlerts() {
  const names = Object.keys(DISTRICTS);
  const lat = names.map(n => DISTRICTS[n][0]).join(",");
  const lon = names.map(n => DISTRICTS[n][1]).join(",");
  const r = await get("https://api.open-meteo.com/v1/forecast?latitude=" + lat + "&longitude=" + lon +
    "&daily=precipitation_sum,wind_gusts_10m_max,temperature_2m_max&forecast_days=3&timezone=Africa%2FBlantyre");
  if (!r.ok) throw new Error("HTTP " + r.status);
  let data = await r.json();
  if (!Array.isArray(data)) data = [data];
  const out = [];
  data.forEach((d, i) => {
    const name = names[i], day = d.daily;
    if (!day) return;
    const hazards = [
      ["rain", "Flood", day.precipitation_sum, RAIN_MM, v => "Heavy rain forecast: about " + Math.round(v) + " mm on DAY. Move away from rivers and low ground, and do not cross flood water."],
      ["wind", "Storm or cyclone", day.wind_gusts_10m_max, GUST_KMH, v => "Strong winds forecast: gusts up to " + Math.round(v) + " km/h on DAY. Secure roofs and loose items and stay indoors."],
      ["heat", "Other", day.temperature_2m_max, HEAT_C, v => "Very hot weather forecast: up to " + Math.round(v) + " °C on DAY. Drink plenty of water and avoid the midday sun."]
    ];
    hazards.forEach(([key, type, values, limits, text]) => {
      if (!values) return;
      let bi = 0;
      values.forEach((v, j) => { if (v > values[bi]) bi = j; });
      const sev = level(values[bi], limits);
      if (!sev) return;
      const label = new Date(day.time[bi]).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
      out.push({ id: "om-" + name + "-" + key, type, sev, district: name, msg: text(values[bi]).replace("DAY", label), ts: Date.now(), source: "Open-Meteo forecast", live: true });
    });
  });
  return out;
}

/* ---- Source 2: GDACS (global disaster alerts, RSS) ---- */
const GD_TYPES = { EQ: "Earthquake", TC: "Storm or cyclone", FL: "Flood", DR: "Drought", WF: "Fire", VO: "Other" };
const GD_SEV = { Red: "danger", Orange: "warning", Green: "watch" };
async function gdacsAlerts() {
  const r = await get("https://www.gdacs.org/xml/rss.xml");
  if (!r.ok) throw new Error("HTTP " + r.status);
  const xml = await r.text();
  const out = [];
  (xml.match(/<item>[\s\S]*?<\/item>/g) || []).forEach(item => {
    const tag = t => {
      const m = item.match(new RegExp("<" + t + "[^>]*>([\\s\\S]*?)</" + t + ">"));
      return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").trim() : "";
    };
    const code = tag("gdacs:eventtype"), alert = tag("gdacs:alertlevel");
    const pt = tag("georss:point").split(/\s+/).map(Number);
    const ts = Date.parse(tag("pubDate")) || Date.now();
    if (!GD_TYPES[code] || pt.length < 2 || isNaN(pt[0]) || isNaN(pt[1])) return;
    if (Date.now() - ts > 14 * 864e5) return;
    const cyclone = code === "TC";
    if (!cyclone && alert === "Green") return;
    const [la, lo] = pt;
    const inside = cyclone ? (la > -26 && la < -6 && lo > 28 && lo < 48) : (la > -18.5 && la < -8.5 && lo > 32 && lo < 36.5);
    if (!inside) return;
    out.push({ id: "gd-" + tag("guid").slice(-40), type: GD_TYPES[code], sev: GD_SEV[alert] || "info", district: "Malawi region",
      msg: tag("title") + " (GDACS " + alert + " alert)", ts, source: "GDACS", url: tag("link"), live: true });
  });
  return out;
}

/* ---- Source 3: USGS earthquakes ---- */
async function quakeAlerts() {
  const since = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const r = await get("https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&minlatitude=-18.5&maxlatitude=-8.5&minlongitude=32&maxlongitude=36.5&minmagnitude=3&orderby=time&limit=20&starttime=" + since);
  if (!r.ok) throw new Error("HTTP " + r.status);
  const d = await r.json();
  return (d.features || []).map(f => {
    const p = f.properties, m = p.mag;
    const sev = m >= 6 ? "danger" : m >= 5 ? "warning" : m >= 4 ? "watch" : "info";
    return { id: "usgs-" + f.id, type: "Earthquake", sev, district: p.place || "Malawi region",
      msg: "Magnitude " + m + " earthquake, " + (p.place || "Malawi region") + ". If you feel shaking: drop, cover and hold on, and expect aftershocks.",
      ts: p.time, source: "USGS", url: p.url, live: true };
  });
}

/* ---- Combine all sources ---- */
const SOURCES = [["Open-Meteo forecast", forecastAlerts], ["GDACS", gdacsAlerts], ["USGS", quakeAlerts]];
async function liveAlerts() {
  const results = await Promise.allSettled(SOURCES.map(s => s[1]()));
  const alerts = [], sources = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") { alerts.push(...r.value); sources.push({ name: SOURCES[i][0], ok: true, count: r.value.length }); }
    else sources.push({ name: SOURCES[i][0], ok: false, error: String((r.reason && r.reason.message) || r.reason) });
  });
  return { updated: Date.now(), alerts, sources };
}

export default {
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/api/alerts") return json(await liveAlerts());
    return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
  }
};

const HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Disaster Alert</title>
<meta name="claude:search" content="Disaster Alert is a simple Malawi-focused emergency app. You log and filter alerts for floods, storms, drought, fires, earthquakes and disease outbreaks by district and severity, read safety guides, keep emergency contacts, and send an I am safe message by WhatsApp or SMS. It looks like a clean red and white alert board.">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>
/* ===== Theme tokens ===== */
:root{--bg:#fff7f5;--card:#fff;--ink:#251a19;--mute:#76605d;--line:#ecd9d5;--brand:#d93a1f;--info:#2563eb;--watch:#b7791f;--warning:#d9480f;--danger:#c81e1e;box-sizing:border-box;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#1b1110;--card:#2a1917;--ink:#f8e9e6;--mute:#c4a7a2;--line:#47302d;--brand:#ff6a4d;--info:#6ea0ff;--watch:#f0b44a;--warning:#ff8a50;--danger:#ff6b6b}}
:root[data-theme="dark"]{--bg:#1b1110;--card:#2a1917;--ink:#f8e9e6;--mute:#c4a7a2;--line:#47302d;--brand:#ff6a4d;--info:#6ea0ff;--watch:#f0b44a;--warning:#ff8a50;--danger:#ff6b6b}
/* ===== Layout ===== */
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:720px;margin:0 auto;padding:0 16px 40px}
header{display:flex;align-items:center;gap:10px;padding:14px 0}
header h1{margin:0;font-size:22px;flex:1}
button,input,select,textarea{font:inherit;color:inherit}
.btn{border:1px solid var(--line);background:var(--card);border-radius:12px;padding:9px 14px;cursor:pointer}
.btn.primary{background:var(--brand);border-color:var(--brand);color:#fff;font-weight:600}
.btn.small{padding:5px 10px;font-size:14px}
a.btn{text-decoration:none;display:inline-block}
#banner{background:var(--danger);color:#fff;border-radius:12px;padding:10px 14px;font-weight:600;margin-bottom:12px}
#banner[hidden]{display:none}
nav{display:flex;gap:6px;overflow-x:auto;margin-bottom:14px}
nav .btn{white-space:nowrap}
nav .btn[aria-selected="true"]{background:var(--brand);border-color:var(--brand);color:#fff}
.panel[hidden]{display:none}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:12px}
.card h2{margin:0 0 8px;font-size:17px}
label{display:block;font-size:14px;color:var(--mute);margin:8px 0 2px}
input,select,textarea{width:100%;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px}
textarea{min-height:76px;resize:vertical}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.row>*{flex:1;min-width:130px}
.alert{border-left:6px solid var(--line)}
.alert.info{border-left-color:var(--info)}.alert.watch{border-left-color:var(--watch)}.alert.warning{border-left-color:var(--warning)}.alert.danger{border-left-color:var(--danger)}
.alert.resolved{opacity:.6}
.tag{font-weight:700;font-size:14px}
.meta{color:var(--mute);font-size:13px}
.acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
details{border-top:1px solid var(--line);padding:8px 0}
summary{cursor:pointer;font-weight:600}
li{margin:3px 0}
.note{font-size:13px;color:var(--mute)}
:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <span style="font-size:30px" aria-hidden="true">🚨</span>
    <h1>Disaster Alert</h1>
    <button class="btn small" id="theme" aria-label="Switch theme">🌙</button>
  </header>
  <div id="banner" hidden role="alert"></div>
  <nav role="tablist" id="tabs"></nav>

  <section class="panel" id="p-alerts">
    <p class="note" id="live-status">Loading live alerts…</p>
    <div class="card">
      <h2>Add an alert</h2>
      <div class="row">
        <div><label for="a-type">Type</label><select id="a-type"></select></div>
        <div><label for="a-sev">Severity</label><select id="a-sev"></select></div>
      </div>
      <label for="a-dist">District or area</label>
      <input id="a-dist" list="districts" placeholder="e.g. Nsanje">
      <datalist id="districts"></datalist>
      <label for="a-msg">What is happening, and what should people do?</label>
      <textarea id="a-msg" maxlength="400"></textarea>
      <div class="acts"><button class="btn primary" id="a-add">Save alert</button></div>
      <p class="note">Alerts you add are saved on this device only. Live alerts come automatically from weather and disaster feeds and are not official, so always follow your district council and national agencies.</p>
    </div>
    <div class="row" style="margin-bottom:12px">
      <select id="f-sev" aria-label="Filter by severity"></select>
      <input id="f-dist" list="districts" placeholder="Filter by district" aria-label="Filter by district">
    </div>
    <div id="alerts"></div>
  </section>

  <section class="panel" id="p-guide" hidden></section>

  <section class="panel" id="p-contacts" hidden>
    <div class="card">
      <h2>Emergency contacts</h2>
      <p class="note">Check that these numbers are correct for your area and add your own.</p>
      <div id="contacts"></div>
      <div class="row" style="margin-top:10px">
        <input id="c-name" placeholder="Name" aria-label="Contact name">
        <input id="c-num" type="tel" placeholder="Phone number" aria-label="Phone number">
        <button class="btn primary" id="c-add" style="flex:0 0 auto">Add</button>
      </div>
    </div>
  </section>

  <section class="panel" id="p-safe" hidden>
    <div class="card">
      <h2>I’m safe</h2>
      <p class="note">Let family and friends know you are okay. Your message opens in WhatsApp or SMS, and you choose who gets it.</p>
      <label for="s-name">Your name</label><input id="s-name">
      <label for="s-place">Where you are</label><input id="s-place" list="districts">
      <div class="acts">
        <a class="btn primary" id="s-wa" target="_blank" rel="noopener">Send on WhatsApp</a>
        <a class="btn" id="s-sms">Send by SMS</a>
      </div>
    </div>
  </section>
</div>

<script>
/* ===== Data (edit these lists to change the app) ===== */
const TYPES = ["Flood","Storm or cyclone","Drought","Fire","Earthquake","Disease outbreak","Other"];
const SEV = [
  {id:"info",label:"Info",icon:"ℹ️"}, {id:"watch",label:"Watch",icon:"👀"},
  {id:"warning",label:"Warning",icon:"⚠️"}, {id:"danger",label:"Danger",icon:"🚨"}
];
const DISTRICTS = ["Balaka","Blantyre","Chikwawa","Chiradzulu","Chitipa","Dedza","Dowa","Karonga","Kasungu","Likoma","Lilongwe","Machinga","Mangochi","Mchinji","Mulanje","Mwanza","Mzimba","Neno","Nkhata Bay","Nkhotakota","Nsanje","Ntcheu","Ntchisi","Phalombe","Rumphi","Salima","Thyolo","Zomba"];
const GUIDES = {
  "Flood":{Before:["Know the nearest high ground and the way there.","Keep documents, medicine and cash in a waterproof bag.","Do not build or camp near rivers."],During:["Move to high ground early. Do not wait for the water to rise.","Never walk or drive through flood water.","Stay away from fallen power lines."],After:["Return home only when authorities say it is safe.","Boil or treat drinking water, because cholera spreads after floods.","Wash hands with soap often."]},
  "Storm or cyclone":{Before:["Secure the roof and loose items.","Store clean water, food, a torch and a charged phone.","Know the nearest strong building to shelter in."],During:["Stay indoors, away from windows.","If your house is weak, move to a strong building such as a school or church.","Do not shelter under big trees."],After:["Watch for fallen power lines and damaged walls.","Avoid flooded areas.","Check on neighbours, children and the elderly."]},
  "Drought":{Before:["Store water and dry food.","Plant drought-tolerant crops and ask your agriculture extension officer for advice.","Protect water sources."],During:["Ration water and keep it covered and clean.","Boil or treat drinking water.","Take children who look thin or swollen to a clinic."],After:["Replant with the advice of an extension officer.","Keep a small food and seed reserve for next season."]},
  "Fire":{Before:["Clear dry grass and rubbish around the house.","Keep water and sand nearby.","Teach children never to play with fire."],During:["Get out quickly and stay low if there is smoke.","Do not go back inside.","Call the fire service and tell neighbours."],After:["Stay away from burned or weak buildings.","Get burns and smoke problems checked at a clinic."]},
  "Earthquake":{Before:["Know a safe spot in each room, away from windows and heavy shelves.","Keep a torch and first-aid items ready."],During:["Drop to the ground, take cover under a strong table, and hold on.","If you are outside, move to an open space away from buildings.","Do not run out through falling objects."],After:["Expect aftershocks.","Check for injuries and help others.","Leave damaged buildings and do not re-enter."]},
  "Disease outbreak":{Before:["Wash hands with soap and clean water.","Use a latrine and keep water sources clean."],During:["Drink only boiled or treated water.","For severe diarrhoea or vomiting, give oral rehydration solution and go to a clinic fast.","Follow the advice of health workers."],After:["Keep following hygiene rules until health workers say the outbreak is over.","Help neighbours get correct information."]}
};
const DEFAULT_CONTACTS = [{name:"Police",num:"997"},{name:"Ambulance",num:"998"},{name:"Fire",num:"999"}];

/* ===== Storage (browser only, always wrapped in try/catch) ===== */
const KEY = "disaster-alert-v1";
let state = {alerts:[], contacts:DEFAULT_CONTACTS, name:"", place:""};
function load(){ try{ const s = JSON.parse(localStorage.getItem(KEY)); if(s && Array.isArray(s.alerts)) state = Object.assign(state, s); }catch(e){} }
function save(){ try{ localStorage.setItem(KEY, JSON.stringify(state)); }catch(e){} }

/* ===== Small helpers ===== */
const $ = id => document.getElementById(id);
function h(tag, props, ...kids){
  const el = document.createElement(tag);
  Object.entries(props||{}).forEach(([k,v])=>{ if(k==="class") el.className=v; else if(k.startsWith("on")) el.addEventListener(k.slice(2),v); else el.setAttribute(k,v); });
  kids.flat().filter(Boolean).forEach(k=>el.append(k));
  return el;
}
function fill(sel, items){ items.forEach(i=>sel.append(h("option",{value:i.v},i.t))); }
const sevOf = id => SEV.find(s=>s.id===id) || SEV[0];

/* ===== Alerts ===== */
function renderAlerts(){
  const fs = $("f-sev").value, fd = $("f-dist").value.trim().toLowerCase();
  const list = state.alerts.concat(live)
    .filter(a => (!fs || a.sev===fs) && (!fd || a.district.toLowerCase().includes(fd)))
    .sort((a,b)=> SEV.findIndex(s=>s.id===b.sev)-SEV.findIndex(s=>s.id===a.sev) || b.ts-a.ts);
  const box = $("alerts"); box.textContent = "";
  if(!list.length) box.append(h("p",{class:"note"},"No alerts to show."));
  list.forEach(a=>{
    const s = sevOf(a.sev);
    const text = s.label.toUpperCase()+": "+a.type+" in "+(a.district||"unknown area")+". "+a.msg;
    box.append(h("div",{class:"card alert "+a.sev+(a.resolved?" resolved":"")},
      h("div",{class:"tag"}, s.icon+" "+s.label+" · "+a.type+(a.resolved?" (resolved)":"")),
      h("div",{class:"meta"}, (a.district||"Area not set")+" · "+new Date(a.ts).toLocaleString()+(a.source?" · Source: "+a.source:"")),
      h("p",{style:"margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere"}, a.msg),
      h("div",{class:"acts"},
        h("a",{class:"btn small",target:"_blank",rel:"noopener",href:"https://wa.me/?text="+encodeURIComponent(text)},"Share"),
        a.live?null:h("button",{class:"btn small",onclick:()=>{ a.resolved=!a.resolved; save(); renderAll(); }}, a.resolved?"Reopen":"Mark resolved"),
        a.live?null:h("button",{class:"btn small",onclick:()=>{ state.alerts=state.alerts.filter(x=>x.id!==a.id); save(); renderAll(); }},"Delete"))));
  });
  const n = state.alerts.concat(live).filter(a=>a.sev==="danger" && !a.resolved).length;
  $("banner").hidden = !n;
  $("banner").textContent = "🚨 "+n+" active danger alert"+(n===1?"":"s")+". Check the list below.";
}
function addAlert(){
  const msg = $("a-msg").value.trim();
  if(!msg){ $("a-msg").focus(); return; }
  state.alerts.push({id:Date.now().toString(36), type:$("a-type").value, sev:$("a-sev").value, district:$("a-dist").value.trim(), msg, ts:Date.now(), resolved:false});
  $("a-msg").value = ""; save(); renderAll();
}

/* ===== Safety guide ===== */
function renderGuide(){
  const p = $("p-guide"); p.textContent = "";
  const card = h("div",{class:"card"}, h("h2",{},"What to do"));
  Object.entries(GUIDES).forEach(([name,steps])=>{
    card.append(h("details",{}, h("summary",{},name),
      Object.entries(steps).map(([when,items])=>[h("strong",{},when), h("ul",{}, items.map(t=>h("li",{},t)))])));
  });
  p.append(card, h("p",{class:"note"},"General advice only. Always follow instructions from local authorities."));
}

/* ===== Contacts ===== */
function renderContacts(){
  const box = $("contacts"); box.textContent = "";
  state.contacts.forEach((c,i)=>{
    box.append(h("div",{class:"row",style:"margin:6px 0"},
      h("strong",{style:"flex:2"},c.name),
      h("a",{class:"btn small",href:"tel:"+c.num.replace(/[^0-9+]/g,"")},"Call "+c.num),
      h("button",{class:"btn small",style:"flex:0 0 auto",onclick:()=>{ state.contacts.splice(i,1); save(); renderContacts(); }},"Remove")));
  });
}
function addContact(){
  const name = $("c-name").value.trim(), num = $("c-num").value.trim();
  if(!name || !num) return;
  state.contacts.push({name,num}); $("c-name").value = $("c-num").value = ""; save(); renderContacts();
}

/* ===== I am safe ===== */
function updateSafe(){
  state.name = $("s-name").value; state.place = $("s-place").value; save();
  const msg = "I am safe. " + (state.name ? "This is "+state.name+". " : "") + (state.place ? "I am in "+state.place+"." : "");
  $("s-wa").href = "https://wa.me/?text="+encodeURIComponent(msg.trim());
  $("s-sms").href = "sms:?body="+encodeURIComponent(msg.trim());
}

/* ===== Tabs and theme ===== */
const TABS = [["p-alerts","Alerts"],["p-guide","Safety guide"],["p-contacts","Contacts"],["p-safe","I’m safe"]];
function showTab(id){
  TABS.forEach(([pid])=>{ $(pid).hidden = pid!==id; });
  [...$("tabs").children].forEach((b,i)=>b.setAttribute("aria-selected", TABS[i][0]===id));
}
const root = document.documentElement;
function isDark(){ const t = root.getAttribute("data-theme"); return t ? t==="dark" : matchMedia("(prefers-color-scheme: dark)").matches; }
function paintTheme(){ $("theme").textContent = isDark() ? "☀️" : "🌙"; }

function renderAll(){ renderAlerts(); }

/* ===== Live alerts from the server ===== */
let live = [];
async function fetchLive(){
  const st = $("live-status");
  try{
    const r = await fetch("/api/alerts"); const d = await r.json();
    live = d.alerts || [];
    st.textContent = "Live alerts updated " + new Date(d.updated).toLocaleTimeString() + " · " + d.sources.map(s=>s.name+(s.ok?" ✓":" ✗")).join(", ");
  }catch(e){ st.textContent = "Live alerts unavailable right now. Showing saved alerts only."; }
  renderAlerts();
}

/* ===== Start ===== */
load();
TABS.forEach(([id,label])=>$("tabs").append(h("button",{class:"btn",role:"tab",onclick:()=>showTab(id)},label)));
fill($("a-type"), TYPES.map(t=>({v:t,t})));
fill($("a-sev"), SEV.map(s=>({v:s.id,t:s.icon+" "+s.label})));
fill($("f-sev"), [{v:"",t:"All severities"}].concat(SEV.map(s=>({v:s.id,t:s.label}))));
DISTRICTS.forEach(d=>$("districts").append(h("option",{value:d})));
$("a-add").onclick = addAlert; $("c-add").onclick = addContact;
$("f-sev").onchange = $("f-dist").oninput = renderAlerts;
$("s-name").value = state.name; $("s-place").value = state.place;
$("s-name").oninput = $("s-place").oninput = updateSafe;
try{ const t = localStorage.getItem("disaster-alert-theme"); if(t==="dark"||t==="light") root.setAttribute("data-theme",t); }catch(e){}
$("theme").onclick = ()=>{ const n = isDark()?"light":"dark"; root.setAttribute("data-theme",n); try{ localStorage.setItem("disaster-alert-theme",n); }catch(e){} paintTheme(); };
paintTheme(); renderGuide(); renderContacts(); updateSafe(); renderAll(); showTab("p-alerts"); fetchLive(); setInterval(fetchLive, 600000);
</script>
</body>
</html>
`;
