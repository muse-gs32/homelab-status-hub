// Homelab Status Hub — minimal browser runtime for the open agentic web (MVP Profile 0.3).
// Written for this site. It fetches the public agent-manifest.json and the resolved
// network JSON, validates them, and runs the network in the visitor's browser:
//   - BYOK inference: the visitor's key goes only to the router they pick, never to
//     a peer site, a manifest, a prompt, or a tool argument. No publisher key exists.
//   - Site actions: reads run at once; writes / irreversible actions show a
//     confirmation dialog (action, origin, arguments, receipt) before they run.
//   - Peer networks: loaded only after a consent card names the origin and the
//     request; the peer runs here on the caller's router and key, with no chat
//     history and no private context (sly_data: none is defined or forwarded).
//   - Execution limits: 12 steps per agent, 24 agent calls and 90 s per turn,
//     at most 4 partner calls per message (1 per partner), nesting depth 5.
//   - Fail closed: an unresolvable, unallowed or over-budget call is reported
//     as an error, never presented as success. A timeout after a write begins
//     is reported as an unknown outcome and never retried by this runtime.
// Test hooks (not part of the published path): ?mock=1 loads mock-model.js, a
// scripted stand-in for the LLM used only to check the UI and the peer flow
// without a key. ?peer=<url> overrides the links.json peer binding for local
// checks. Neither changes the published artifacts.

import { createRegistry } from "./site-actions.js";

const $ = (sel, root = document) => root.querySelector(sel);
const params = new URLSearchParams(location.search);
const SETTINGS_KEY = "oaw-settings-v1";
const NETWORK_NAME_RE = /^[A-Za-z0-9_]+$/;

const PROVIDERS = {
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
  gemini: { label: "Google Gemini (OpenAI-compatible)", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", model: "gemini-2.5-flash" },
  custom: { label: "Custom OpenAI-compatible endpoint", baseUrl: "", model: "" },
};

const state = {
  manifest: null,
  manifestBase: null,
  network: null,
  links: null,
  registry: createRegistry(),
  settings: loadSettings(),
  mock: null,
  alwaysAllowed: new Set(),
  trace: [],
  turnBudget: null,
  peerOverride: params.get("peer") || null,
};

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveSettings(s) {
  state.settings = s;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    // storage unavailable: settings last for this tab only
  }
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Minimal Markdown: paragraphs, **bold**, `code`, [links](url), lists, tables.
function md(text) {
  const lines = String(text || "").split("\n");
  let html = "";
  let i = 0;
  const inline = (s) =>
    esc(s)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const head = line.split("|").slice(1, -1).map((c) => `<th>${inline(c.trim())}</th>`).join("");
      const rows = [];
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows.push("<tr>" + lines[i].split("|").slice(1, -1).map((c) => `<td>${inline(c.trim())}</td>`).join("") + "</tr>");
        i++;
      }
      html += `<table><thead><tr>${head}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`);
        i++;
      }
      html += `<ul>${items.join("")}</ul>`;
      continue;
    }
    if (line.trim() === "") { i++; continue; }
    html += `<p>${inline(line)}</p>`;
    i++;
  }
  return html || "<p></p>";
}

function trace(event) {
  state.trace.push({ at: new Date().toISOString(), ...event });
  const list = $("#trace-list");
  if (list) {
    const li = document.createElement("li");
    li.textContent = `${event.kind}: ${event.text}`;
    list.appendChild(li);
  }
}

function setStatus(text) {
  const el = $("#assistant-status");
  if (el) el.textContent = text;
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { Accept: "application/json", ...(opts.headers || {}) } });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.json();
}

function resolveUrl(base, rel) {
  try {
    return new URL(rel, base).href;
  } catch {
    throw new Error(`cannot resolve ${rel} against ${base}`);
  }
}

function expandPlaceholders(text, replacements) {
  return String(text || "").replace(/\{([a-z_]+)\}/g, (m, key) =>
    Object.prototype.hasOwnProperty.call(replacements, key) ? replacements[key] : m);
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== "object") throw new Error("agent-manifest.json is not an object");
  if (!Array.isArray(manifest.networks) || manifest.networks.length === 0) throw new Error("manifest lists no networks");
  for (const n of manifest.networks) {
    if (!n.name || !NETWORK_NAME_RE.test(n.name)) throw new Error("manifest network has a bad name: " + JSON.stringify(n.name));
    if (!n.front_man) throw new Error("manifest network " + n.name + " has no front_man");
    if (!n.hocon) throw new Error("manifest network " + n.name + " has no hocon location");
  }
  if (manifest.deployment && manifest.deployment.mode && manifest.deployment.mode !== "static") {
    throw new Error("deployment.mode must be static, got " + manifest.deployment.mode);
  }
  return manifest;
}

