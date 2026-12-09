# Security policy

## Supported versions

Security fixes are released for the latest minor version only. Before v1.0.0 that is the newest
`0.x` release; upgrade to it to receive fixes. The Node.js versions each release supports are listed
in the [README](README.md#versioning-and-nodejs-support).

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately through GitHub:
[**Report a vulnerability**](https://github.com/aasaam/shahin-sdk-node/security/advisories/new)
(the repository's *Security* tab → *Report a vulnerability*).

Include what you can of:

- the affected SDK version, and the Node.js version and OS;
- what an attacker can do, and under which conditions;
- steps or code to reproduce it.

Remove your private key from anything you send.

## What happens next

- We acknowledge your report within **5 business days**.
- We confirm the problem, assess its impact, and agree a disclosure date with you.
- We release a fix, publish a GitHub security advisory, and request a CVE where one applies.
  You are credited in the advisory unless you ask not to be.

## Scope

This policy covers the Node.js SDK in this repository: the published package and the code that
builds it. For the Shahin service itself, use the contact on [shahin.live](https://shahin.live).
