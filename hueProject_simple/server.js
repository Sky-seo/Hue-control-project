/////////////////////// imports //////////////////
const http = require("http");
const fs   = require("fs");
const path = require("path");
const { analyze, readLatestEntry } = require("./analyze");
//////////////////////////////////////////////////


// settings
const PORT        = 8080;
const CONFIG_FILE = path.join(__dirname, "config.json");

// manual mode: warm orange color and 5 brightness steps
const WARM_ORANGE       = [255, 210, 140];
const MANUAL_BRI_LEVELS = [50, 100, 150, 200, 254];


/////////////////////// config //////////////////
// hue bridge connection info (saved in config.json)
let config = {
  address:  "",   // e.g. "192.168.1.100"
  userid:   "",   // hue bridge user id
  lightIds: [1],  // which bulbs to control
};

function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    config = { ...config, ...saved };
  }
}

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}
/////////////////////////////////////////////////


/////////////////////// app state //////////////////
// this object gets sent to the dashboard as JSON
let state = {
  timestamp:      null,       // when weather was last fetched
  entry:          null,       // raw weather data (temp, sunrise, sunset...)
  result:         null,       // analyzed result (color, brightness, isNight...)
  weatherStatus:  "unknown",
  hueStatus:      "unknown",
  lastError:      null,
  mode:           "live",     // "live" or "manual"
  isOn:           true,       // is the light currently on?
  manualBriLevel: 0,          // current manual brightness step (0–4)
};

////////////////////////////////////////////////////


// log helper with timestamp
function log(msg) {
  const time = new Date().toTimeString().slice(0, 8);
  console.log("[" + time + "] " + msg);
}


/////////////////////// weather //////////////////
// read latest entry from weather_log.json and run analyze
function syncWeather() {
  try {
    const entry  = readLatestEntry();
    const result = analyze(entry);
    state.entry         = entry;
    state.result        = result;
    state.timestamp     = new Date().toISOString();
    state.weatherStatus = "ok";
    state.lastError     = null;
  } catch (err) {
    state.weatherStatus = "error";
    state.lastError     = err.message;
    log("weather sync failed: " + err.message);
  }
}
//////////////////////////////////////////////////


/////////////////////// hue bridge //////////////////
// send HTTP request to the hue bridge
async function hueRequest(command, method, body) {
  if (!config.address) throw new Error("Bridge address not set");
  if (command && !config.userid) throw new Error("Bridge user ID not set");

  const url = command === null
    ? "http://" + config.address + "/api"
    : "http://" + config.address + "/api/" + config.userid + command;

  const options = {
    method:  method || "GET",
    headers: { accept: "application/json" },
  };

  if (body) {
    options.headers["content-type"] = "application/json";
    options.body = JSON.stringify(body);
  }

  const res  = await fetch(url, options);
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}


/////////////////////// color math //////////////////

// hue bulbs use xy color instead of RGB — convert between them
function rgbToXy(r, g, b) {
  // normalize 0–255 to 0–1
  r = r / 255;
  g = g / 255;
  b = b / 255;

  // gamma correction (required by hue)
  function gamma(c) {
    return c > 0.04045 ? Math.pow((c + 0.055) / 1.055, 2.4) : c / 12.92;
  }
  r = gamma(r);
  g = gamma(g);
  b = gamma(b);

  // convert to xy
  const X = r * 0.4124 + g * 0.3576 + b * 0.1805;
  const Y = r * 0.2126 + g * 0.7152 + b * 0.0722;
  const Z = r * 0.0193 + g * 0.1192 + b * 0.9505;
  const sum = X + Y + Z;
  if (sum === 0) return [0, 0];
  return [+(X / sum).toFixed(4), +(Y / sum).toFixed(4)];
}
////////////////////////////////////////////////////


// set color and brightness on all configured bulbs
async function setLights(brightness, rgb, transitiontime) {
  if (!config.address || !config.userid) { state.hueStatus = "unknown"; return; }

  const payload = {
    on:             true,
    bri:            Math.max(1, Math.min(254, brightness)),
    xy:             rgbToXy(rgb[0], rgb[1], rgb[2]),
    transitiontime: transitiontime || 40,  // in 100ms units
  };

  let allOk = true;
  for (const lightId of config.lightIds) {
    try {
      await hueRequest("/lights/" + lightId + "/state", "PUT", payload);
    } catch (err) {
      allOk = false;
      state.lastError = "Light " + lightId + ": " + err.message;
    }
  }
  state.hueStatus = allOk ? "ok" : "error";
}


// turn all bulbs on or off
async function setLightsOnOff(on) {
  if (!config.address || !config.userid) { state.hueStatus = "unknown"; return; }

  let allOk = true;
  for (const lightId of config.lightIds) {
    try {
      await hueRequest("/lights/" + lightId + "/state", "PUT", { on: on, transitiontime: 4 });
    } catch (err) {
      allOk = false;
      state.lastError = "Light " + lightId + ": " + err.message;
    }
  }
  state.hueStatus = allOk ? "ok" : "error";
}


// read the POST request body as JSON
function readBody(req) {
  return new Promise(function (resolve, reject) {
    let data = "";
    req.on("data",  function (chunk) { data += chunk; });
    req.on("end",   function () {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch (err) { reject(err); }
    });
    req.on("error", reject);
  });
}


