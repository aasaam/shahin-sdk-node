import './support/trap';

// The customer docs are checked against the code: every default in the option
// tables equals DEFAULTS, every relative link and anchor resolves inside the
// package, nothing public names a private path, host or process step, every log
// code the source can emit is documented (and nothing else), the snippets the
// docs show are the example files' code, and the examples run.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';

import { accountCreated, apiCalled, exportFinished, orderPaid, pageRendered, replay, signupStarted, trackOrLog } from '../examples/events';
import { checkout, gracefulShutdown } from '../examples/express';
import { memberJoined, memberLeft, planChanged, reportViewed, workspaceCreated, workspaceDeleted } from '../examples/groups';
import type { Workspace } from '../examples/groups';
import { LAMBDA_OPTIONS, makeHandler } from '../examples/lambda';
import { accountClosed, disableBeta, enableBeta, onSignIn, recordPurchase, recordRefund, recordSearch, trialEnded } from '../examples/profiles';
import { processJob, shutdown, workerOptions } from '../examples/worker';
import { createClient } from '../src/client';
import { DEFAULTS } from '../src/config';
import type { ShahinOptions } from '../src/config';
import type { AttemptOutcome, CallResult, FlushResult, Transport } from '../src/types';
import { RecordingTransport } from './support/fakes';
import { packageRoot } from './support/paths';

const read = (file: string): string => readFileSync(join(packageRoot, file), 'utf8');

/** The markdown a customer reads: the README, the changelog, the repository files, every guide and the examples index. */
const docsDir = join(packageRoot, 'docs');
const guides = readdirSync(docsDir).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`);
const repoFiles = ['SECURITY.md', 'CONTRIBUTING.md', 'SUPPORT.md', 'CODE_OF_CONDUCT.md'];
const publicMarkdown = ['README.md', 'CHANGELOG.md', ...repoFiles, ...guides, 'examples/README.md'];
/** The GitHub files of the repository: templates and workflows. */
const githubFiles = ['.github/pull_request_template.md', '.github/ISSUE_TEMPLATE/bug_report.md', '.github/ISSUE_TEMPLATE/config.yml',
  ...readdirSync(join(packageRoot, '.github', 'workflows')).map((f) => `.github/workflows/${f}`)];

test('the public markdown is all there (a floor, so the checks below cannot pass on nothing)', () => {
  assert.ok(guides.length >= 13, `found ${String(guides.length)} guides: ${guides.join(', ')}`);
  for (const name of ['README', 'getting-started', 'identity', 'tracking', 'profiles', 'groups', 'delivery', 'serverless', 'proxy', 'production', 'data-and-privacy', 'troubleshooting', 'configuration', 'testing']) {
    assert.ok(guides.includes(`docs/${name}.md`), name);
  }
  for (const file of [...repoFiles, 'examples/README.md', ...githubFiles]) assert.ok(existsSync(join(packageRoot, file)), file);
  assert.deepEqual(githubFiles.filter((f) => f.startsWith('.github/workflows/')).sort(), ['ci.yml', 'codeql.yml', 'release.yml', 'scorecard.yml'].map((f) => `.github/workflows/${f}`));
});

test('the docs index links every guide, and the examples index links every example', () => {
  const index = read('docs/README.md');
  for (const guide of guides.filter((g) => g !== 'docs/README.md')) assert.ok(index.includes(`](${guide.slice('docs/'.length)})`), `docs/README.md does not link ${guide}`);
  const examples = read('examples/README.md');
  for (const f of readdirSync(join(packageRoot, 'examples')).filter((x) => x !== 'README.md')) assert.ok(examples.includes(`](${f})`), `examples/README.md does not link ${f}`);
});

test('the repository files point at the public repository, and every action is pinned to a commit', () => {
  const pkg = JSON.parse(read('package.json')) as { repository?: { url?: string; directory?: string }; private?: boolean };
  assert.equal(pkg.repository?.url, 'git+https://github.com/aasaam/shahin-sdk-node.git');
  assert.equal(pkg.repository.directory, undefined);
  for (const file of [...publicMarkdown, ...githubFiles]) {
    for (const m of read(file).matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)/g)) {
      if (m[2] === 'diversity') continue; // the Contributor Covenant's attribution
      assert.equal(`${m[1] ?? ''}/${m[2] ?? ''}`, 'aasaam/shahin-sdk-node', `${file}: ${m[0]}`);
    }
  }
  for (const file of githubFiles.filter((f) => f.endsWith('.yml'))) {
    for (const m of read(file).matchAll(/uses: (\S+)(.*)/g)) {
      assert.match(m[1] ?? '', /@[0-9a-f]{40}$/, `${file}: ${m[1] ?? ''} is not pinned to a commit`);
      assert.match(m[2] ?? '', /^ # v\d+\.\d+\.\d+$/, `${file}: ${m[1] ?? ''} has no version comment`);
    }
  }
});

// ---- option tables ---------------------------------------------------------------------------

/** Every option name, checked against ShahinOptions at compile time in both directions. */
const OPTIONS = [
  'collectorUrl', 'apiKey', 'privateKey', 'agent', 'logger', 'onFlush', 'disabled',
  'flushInterval', 'flushAt', 'maxBufferedCalls', 'maxRequestBytes', 'retryMaxAttempts',
  'retryBaseDelay', 'retryMaxDelay', 'requestTimeout', 'maxInFlight',
] as const satisfies readonly (keyof ShahinOptions)[];
type Unlisted = Exclude<keyof ShahinOptions, (typeof OPTIONS)[number]>;
const everyOptionListed: [Unlisted] extends [never] ? true : never = true;

/** Rows `| \`name\` | default | ... |` of the first table whose header starts with `| Option |`. */
function optionTable(file: string): Map<string, string> {
  const text = read(file);
  const start = text.indexOf('| Option |');
  assert.ok(start >= 0, `${file} has an option table`);
  const rows = new Map<string, string>();
  for (const line of text.slice(start).split('\n').slice(2)) {
    if (!line.startsWith('|')) break;
    const cells = line.split('|').map((c) => c.trim());
    const name = /^`(\w+)`$/.exec(cells[1] ?? '')?.[1];
    assert.ok(name !== undefined, `${file}: a row without an option name: ${line}`);
    assert.ok(!rows.has(name), `${file}: ${name} is listed twice`);
    rows.set(name, cells[2] ?? '');
  }
  return rows;
}

