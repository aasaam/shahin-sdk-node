// usage: node send.mjs <agent|direct> <https-proxy-agent module> <json config>
// One track and close() against the TLS collector. HTTPS_PROXY is set in this
// process's environment either way; the SDK must never read it.
//   agent   the documented proxy recipe: an https-proxy-agent HttpsProxyAgent
//           passed as `agent`;
//   direct  no agent: the client sends straight to the collector.
// The collector's private CA comes from NODE_EXTRA_CA_CERTS in both modes, as
// a publicly trusted certificate would. Measured: `ca` given to
// `new HttpsProxyAgent(url, { ca })` does NOT reach the tunnelled TLS handshake
// (7.0.6 and 9.1.0, Node 18 and 26: UNABLE_TO_VERIFY_LEAF_SIGNATURE), so the
// docs must point a private CA at NODE_EXTRA_CA_CERTS, never at that option.
import { Shahin } from '@aasaam/shahin-sdk-node';

const [mode, agentModule, json] = process.argv.slice(2);
const cfg = JSON.parse(json);
const { HttpsProxyAgent } = await import(agentModule);

// ── the recipe (keep in step with the README "Proxy" section) ──
const proxyUrl = cfg.proxyUrl; // e.g. process.env.HTTPS_PROXY, read by the host app
const shahin = new Shahin({
  collectorUrl: cfg.url,
  apiKey: '000000000000',
  privateKey: cfg.privateKey,
  ...(mode === 'agent' ? { agent: new HttpsProxyAgent(proxyUrl) } : {}),
});
// ── end of the recipe ──

const tracked = shahin.track('proxy_ok', { plan: 'pro' }, cfg.trackOptions);
const result = await shahin.close({ timeoutMs: 10000 });
process.stdout.write(`${JSON.stringify({ event: 'closed', at: Date.now(), tracked, result })}\n`);
