// Homelab Status Hub — site actions.
// One module used by the page (app.js) and by the bridge (bridge/action-bridge.html).
// Reads return only facts the public status board already shows, so the bridge
// shares them with any caller origin. Writes are page-only: they never run
// through the bridge, and the runtime asks the visitor to confirm them first.
// Data is a fixed demo dataset (data/status.json) plus a demo-state log kept in
// localStorage; live public-service facts come from the status APIs at call time.

const DATA_URL = new URL("./data/status.json", import.meta.url).href;
const STATE_KEY = "homelab-demo-state-v1";

function uid(prefix) {
  return prefix + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

function loadState() {
  try {
    return JSON.parse(localStorage.getItem(STATE_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveState(state) {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(state));
  } catch {
    // storage unavailable (e.g. blocked third-party context): keep in-memory only
  }
}

// Apply demo-state overlays (restarts / acknowledgements) to the base dataset.
function applyState(data, state) {
  const services = data.services.map((s) => {
    const overlay = (state.services || {})[s.id];
    return overlay ? { ...s, ...overlay } : { ...s };
  });
  const incidents = data.incidents.map((i) => {
    const overlay = (state.incidents || {})[i.id];
    return overlay ? { ...i, ...overlay } : { ...i };
  });
  return { services, incidents, note: data.note, as_of: data.as_of };
}

const ACTIONS = [
  {
    name: "website_get_status",
    description:
      "Read the current status of every homelab service: name, kind, status (up/degraded/down), 30-day uptime, latency, and how many incidents are open. Demo data.",
    effect: "read",
    availability: "bridge",
    callerOrigins: ["*"],
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "website_get_service_detail",
    description:
      "Read the detail of one homelab service by id (for example immich, jellyfin, nextcloud): status, uptime, latency, host, detail text, and its incidents.",
    effect: "read",
    availability: "bridge",
    callerOrigins: ["*"],
    parameters: {
      type: "object",
      properties: {
        service_id: { type: "string", description: "Service id, e.g. immich" },
      },
      required: ["service_id"],
    },
  },
  {
    name: "website_list_incidents",
    description:
      "List incidents, open ones by default. Pass status 'resolved' for resolved ones, or 'all' for every incident.",
    effect: "read",
    availability: "bridge",
    callerOrigins: ["*"],
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "resolved", "all"], description: "Which incidents to list" },
      },
      required: [],
    },
  },
  {
    name: "website_get_public_status",
    description:
      "Read the LIVE status of public services (GitHub and Cloudflare) from their official status APIs, right now. Use this for genuinely live facts.",
    effect: "read",
    availability: "bridge",
    callerOrigins: ["*"],
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "website_restart_service",
    description:
      "Restart one homelab service by id. Irreversible: the browser asks the visitor to confirm before it runs. Only call when the visitor asks for a restart.",
    effect: "irreversible",
    availability: "page",
    callerOrigins: [],
    parameters: {
      type: "object",
      properties: {
        service_id: { type: "string", description: "Service id, e.g. immich" },
      },
      required: ["service_id"],
    },
  },
  {
    name: "website_acknowledge_incident",
    description:
      "Acknowledge one open incident by id. The browser asks the visitor to confirm before it runs. Only call when the visitor asks to acknowledge it.",
    effect: "write",
    availability: "page",
    callerOrigins: [],
    parameters: {
      type: "object",
      properties: {
        incident_id: { type: "string", description: "Incident id, e.g. INC-1042" },
      },
      required: ["incident_id"],
    },
  },
];

function validateArgs(action, args) {
  if (!args || typeof args !== "object") return "arguments must be an object";
  for (const key of action.parameters.required || []) {
    if (args[key] === undefined || args[key] === null || args[key] === "") {
      return "missing required argument: " + key;
    }
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = (action.parameters.properties || {})[key];
    if (!spec) return "unknown argument: " + key;
    if (spec.type === "string" && typeof value !== "string") return "argument " + key + " must be a string";
    if (spec.enum && !spec.enum.includes(value)) return "argument " + key + " must be one of: " + spec.enum.join(", ");
  }
  return null;
}