function validateNetwork(network, manifest) {
  if (!network || typeof network !== "object") throw new Error("network definition is not an object");
  if (!Array.isArray(network.tools) || network.tools.length === 0) throw new Error("network defines no agents");
  const names = new Set();
  for (const agent of network.tools) {
    if (!agent.name || names.has(agent.name)) throw new Error("network has a duplicate or missing agent name: " + JSON.stringify(agent.name));
    names.add(agent.name);
    if (!agent.function || !agent.function.description) throw new Error("agent " + agent.name + " has no function description");
    if (!agent.instructions) throw new Error("agent " + agent.name + " has no instructions");
    if (!Array.isArray(agent.tools)) throw new Error("agent " + agent.name + " has no tools list");
  }
  const frontName = manifest.networks[0].front_man;
  if (!names.has(frontName)) throw new Error("front agent " + frontName + " is not defined in the network");
  const actionNames = new Set((manifest.actions && manifest.actions.agentTools) || []);
  for (const agent of network.tools) {
    for (const tool of agent.tools) {
      if (names.has(tool)) continue;
      if (actionNames.has(tool)) continue;
      if (typeof tool === "string" && /^https:\/\//.test(tool)) continue;
      if (tool && typeof tool === "object" && tool.url) continue;
      throw new Error(`agent ${agent.name} lists an unresolvable tool: ${JSON.stringify(tool)}`);
    }
  }
  return network;
}

function activeRouter() {
  const s = state.settings;
  const baseUrl = (s.baseUrl || (state.manifest.llm_router && state.manifest.llm_router.base_url) || "").replace(/\/$/, "");
  const model = s.model || (state.network.llm_config && state.network.llm_config.model_name) || "";
  return { baseUrl, model, apiKey: s.apiKey || "" };
}

// Gemini 3 (via the OpenAI-compatible endpoint) attaches an opaque thought
// signature to tool calls: delta.extra_content.google.thought_signature, or
// the same field on the tool call itself. The signature must be echoed back
// on the same function call in the next request, or the router answers
// HTTP 400 ("Function call is missing a thought_signature in functionCall
// parts"). It is never decoded, only round-tripped verbatim.
function thoughtSignatureOf(extra) {
  return extra && extra.google && typeof extra.google.thought_signature === "string" ? extra.google.thought_signature : "";
}

async function llmChat(messages, tools) {
  if (state.mock) return state.mock.chat(messages, tools, activeRouter());
  const router = activeRouter();
  if (!router.apiKey) throw new Error("No API key saved. Add one in AI model settings to chat.");
  if (!router.baseUrl || !router.model) throw new Error("No router or model configured. Add them in AI model settings.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);
  let res;
  try {
    res = await fetch(router.baseUrl + "/chat/completions", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + router.apiKey },
      body: JSON.stringify({ model: router.model, messages, tools, tool_choice: "auto", stream: true }),
    });
  } finally {
    clearTimeout(timeout);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Router ${router.baseUrl} returned HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    const j = await res.json().catch(() => null);
    const choice = j && j.choices && j.choices[0];
    if (!choice) throw new Error("Router reply was not SSE and had no choices.");
    const toolCalls = (choice.message && choice.message.tool_calls) || [];
    // A non-streamed reply can carry the signature once at message level
    // instead of per tool call; attribute it to the first unsigned call.
    const msgSig = thoughtSignatureOf(choice.message && choice.message.extra_content);
    if (msgSig) {
      const firstUnsigned = toolCalls.find((t) => !thoughtSignatureOf(t.extra_content));
      if (firstUnsigned) firstUnsigned.extra_content = { google: { thought_signature: msgSig } };
    }
    return { content: (choice.message && choice.message.content) || "", toolCalls };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let content = "";
  const toolCalls = {};
  let pendingThoughtSignature = "";
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of chunk.split("\n")) {
        const data = line.startsWith("data:") ? line.slice(5).trim() : "";
        if (!data || data === "[DONE]") continue;
        let j;
        try { j = JSON.parse(data); } catch { continue; }
        const delta = j.choices && j.choices[0] && j.choices[0].delta;
        if (!delta) continue;
        if (delta.content) content += delta.content;
        // Signature seen at delta level (ahead of the tool call it belongs
        // to); hold it until the call's own chunks arrive.
        const turnSig = thoughtSignatureOf(delta.extra_content);
        if (turnSig) pendingThoughtSignature = turnSig;
        for (const tc of delta.tool_calls || []) {
          const slot = (toolCalls[tc.index] = toolCalls[tc.index] || { id: tc.id || "", type: "function", function: { name: "", arguments: "" } });
          if (tc.id) slot.id = tc.id;
          if (tc.function) {
            if (tc.function.name) slot.function.name += tc.function.name;
            if (tc.function.arguments) slot.function.arguments += tc.function.arguments;
          }
          const callSig = thoughtSignatureOf(tc.extra_content);
          if (callSig) slot.extra_content = { google: { thought_signature: callSig } };
        }
      }
    }
  }
  const calls = Object.values(toolCalls).filter((t) => t.function.name);
  if (pendingThoughtSignature) {
    const firstUnsigned = calls.find((t) => !thoughtSignatureOf(t.extra_content));
    if (firstUnsigned) firstUnsigned.extra_content = { google: { thought_signature: pendingThoughtSignature } };
  }
  return { content, toolCalls: calls };
}

