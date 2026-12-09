// A long-lived queue worker. The automatic flush (every 10 s, or at 100
// buffered calls) sends in the background; onFlush exports what was lost; on
// SIGTERM the worker stops taking jobs first, then close() sends what is left
// within a deadline shorter than the platform's grace period, then it exits.
import { Shahin } from '@aasaam/shahin-sdk-node';
import type { FlushResult, ShahinOptions } from '@aasaam/shahin-sdk-node';

export interface Job {
  userId: string;
  plan: string;
  seats: number;
}

// #region options
export function workerOptions(env: NodeJS.ProcessEnv, lost: (n: number) => void): ShahinOptions {
  return {
    collectorUrl: env['SHAHIN_COLLECTOR_URL'] ?? '',
    apiKey: env['SHAHIN_API_KEY'] ?? '',
    privateKey: env['SHAHIN_PRIVATE_KEY'] ?? '',
    // Called after every flush: automatic, yours, or close's. Keep it quick.
    onFlush: (r: FlushResult) => {
      for (const f of r.failures) lost(f.calls);
      if (r.dropped > 0) lost(r.dropped);
    },
  };
}
// #endregion

// #region job
export function processJob(shahin: Shahin, job: Job): void {
  shahin.identify(job.userId, { plan: job.plan }, { ops: { add: { seats: job.seats }, setOnce: { first_plan: job.plan } } });
  shahin.groupLink(job.userId, 'company', 'acme');
  shahin.track('subscription_changed', { plan: job.plan }, { userId: job.userId, groups: { company: 'acme' } });
}
// #endregion

// #region shutdown
export async function shutdown(shahin: Shahin): Promise<FlushResult> {
  // Kubernetes gives 30 s by default; leave room for the rest of the shutdown.
  const result = await shahin.close({ timeoutMs: 10_000 });
  if (result.pending + result.buffered > 0) console.warn('shahin: undelivered at exit', result);
  return result;
}
// #endregion

function main(): void {
  let lostCalls = 0;
  const shahin = new Shahin(workerOptions(process.env, (n) => (lostCalls += n)));
  const timer = setInterval(() => {
    processJob(shahin, { userId: 'u-42', plan: 'pro', seats: 1 });
  }, 1000);
  process.once('SIGTERM', () => {
    clearInterval(timer); // stop taking jobs first
    shutdown(shahin).then(
      () => {
        console.log(`lost calls: ${String(lostCalls)}`);
        process.exit(0); // a SIGTERM handler replaces Node's default exit
      },
      (e: unknown) => {
        console.error(e);
        process.exit(1);
      },
    );
  });
}

if (require.main === module) main();
