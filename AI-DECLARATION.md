---
version: "0.1.2"
level: auto
processes:
  design: pair
  implementation: auto
  testing: auto
  documentation: auto
  review: copilot
  deployment: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

# How AI is used to make Fontego

Fontego is written largely by AI coding agents, mainly Claude Code, working under its maintainer's direction: the
maintainer sets the design and decides what ships, and every change has to pass the test suites and CI. This file says
where AI takes part and how much, so you can judge the code knowing it.

## Notes

- **Design (pair).** What Fontego is and does, its rules and its architecture are the maintainer's decisions, written
  down before the code. Agents take part in them: they propose options, research what exists and draw mockups, and
  the maintainer chooses.
- **Implementation (auto).** Agents write almost all of the code, from the maintainer's requests, and work on their
  own until the task is done and tested. Every commit written with an agent says so in a `Co-Authored-By` trailer;
  in December 2026 that was every commit in this repository but its empty first one.
- **Testing (auto).** Agents write the tests too: `bun test`, which runs every command against a real server, and the
  checks of the built executables. No change is merged without them passing, here and on GitHub's CI.
- **Documentation (auto).** The docs, READMEs and changelog are written by agents and read by the maintainer.
- **Review (copilot).** Agents review changes (for bugs, security and simplicity) and the maintainer reads the
  outcome, tries it, and decides what is merged and released.
- **Deployment (auto).** The CI and release workflows, the build of the executables and npm packages, the container
  image and the install script are written by agents; releases are started and approved by the maintainer.
- **No AI at runtime.** The CLI, `@fontego/core`, the server and the web app call no AI model and send nothing to
  one. AI agents are only clients of a Fontego, through its CLI, API or MCP, as any person's.

In the terms some communities use (Lemmy's selfhosted): design **Pair**; implementation, testing, documentation and
deployment **Generated**; review **Pair**.
