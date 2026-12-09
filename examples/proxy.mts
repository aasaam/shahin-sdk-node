// Sending through a corporate HTTP CONNECT proxy, from an ES module. The SDK
// never reads HTTPS_PROXY or any other environment variable: your app reads it
// and passes an agent. https-proxy-agent 9 is ESM-only and needs Node 20 or
// later; from CommonJS or on Node 18, use https-proxy-agent 7 the same way.
// A collector certificate from a private CA goes in NODE_EXTRA_CA_CERTS.
import { HttpsProxyAgent } from 'https-proxy-agent';

import { Shahin } from '@aasaam/shahin-sdk-node';

// #region proxy
export function createProxiedClient(proxyUrl: string, env: NodeJS.ProcessEnv): Shahin {
  return new Shahin({
    collectorUrl: env['SHAHIN_COLLECTOR_URL'] ?? '',
    apiKey: env['SHAHIN_API_KEY'] ?? '',
    privateKey: env['SHAHIN_PRIVATE_KEY'] ?? '',
    agent: new HttpsProxyAgent(proxyUrl),
  });
}
// #endregion

export async function main(env: NodeJS.ProcessEnv): Promise<void> {
  const proxyUrl = env['HTTPS_PROXY'];
  if (proxyUrl === undefined) throw new Error('set HTTPS_PROXY');
  const shahin = createProxiedClient(proxyUrl, env);
  shahin.track('proxy_ok', {});
  console.log(await shahin.close({ timeoutMs: 10_000 }));
}