/////////////////////// HTTP server //////////////////

const server = http.createServer(async function (req, res) {
  const url    = req.url;
  const method = req.method;

  function sendJSON(statusCode, obj) {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  }

  try {

    // static files
    if (url === "/") {
      const html = fs.readFileSync(path.join(__dirname, "dashboard.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    if (url === "/dashboard.css") {
      const css = fs.readFileSync(path.join(__dirname, "dashboard.css"), "utf8");
      res.writeHead(200, { "Content-Type": "text/css" });
      return res.end(css);
    }
    if (url === "/dashboard.js") {
      const js = fs.readFileSync(path.join(__dirname, "dashboard.js"), "utf8");
      res.writeHead(200, { "Content-Type": "text/javascript" });
      return res.end(js);
    }

    // send current state to the dashboard
    if (url === "/api/state" && method === "GET") {
      return sendJSON(200, state);
    }

    // get / save bridge config
    if (url === "/api/config" && method === "GET") {
      return sendJSON(200, { address: config.address, userid: config.userid, lightIds: config.lightIds });
    }
    if (url === "/api/config" && method === "POST") {
      const body = await readBody(req);
      if (body.address  !== undefined) config.address  = body.address.trim();
      if (body.userid   !== undefined) config.userid   = body.userid.trim();
      if (body.lightIds !== undefined) {
        config.lightIds = body.lightIds
          .map(function (n) { return parseInt(n); })
          .filter(function (n) { return !isNaN(n); });
      }
      saveConfig();
      return sendJSON(200, { ok: true });
    }

    // button 1 / dashboard: switch to live mode
    if (url === "/api/live" && method === "POST") {
      state.mode = "live";
      syncWeather();
      if (state.isOn && state.result) await setLights(state.result.brightness, state.result.rgb, 10);
      log("mode → live");
      return sendJSON(200, state);
    }

    // button 2: cycle manual brightness (warm orange, 5 levels)
    // first press → enter manual at level 0
    // next presses → advance level (wraps around 0–4)
    if (url === "/api/manual" && method === "POST") {
      if (state.mode === "manual") {
        state.manualBriLevel = (state.manualBriLevel + 1) % MANUAL_BRI_LEVELS.length;
      } else {
        state.mode           = "manual";
        state.manualBriLevel = 0;
      }
      const bri = MANUAL_BRI_LEVELS[state.manualBriLevel];
      if (state.isOn) await setLights(bri, WARM_ORANGE, 4);
      log("mode → manual  level " + (state.manualBriLevel + 1) + "/5  bri " + bri);
      return sendJSON(200, state);
    }

    // dashboard - button: step manual brightness down (wraps 0→4)
    if (url === "/api/manual/down" && method === "POST") {
      if (state.mode === "manual") {
        state.manualBriLevel = (state.manualBriLevel - 1 + MANUAL_BRI_LEVELS.length) % MANUAL_BRI_LEVELS.length;
      } else {
        state.mode           = "manual";
        state.manualBriLevel = MANUAL_BRI_LEVELS.length - 1;
      }
      const bri = MANUAL_BRI_LEVELS[state.manualBriLevel];
      if (state.isOn) await setLights(bri, WARM_ORANGE, 4);
      log("mode → manual  level " + (state.manualBriLevel + 1) + "/5  bri " + bri);
      return sendJSON(200, state);
    }

    // button 3 / power button: toggle on/off
    if (url === "/api/toggle" && method === "POST") {
      state.isOn = !state.isOn;
      if (state.isOn) {
        // restore current mode's color on turn-on
        if (state.mode === "live" && state.result) {
          await setLights(state.result.brightness, state.result.rgb, 10);
        } else {
          await setLights(MANUAL_BRI_LEVELS[state.manualBriLevel], WARM_ORANGE, 10);
        }
      } else {
        await setLightsOnOff(false);
      }
      log("toggle → " + (state.isOn ? "ON" : "OFF"));
      return sendJSON(200, state);
    }

    // force weather refresh
    if (url === "/api/update" && method === "POST") {
      syncWeather();
      if (state.isOn && state.mode === "live" && state.result)
        await setLights(state.result.brightness, state.result.rgb);
      return sendJSON(200, state);
    }

    // raw hue bridge proxy for debugging via curl
    if (url === "/api/hue" && method === "POST") {
      const body   = await readBody(req);
      const result = await hueRequest(body.command || null, body.method || "GET", body.body || null);
      return sendJSON(200, result);
    }

    return sendJSON(404, { error: "Not found" });

  } catch (err) {
    log("server error: " + err.message);
    if (!res.headersSent) sendJSON(500, { error: err.message });
  }
});

////////////////////////////////////////////////////


/////////////////////// startup //////////////////

loadConfig();
syncWeather();

// auto-sync weather every 5 minutes (live mode only)
setInterval(function () {
  if (state.mode === "live") {
    syncWeather();
    if (state.isOn && state.result) setLights(state.result.brightness, state.result.rgb);
  }
}, 5 * 60 * 1000);

server.listen(PORT, function () {
  log("server running at http://localhost:" + PORT);
});

//////////////////////////////////////////////////