export function createRegistry() {
  let dataPromise = null;
  function loadData() {
    if (!dataPromise) {
      dataPromise = fetch(DATA_URL).then((r) => {
        if (!r.ok) throw new Error("status data unavailable (HTTP " + r.status + ")");
        return r.json();
      });
    }
    return dataPromise;
  }

  async function snapshot() {
    const data = await loadData();
    return applyState(data, loadState());
  }

  async function execute(name, args) {
    const action = ACTIONS.find((a) => a.name === name);
    if (!action) return { ok: false, reason: "unknown action: " + name };
    const problem = validateArgs(action, args || {});
    if (problem) return { ok: false, reason: problem };

    if (name === "website_get_status") {
      const snap = await snapshot();
      return {
        ok: true,
        demo: true,
        services: snap.services.map((s) => ({
          id: s.id, name: s.name, kind: s.kind, status: s.status,
          uptime_30d: s.uptime_30d, latency_ms: s.latency_ms, host: s.host,
        })),
        open_incidents: snap.incidents.filter((i) => i.status === "open").length,
        page_url: location.origin + location.pathname,
        note: snap.note,
      };
    }

    if (name === "website_get_service_detail") {
      const snap = await snapshot();
      const service = snap.services.find((s) => s.id === args.service_id);
      if (!service) {
        return { ok: false, reason: "no service with id " + args.service_id + ". Known ids: " + snap.services.map((s) => s.id).join(", ") };
      }
      return {
        ok: true,
        demo: true,
        service,
        incidents: snap.incidents.filter((i) => i.service === service.id),
      };
    }

    if (name === "website_list_incidents") {
      const snap = await snapshot();
      const want = args.status || "open";
      const list = want === "all" ? snap.incidents : snap.incidents.filter((i) => i.status === want);
      return { ok: true, demo: true, incidents: list };
    }

    if (name === "website_get_public_status") {
      const endpoints = [
        { provider: "GitHub", url: "https://www.githubstatus.com/api/v2/status.json" },
        { provider: "Cloudflare", url: "https://www.cloudflarestatus.com/api/v2/status.json" },
      ];
      const results = await Promise.all(
        endpoints.map(async (e) => {
          try {
            const r = await fetch(e.url);
            if (!r.ok) return { provider: e.provider, ok: false, reason: "HTTP " + r.status };
            const j = await r.json();
            return {
              provider: e.provider,
              ok: true,
              indicator: j.status && j.status.indicator,
              description: j.status && j.status.description,
              updated_at: j.page && j.page.updated_at,
            };
          } catch (err) {
            return { provider: e.provider, ok: false, reason: String(err && err.message ? err.message : err) };
          }
        })
      );
      return { ok: true, live: true, providers: results };
    }

    if (name === "website_restart_service") {
      const snap = await snapshot();
      const service = snap.services.find((s) => s.id === args.service_id);
      if (!service) {
        return { ok: false, reason: "no service with id " + args.service_id + ". Known ids: " + snap.services.map((s) => s.id).join(", ") };
      }
      const state = loadState();
      state.services = state.services || {};
      state.services[service.id] = { status: "up", latency_ms: service.latency_ms ?? 30, last_restart: new Date().toISOString() };
      state.restarts = state.restarts || [];
      const receipt = {
        receipt_id: uid("rst"),
        action: "restart_service",
        service_id: service.id,
        service_name: service.name,
        previous_status: service.status,
        new_status: "up",
        at: new Date().toISOString(),
      };
      state.restarts.push(receipt);
      saveState(state);
      if (typeof document !== "undefined") {
        document.dispatchEvent(new CustomEvent("homelab-state-changed"));
      }
      return { ok: true, receipt, message: service.name + " restarted and reports up." };
    }

    if (name === "website_acknowledge_incident") {
      const snap = await snapshot();
      const incident = snap.incidents.find((i) => i.id === args.incident_id);
      if (!incident) {
        return { ok: false, reason: "no incident with id " + args.incident_id + ". Known ids: " + snap.incidents.map((i) => i.id).join(", ") };
      }
      if (incident.status !== "open") {
        return { ok: false, reason: "incident " + incident.id + " is " + incident.status + ", not open" };
      }
      const state = loadState();
      state.incidents = state.incidents || {};
      state.incidents[incident.id] = { acknowledged: true };
      const receipt = {
        receipt_id: uid("ack"),
        action: "acknowledge_incident",
        incident_id: incident.id,
        title: incident.title,
        at: new Date().toISOString(),
      };
      saveState(state);
      if (typeof document !== "undefined") {
        document.dispatchEvent(new CustomEvent("homelab-state-changed"));
      }
      return { ok: true, receipt, message: "Incident " + incident.id + " acknowledged." };
    }

    return { ok: false, reason: "unhandled action: " + name };
  }

  return {
    catalog: (availability) =>
      ACTIONS.filter((a) => !availability || a.availability === availability).map((a) => ({
        name: a.name,
        description: a.description,
        effect: a.effect,
        parameters: a.parameters,
        availability: a.availability,
        callerOrigins: a.callerOrigins,
      })),
    execute,
    snapshot,
  };
}