for (const file of ['README.md', 'docs/configuration.md']) {
  test(`${file}: the option table lists every option once and its defaults equal DEFAULTS`, () => {
    assert.equal(everyOptionListed, true);
    const rows = optionTable(file);
    assert.deepEqual([...rows.keys()].sort(), [...OPTIONS].sort());
    for (const [name, cell] of rows) {
      if (Object.hasOwn(DEFAULTS, name)) {
        const shown = /`(\d+)`/.exec(cell)?.[1];
        assert.equal(Number(shown), DEFAULTS[name as keyof typeof DEFAULTS], `${file}: ${name} shows ${cell}`);
      } else {
        assert.doesNotMatch(cell, /`\d+`/, `${file}: ${name} has no numeric default`);
      }
    }
  });
}

// ---- links and anchors -----------------------------------------------------------------------

const FENCE = /^```[\s\S]*?^```/gm;
const LINK = /\]\(([^)\s]+)\)/g;
const HEADING = /^#{1,6}\s+(.+)$/gm;

/** The anchor GitHub gives a heading: lower-cased, punctuation removed, spaces turned into hyphens. */
function slug(heading: string): string {
  return heading
    .replace(/`/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/ /g, '-');
}

function anchorsOf(file: string): Set<string> {
  const text = readFileSync(file, 'utf8').replace(FENCE, '');
  return new Set([...text.matchAll(HEADING)].map((m) => slug(m[1] ?? '')));
}

test('every relative link and anchor in the public markdown resolves inside the package', () => {
  let checked = 0;
  for (const file of publicMarkdown) {
    const abs = join(packageRoot, file);
    const text = read(file).replace(FENCE, '');
    for (const m of text.matchAll(LINK)) {
      const link = m[1] ?? '';
      if (/^(https?:|mailto:)/.test(link)) continue;
      checked++;
      const [path = '', anchor] = link.split('#');
      const target = path === '' ? abs : resolve(dirname(abs), path);
      assert.ok(target.startsWith(packageRoot + sep), `${file}: link ${link} leaves the package`);
      assert.ok(existsSync(target), `${file}: link ${link}: no ${relative(packageRoot, target)}`);
      if (anchor !== undefined && target.endsWith('.md')) {
        assert.ok(anchorsOf(target).has(anchor), `${file}: link ${link}: no heading #${anchor}`);
      }
    }
  }
  assert.ok(checked >= 40, `only ${String(checked)} relative links checked`);
});

test('the slug follows GitHub: `code`, punctuation and spaces', () => {
  assert.equal(slug('`Retry-After`'), 'retry-after');
  assert.equal(slug('TypeScript and ES modules'), 'typescript-and-es-modules');
  assert.equal(slug('`onFlush` and `disabled`'), 'onflush-and-disabled');
});

// ---- the denylist ----------------------------------------------------------------------------

type Scope = 'all' | 'notLicense' | 'public' | 'decl' | 'declReadme';

interface Denylist {
  RULES: readonly { id: string; re: RegExp; scope: Scope; hit: string; miss: string }[];
  scanText: (file: string, text: string) => string[];
  notScanned: (file: string) => boolean;
}

/** A file each scope covers, for the self-test. */
const IN_SCOPE: Record<Scope, string> = { all: 'README.md', notLicense: 'README.md', public: 'README.md', decl: 'dist/cjs/x.d.ts', declReadme: 'README.md' };

const loadDenylist = async (): Promise<Denylist> =>
  (await import(pathToFileURL(join(packageRoot, 'integration', 'denylist.mjs')).href)) as Denylist;

test('denylist: every rule fires on its sample and stays quiet on the near miss', async () => {
  const { RULES, scanText } = await loadDenylist();
  assert.ok(RULES.length >= 21, `${String(RULES.length)} rules`);
  for (const rule of RULES) {
    const file = IN_SCOPE[rule.scope];
    const hits = scanText(file, rule.hit);
    assert.ok(hits.some((h) => h.includes(`[${rule.id}]`)), `${rule.id} misses ${rule.hit}`);
    assert.deepEqual(scanText(file, rule.miss), [], `${rule.id} fires on ${rule.miss}`);
  }
  // Process words are assembled so this file stays clean under its own scan.
  const processWord = ['the ow', 'ner ruled it'].join('');
  assert.deepEqual(scanText('dist/cjs/x.js', "// per spec/wire.md §9 (F13), Go's strings.TrimSpace, fixture mode"), [], 'the compiled JS may cite the spec and Go');
  assert.equal(scanText('dist/cjs/x.js', `// ${processWord}`).length, 1, 'but never with a process word');
  assert.equal(scanText('dist/cjs/x.d.ts', '/** see wire.md §9 */').length, 1, 'a declaration may not cite the spec');
  assert.deepEqual(scanText('LICENSE', ['the copyright ow', 'ner'].join('')), [], 'the license text keeps its own words');
});

