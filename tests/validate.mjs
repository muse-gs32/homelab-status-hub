// Validation for the published agent bundle. Run: node tests/validate.mjs
// Checks, without any key or network access:
//   - manifest, network JSON, links.json and the .hocon parse and agree
//     (network name, front agent, tool references, peer bindings);
//   - no leftover <...> / TODO placeholders; no API keys or secrets;
//   - the network has a front agent and a specialist (two agents, per the
//     MVP interoperability checks);
//   - every website_* tool the network lists is declared in the manifest;
//   - sly_data: no private-context fields are defined anywhere.
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
function check(ok, msg) {
  console.log((ok ? "ok  " : "FAIL") + " " + msg);
  if (!ok) failures++;
}
function readJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), "utf8"));
}
function readText(rel) {
  return readFileSync(join(root, rel), "utf8");
}

const manifest = readJson("agents/agent-manifest.json");
const networkFile = manifest.networks[0].hocon.replace(/^\.\//, "");
const network = readJson("agents/" + networkFile);
const links = readJson("agents/links.json");
const hocon = readText("agents/" + manifest.networks[0].name + ".hocon");

check(manifest.networks.length >= 1, "manifest lists at least one network");
check(manifest.deployment && manifest.deployment.mode === "static", "deployment.mode is static");
check(!manifest.llm_router.mock, "llm_router.mock is false");
check(typeof manifest.llm_router.base_url === "string" && manifest.llm_router.base_url.startsWith("https://"), "llm_router has an https base_url");
check(Array.isArray(manifest.allowed_peers), "allowed_peers is a list");
check(manifest.peer_policy && manifest.peer_policy.mode === "closed", "peer_policy.mode is closed");

const agentNames = new Set(network.tools.map((a) => a.name));
check(network.tools.length >= 2, "network has at least two agents (front + specialist)");
check(agentNames.has(manifest.networks[0].front_man), "front_man is defined in the network");
check(network.llm_config && typeof network.llm_config.model_name === "string", "llm_config names a model");
check((network.max_steps || 0) > 0 && (network.max_steps || 0) <= 12, "max_steps is set (<= 12)");

const actionNames = new Set(manifest.actions.agentTools);
// The bridge path is relative to the manifest (which lives in agents/).
const bridge = manifest.actions.bridge || "";
if (/^https:\/\//.test(bridge)) {
  // Absolute bridge URL (GitHub Pages serves .html as text/html; jsDelivr
  // serves it as text/plain, so a bridge must not be hosted there).
  check(bridge.startsWith("https://muse-gs32.github.io/"), "manifest bridge is an absolute https URL on this site's Pages origin: " + bridge);
} else {
  const bridgeRel = bridge.replace(/^\.\//, "");
  const bridgeFs = bridgeRel.startsWith("../") ? bridgeRel.slice(3) : "agents/" + bridgeRel;
  try {
    readFileSync(join(root, bridgeFs));
    check(true, "manifest bridge resolves to a real file: " + bridgeFs);
  } catch {
    check(false, "manifest bridge resolves to a real file: " + bridgeFs);
  }
}
for (const agent of network.tools) {
  for (const tool of agent.tools) {
    const ok =
      agentNames.has(tool) ||
      actionNames.has(tool) ||
      (typeof tool === "string" && tool.startsWith("https://"));
    check(ok, `agent ${agent.name} tool resolves: ${tool}`);
  }
}
for (const tool of manifest.actions.agentTools) {
  const used = network.tools.some((a) => (a.tools || []).includes(tool));
  check(used, `manifest action ${tool} is used by at least one agent`);
}

// links.json: every binding is an https network URL, and every peer URL the
// network names appears in links.json (or is the site's own network).
const peerUrls = new Set();
for (const agent of network.tools) {
  for (const tool of agent.tools || []) {
    if (typeof tool === "string" && tool.startsWith("https://")) peerUrls.add(tool);
  }
}
for (const [netName, bindings] of Object.entries(links.networks || {})) {
  for (const [slot, url] of Object.entries(bindings)) {
    check(typeof url === "string" && url.startsWith("https://"), `links.json ${netName}.${slot} is an https URL`);
    check(peerUrls.has(url), `links.json binding ${slot} matches a peer URL in the network`);
  }
}
for (const url of peerUrls) {
  const bound = Object.values(links.networks || {}).some((b) => Object.values(b).includes(url));
  check(bound, `network peer URL is bound in links.json: ${url}`);
  const label = network.link_labels && network.link_labels[url];
  check(typeof label === "string" && label.length > 0, `peer URL has a link label: ${url}`);
}

// HOCON source agrees with the published JSON.
check(hocon.includes(`"name": "${manifest.networks[0].name}"`) || hocon.includes(manifest.networks[0].name), "hocon names the network");
check(hocon.includes(manifest.networks[0].front_man), "hocon names the front agent");
for (const name of agentNames) {
  check(network.tools.some((a) => a.name === name) && hocon.includes(`"${name}"`), `hocon defines agent ${name}`);
}

// No placeholders, no secrets, no private context.
const dataText = ["agents/agent-manifest.json", "agents/" + networkFile, "agents/links.json", "agents/" + manifest.networks[0].name + ".hocon"]
  .map((f) => readText(f)).join("\n");
const codeText = ["site-actions.js", "app.js"].map((f) => readText(f)).join("\n");
const allText = dataText + "\n" + codeText;
check(!dataText.includes("TODO") && !/<[A-Za-z_]+>/.test(dataText) && !codeText.includes("TODO"), "no TODO or <placeholder> markers in published files");
check(!/sk-[A-Za-z0-9]{8,}/.test(allText), "no OpenAI-style API key in published files");
check(!/AIza[0-9A-Za-z_-]{10,}/.test(allText), "no Google API key in published files");
check(!/sly_data/i.test(allText) || !/sly_data"\s*:\s*\[/.test(allText), "no sly_data fields are forwarded");
check(!allText.includes("demo_mode"), "no demo_mode anywhere");

// Public files exist.
for (const f of ["agents/agent-manifest.json", "agents/" + networkFile, "agents/links.json", "index.html", "site-actions.js", "app.js", "bridge/action-bridge.html", "README.md", "LICENSE"]) {
  try {
    readFileSync(join(root, f));
    check(true, "file exists: " + f);
  } catch {
    check(false, "file exists: " + f);
  }
}

if (failures) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll checks passed.");
