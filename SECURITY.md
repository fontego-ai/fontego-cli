# Security

This file is about flaws in the `fontego` command and `@fontego/core`, in this repository. The server and the web app
are in [fontego-app](https://github.com/fontego-ai/fontego-app), which has its own security policy. Fontego is
self-hosted: a problem with one particular server goes to the people who run it.

## Supported versions

Until 1.0, fixes go into the latest minor line only, as a new release on GitHub, npm and the container image.
`npm i -g fontego` and `curl -fsSL https://fontego.ai/install.sh | sh` always install the latest.

| Version | Fixes |
|---|---|
| 0.2.x | Yes |
| 0.1.x | No: update to the latest (it has a [security advisory](https://github.com/fontego-ai/fontego-cli/security/advisories/GHSA-vhrh-g6qp-gf5q)) |

## Reporting a vulnerability

Please don't open a public issue, a pull request or a discussion about it. Report it privately through GitHub:
**[Report a vulnerability](https://github.com/fontego-ai/fontego-cli/security/advisories/new)**, in this repository's
Security tab. Only the maintainers see it.

It helps to include:

- what an attacker can do, and what they need first: a server of their own the victim signs in to, a role in a shared
  workspace, files they can get into the victim's folder, nothing;
- the steps to reproduce it, with the version (`fontego version`) and the system it runs on;
- whether you know of it being used.

What happens next: we confirm we got it, work on a fix with you in the private advisory, and tell you before it goes
out. Once a fixed version is published we publish the advisory, with a CVE when the flaw calls for one, and credit you
if you want to be credited.

Please test only against servers and machines you run yourself, and don't access or change data that isn't yours.