function toolSchemas(agent, context) {
  const schemas = [];
  const network = context.network;
  const agentNames = new Set(network.tools.map((a) => a.name));
  for (const tool of agent.tools || []) {
    if (agentNames.has(tool)) {
      const target = network.tools.find((a) => a.name === tool);
      schemas.push({
        type: "function",
        function: { name: tool, description: target.function.description, parameters: target.function.parameters },
      });
    } else if (typeof tool === "string" && tool.startsWith("website_")) {
      const entry = context.actions.find((a) => a.name === tool);
      if (entry) {
        schemas.push({ type: "function", function: { name: tool, description: entry.description, parameters: entry.parameters } });
      }
    } else if (typeof tool === "string" && /^https:\/\//.test(tool)) {
      const label = (context.linkLabels && context.linkLabels[tool]) || tool.split("/").pop();
      schemas.push({
        type: "function",
        function: {
          name: tool.split("/").pop(),
          description: `Hand off to the ${label} network.`,
          parameters: {
            type: "object",
            properties: { request: { type: "string", description: "The request in plain language, under 140 characters." } },
            required: ["request"],
          },
        },
      });
    }
  }
  return schemas;
}

function budgetCheck(ctx) {
  if (ctx.calls >= 24) throw new Error("Turn budget exceeded: 24 agent calls.");
  if (Date.now() - ctx.startedAt > 90000) throw new Error("Turn budget exceeded: 90 seconds.");
  if (ctx.depth > 5) throw new Error("Composition depth exceeded (max 5).");
}