test('denylist: the shipped files, the guides and the examples name nothing private', async () => {
  const { scanText } = await loadDenylist();
  const shipped = read('integration/pack-files.txt').split('\n').filter((l) => l !== '');
  const examples = readdirSync(join(packageRoot, 'examples')).map((f) => `examples/${f}`);
  const files = [...shipped, ...guides, ...examples, ...repoFiles, ...githubFiles];
  assert.ok(files.length >= 50, `${String(files.length)} files`);
  assert.deepEqual(files.flatMap((f) => scanText(f, read(f))), []);
});

/**
 * What the GitHub mirror leaves out, as paths inside the package: the private
 * index and tooling files, the byte copy of the shared inputs, lockfiles (their
 * resolved URLs are not ours to word), the denylist (its samples match its own
 * rules) and everything a build or an install writes (never tracked).
 */
const MIRROR_SKIP_FILES = new Set([['CLAUDE', 'md'].join('.'), 'compose.yml', '.gitlab-ci.yml']);
const MIRROR_SKIP_DIRS = new Set(['.git', 'node_modules', 'build', 'dist', 'coverage']);

/** Every file of the mirror scope, as sorted paths inside the package. */
function mirrorScope(dir = packageRoot): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relative(packageRoot, abs).split(sep).join('/');
    if (entry.isDirectory()) {
      if (!MIRROR_SKIP_DIRS.has(entry.name)) out.push(...mirrorScope(abs));
    } else if (entry.isFile() && !MIRROR_SKIP_FILES.has(rel) && !rel.startsWith('scripts/mirror')) {
      out.push(rel);
    }
  }
  return out.sort();
}

test('denylist: the published-but-unscanned list is exactly the copies, lockfiles, tarballs and the list itself', async () => {
  const { notScanned } = await loadDenylist();
  for (const f of ['testdata/fixtures/backend/identify.json', 'package-lock.json', 'integration/consumer/package-lock.json', 'build/pack/x.tgz', 'integration/denylist.mjs']) {
    assert.ok(notScanned(f), `${f} is not scanned`);
  }
  for (const f of ['src/client.ts', 'test/testdata.test.ts', 'dist/cjs/index.js', 'integration/pack-denylist.mjs', 'docs/testdata.md', 'README.md']) {
    assert.ok(!notScanned(f), `${f} is scanned`);
  }
});

test('denylist: every file of the mirror scope reads as a standalone public project', async () => {
  const { scanText, notScanned } = await loadDenylist();
  const files = mirrorScope().filter((f) => !notScanned(f));
  assert.ok(files.length >= 80, `${String(files.length)} files in the mirror scope`);
  for (const name of ['src/client.ts', 'test/client.test.ts', 'integration/ci.sh', 'bench/track.mjs', 'examples/lambda.ts', 'docs/delivery.md', 'esm/index.mjs', 'scripts/gen-version.mjs']) {
    assert.ok(files.includes(name), `${name} is scanned`);
  }
  for (const name of [['CLAUDE', 'md'].join('.'), 'compose.yml', '.gitlab-ci.yml', 'testdata/fixtures/backend/delete-group-profile.json']) assert.ok(!files.includes(name), `${name} is not scanned`);
  assert.deepEqual(files.flatMap((f) => scanText(f, read(f))), []);
});

test('the proxy docs never pass a CA to the proxy agent (it does not reach the tunnelled TLS)', () => {
  for (const file of publicMarkdown) assert.doesNotMatch(read(file), /HttpsProxyAgent\([^)]*\bca\b/, file);
  assert.match(read('docs/proxy.md'), /NODE_EXTRA_CA_CERTS/);
});

// ---- log codes -------------------------------------------------------------------------------

/** Every code a log line can carry, read from the source: drop codes and `code:` literals. */
function sourceCodes(): Set<string> {
  const codes = new Set<string>();
  const errors = read('src/errors.ts');
  const union = /export type DropCode =([^;]+);/.exec(errors)?.[1] ?? '';
  for (const m of union.matchAll(/'([a-z_]+)'/g)) codes.add(m[1] ?? '');
  for (const f of readdirSync(join(packageRoot, 'src')).filter((x) => x.endsWith('.ts'))) {
    const text = read(`src/${f}`);
    for (const m of text.matchAll(/code: '([a-z_]+)'/g)) codes.add(m[1] ?? '');
    // The one template code: `request_${cls}` with cls 'rejected' | 'abandoned'.
    if (text.includes('code: `request_${cls}`')) {
      codes.add('request_rejected');
      codes.add('request_abandoned');
    }
  }
  return codes;
}

test('troubleshooting lists exactly the log codes the source can emit', () => {
  const codes = sourceCodes();
  assert.ok(codes.size >= 20, `only ${String(codes.size)} codes found: the source scan is broken`);
  assert.ok(codes.has('request_rejected') && codes.has('too_large') && codes.has('insecure_collector_url'));
  const doc = read('docs/troubleshooting.md');
  const documented = new Set([...doc.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1] ?? ''));
  assert.deepEqual([...documented].sort(), [...codes].sort());
  assert.ok(read('src/log.ts').includes("'a callback threw'") && doc.includes('`a callback threw`'), 'the codeless line');
});

// ---- the snippets are the examples -----------------------------------------------------------

/** The lines between `// #region name` and `// #endregion` of an example file. */
function region(file: string, name: string): string {
  const lines = read(`examples/${file}`).split('\n');
  const from = lines.indexOf(`// #region ${name}`);
  assert.ok(from >= 0, `examples/${file} has no region ${name}`);
  const to = lines.indexOf('// #endregion', from);
  return lines.slice(from + 1, to).join('\n');
}

