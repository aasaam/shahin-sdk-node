# Contributing

Thank you for helping improve the Shahin SDK for Node.js.

## How this repository works

Development happens in Shahin's private repository; this repository is a **read-only mirror**,
published from it on every change. That has two consequences:

- **Issues are welcome here**: bug reports, questions, and feature requests.
- **Pull requests are welcome too, but are not merged here.** A maintainer ports an accepted
  change into the private repository and it reaches this repository with the next sync; you
  are credited in the changelog and the release notes. Your pull request is then closed with a
  link to the release.

For a large change, open an issue first so we can agree on the approach.

## Reporting a bug

Use the bug report template. The most useful reports include the SDK version (`npm ls
@aasaam/shahin-sdk-node`), the Node.js version, the code that triggers the problem, and what the
call's result, `FlushResult`, `stats()` or the log said. Remove your private key from anything you
paste.

Security problems are never reported in an issue: see [SECURITY.md](SECURITY.md).

## Making a change

- The package has no runtime dependencies; a change that adds one needs a very good reason.
- Node.js 18 is the oldest supported version: do not use newer language or library features.
  `@types/node` is pinned to 18 so the compiler refuses newer APIs.
- Every change comes with tests. From a clone, these must pass (the dev tools need Node.js 20.19 or
  later; the compiled tests run on every supported version):

  ```sh
  npm ci
  npm run lint                        # eslint and tsc, no warnings allowed
  npm run build                       # the package to dist/, the tests and examples to build/
  node --test build/test/*.test.js    # the test suite
  npm run docs                        # every public name documented
  integration/pack-check.sh           # the packed tarball: file list, size, types, a strict consumer
  ```

- **Never edit the files in `testdata/fixtures/`.** They are the shared conformance fixtures
  every Shahin SDK must pass, generated from the specification. If a fixture looks wrong, open an
  issue instead.
- Public names keep their documentation complete: users read it in their editor.
- Customer docs live in `docs/` and are tested by `test/docs.test.ts` (links, option defaults, log
  codes, and code snippets that must equal the files in `examples/`).

## License

By contributing, you agree that your contribution is licensed under the
[Apache License 2.0](LICENSE), the license of this repository.
