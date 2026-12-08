# Contributing to Fontego

Issues and pull requests are welcome. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). A
security flaw goes privately, never in an issue: see [SECURITY.md](SECURITY.md).

Fontego is written largely with AI coding agents, and contributions made with them are welcome on the same terms as
any other: you answer for what you send, you have read it, and its tests pass. How the project itself uses AI is in
[AI-DECLARATION.md](AI-DECLARATION.md).

## Setting it up

The tests run the commands against a real server, started from [fontego-app](https://github.com/fontego-ai/fontego-app)
next to this repository (or from `FONTEGO_APP_DIR`), which in turn takes `@fontego/core` from here. Clone both side by
side and use the `main` of both. You need [Bun](https://bun.sh) 1.4.5, the one `engines.bun` in `package.json` names
(the release's executables are built with it), and git 2.38 or newer.

```sh
git clone https://github.com/fontego-ai/fontego-cli.git
git clone https://github.com/fontego-ai/fontego-app.git
(cd fontego-cli && bun install)
(cd fontego-app && bun install)
cd fontego-cli
bun run typecheck
bun test
bun cli/src/main.ts help
```

`AGENTS.md` explains how the code is laid out and the rules it keeps. The ones a pull request runs into most:

- **The server declares most commands** (`GET /v1/commands`); this repo holds the ones that work on a local folder.
- **A change in `core` is a change to the API**, shared with the server: check it in fontego-app too.
- **Every command takes `--json`, and its errors say what to do** (`hint`).
- **Never copy code from fontego-app here:** it is under the AGPL, and this repo under the Apache License 2.0.
- **Code, commands and docs in English.**

Every pull request runs the typecheck and the tests on GitHub, and tries the command, built as a release builds it, on
each system it is made for: Linux (x64 and arm64), macOS (Apple silicon and Intel) and Windows
(`.github/workflows/ci.yml`).

## The contributor agreement

Before your first contribution is merged, you accept the Fontego Contributor License Agreement ([CLA.md](CLA.md)).
A bot asks for it on your pull request: its check, `cla`, waits until everyone who wrote one of its commits has
accepted it, and its comment says who still has to. You accept it by posting this comment on the pull request, as you:

> I have read the Fontego Contributor License Agreement (CLA.md) and I accept it.

The bot records it (who, when, and on which pull request, on this repository's branch `cla-signatures`) and the check
passes. You only do it once, and it counts in every Fontego repository. The bot knows who wrote a commit by its email,
so that email must be one of your GitHub account's (Settings, Emails); if it isn't, the bot's comment says which
commits.

What it means for you:

- **Your contribution stays yours.** You give Fontego a license to use it; you don't give it away, and you can use it
  for anything else.
- **It lets Fontego move on.** Future versions can change license, and the project can pass to a company or a
  foundation, without asking every contributor again. Versions already released keep their license.

If you contribute as part of your job, make sure your employer allows it (section 4 of the agreement).

## License

What you contribute is published under this repository's license, the Apache License 2.0 (`LICENSE`).
