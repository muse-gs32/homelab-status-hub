// Mock model — TEST HARNESS ONLY. Loaded only with ?mock=1.
// It stands in for the LLM so the chat UI, tool dispatch, confirmation dialogs,
// consent card and peer flow can be checked in a browser without an API key.
// It never runs on the published path: without ?mock=1 this file is not loaded.
// Every fact it reports comes from a tool result it was just given; it invents none.

let n = 0;
function call(name, args) {
  n++;
  return {
    content: "",
    toolCalls: [{ id: "call_mock_" + n, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  };
}
function text(content) {
  return { content, toolCalls: [] };
}

const SERVICES = ["immich", "jellyfin", "nextcloud", "home-assistant", "gitea", "pihole"];

function findServiceId(s) {
  const lower = String(s || "").toLowerCase();
  return SERVICES.find((id) => lower.includes(id)) || null;
}

export function chat(messages, tools) {
  const system = (messages.find((m) => m.role === "system") || {}).content || "";
  const last = messages[messages.length - 1] || {};
  const toolNames = new Set((tools || []).map((t) => t.function.name));
  const has = (name) => toolNames.has(name);

  // A tool just answered: report its facts, make no further call.
  if (last.role === "tool") {
    let result = {};
    try { result = JSON.parse(last.content || "{}"); } catch { result = {}; }
    const inner = result.status === "succeeded" ? result : result;
    if (last.content.includes("website_get_status") || (inner.services && Array.isArray(inner.services))) {
      const rows = inner.services.map((s) => `| ${s.name} | ${s.status} | ${s.uptime_30d}% | ${s.latency_ms === null ? "—" : s.latency_ms + " ms"} |`).join("\n");
      return text(
        `Here is the hub right now (demo data):\n\n| Service | Status | Uptime 30d | Latency |\n|---|---|---|---|\n${rows}\n\n${inner.open_incidents} open incident(s).`
      );
    }
    if (inner.service && inner.service.id) {
      const s = inner.service;
      const inc = (inner.incidents || []).map((i) => `${i.id}: ${i.title}`).join("; ") || "no incidents";
      return text(`${s.name} is ${s.status}. ${s.detail} Uptime 30d: ${s.uptime_30d}%. Incidents: ${inc}.`);
    }
    if (inner.incidents && Array.isArray(inner.incidents)) {
      if (inner.incidents.length === 0) return text("No incidents match that.");
      return text(inner.incidents.map((i) => `**${i.id}** — ${i.title} (${i.status}, severity ${i.severity}, opened ${i.opened}). ${i.detail}`).join("\n\n"));
    }
    if (inner.providers && Array.isArray(inner.providers)) {
      return text(inner.providers.map((p) =>
        p.ok ? `${p.provider}: ${p.indicator} — ${p.description} (updated ${p.updated_at})` : `${p.provider}: could not be read (${p.reason})`
      ).join("\n"));
    }
    // Results from the Backup Advisor peer (via its bridge).
    if (inner.jobs && Array.isArray(inner.jobs)) {
      const rows = inner.jobs.map((j) => `| ${j.name} | ${j.last_run} | ${j.last_result} | ${j.next_run} |`).join("\n");
      return text(
        `The Backup Advisor says (demo data):\n\n| Job | Last run | Result | Next run |\n|---|---|---|---|\n${rows}\n\n${inner.failed} job(s) failed on the last run.`
      );
    }
    if (inner.job && inner.job.id) {
      const j = inner.job;
      return text(`The Backup Advisor says: ${j.name}: last run ${j.last_run} (${j.last_result}), next ${j.next_run}, target ${j.target}, retention ${j.retention}, size ${j.size_gb} GB. ${j.detail}`);
    }
    if (inner.receipt) {
      return text(`${inner.message} Receipt: \`${inner.receipt.receipt_id}\`.`);
    }
    if (inner.text) return text(inner.text);
    if (inner.ok === false) return text("The site refused: " + (inner.reason || "no reason given."));
    return text("Done.");
  }

  const userText = (messages.filter((m) => m.role === "user").pop() || {}).content || "";
  const lower = userText.toLowerCase();

  // Peer front agent (Backup Advisor) context: match its exact opening line,
  // not the word "Backup Advisor" (the hub front agent mentions the peer too).
  if (system.includes("You are the assistant on the Backup Advisor website")) {
    if (has("website_get_backup_status")) return call("website_get_backup_status", {});
    return text("This peer shares no backup tools right now.");
  }

  // Specialist (status_analyst) context: match its distinctive line, not the
  // phrase "one service or incident" (the front agent's instructions use it too).
  if (system.includes("Your answer goes to that assistant, not to the visitor.")) {
    const id = findServiceId(userText);
    if (id && has("website_get_service_detail")) return call("website_get_service_detail", { service_id: id });
    if (has("website_list_incidents")) return call("website_list_incidents", { status: "open" });
    return text("I could not tell which service you mean.");
  }

  // Front agent context.
  if (lower.includes("restart")) {
    const id = findServiceId(userText);
    if (id && has("website_restart_service")) return call("website_restart_service", { service_id: id });
    return text("Which service should I restart? I know: immich, jellyfin, nextcloud, home-assistant, gitea, pihole.");
  }
  if (lower.includes("acknowledge") || lower.includes("ack ")) {
    const m = userText.match(/INC-\d+/i);
    if (m && has("website_acknowledge_incident")) return call("website_acknowledge_incident", { incident_id: m[0].toUpperCase() });
    return text("Which incident should I acknowledge? Give its ID, for example INC-1042.");
  }
  if (lower.includes("backup")) {
    if (has("backup_advisor")) return call("backup_advisor", { request: "When did the last backup run and did it succeed?" });
    return text("No backup peer is linked from this site.");
  }
  if (lower.includes("github") || lower.includes("cloudflare") || lower.includes("public") || lower.includes("outage")) {
    if (has("website_get_public_status")) return call("website_get_public_status", {});
  }
  if (lower.includes("wrong with") || lower.includes("incident") || findServiceId(userText)) {
    if (has("status_analyst")) return call("status_analyst", { request: userText });
    if (has("website_list_incidents")) return call("website_list_incidents", { status: "open" });
  }
  if (has("website_get_status")) return call("website_get_status", {});
  return text("I can check service status, incidents, live public service status, restart a service, or ask the Backup Advisor about backups.");
}