async function runAgent(agentName, request, ctx) {
  budgetCheck(ctx);
  const agent = ctx.network.tools.find((a) => a.name === agentName);
  if (!agent) throw new Error("Unknown agent: " + agentName);
  const replacements = { ...(ctx.network.commondefs?.replacement_strings || {}) };
  const system = expandPlaceholders(agent.instructions, replacements);
  const messages = [
    { role: "system", content: system },
    { role: "user", content: request },
  ];
  const tools = toolSchemas(agent, ctx);
  const maxSteps = ctx.network.max_steps || 12;
  for (let step = 0; step < maxSteps; step++) {
    budgetCheck(ctx);
    ctx.calls++;
    const reply = await llmChat(messages, tools);
    messages.push({ role: "assistant", content: reply.content || "", tool_calls: reply.toolCalls.length ? reply.toolCalls : undefined });
    if (!reply.toolCalls.length) return reply.content || "";
    for (const call of reply.toolCalls) {
      const result = await dispatchTool(call, ctx);
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  return "Stopped: the agent used its step limit before answering.";
}

async function dispatchTool(call, ctx) {
  const name = call.function.name;
  let args = {};
  try {
    args = JSON.parse(call.function.arguments || "{}");
  } catch {
    return { status: "error", error: `Error from tool '${name}': arguments are not valid JSON.` };
  }
  try {
    const agentNames = new Set(ctx.network.tools.map((a) => a.name));
    if (agentNames.has(name)) {
      const text = await runAgent(name, args.request || "", { ...ctx, depth: ctx.depth + 1 });
      return { status: "succeeded", text };
    }
    if (name.startsWith("website_")) {
      return await runSiteAction(name, args, ctx);
    }
    // Peer network tool: the name is the network's last path segment.
    const peerUrl = (ctx.network.tools
      .flatMap((a) => a.tools || [])
      .find((t) => typeof t === "string" && t.endsWith("/" + name)));
    if (peerUrl) {
      const text = await runPeer(peerUrl, args.request || "", ctx);
      return { status: "succeeded", text };
    }
    return { status: "error", error: `Error from tool '${name}': no such tool on this network.` };
  } catch (err) {
    return { status: "error", error: `Error from tool '${name}': ${err.message}` };
  }
}

async function runSiteAction(name, args, ctx) {
  const entry = ctx.actions.find((a) => a.name === name);
  if (!entry) return { status: "error", error: `Error from tool '${name}': action not registered.` };
  trace({ kind: "tool", text: `${name} ${JSON.stringify(args)} (effect: ${entry.effect})` });
  if (entry.effect === "write" || entry.effect === "irreversible") {
    // Read-only check first: show the visitor what will happen.
    const check = await readCheckFor(name, args, ctx);
    if (check && check.refusal) return { status: "succeeded", ok: false, reason: check.refusal };
    const approved = await requestConfirm({
      action: name,
      origin: location.origin,
      effect: entry.effect,
      args,
      details: check && check.details ? check.details : "",
    });
    if (!approved) return { status: "cancelled", ok: false, reason: "The visitor declined." };
  }
  let result;
  try {
    result = await ctx.registry.execute(name, args);
  } catch (err) {
    return { status: "unknown", error: `The call to ${name} may or may not have run: ${err.message}. Do not retry.` };
  }
  if (result && result.ok) {
    trace({ kind: "receipt", text: `${name} -> ${JSON.stringify(result.receipt || result).slice(0, 200)}` });
    return { status: "succeeded", ...result };
  }
  return { status: "succeeded", ok: false, reason: (result && result.reason) || "The site refused the call." };
}

async function readCheckFor(name, args, ctx) {
  try {
    if (name === "website_restart_service") {
      const d = await ctx.registry.execute("website_get_service_detail", { service_id: args.service_id });
      if (!d.ok) return { refusal: d.reason };
      return { details: `${d.service.name} is currently ${d.service.status} (uptime 30d ${d.service.uptime_30d}%). Restarting it will briefly stop it, then it reports up.` };
    }
    if (name === "website_acknowledge_incident") {
      const d = await ctx.registry.execute("website_list_incidents", { status: "open" });
      const inc = (d.incidents || []).find((i) => i.id === args.incident_id);
      if (!inc) return { refusal: "Incident " + args.incident_id + " is not open." };
      return { details: `Incident ${inc.id}: ${inc.title} (severity ${inc.severity}, opened ${inc.opened}).` };
    }
  } catch (err) {
    return { refusal: "Could not read the current state: " + err.message };
  }
  return null;
}

async function runPeer(peerUrl, request, ctx) {
  if (ctx.partnerCalls >= 4) return "Skipped: this message already used its 4 partner calls.";
  if (ctx.partnersUsed.has(peerUrl)) return "Skipped: this partner was already called once in this message.";
  const label = (ctx.network.link_labels && ctx.network.link_labels[peerUrl]) || peerUrl.split("/").pop();
  const origin = new URL(peerUrl).origin;
  const consent = await requestConsent({ label, origin, requestText: request });
  if (consent === "decline") return `The user declined to contact ${origin}.`;
  ctx.partnerCalls++;
  ctx.partnersUsed.add(peerUrl);
  trace({ kind: "peer", text: `Loading ${label} (${peerUrl}) after consent: ${consent}` });
  const allowed = (state.manifest.allowed_peers || []).some((o) => origin === o || origin.endsWith("." + o.replace(/^https?:\/\//, "")));
  if (!allowed && !(state.manifest.allowed_peers || []).includes(origin)) {
    return `Error from tool: origin ${origin} is not in this site's allowed_peers.`;
  }
  try {
    const base = peerUrl.slice(0, peerUrl.lastIndexOf("/") + 1);
    const peerManifest = validateManifest(await fetchJson(base + "agent-manifest.json"));
    const networkName = peerUrl.split("/").pop();
    const entry = peerManifest.networks.find((n) => n.name === networkName);
    if (!entry) return `Error from ${origin}: no network named ${networkName} in its manifest.`;
    const peerNetwork = validateNetwork(await fetchJson(resolveUrl(base, entry.hocon)), peerManifest);
    trace({ kind: "peer", text: `${label}: manifest and network validated; front agent ${entry.front_man}` });
    // The peer's key is never sent: it runs on this caller's router and key.
    let bridgeActions = [];
    let bridge = null;
    if (peerManifest.actions && peerManifest.actions.bridge) {
      bridge = await openBridge(resolveUrl(base, peerManifest.actions.bridge));
      bridgeActions = bridge.actions;
      trace({ kind: "peer", text: `${label}: bridge exposes ${bridgeActions.map((a) => a.name).join(", ") || "no actions"}` });
    }
    const peerCtx = {
      network: peerNetwork,
      linkLabels: peerNetwork.link_labels || {},
      actions: bridgeActions,
      // Bridge-backed executor: peer reads run in the peer's own bridge frame.
      registry: bridge ? { execute: (name, args) => bridge.call(name, args), snapshot: async () => ({}) } : null,
      calls: ctx.calls,
      startedAt: ctx.startedAt,
      depth: ctx.depth + 1,
      partnerCalls: 0,
      partnersUsed: new Set(),
    };
    const text = await runAgent(entry.front_man, request, peerCtx);
    ctx.calls = peerCtx.calls;
    if (bridge) bridge.close();
    return text;
  } catch (err) {
    return `Error from ${origin}: ${err.message}`;
  }
}

function openBridge(bridgeUrl) {
  const bridgeOrigin = new URL(bridgeUrl).origin;
  let seq = 0;
  const pending = new Map();
  const frame = document.createElement("iframe");
  frame.style.display = "none";
  frame.src = bridgeUrl;
  const onMsg = (event) => {
    if (event.origin !== bridgeOrigin || !event.data || event.data.type !== "homelab-bridge-reply") return;
    const resolve = pending.get(event.data.id);
    if (resolve) {
      pending.delete(event.data.id);
      resolve(event.data);
    }
  };
  window.addEventListener("message", onMsg);
  const loaded = new Promise((resolve) => {
    frame.addEventListener("load", () => resolve(true));
    setTimeout(() => resolve(false), 10000);
  });
  document.body.appendChild(frame);
  const post = (msg) =>
    new Promise((resolve) => {
      const id = "m" + (++seq);
      pending.set(id, resolve);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          resolve({ ok: false, reason: "bridge did not answer in time" });
        }
      }, 10000);
      frame.contentWindow.postMessage({ type: "homelab-bridge", id, ...msg }, bridgeOrigin);
    });
  const ready = loaded.then(async (ok) => {
    if (!ok) return [];
    const reply = await post({ method: "list-actions" });
    return reply && reply.ok ? reply.actions || [] : [];
  });
  return ready.then((actions) => ({
    actions,
    call: async (name, args) => {
      const reply = await post({ method: "call-action", action: name, arguments: args || {} });
      if (reply && reply.ok) return reply.result;
      return { ok: false, reason: (reply && reply.reason) || "bridge call failed" };
    },
    close: () => {
      window.removeEventListener("message", onMsg);
      frame.remove();
    },
  }));
}

function loadBridge(bridgeUrl) {
  return openBridge(bridgeUrl).then((b) => {
    const actions = b.actions;
    b.close();
    return actions;
  });
}

function requestConsent({ label, origin, requestText }) {
  if (state.alwaysAllowed.has(origin)) return Promise.resolve("always");
  return new Promise((resolve) => {
    const dlg = $("#consent-dialog");
    $("#consent-label").textContent = label;
    $("#consent-origin").textContent = origin;
    $("#consent-request").textContent = requestText.slice(0, 140);
    dlg.showModal();
    const done = (v) => {
      dlg.close();
      if (v === "always") state.alwaysAllowed.add(origin);
      trace({ kind: "consent", text: `${label} (${origin}): ${v}` });
      resolve(v);
    };
    $("#consent-allow").onclick = () => done("allow");
    $("#consent-always").onclick = () => done("always");
    $("#consent-decline").onclick = () => done("decline");
    dlg.oncancel = () => done("decline");
  });
}

function requestConfirm({ action, origin, effect, args, details }) {
  return new Promise((resolve) => {
    const dlg = $("#confirm-dialog");
    $("#confirm-action").textContent = action;
    $("#confirm-origin").textContent = origin;
    $("#confirm-effect").textContent = effect === "irreversible" ? "This cannot be undone." : "This changes the hub.";
    $("#confirm-args").textContent = JSON.stringify(args, null, 2);
    $("#confirm-details").textContent = details || "";
    dlg.showModal();
    const done = (v) => {
      dlg.close();
      trace({ kind: "confirm", text: `${action}: ${v ? "confirmed" : "declined"}` });
      resolve(v);
    };
    $("#confirm-yes").onclick = () => done(true);
    $("#confirm-no").onclick = () => done(false);
    dlg.oncancel = () => done(false);
  });
}

async function runTurn(userText) {
  const ctx = {
    network: state.network,
    linkLabels: state.network.link_labels || {},
    actions: state.registry.catalog(),
    registry: state.registry,
    calls: 0,
    startedAt: Date.now(),
    depth: 0,
    partnerCalls: 0,
    partnersUsed: new Set(),
  };
  addMessage("user", userText);
  const thinking = addMessage("assistant", "…");
  try {
    const text = await runAgent(state.manifest.networks[0].front_man, userText, ctx);
    thinking.querySelector(".msg-body").innerHTML = md(text);
  } catch (err) {
    thinking.querySelector(".msg-body").innerHTML = md("Could not finish that: " + err.message);
    trace({ kind: "error", text: err.message });
  }
  trace({ kind: "turn", text: `finished: ${ctx.calls} agent calls, ${ctx.partnerCalls} partner calls` });
}

function addMessage(role, text) {
  const wrap = document.createElement("div");
  wrap.className = "msg " + role;
  wrap.innerHTML = `<div class="msg-body">${role === "assistant" ? md(text) : esc(text)}</div>`;
  $("#ns-msgs").appendChild(wrap);
  wrap.scrollIntoView({ block: "nearest" });
  return wrap;
}

async function renderBoard() {
  try {
    const snap = await state.registry.snapshot();
    const board = $("#status-board");
    if (!board) return;
    board.innerHTML =
      `<table><thead><tr><th>Service</th><th>Kind</th><th>Status</th><th>Uptime 30d</th><th>Latency</th><th></th></tr></thead><tbody>` +
      snap.services.map((s) => {
        const badge = s.status === "up" ? "ok" : s.status === "degraded" ? "warn" : "bad";
        return `<tr><td>${esc(s.name)}</td><td>${esc(s.kind)}</td><td><span class="badge ${badge}">${esc(s.status)}</span></td><td>${s.uptime_30d}%</td><td>${s.latency_ms === null ? "—" : s.latency_ms + " ms"}</td><td><button data-restart="${esc(s.id)}">Restart</button></td></tr>`;
      }).join("") +
      `</tbody></table><p class="fine">${esc(snap.note)}</p>` +
      `<h3>Open incidents</h3>` +
      (snap.incidents.filter((i) => i.status === "open").map((i) =>
        `<p><strong>${esc(i.id)}</strong> — ${esc(i.title)} <span class="badge ${i.acknowledged ? "warn" : "bad"}">${i.acknowledged ? "acknowledged" : "unacknowledged"}</span><br>${esc(i.detail)} <button data-ack="${esc(i.id)}">Acknowledge</button></p>`
      ).join("") || "<p>No open incidents.</p>");
    board.querySelectorAll("[data-restart]").forEach((b) => {
      b.onclick = async () => {
        const r = await runSiteAction("website_restart_service", { service_id: b.dataset.restart }, {
          actions: state.registry.catalog(), registry: state.registry,
        });
        addMessage("assistant", r.status === "succeeded" && r.ok ? r.message : (r.reason || r.error || "Restart did not run."));
        renderBoard();
      };
    });
    board.querySelectorAll("[data-ack]").forEach((b) => {
      b.onclick = async () => {
        const r = await runSiteAction("website_acknowledge_incident", { incident_id: b.dataset.ack }, {
          actions: state.registry.catalog(), registry: state.registry,
        });
        addMessage("assistant", r.status === "succeeded" && r.ok ? r.message : (r.reason || r.error || "Acknowledge did not run."));
        renderBoard();
      };
    });
  } catch (err) {
    const board = $("#status-board");
    if (board) board.innerHTML = `<p>Could not load the status board: ${esc(err.message)}</p>`;
  }
}

function renderSettings() {
  const s = state.settings;
  const router = activeRouter();
  $("#settings-status").textContent = s.apiKey
    ? `Using ${router.baseUrl || "(no router)"} / ${router.model || "(no model)"}. Your key stays in this browser and is sent only to that router.`
    : "No key saved. Add your own key to chat — the site has no publisher key.";
  const providerSel = $("#provider-select");
  providerSel.value = s.provider || "openai";
  $("#router-url").value = s.baseUrl || PROVIDERS[providerSel.value].baseUrl;
  $("#model-name").value = s.model || PROVIDERS[providerSel.value].model;
  $("#api-key").value = "";
}

function wireSettings() {
  const providerSel = $("#provider-select");
  providerSel.addEventListener("change", () => {
    const p = PROVIDERS[providerSel.value];
    if (p.baseUrl) $("#router-url").value = p.baseUrl;
    if (p.model) $("#model-name").value = p.model;
  });
  $("#settings-save").addEventListener("click", () => {
    const baseUrl = $("#router-url").value.trim().replace(/\/$/, "");
    const model = $("#model-name").value.trim();
    const apiKey = $("#api-key").value.trim();
    if (!baseUrl || !model || !apiKey) {
      $("#settings-status").textContent = "Fill in the router URL, model and API key, then save.";
      return;
    }
    saveSettings({ provider: providerSel.value, baseUrl, model, apiKey });
    renderSettings();
    setStatus("Setup saved. You can chat now.");
    trace({ kind: "settings", text: `BYOK saved for ${baseUrl} / ${model} (key stored locally, never logged)` });
  });
  $("#settings-delete").addEventListener("click", () => {
    saveSettings({});
    renderSettings();
    setStatus("Setup deleted. The saved key is gone from this browser.");
  });
}

async function boot() {
  try {
    if (params.get("mock") === "1") {
      const mod = await import("./mock-model.js");
      state.mock = mod;
      trace({ kind: "mock", text: "mock model active (?mock=1) — test harness only, no real LLM calls" });
    }
    const manifestUrl = params.get("manifest") || "agents/agent-manifest.json";
    state.manifestBase = new URL(manifestUrl, location.href).href;
    state.manifest = validateManifest(await fetchJson(state.manifestBase));
    const net = state.manifest.networks[0];
    state.network = validateNetwork(await fetchJson(resolveUrl(state.manifestBase, net.hocon)), state.manifest);
    try {
      state.links = await fetchJson(resolveUrl(state.manifestBase, "links.json"));
    } catch {
      state.links = { version: 1, networks: {} };
    }
    if (state.peerOverride) {
      const peerName = state.peerOverride.split("/").pop();
      state.links.networks = state.links.networks || {};
      state.links.networks[net.name] = state.links.networks[net.name] || {};
      state.links.networks[net.name][peerName] = state.peerOverride;
      // Point the front agent's peer tool at the override too.
      for (const agent of state.network.tools) {
        agent.tools = (agent.tools || []).map((t) =>
          typeof t === "string" && t.startsWith("https://") && t.split("/").pop() === peerName ? state.peerOverride : t);
      }
      trace({ kind: "test", text: `peer override: ${state.peerOverride}` });
    }
    const brandEl = $("#brand-name");
    if (brandEl) brandEl.textContent = state.manifest.brand || "Assistant";
    setStatus(net.description || "");
    const chips = $("#sample-queries");
    (net.sample_queries || []).forEach((q) => {
      const b = document.createElement("button");
      b.className = "chip";
      b.textContent = q;
      b.onclick = () => { $("#chat-input").value = q; $("#chat-send").click(); };
      chips.appendChild(b);
    });
    trace({ kind: "boot", text: `manifest + network ${net.name} validated; front agent ${net.front_man}; sly_data: none forwarded` });
    await renderBoard();
    document.addEventListener("homelab-state-changed", renderBoard);
  } catch (err) {
    setStatus("The assistant could not start: " + err.message + " The status board above still works.");
    trace({ kind: "error", text: "boot failed: " + err.message });
    return;
  }
  wireSettings();
  renderSettings();
  $("#chat-send").addEventListener("click", async () => {
    const input = $("#chat-input");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    await runTurn(text);
  });
  $("#chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#chat-send").click(); }
  });
}

document.addEventListener("DOMContentLoaded", boot);
