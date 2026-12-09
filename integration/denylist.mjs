// What a published file must never mention: names, paths, hosts and process
// references that exist only inside the private monorepo, so a stranger
// reading the package cannot follow them. The one list, used by the pack check
// (on the files inside the packed tarball, pack-denylist.mjs) and by
// test/docs.test.ts, which scans every file of the mirror scope (the whole
// package directory except the files the mirror leaves out: see MIRROR_SKIP in
// that test) and runs a self-test of every rule against its `hit` sample.
//
// Token rules catch names; concept rules catch wording a customer cannot use
// (process words, "the spec", Go, test jargon). `scope` picks the files a rule
// reads (SCOPES): every scanned file; all but LICENSE; public text (.d.ts,
// .d.mts, markdown); declarations only; declarations and the README. The
// compiled .js, the tests and the tooling may cite the spec in `//` comments,
// never with a process word.
//
// The GitHub copy of this package is also checked by a wider list kept outside
// it (internal hosts, private addresses, competitor names), so the two `hit`
// samples that list would refuse are assembled at run time. This file's own
// samples match its own rules, so the mirror scan skips it.

/** @typedef {'all' | 'notLicense' | 'public' | 'decl' | 'declReadme'} Scope */
/** @typedef {{ id: string, re: RegExp, scope: Scope, hit: string, miss: string }} Rule */

const DECL = /\.d\.m?ts$/;

/** Which files each scope covers, by path inside the package. */
const SCOPES = {
  all: () => true,
  // The Apache license text says "copyright owner"; it is the one shipped file allowed the word.
  notLicense: (file) => !/(?:^|\/)LICENSE$/.test(file),
  public: (file) => isPublicText(file),
  decl: (file) => DECL.test(file),
  declReadme: (file) => DECL.test(file) || /(?:^|\/)README\.md$/.test(file),
};

/** @type {readonly Rule[]} */
export const RULES = [
  { id: 'ruling-ref', re: /\bR\d{1,2}\b/, scope: 'all', hit: 'stays (R36)', miss: 'IRR and R2D2' },
  { id: 'task-ref', re: /\btask \d+/i, scope: 'all', hit: 'see task 13', miss: 'a task of 13 days' },
  { id: 'claude-md', re: /CLAUDE\.md/, scope: 'all', hit: 'per CLAUDE.md', miss: 'CLAUDE' },
  { id: 'make-target', re: /\bmake sdk-/, scope: 'all', hit: 'run make sdk-node-test', miss: 'make sure' },
  { id: 'monorepo-path', re: /\b(?:packages|apps)\/|\.claude\/|\.superpowers\b/, scope: 'all', hit: 'apps/analytics-collector', miss: 'the apps and packages' },
  { id: 'process-ref', re: /\bdesign §|\bledger\b|\bMR !\d+|\b(?:impl|review|rereview)-t\d+\b/i, scope: 'all', hit: 'per design §6', miss: 'by design' },
  { id: 'repo-rule-id', re: /\brule (?:#\d+|[A-Z]{1,2}\d+)\b|\((?:CI|D|S)\d{1,2}\)/, scope: 'all', hit: 'per rule D1', miss: 'a rule of thumb; the rule is simple' },
  { id: 'review-ref', re: /\breview (?:round \d+|[A-Z]-\d+)/i, scope: 'all', hit: 'from review round 1', miss: 'a code review of round-trip times' },
  { id: 'go-lifecycle', re: /\bGo's (?:Close|Flush)\b/, scope: 'all', hit: "like Go's Flush", miss: "Go's strings.TrimSpace" },
  { id: 'ci-job', re: /\b[a-z]+:sdk-node\b/, scope: 'all', hit: 'the docs:sdk-node job', miss: 'the sdk-node package' },
  { id: 'mr-ref', re: /![0-9]{3,}/, scope: 'all', hit: 'merged in !1668', miss: 'x !== 100' },
  { id: 'process-word', re: /\b(?:controller|ruling|owner)/i, scope: 'notLicense', hit: 'the Owner decided', miss: 'new AbortController(); owned agents' },
  { id: 'internal-host', re: /aasaam-dev|asam\.team|net\.asam/i, scope: 'all', hit: 'git.aasaam-dev.example', miss: 'aasaam' },
  { id: 'ir-domain', re: /[a-z0-9-]\.ir\b/i, scope: 'all', hit: ['https://analyt', 'ir/x'].join('.'), miss: "currency: 'IRR', dir.irrelevant" },
  {
    id: 'private-ipv4',
    re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/,
    scope: 'all',
    hit: `http://${['10', '0', '3', '7'].join('.')}:8080/`,
    miss: '127.0.0.1 and 203.0.113.7 and version 10.14.0',
  },
  { id: 'spec-path', re: /(?<![\w./-])spec\//, scope: 'public', hit: 'see spec/wire.md', miss: 'https://semver.org/spec/v2.0.0.html' },
  // `identity.md` is also the name of a customer guide: a link to it (after `(` or `/`) is allowed.
  { id: 'spec-file', re: /\b(?:wire|verbs|event-id)\.md\b|(?<![\w(/-])identity\.md\b/, scope: 'public', hit: 'wire.md §9', miss: 'identity, [Identity](identity.md), docs/identity.md' },
  { id: 'spec-finding', re: /\bF\d{1,2}\b/, scope: 'public', hit: 'finding (F13)', miss: 'F#' },
  { id: 'the-spec', re: /\bthe spec\b/i, scope: 'declReadme', hit: "The spec's input rule", miss: 'the specification of JSON' },
  { id: 'go-ref', re: /\bGo(?:'s)?\b/, scope: 'decl', hit: "Go's Close", miss: 'the flush goes on; go on' },
  { id: 'test-jargon', re: /fixture|conformance/i, scope: 'decl', hit: 'fixture mode', miss: 'a test seam' },
];

/**
 * Whether `file` (a path inside the package) is published but never scanned:
 * the byte copy of the shared test inputs (worded where they are written),
 * lockfiles (their resolved URLs are not ours to word), packed tarballs, and
 * this file (its samples match its own rules). The one list, used by the
 * repository scan in test/docs.test.ts and by pack-denylist.mjs.
 */
export function notScanned(file) {
  return /^testdata\/|(?:^|\/)package-lock\.json$|\.tgz$|^integration\/denylist\.mjs$/.test(file);
}

/** Whether `file` (a path inside the package) is customer-facing text. */
export function isPublicText(file) {
  return /\.(?:d\.ts|d\.mts|md)$/.test(file) || /(?:^|\/)(?:LICENSE|NOTICE)$/.test(file);
}

/** Whether `rule` applies to `file`. */
export function inScope(rule, file) {
  return SCOPES[rule.scope](file);
}

/**
 * Every rule `text` breaks, as `file:line: [rule] match` strings.
 * @param {string} file
 * @param {string} text
 * @returns {string[]}
 */
export function scanText(file, text) {
  const hits = [];
  const lines = text.split('\n');
  for (const rule of RULES) {
    if (!inScope(rule, file)) continue;
    lines.forEach((line, i) => {
      const m = rule.re.exec(line);
      if (m !== null) hits.push(`${file}:${String(i + 1)}: [${rule.id}] ${m[0]}`);
    });
  }
  return hits;
}
