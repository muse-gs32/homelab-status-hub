# Homelab Status Hub — an open agentic website

A homelab / DevOps status hub that publishes an agent network under the
**Worldwide Agentic Web MVP Profile 0.3** (Cognizant AI Lab, 18 Nov 2026).
Entry for the **Open Agentic Web Challenge** (Devpost).

Live site: **https://muse-gs32.github.io/homelab-status-hub/**

Network URL (the address other agent sites use to call this network):
**https://muse-gs32.github.io/homelab-status-hub/agents/homelab_status**
(served with CORS from the jsDelivr mirror as
`https://cdn.jsdelivr.net/gh/muse-gs32/homelab-status-hub@main/agents/homelab_status`
for callers that need `Access-Control-Allow-Origin: *`).

## What it is

A status board for a (simulated) homelab — six services, open incidents — with
an assistant that answers from the board, checks live public service status,
restarts a service or acknowledges an incident after you confirm, and asks the
[Backup Advisor](https://muse-gs32.github.io/homelab-peer/) peer site about
backups. The assistant runs entirely in your browser.

**Demo data.** The services and incidents are a fixed simulated dataset
(`data/status.json`), not live measurements. The assistant says so when asked.
Genuinely live facts come from `website_get_public_status`, which reads the
GitHub and Cloudflare status APIs at call time.

## Published agent bundle

| File | What it is |
| --- | --- |
| `agents/agent-manifest.json` | Index of the network, front agent, router metadata, peer policy, actions |
| `agents/homelab_status.hocon` | Canonical HOCON source of the network |
| `agents/homelab_status.network.json` | Resolved network definition (JSON is a valid HOCON serialization) |
| `agents/links.json` | Peer-network link map: `backup_advisor` → Backup Advisor network URL |
| `agent-mcp.json`, `.well-known/nsdeploy.json` | Discovery copies of the manifest's MCP and linking blocks |
| `site-actions.js` | The `website_*` actions (reads shared via the bridge; writes page-only) |
| `bridge/action-bridge.html` | The bridge other agent sites load to use this site's shared reads |
| `app.js` | The browser runtime: validation, BYOK chat, tools, consent, limits |
| `mock-model.js` | Test harness only, loaded with `?mock=1`; never on the published path |

Network: two agents — front agent `homelab_assistant` and specialist
`status_analyst` — plus the `backup_advisor` peer tool. No `sly_data` fields are
defined or forwarded (deny-by-default across site boundaries).

## Try it

No install. Open the live site, expand **⚙ AI model settings**, pick a provider
(OpenAI, OpenRouter, or Google Gemini via its OpenAI-compatible endpoint),
paste your own API key, and chat. Your key stays in this site's browser
storage and is sent only to the router you picked — never to a peer site.
**Delete the setup and close the tab when you are done.**

Sample queries: "Which services are down right now?", "What is wrong with
Immich?", "Is GitHub having an outage right now?", "Restart Immich.",
"Ask the Backup Advisor when the last backup ran."

To check the UI without a key, open the site with `?mock=1` — a scripted
stand-in answers with tool results. To point the peer at a local copy while
testing, use `?peer=<peer network URL>`.

## How the pieces fit

- **Browser execution.** `app.js` fetches the manifest and the network,
  validates them (unique agent names, front agent defined, every tool
  resolves), then runs the agent loop against your router with function
  calling. Limits: 12 steps per agent, 24 agent calls and 90 s per turn,
  at most 4 partner calls per message (1 per partner), nesting depth 5.
- **Site actions.** Reads (`website_get_status`, `website_get_service_detail`,
  `website_list_incidents`, `website_get_public_status`) run at once. Writes
  (`website_restart_service`, `website_acknowledge_incident`) first run a
  read-only check, then show a confirmation dialog (action, origin,
  arguments, receipt preview). A declined or failed call is reported as such,
  never as success. An unknown outcome after a write begins is never retried.
- **Peer calls.** A backup question shows a consent card naming the peer's
  origin and the first 140 characters of the request. Only after you allow
  does the browser fetch the peer's manifest and network, check the name
  matches exactly, and run the peer's front agent here — on your router and
  key, with no chat history and no private context. The peer's shared reads
  come through its action bridge (`bridge/action-bridge.html`).
- **Other sites calling this one.** They load this network the same way and
  get no `website_*` tools of the caller's page — only the reads this site's
  bridge shares (`callerOrigins: "*"` because those reads return only facts
  the public status board already shows). Their assistant points visitors to
  this site's page.

## Validate

```sh
node --check app.js && node --check site-actions.js && node --check mock-model.js
node tests/validate.mjs
```

## Hosting

Static hosting. Serve these with `Access-Control-Allow-Origin: *` so other
sites can read them: `agents/agent-manifest.json`,
`agents/homelab_status.network.json`, `agents/links.json`, `agent-mcp.json`,
`.well-known/nsdeploy.json`. GitHub Pages serves this site; the public
artifacts are also readable with CORS from the jsDelivr mirror
(`cdn.jsdelivr.net/gh/muse-gs32/homelab-status-hub@main/...`).

## Linked site

- **Backup Advisor** (peer): network
  `https://cdn.jsdelivr.net/gh/muse-gs32/homelab-peer@a0abe1f10a0c0a821d2ce6b4d3e4a3e9155ed0f5/agents/backup_advisor
  (pinned to the peer commit above, so the link never drifts; human page: https://muse-gs32.github.io/homelab-peer/)`
  (human page: https://muse-gs32.github.io/homelab-peer/). The consent card
  shows its origin before anything is sent; "Always allow" covers that host
  until the page is reloaded. A request contains only the backup question
  (under 140 characters on the card) — never names, emails, phone numbers or
  codes. The peer runs in this browser on the visitor's key, with only the
  reads its bridge shares. A peer call costs more than the card's token
  estimate.

## License

MIT. See `LICENSE`.