test('every snippet marked as an example is that example code, verbatim', () => {
  let checked = 0;
  for (const file of publicMarkdown) {
    for (const m of read(file).matchAll(/<!-- example: (\w+)#(\w+) -->\n```ts\n([\s\S]*?)\n```/g)) {
      const [, name = '', part = '', shown = ''] = m;
      const source = readdirSync(join(packageRoot, 'examples')).find((f) => f.startsWith(`${name}.`));
      assert.ok(source !== undefined, `${file}: no example ${name}`);
      assert.equal(shown, region(source, part), `${file}: ${name}#${part} differs from the example`);
      checked++;
    }
    const markers = read(file).match(/<!-- example:/g)?.length ?? 0;
    const matched = [...read(file).matchAll(/<!-- example: \w+#\w+ -->\n```ts\n/g)].length;
    assert.equal(markers, matched, `${file}: an example marker not followed by a ts fence`);
  }
  assert.ok(checked >= 7, `only ${String(checked)} snippets checked`);
});

// ---- the examples run ------------------------------------------------------------------------

const KEYS = { collectorUrl: 'https://collector.example.com/', apiKey: 'AbCdEfGhIjKl', privateKey: 'docs-test-key' };

function recorded(options: Partial<ShahinOptions> = {}) {
  const rec = new RecordingTransport();
  const shahin = createClient({ ...KEYS, flushInterval: 0, flushAt: 0, ...options }, { transport: rec.send });
  const bodies = (): Record<string, unknown>[] => rec.requests.map((r) => r.body as Record<string, unknown>);
  return { shahin, rec, bodies };
}

test('examples/express: a request to the route sends one order_paid with the caller identity', async () => {
  const { shahin, bodies } = recorded();
  const server = createServer(checkout(shahin));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const { port } = server.address() as AddressInfo;
    const status = await new Promise<number | undefined>((ok, fail) => {
      request({ port, host: '127.0.0.1', method: 'POST', headers: { 'user-agent': 'docs-test-agent' } }, (res) => {
        res.resume();
        res.on('end', () => {
          ok(res.statusCode);
        });
      })
        .on('error', fail)
        .end();
    });
    assert.equal(status, 204);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
  assert.equal((await shahin.flush()).sent, 1);
  const [body] = bodies();
  assert.ok(body !== undefined);
  assert.equal(body['u'], 'u-42');
  const ar = body['ar'] as Record<string, unknown>;
  assert.deepEqual([ar['c_ip'], ar['c_ua']], ['127.0.0.1', 'docs-test-agent']);
  const [event] = body['en'] as Record<string, unknown>[];
  assert.deepEqual([event?.['n'], event?.['v'], event?.['cur'], event?.['pr']], ['order_paid', 1200000, 'IRR', { plan: 'pro' }]);
});

/** POSTs to the server once, with no keep-alive, and resolves with the status. */
function post(port: number): Promise<number | undefined> {
  return new Promise((ok, fail) => {
    request({ port, host: '127.0.0.1', method: 'POST', agent: false, headers: { connection: 'close' } }, (res) => {
      res.resume();
      res.on('end', () => {
        ok(res.statusCode);
      });
    })
      .on('error', fail)
      .end();
  });
}

test('examples/express: shutdown lets a request in flight track, then closes the SDK, then exits 0', async () => {
  const { shahin, bodies } = recorded();
  const route = checkout(shahin);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((ok) => {
    release = ok;
  });
  let arrived: () => void = () => undefined;
  const inFlight = new Promise<void>((ok) => {
    arrived = ok;
  });
  const order: string[] = [];
  const server = createServer((req, res) => {
    arrived();
    gate.then(
      () => {
        route(req, res);
        order.push('tracked');
      },
      () => undefined,
    );
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  const reply = post(port);
  await inFlight;
  const exited = new Promise<number>((ok) => {
    gracefulShutdown(server, shahin, (code) => {
      order.push(`exit ${String(code)}`);
      ok(code);
    });
  });
  release();
  assert.equal(await reply, 204);
  assert.equal(await exited, 0);
  assert.deepEqual(order, ['tracked', 'exit 0']);
  assert.equal(bodies().length, 1, 'the event tracked during shutdown was delivered by close');
  assert.equal(shahin.track('late').accepted, false, 'the SDK is closed after the server');
});

test('examples/express: with keep-alive clients, shutdown ends at the drain deadline, not the keep-alive timeout, and exits 0', async () => {
  const { shahin } = recorded();
  const server = createServer((_req, res) => {
    // A request in flight when the shutdown starts: it finishes and tracks.
    setTimeout(() => {
      res.end(String(shahin.track('order_paid', { value: 1 }).accepted));
    }, 300);
  });
  server.keepAliveTimeout = 5000;
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  const agent = new Agent({ keepAlive: true });
  const get = (): Promise<string> =>
    new Promise((ok, fail) => {
      request({ port, host: '127.0.0.1', agent }, (res) => {
        let body = '';
        res.on('data', (d: Buffer) => (body += d.toString()));
        res.on('end', () => {
          ok(body);
        });
      })
        .on('error', fail)
        .end();
    });
  try {
    await get(); // leaves one idle keep-alive connection
    const inFlight = get();
    await new Promise((ok) => setTimeout(ok, 50));
    const started = Date.now();
    const exited = new Promise<number>((ok) => {
      gracefulShutdown(server, shahin, ok, { budgetMs: 4000, drainMs: 600 });
    });
    assert.equal(await inFlight, 'true', 'the request in flight finished and tracked');
    assert.equal(await exited, 0);
    const took = Date.now() - started;
    // The lower bound is the drain deadline; the upper one only has to stay clear of the 5000 ms keep-alive timeout.
    assert.ok(took >= 500 && took < 4500, `exited after ${String(took)} ms; the keep-alive timeout is 5000`);
    assert.equal(shahin.stats().sentCalls, 2, 'both tracked events were delivered by close');
    assert.equal(shahin.track('late').accepted, false, 'the SDK is closed');
  } finally {
    agent.destroy();
  }
});

test('examples/express: close gets the time left of the budget, so the last resort never cuts it', async () => {
  const hung: Transport = () => new Promise<AttemptOutcome>(() => undefined);
  const shahin = createClient({ ...KEYS, flushInterval: 0, flushAt: 0, logger: { warn: () => undefined, error: () => undefined } }, { transport: hung });
  shahin.track('order_paid', {});
  const server = createServer();
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const started = Date.now();
  const codes: number[] = [];
  await new Promise<void>((ok) => {
    gracefulShutdown(
      server,
      shahin,
      (code) => {
        codes.push(code);
        ok();
      },
      { budgetMs: 1500, drainMs: 200 },
    );
  });
  const took = Date.now() - started;
  // close() hit its own deadline (budget less the exit margin) and resolved: exit 0, not the last resort's 1.
  // The exit code proves the order; the elapsed time only that close waited for its deadline.
  assert.deepEqual(codes, [0]);
  assert.ok(took >= 900, `exited after ${String(took)} ms`);
  assert.equal(shahin.stats().pendingRequests, 1);
  await new Promise((ok) => setTimeout(ok, 700));
  assert.deepEqual(codes, [0], 'the last resort was cleared');
});

test('examples/lambda: the handler has sent the event before it returns', async () => {
  const { shahin, bodies } = recorded();
  const handler = makeHandler(() => shahin);
  assert.deepEqual(await handler({ orderId: 'o-1', userId: 'u-7', amount: 990 }), { statusCode: 200 });
  assert.equal(bodies().length, 1, 'sent inside the invocation, not after it');
  assert.equal(shahin.stats().bufferedCalls + shahin.stats().pendingCalls, 0);
});

test('examples/lambda: against a collector that never answers, the handler returns by its flush deadline', async () => {
  const hung: Transport = () => new Promise<AttemptOutcome>(() => undefined);
  const shahin = createClient({ ...KEYS, ...LAMBDA_OPTIONS, flushInterval: 0, flushAt: 0, logger: { warn: () => undefined, error: () => undefined } }, { transport: hung });
  const started = Date.now();
  assert.deepEqual(await makeHandler(() => shahin, 50)({ orderId: 'o-1', userId: 'u-7', amount: 990 }), { statusCode: 200 });
  const took = Date.now() - started;
  // The transport never settles: any return proves the deadline; the upper bound only catches a gross overrun.
  assert.ok(took >= 45 && took < 5000, `returned after ${String(took)} ms`);
  assert.equal(shahin.stats().pendingRequests, 1, 'kept for the next invocation');
});

test('examples/lambda: LAMBDA_OPTIONS bound a failing request at retryMaxAttempts attempts, each wait within the cap', async () => {
  const rec = new RecordingTransport(Array.from({ length: 4 }, () => ({ status: 429, headers: { 'retry-after': '3600' } })));
  const waits: number[] = [];
  const shahin = createClient(
    { ...KEYS, ...LAMBDA_OPTIONS, flushInterval: 0, flushAt: 0 },
    {
      transport: rec.send,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    },
  );
  shahin.track('order_paid', {});
  const result = await shahin.flush();
  assert.equal(rec.requests.length, LAMBDA_OPTIONS.retryMaxAttempts);
  assert.equal(result.pending, 1, 'kept for the next invocation');
  assert.ok(waits.length <= LAMBDA_OPTIONS.retryMaxAttempts && waits.every((w) => w <= LAMBDA_OPTIONS.retryMaxDelay), `waits ${String(waits)}`);
  assert.equal(LAMBDA_OPTIONS.retryMaxAttempts * (LAMBDA_OPTIONS.requestTimeout + LAMBDA_OPTIONS.retryMaxDelay), 2400);
});

test('examples/worker: a job sends identify, groupLink and track in order; onFlush counts losses; shutdown closes', async () => {
  let lost = 0;
  const options = workerOptions({ SHAHIN_COLLECTOR_URL: KEYS.collectorUrl, SHAHIN_API_KEY: KEYS.apiKey, SHAHIN_PRIVATE_KEY: KEYS.privateKey }, (n) => {
    lost += n;
  });
  const rec = new RecordingTransport([{ status: 200 }, { status: 422 }, { status: 200 }]);
  const shahin = createClient({ ...options, flushInterval: 0, flushAt: 0 }, { transport: rec.send });
  processJob(shahin, { userId: 'u-9', plan: 'team', seats: 3 });
  const end: FlushResult = await shutdown(shahin);
  assert.deepEqual(
    rec.requests.map((r) => r.url.query['m']),
    ['identify_api', 'group_link', 'e_named'],
  );
  assert.deepEqual([end.sent, end.rejected, end.pending, end.buffered], [2, 1, 0, 0]);
  assert.equal(lost, 1, 'the rejected groupLink call reached onFlush');
  assert.deepEqual((rec.requests[0]?.body as Record<string, unknown>)['op'], { add: { seats: 3 }, setOnce: { first_plan: 'team' } });
  assert.equal(shahin.track('after_close').accepted, false);
});

const NODE_MAJOR = Number(process.versions.node.split('.')[0]);

test('examples/proxy: the recipe builds a client whose agent passes the scheme check', { skip: NODE_MAJOR < 20 && 'https-proxy-agent 9 needs Node 20' }, async () => {
  const url = pathToFileURL(join(packageRoot, 'build', 'examples', 'proxy.mjs')).href;
  const { createProxiedClient } = (await import(url)) as {
    createProxiedClient: (proxyUrl: string, env: NodeJS.ProcessEnv) => { close: (o: object) => Promise<FlushResult> };
  };
  const env = { SHAHIN_COLLECTOR_URL: KEYS.collectorUrl, SHAHIN_API_KEY: KEYS.apiKey, SHAHIN_PRIVATE_KEY: KEYS.privateKey };
  const shahin = createProxiedClient('http://127.0.0.1:9', env);
  assert.deepEqual(await shahin.close({ timeoutMs: 0 }), { sent: 0, rejected: 0, abandoned: 0, dropped: 0, pending: 0, buffered: 0, failures: [] });
});

// ---- the brand -------------------------------------------------------------------------------

const LOGOS = { light: '.github/assets/logo-en-light.svg', dark: '.github/assets/logo-en-dark.svg' } as const;

test('the README opens with the logo, light or dark by color scheme, linking the official site', () => {
  const readme = read('README.md');
  const head = readme.slice(0, readme.indexOf('\n## '));
  assert.match(head, /^<p align="center">\n {2}<a href="https:\/\/shahin\.live\/en">\n {4}<picture>/, 'the logo comes first, inside a link to the site');
  assert.ok(head.includes(`<source media="(prefers-color-scheme: dark)" srcset="${LOGOS.dark}">`), 'the dark scheme shows the logo drawn for dark backgrounds');
  assert.ok(head.includes(`<img alt="Shahin" src="${LOGOS.light}"`), 'the default image is the logo drawn for light backgrounds');
  assert.ok(head.includes('](https://shahin.live/en)'), 'the official site is named near the top');
  for (const file of Object.values(LOGOS)) assert.ok(existsSync(join(packageRoot, file)), file);
  // The light-background logo draws its letters dark; the dark-background one draws them white.
  assert.match(read(LOGOS.light), /fill="#191919"/);
  assert.doesNotMatch(read(LOGOS.light), /fill="white"/);
  assert.match(read(LOGOS.dark), /fill="white"/);
  assert.doesNotMatch(read(LOGOS.dark), /fill="#191919"/);
  const pkg = JSON.parse(read('package.json')) as { homepage?: string; bugs?: { url?: string }; files?: string[] };
  assert.equal(pkg.homepage, 'https://shahin.live/en');
  assert.equal(pkg.bugs?.url, 'https://github.com/aasaam/shahin-sdk-node/issues');
  assert.ok(!(pkg.files ?? []).some((f) => f.startsWith('.github')), 'the logos reach the README through the repository, not the tarball');
});

// Mandatory where this package is developed (SHAHIN_MONOREPO=1): the brand sources sit four levels
// up. A published copy has no sources beside it, so there it is skipped.
const brandDir = resolve(packageRoot, '..', '..', '..', '..', 'product', 'design-system', 'assets', 'brand');

test('each logo is a byte-equal copy of its brand source', { skip: process.env['SHAHIN_MONOREPO'] !== '1' }, () => {
  for (const file of Object.values(LOGOS)) {
    const source = join(brandDir, file.slice(file.lastIndexOf('/') + 1));
    assert.ok(existsSync(source), `SHAHIN_MONOREPO=1 but ${source} does not exist`);
    assert.ok(readFileSync(join(packageRoot, file)).equals(readFileSync(source)), `${file} differs from its source: copy it again`);
  }
});

// ---- examples/events, profiles and groups ----------------------------------------------------

const QUIET = { warn: () => undefined, error: () => undefined };
const EVENT_ID = '01900000-0000-7000-8000-00000000000A';

/** A client whose requests leave strictly in call order, and their bodies by mode. */
function inOrder() {
  const r = recorded({ maxInFlight: 1, logger: QUIET });
  const sent = async (): Promise<{ m: string | undefined; body: Record<string, unknown> }[]> => {
    await r.shahin.flush();
    return r.rec.requests.map((q) => ({ m: q.url.query['m'], body: q.body as Record<string, unknown> }));
  };
  return { ...r, sent };
}

const eventsOf = (body: Record<string, unknown>) => body['en'] as Record<string, unknown>[];

/** The `i`th element, which must be there. */
function nth<T>(xs: readonly T[], i: number): T {
  const x = xs[i];
  assert.ok(x !== undefined, `no element ${String(i)} of ${String(xs.length)}`);
  return x;
}

test('examples/events#signup: the anonymous step carries the device only, then identify and the next step carry both ids', async () => {
  const { shahin, sent } = inOrder();
  const visitor = { deviceId: 'd-1', ip: '203.0.113.7', userAgent: 'docs-test-agent' };
  assert.equal(signupStarted(shahin, visitor, 'ads').accepted, true);
  assert.equal(accountCreated(shahin, visitor, 'u-42', 'pro').accepted, true);
  const reqs = await sent();
  const [started, identify, created] = [nth(reqs, 0), nth(reqs, 1), nth(reqs, 2)];
  assert.equal(started.m, 'e_named');
  assert.deepEqual([started.body['cid_std'], started.body['u'], eventsOf(started.body)[0]?.['n']], ['d-1', undefined, 'signup_started']);
  assert.deepEqual(started.body['ar'], { ...(started.body['ar'] as object), c_ip: '203.0.113.7', c_ua: 'docs-test-agent' });
  assert.equal(identify.m, 'identify_api');
  assert.deepEqual([identify.body['u'], identify.body['cid_std'], identify.body['tr'], identify.body['op']], ['u-42', 'd-1', { plan: 'pro' }, { setOnce: { signup_plan: 'pro' } }]);
  assert.equal(created.m, 'e_named');
  assert.deepEqual([created.body['u'], created.body['cid_std'], eventsOf(created.body)[0]?.['pr']], ['u-42', 'd-1', { plan: 'pro', method: 'email' }]);
});

test('examples/events#order: value and currency become the revenue, the eventId is sent lower-cased, undefined props are left out', async () => {
  const { shahin, sent } = inOrder();
  const order = { id: 'o-981', userId: 'u-42', companyId: 'acme', total: 1_200_000, currency: 'IRR', items: 3, shahinEventId: EVENT_ID };
  assert.equal(orderPaid(shahin, order).accepted, true);
  const req = nth(await sent(), 0);
  const [event] = eventsOf(req.body);
  assert.deepEqual([event?.['n'], event?.['v'], event?.['cur'], event?.['pr'], event?.['id']], ['order_paid', 1_200_000, 'IRR', { order_id: 'o-981', items: 3 }, EVENT_ID.toLowerCase()]);
  assert.deepEqual([req.body['u'], req.body['g']], ['u-42', { company: 'acme' }]);
});

test('examples/events#job: the outcome names the event, and time is the finish', async () => {
  const { shahin, sent } = inOrder();
  const job = { id: 'j-1', userId: 'u-42', workspaceId: 'ws-7', format: 'csv' as const, rows: 10, startedAt: 1_790_000_000_000, finishedAt: 1_790_000_004_500, ok: false, shahinEventId: EVENT_ID };
  assert.equal(exportFinished(shahin, job).accepted, true);
  const req = nth(await sent(), 0);
  const [event] = eventsOf(req.body);
  assert.deepEqual([event?.['n'], event?.['ts'], event?.['pr']], ['export_failed', 1_790_000_004_500, { format: 'csv', rows: 10, duration_ms: 4500 }]);
  assert.deepEqual([req.body['g'], (req.body['ar'] as Record<string, unknown>)['c_ip']], [{ workspace: 'ws-7' }, undefined]);
});

test('examples/events#api: the caller identity comes from the request', async () => {
  const { shahin, sent } = inOrder();
  const req = { method: 'GET', socket: { remoteAddress: '203.0.113.9' }, headers: { 'user-agent': 'curl/8', referer: 'https://example.com/' } } as unknown as IncomingMessage;
  assert.equal(apiCalled(shahin, req, 'u-42', '/v1/orders/:id', 200).accepted, true);
  assert.equal(pageRendered(shahin, req, { deviceId: 'd-1' }, '/export').accepted, true);
  const reqs = await sent();
  const [api, page] = [nth(reqs, 0), nth(reqs, 1)];
  assert.deepEqual(eventsOf(api.body)[0]?.['pr'], { route: '/v1/orders/:id', method: 'GET', status: 200 });
  assert.deepEqual(api.body['ar'], { ...(api.body['ar'] as object), c_ip: '203.0.113.9', c_ua: 'curl/8' });
  assert.deepEqual([page.body['cid_std'], eventsOf(page.body)[0]?.['pr']], ['d-1', { path: '/export', referrer: 'https://example.com/' }]);
});

test('examples/events#late: each replayed event keeps its time and id; a bad one is reported, the rest go on', async () => {
  const { shahin, sent } = inOrder();
  const at = 1_790_000_000_000;
  const out = replay(shahin, [
    { name: 'order_paid', props: { order_id: 'o-1' }, userId: 'u-42', at, eventId: EVENT_ID },
    { name: 'order_paid', props: { order_id: 'o-2' }, userId: 'u-42', at, eventId: '3b241101-e2bb-4255-8caf-4136c566a962' },
  ]);
  assert.deepEqual(out, { sent: 1, dropped: ['3b241101-e2bb-4255-8caf-4136c566a962: invalid_event_id'] }, 'a version 4 UUID is refused');
  const req = nth(await sent(), 0);
  const [event] = eventsOf(req.body);
  assert.deepEqual([event?.['ts'], event?.['id']], [at, EVENT_ID.toLowerCase()]);
});

test('examples/events#result: a dropped call is logged with its code and returns false', () => {
  const { shahin } = inOrder();
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (msg: string) => lines.push(msg);
  try {
    assert.equal(trackOrLog(shahin, 'Order Paid', {}, 'u-42'), false);
    assert.equal(trackOrLog(shahin, 'order_paid', {}, 'u-42'), true);
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(lines, ['analytics: Order Paid not tracked (invalid_name): track: event name must match ^[a-z][a-z0-9_]*$']);
});

test('docs/tracking: the props_coerced line it quotes is the line the default logger prints', () => {
  const lines: { msg: string; fields: Record<string, unknown> | undefined }[] = [];
  const { shahin } = recorded({ logger: { warn: (msg, fields) => lines.push({ msg, fields }), error: () => undefined } });
  assert.equal(shahin.track('order_paid', { cart: new Map([['items', 3]]) }).accepted, true);
  const line = nth(lines, 0);
  assert.deepEqual(line.fields, { code: 'props_coerced', verb: 'track', keys: ['cart'] });
  // The default logger is console.warn(`shahin: ${msg}`, fields), which prints util.format of the two.
  const printed = format(`shahin: ${line.msg}`, line.fields);
  assert.ok(read('docs/tracking.md').includes(`\n${printed}\n`), printed);
});

test('examples/profiles: each use case sends the traits and operators its page shows', async () => {
  const { shahin, sent } = inOrder();
  const user = { id: 'u-42', name: 'Sara', plan: 'free' as const, country: 'IR', city: 'Tehran', emailVerified: true };
  const paidAt = new Date(Date.UTC(2026, 11, 9));
  for (const r of [
    onSignIn(shahin, user, 'd-1', 'ads'),
    recordPurchase(shahin, 'u-42', 1_200_000, paidAt),
    recordRefund(shahin, 'u-42', 800_000),
    enableBeta(shahin, 'u-42', 'ai_reports'),
    disableBeta(shahin, 'u-42', 'ai_reports'),
    recordSearch(shahin, 'u-42', 'books'),
    trialEnded(shahin, 'u-42'),
    accountClosed(shahin, 'u-42'),
  ]) {
    assert.equal(r.accepted, true);
  }
  const reqs = await sent();
  assert.deepEqual(reqs.map((r) => r.m), ['identify_api', 'identify_api', 'identify_api', 'identify_api', 'identify_api', 'identify_api', 'identify_api', 'e_named', 'user_delete']);
  const shown = reqs.slice(0, 7).map((r) => [r.body['tr'], r.body['op']]);
  assert.deepEqual(shown, [
    [{ name: 'Sara', plan: 'free', email_verified: true, address: { country: 'IR', city: 'Tehran' } }, { setOnce: { signup_source: 'ads', first_plan: 'free' } }],
    [{ last_order_at: '2026-12-09T00:00:00.000Z' }, { add: { orders: 1, lifetime_value: 1_200_000 } }],
    [undefined, { add: { lifetime_value: -800_000, refunds: 1 } }],
    [undefined, { union: { beta_features: ['ai_reports'] } }],
    [undefined, { remove: { beta_features: ['ai_reports'] } }],
    [undefined, { append: { searched_categories: ['books'] } }],
    [{ plan: 'free' }, { unset: ['trial_ends_at', 'trial_days_left'] }],
  ]);
  assert.equal(reqs[0]?.body['cid_std'], 'd-1');
  const del = reqs[8]?.body ?? {};
  assert.deepEqual([del['u'], 'tr' in del, 'op' in del], ['u-42', false, false]);
});

test('docs/profiles: one path with two operators in one call, a class instance and a $ key drop the call', () => {
  const { shahin } = inOrder();
  const both = shahin.identify('u-42', { plan: 'pro' }, { ops: { setOnce: { plan: 'free' } } });
  assert.equal(both.accepted ? undefined : both.error.code, 'invalid_ops');
  class Account {
    plan = 'pro';
  }
  const instance = shahin.identify('u-42', new Account());
  assert.equal(instance.accepted ? undefined : instance.error.code, 'invalid_traits');
  // eslint-disable-next-line @typescript-eslint/no-misused-spread -- losing the prototype is the point: the guide's fix for a class instance
  assert.equal(shahin.identify('u-42', { ...new Account() }).accepted, true);
  const dollar = shahin.identify('u-42', { $email: 'x' });
  assert.equal(dollar.accepted ? undefined : dollar.error.code, 'invalid_traits');
});

const WS: Workspace = { id: 'ws-7', companyId: 'acme', name: 'Growth', plan: 'free', seats: 3 };

test('examples/groups: a B2B lifecycle sends profile, membership and events, each with its group', async () => {
  const { shahin, sent } = inOrder();
  workspaceCreated(shahin, WS, 'u-1');
  assert.equal(planChanged(shahin, { ...WS, plan: 'pro' }, 'free', 9, 'u-1').accepted, true);
  memberJoined(shahin, WS, 'u-2', 'member');
  memberLeft(shahin, WS, 'u-2');
  workspaceDeleted(shahin, WS, 'u-1', ['u-1']);
  const reqs = await sent();
  assert.deepEqual(reqs.map((r) => r.m), [
    'group_identify_api', 'group_link', 'e_named', // created
    'group_identify_api', 'e_named', // plan
    'group_link', 'group_identify_api', 'e_named', // joined, and member_left: an equal envelope shares the request
    'group_unlink', 'group_identify_api', // left
    'e_named', 'group_unlink', 'group_delete', // deleted
  ]);
  const ws = { workspace: 'ws-7' };
  const both = { workspace: 'ws-7', company: 'acme' };
  assert.deepEqual(eventsOf(nth(reqs, 7).body).map((e) => e['n']), ['member_joined', 'member_left']);
  for (const r of reqs) assert.deepEqual(r.body['g'], r.m === 'e_named' ? both : ws, `${String(r.m)} carries its group`);
  assert.deepEqual([reqs[0]?.body['tr'], reqs[0]?.body['op']], [{ name: 'Growth', plan: 'free', seats: 3, members: 1 }, { setOnce: { created_by: 'u-1', first_plan: 'free' } }]);
  assert.deepEqual([reqs[1]?.body['u'], reqs[5]?.body['u'], reqs[8]?.body['u']], ['u-1', 'u-2', 'u-2']);
  assert.deepEqual([reqs[3]?.body['tr'], reqs[3]?.body['op']], [{ plan: 'pro' }, { add: { seats: 9 } }]);
  assert.deepEqual([reqs[6]?.body['op'], reqs[9]?.body['op']], [{ add: { members: 1 } }, { add: { members: -1 } }]);
  assert.deepEqual([reqs[12]?.body['u'], 'tr' in (reqs[12]?.body ?? {})], [undefined, false]);
});

test('examples/groups#context: events with equal groups share a request; another workspace starts a new one', async () => {
  const { shahin, sent } = inOrder();
  reportViewed(shahin, WS, 'u-1', 'funnel');
  reportViewed(shahin, WS, 'u-1', 'retention');
  reportViewed(shahin, { ...WS, id: 'ws-8' }, 'u-1', 'funnel');
  const reqs = await sent();
  assert.deepEqual(reqs.map((r) => [eventsOf(r.body).length, r.body['g']]), [[2, { workspace: 'ws-7', company: 'acme' }], [1, { workspace: 'ws-8', company: 'acme' }]]);
});

test('docs/groups: a number id, six groups, and a bad type drop the call', () => {
  const { shahin } = inOrder();
  const code = (r: CallResult) => (r.accepted ? undefined : r.error.code);
  assert.equal(code(shahin.groupLink('u-1', 'workspace', 7 as unknown as string)), 'invalid_groups');
  assert.equal(code(shahin.track('report_viewed', null, { groups: { a: '1', b: '1', c: '1', d: '1', e: '1', f: '1' } })), 'invalid_groups');
  assert.equal(code(shahin.groupIdentify('work-space', 'ws-7')), 'invalid_groups');
  assert.equal(code(shahin.groupIdentify(' Company ', 'acme')), undefined, 'a type is trimmed and lower-cased');
});
