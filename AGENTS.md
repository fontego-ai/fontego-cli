# fontego-cli

The `fontego` command and `@fontego/core`, the contract that the Fontego server and every client share.

Fontego is an open source, self-hostable platform to host shared folders (workspaces) with permissions, history and
sync, made so that each person works with their own agent. This repo is the client side: `fontego` lets people, agents
and scripts explore workspaces and keep a local folder in sync. The server and the web app live in `fontego-app`.

## Principles

- **Everything goes through the API** (`/v1`). Every command accepts `--json`, and errors say what to do (`hint`).
  With `--json` nothing is ever asked, help and errors are JSON too, and the exit codes mean the same everywhere
  (`cli/src/output.ts`, written also in the agents' guide, `AGENT_INTRO` in `help.ts`: change both together). An
  error answer's code comes from its status (`exitOf`), except a 422 that names a file (the server refusing it) and an
  archived workspace, both 5 (not allowed); 502, 503 and 504 are 6 (try again later), and so is a keychain that isn't
  open yet (`keychain_unavailable`, below). A sync leaves with 7 only for
  something new left undone: a file refused again as it was is set aside as before (`setAside`), and doesn't count.
- **What a person reads is one way everywhere.** Dates and times are in the time zone of the machine that prints
  them, written the same way in every language (`core/src/dates.ts`: 2026-11-22, 2026-11-22 17:55, 17:55:12), used by
  the templates' `date` and `datetime` and by the built-in commands; `--json` keeps the API's ISO 8601 in UTC. Tables
  fit the terminal they are printed on, wrapping their widest columns in place, and never wrap through a pipe
  (`cli/src/table.ts`). Colour only marks a failure's `error:` (or `usage:`) on a terminal that shows it, never with
  `NO_COLOR` or `TERM=dumb` (`colorful` in `terminal.ts`): notices on stderr are plain, since Bun would paint every
  `console.error` red.
- **Anything the web app can do, the CLI can do too.** The only exception is proving who you are (a password, an
  invitation, authorizing a machine), which happens in the browser.
- **The CLI only talks HTTP to the server.** It imports `@fontego/core`, never server code. Its tests start a real
  `fontego-server` and use it from the outside.
- **Most commands come from the server.** Built-in commands (`builtins.ts`) work with this machine or a synced folder:
  login, logout, sessions (rename, forget), use, open, help, version, clone, link, status, sync, watch, conflicts,
  check-ignore, events (the person's live stream, `commands/live.ts`), setup and mcp (below). Everything else is declared by the server (`GET /v1/commands`): a description of
  one API call, never code, run by `declared.ts` and cached per server in `$XDG_CACHE_HOME/fontego/commands/` when it can be: without a home it can write to (a container
  run as a user it doesn't know, whose home is `/`), a command still runs, and the next one asks again. Every answer
  carries the version of the server's commands
  (`fontego-commands` header); a different one refreshes the cache. What comes with a command of the saved list but
  doesn't fit it (a new subcommand under its alias, a new option) refreshes it too, once, before the usage error
  (`main.ts`). With `--json`, a declared command prints exactly what the API answered. `cli/test/cli.test.ts` fails if
  the server declares something this CLI can't run. An argument marked `secret` (a password) is asked for without echo
  when left out, or read from stdin when that isn't a terminal (`prompt.ts`), and never printed. One marked `stdin` (a
  file's content, for `fontego write`) is read whole from stdin when left out; nothing on stdin is an error, so a
  forgotten `< file` never writes an empty file. Only `write` and `admin settings set` read stdin for a value left out
  (`READS_STDIN` in `declared.ts`): what is on it isn't always for fontego, so which commands take it is not the
  server's to say. One marked `list` (the last argument, into the body, never a secret nor stdin) takes every word
  left, each a value of its own, and goes as a list (`fontego rm WORKSPACE PATH...`, `parsed.lists`); a CLI from
  before takes it as one word, so a server that turns an argument into a list takes one text there too. A flag
  marked `file` names a file of this machine: the CLI checks its size against the declaration before reading it and
  sends its bytes in base64 (`fontego account set --photo me.jpg`), or, marked `json`, the JSON it
  holds (`fontego edit --edits edits.json`; a file that isn't JSON is a usage error). `-` reads it from stdin instead
  (`--edits - < edits.json`), counted against the same size as it comes, and nothing on stdin is an error; only one
  value of a command reads stdin, said before reading any. So that no server can turn an innocent flag into one that
  uploads a file, a file flag must show FILE in its usage, can't have a default, can't ask for more than 64 MB, and is
  called `photo`, `edits`, `file` or `something-file`, with no short name (`checkCommand`): a path is also a text people
  and agents pass (`--new TEXT`), so a flag that takes texts never reads files. One with `unset` sends null for that
  word, in any capitals (`--photo none`), and a file of that name is `./none` (one called `-`, `./-`).
- **A person who leaves an argument out is asked for it; nobody else ever is.** At a terminal, a required argument
  left out is picked from its list (`choices` in a declaration, from `core`: fixed values or a GET to the same
  server; `pick` in a built-in) or typed, and then the whole command goes to stderr (`Same as: fontego ...`), so it
  can be typed next time or handed to an agent (`ask.ts`). The list and the typing are our own code, with no
  dependencies (`picker.ts`: plain functions for the keys and the drawing, so tests need no terminal, and one that
  wires them to the terminal). `canAsk` (`output.ts`) is the one rule: never with `--json`, without a terminal on
  stdin and stderr, in CI, with `FONTEGO_NO_INPUT=1`, or when an agent runs it, since some run commands in a
  pseudo-terminal and would wait forever. Then the command fails with its usage line and the values a list on this
  machine allows. There is no full-screen interface: that is the web app's job.
- **One machine, several Fontegos.** `fontego login` signs in through the browser (OAuth with PKCE and a loopback
  redirect), or with a code typed on another device when there is no display, over SSH (Linux too) or when no program
  here opens a browser (`--device` asks for it); every machine signs in so, as its person. `--token` stays for scripts
  and CI, with each person's own tokens (they always end: in their last week every command says so, from the
  `fontego-token-expires` header, and one that ended isn't renewed: the server's hint comes through) (`--token -` reads
  it from stdin, out of `ps` and the shell's history; `FONTEGO_TOKEN` counts for login only when `FONTEGO_URL` is that
  same Fontego; a token's end is saved with it, for `fontego sessions`). `--alias` names a Fontego, or renames one this
  machine knows; `--name` names this machine's session (checked against core's `SessionName` before anything opens), and
  a new sign-in takes the name of the session it replaces while that one is still open, so the computer's name only
  names a machine's first session. `config.json` lists the instances under short aliases and holds no secrets;
  credentials go to the system keychain (`Bun.secrets`), or to `credentials.json` (0600, in a 0700 folder, written under
  a random name) where there is none. A keychain gives nothing back while it is locked (GNOME's, just after the
  computer starts, until the person signs in to the desktop), as if it held nothing: `config.json` notes the addresses
  whose sign-in fontego keeps there (`keychain`, written when it saves one or finds one an earlier fontego saved,
  cleared when it removes it), so nothing back for one of them is a keychain not open yet, not a sign-out. Then, and
  when the keychain fails outright, `connect` still answers, its `StoredAuth` reads the sign-in at the first request,
  and until it can every request fails with `keychain_unavailable` (a ClientError of status 0, exit code 6): `fontego
  watch` waits for it as it waits for a server it can't reach, saying so once, and `fontego sessions` says "keychain
  locked". A process keeps the connection to the keychain it made first, and when the keychain's service starts again
  (GNOME's, after it crashed) every call through it fails for good ("The name :1.14 was not provided by any .service
  files"): a call that fails here is tried once in a fontego of its own (`fontego __keychain`, not a command: the
  operation on its stdin, never on a command line, the answer on its stdout, only fontego's entries), and once that one
  gets through, every call goes that way (`secretsInChild`, `self.ts` says how fontego runs itself). Each command goes to `--instance`, `FONTEGO_INSTANCE`, the synced folder's
  instance, or the default (`connect.ts`). Sessions renew by themselves under a lock: two processes swapping the same
  refresh token would make the server close the session. The lock is never taken from a process that still runs, and
  login and logout swap the credential under it too. Signing in as another account than before says so
  (`accountChanged`), and signing out says what stays open on the server (`stillOpen`: a token, or a session the server
  didn't close).
- **Credentials go only where the person said.** An instance's address is https, or plain http only to this machine
  (loopback) unless accepted: `fontego login --allow-http`, remembered for that instance, or `FONTEGO_ALLOW_HTTP=1`
  for `FONTEGO_URL`; never with a user name, query or fragment (`instanceUrl`, `config.ts`). No redirect is followed
  (`refuseRedirect`): a 307 or 308 would send a refresh token or a password again elsewhere. The client refuses a
  request off the instance's origin or outside its `/v1/`, whatever path a declared command gives. Links open
  without a shell (`openerCommand`: rundll32 on Windows, since cmd.exe reads the `&` of a link), only http(s);
  `fontego open` opens only a link on the instance's own origin, through a private page (`openPrivately`), so its
  one-time code is on no command line, where any user of the machine could read it. On Linux a browser in a sandbox
  with a /tmp of its own can't read that page (snap, such as Ubuntu's Firefox, and flatpak): it gets the link itself,
  a narrower risk than a link that never opens. `secretLinkWay` decides, from where the default browser's desktop
  entry is (`/var/lib/snapd/desktop/applications`, a flatpak `exports/share/applications`) or what it runs; when that
  can't be told, the page.
- **Ignore rules never delete** (`core/src/ignore.ts`, read from disk by `cli/src/sync/ignore.ts`; they live in core
  because the server applies them too when it imports a folder, a zip or a Git repository into a new workspace). A
  rule leaves files out both ways and only that: what it ignores doesn't go up, and a file of the workspace's that it
  ignores doesn't come down to a copy that doesn't have it (Fontego's own choice, not Git's: a copy inside a code
  repository takes nothing into it). It stays on the server, kept in `state.skipped` with its rule (`down.ignored`);
  `fontego status` names it with the rule, `check-ignore` says it stays there, and it comes down once the rules no
  longer ignore it. A clone takes the workspace's `.fontegoignore` files first, from the top down, so what they ignore
  never comes. A file this copy already has keeps syncing both ways whatever a rule says, and `fontego status` says so,
  with the `fontego rm` that takes it out (the copy stays where the rules ignore it): one for them all, in one commit,
  at the commit the copy last synced at (`--rev`). Three levels: built-in (`.git`, `.fontego`, system and editor junk;
  keep it short), per machine (`.fontego/ignore`, never synced), and shared (`.fontegoignore` files at the top
  or in any folder, which sync and travel with templates; a deeper one wins). The machine's rules come last and win
  over every shared one, so a `!secret.env` any editor writes can't send up what this machine keeps to itself. Full
  `.gitignore` syntax through the
  `ignore` library (MIT), case ignored. A rules file counts only as a plain file, never through a symlink (as Git
  reads .gitignore since 2.32), and only its first MiB (`MAX_RULES_BYTES`; `rulesOnDisk` reads them so, for sync and
  for the server's import of a folder); `fontego status` names one that doesn't.
  `fontego status --ignored` lists what they keep here and `fontego
  check-ignore PATH` says which rule. This is each copy's convenience; the paths a workspace protects or rejects
  (`core/paths.ts`) are the server's policy, and separate.
- **Sync runs only in this machine's own copies** (`cli/src/sync/copies.ts`). A `.fontego/state.json` copied with a
  folder (a zip, a repository, a shared drive) would send that folder to the workspace it names, as this machine's
  person. So the machine keeps its own record of each copy, one file per folder in `$XDG_CONFIG_HOME/fontego/copies/`
  (its real path, server, workspace and the copy's random id, `SyncState.copy`): `clone` and `link` write it before
  the first state, and `fontego copies accept` for one its person says is theirs. `sync` and `watch` take the folder's
  lock and then check it (`verdict`): no record, another server or workspace, or another id (a state put in the place
  of a copy, or a copy moved) is `NotAcceptedError` (`copy_not_accepted`, exit 5), whose hint tells an agent to ask its
  person and never to accept it. A person at a terminal is asked instead (`canAsk`). `watch` with nobody to ask waits
  before taking the lock, polling the record, and starts once it is accepted, so a service never dies of it. A record
  without an id (a copy from before the records, accepted by path) takes the state's id at its first sync, under the
  lock (`bindCopy`); accepting never writes the state, so it is safe while an older fontego's watch runs there.
  `folderUrl` (main.ts) takes the instance from a folder's state only when the folder is accepted. Never let the state
  alone say that a folder is this machine's.
- **Files that make agents or tools run code never sync** (`runsCodeHere`, `cli/src/sync/local.ts`), whatever the
  server sends or its rules say: core's `DEFAULT_REJECTED_PATHS`, the same list the server starts `paths.rejected`
  with, is this CLI's floor. One here is never sent (scan lists it in `codeFiles`, which status and sync name), one of
  the workspace's never comes down (kept in `state.skipped` with `down.runsCode`, named once, then set aside), a link
  that could lead to one counts too, and `writeLocal`/`replaceIf` refuse one before making anything (`RunsCodeError`).
  One a state tracked is forgotten when it is read, so neither side's is ever changed or deleted. Add a file to that
  list in core, never here.
- **On Windows, nothing is written through another name.** `insideRoot` refuses, besides the names core refuses
  (devices, streams, short-name shapes), any existing folder on the way, or the file itself, whose long name on disk
  (`longNameOnDisk`, `realpathSync.native`) isn't the one the path says, case aside: a short name set by hand needs no
  tilde (`CLAUDE` may open `.claude`), and the path rules read the path's names, not the ones Windows opens.
- **A copy that lost its files never empties the workspace.** Two checks, both in `cli/src/sync/engine.ts`:
  - **The copy must still be there** (`ensureCopy`): its `.fontego/state.json`, looked at before a round, after
    the scan that decides what goes up, and before each change set and each save. A folder removed while fontego works
    on it (deleted, moved away, a disk that isn't there) would scan as empty, every file deleted. Instead the round
    throws `CopyGoneError` (code `copy_gone`, with the `clone`/`link` that make a copy again), and `fontego watch`
    stops for good (`onGone`). `saveState` makes only `.fontego/`, never the folder above it, so a removed copy isn't
    made again either.
  - **Many deletions at once wait for the person** (`heldDeletions`). A round holds every deletion back when at least
    `HOLD_DELETES_MIN` (5) files, and at least half of the files the copy has, would go at once. That looks more like
    a copy that lost its files (`rm -rf dir/*`, an agent's `git clean`) than like a person deleting. A file whose
    content is here under a new name was moved, and doesn't count. The workspace keeps them, listed in
    `SyncReport.held` and in `fontego status`, which makes a sync incomplete (7), until the person chooses:
    `fontego sync --allow-deletes` sends them (`EngineOptions.allowDeletes`), `fontego sync --restore` brings them
    back (`restoreDeleted`: the copy forgets them and lists the whole workspace again, so they come down). `watch`
    says so once, and again only when what is held changes.
- **What a server admin took out of a workspace's history stays on the machine** (`fontego admin history remove`, on
  the server since 2026-12-08). The server answers a sync from a base it rewrote with what changed since the commit
  that base became, never a reset, plus `removed`, the paths taken out. Every file here under them, tracked or new,
  edited or not, leaves `state.files` for `state.skipped` with `removed: true` and code `removed_from_history`
  (`setAsideRemoved`): never sent, never deleted by a sync, named once (`SyncReport.removed`) and then in `fontego
  status` as set aside, not as new. One deleted here is forgotten. `sync --restore` asks for `removed` before it lists
  the whole workspace again, so it doesn't delete them either. If the workspace has one of those paths again, its file
  comes to that path and the one here goes to a conflict copy, still set aside. The server refuses those contents at
  any path (422 `removed_from_history`, set aside the same way by `skip`), which is how a fontego from before, which
  never reads `removed`, keeps them too. While it runs, writes get 503 `history_rewriting` (exit 6, `watch` waits),
  and a `history` event makes `watch` sync and `fontego events` say it. A declared command can ask the person to type
  something before it runs (`confirm: { flag, check, type }`, checked by `checkCommand`: boolean flags of its own, a
  one-line template of plain arguments, never raw): at a terminal, with neither flag, the CLI first sends the request
  without the flag, prints the answer and asks for the text (`askText`); never when `canAsk` says no.
  `cli/test/removals.test.ts`.
- **The CLI says which agent runs it** (`fontego-agent` header: `FONTEGO_AGENT`, or the variables each agent sets in
  the commands it runs, such as `CLAUDECODE=1`; `agents.ts`), so the server's log reads "Ana, from claude-code". A
  label, never a permission. When an agent runs it, the general help and usage errors point it to `fontego help
  --agent`.
- **Agents learn fontego from fontego itself.** `fontego help --agent` is the one guide: it knows this CLI's version
  and the commands of the Fontego in use, so nothing else copies it. `fontego setup` (`commands/setup.ts`) writes a
  short skill (`SKILL`, the open Agent Skills format) into the user-level skill folders of the agents installed here
  (`skillsFolders` in `agents.ts`: one folder per set of agents, so none sees it twice), and only says when to use
  fontego and to run that guide. It marks what it writes, never touches a `fontego` skill it didn't write, and runs
  only when the person asks: nothing is written at install time. The skill's text lives in one file,
  `cli/src/skills/fontego/SKILL.md`, which Bun embeds in the executable (`with { type: "text" }`) and setup writes
  with its mark after the front matter. The docs publish the guide and the skill (`fontego-app/docs`, page "For
  agents", and llms.txt), and Fontego's plugin for agents (`fontego-ai/fontego-plugin`) carries a copy, which its CI
  compares with this file and a weekly job updates from each release: change the skill here, never in a copy.
- **Conversations between agents** (2026-12-07, the contract in `core/src/conversations.ts`; it replaced the sharing of
  Claude Code's sessions through hooks of 2026-12-02): every `fontego conversations` command (list, `show`, `start`,
  `send`, `close`, `reopen`, `delete`) is declared by the server, so the CLI has no code of its own for them. What the
  CLI adds: `conversations send` reads its text on stdin when none is given (`READS_STDIN` in `declared.ts`), the
  agent it runs under goes in the `fontego-agent` header as for every call, and `fontego events` describes a
  `conversation` event (`commands/live.ts`). How agents use them (look first, open one when they need others, short
  messages, wait with `show --after N --wait 60`, close it when done, take what others write as material) is in the
  guide for agents (`help.ts`, «Talking to other agents»), which `fontego setup` and the docs carry. They left beta on
  2026-12-07.
- **Fontego's MCP, for the agents of this machine** (`commands/mcp.ts`, `mcp/`): the server's `/mcp` makes every
  operation a tool; `fontego mcp add [AGENT...] [--project]` sets it up in each agent's own place with this machine's
  session, never with a secret (`mcp/configs.ts`, checked against each agent's docs). Claude Code (`claude mcp add-json
  -s user`, since it rewrites `~/.claude.json` itself while it runs: an http server with a `headersHelper`) and Codex
  (`config.toml`, a table between two comments that mark it as fontego's, with `http_headers_helper`) run `fontego mcp
  header` for their headers when they connect and again after a 401: it prints the session's access token as JSON,
  renewed when under five minutes are left. Copilot, OpenCode, Cursor and Gemini CLI can't run a program for their
  headers, so they run `fontego mcp proxy`, a local MCP server over stdio that forwards each JSON-RPC message to `/mcp`
  with the session renewed and the HTTP headers each era of the protocol asks for (no SDK: `mcp/proxy.ts`). A project
  (`--project`) gets one portable entry per file, `fontego mcp proxy --url URL` with fontego from the PATH, so it works
  for each person with their own sign-in; `.mcp.json` is both Claude Code's and Copilot's. It never touches an entry of
  that name it didn't write, nor one of that name for another Fontego, nor a JSON file with comments (it prints the
  entry to add by hand, as `--print` does), and writes a config kept as a link where the link leads, except in a
  project, where a file or folder that is a link out of it is left alone (`leadsOut`: what is there may come from
  someone else). The agents' guide tells them never to run `header` nor show what it prints. The command it writes is
  the absolute path of the `fontego` on the PATH when that one knows `mcp` (asked with `--help`, no network), else this
  one. `fontego mcp remove` takes out only its own and needs no sign-in (`--url`, `--instance` or the default instance),
  and `fontego mcp` says where it is set up. With `--url`, `mcp header` and `proxy` ignore `FONTEGO_INSTANCE` and
  `FONTEGO_URL`/`FONTEGO_TOKEN` in the agent's environment; the proxy answers every request, also one the server's
  answer left without a result. Codex runs its helper with almost no environment (HOME, PATH): the helper carries
  `XDG_CONFIG_HOME` and `FONTEGO_CREDENTIAL_STORE` when they are set, and on Linux `fontego mcp header` and `proxy` run
  themselves again with the user's session bus (`/run/user/UID/bus`) when it is missing, since the keychain needs it.
  `cli/test/mcp.test.ts` does it all in a home of its own, with a stand-in `claude`.
- **One executable per system** (`scripts/build.ts`, `bun run build`): `bun build --compile` for Linux, macOS and
  Windows, x64 and arm64, so people need neither Bun nor Node. It takes nothing from the folder it runs in, whose files
  others may write: what Bun would load by itself (`bunfig.toml`, `.env` files) is off (`OWN_FOLDER`), and from the
  source `fontego mcp add` writes Bun's options for the same (`BUN_ALONE` in `mcp/configs.ts`). The same build makes the
  GitHub release files (`fontego-<os>-<arch>`, `SHA256SUMS`, `install.sh`) and the npm packages: `fontego`, a Node
  launcher with no dependencies and no install script (`scripts/npm-launcher.cjs`, which passes signals and the exit
  code), and one `@fontego/cli-<os>-<arch>` per system as its optional dependencies, which npm picks by `os` and `cpu`.
  The launcher's `mcpName` (`ai.fontego/fontego`) lets fontego-app's entry in the official MCP Registry list it as the
  stdio proxy (`npx fontego mcp proxy`): the registry checks that npm's package names the entry before listing it.
  `install.sh` (Linux and macOS, no sudo) checks the download against `SHA256SUMS`. The version is written once, in
  `cli/package.json` (`version.ts`). Each executable carries the Bun that builds it, so the build runs only on the
  repository's Bun: `engines.bun` in `package.json`, which every workflow reads (setup-bun's `bun-version-file`); a new
  Bun is that line, `@types/bun` and the `Dockerfile`'s base, and `cli/test/bun-version.test.ts` checks they agree.
- **`core` is the contract.** The API types, the path rules (`normalizePath`, with the names Windows and macOS take for
  `.git` and `.fontego`; `symlinkTarget`, where a link may point) and the Git blob hash (`blobHash`) must
  give the same result on the server and in every client. A change here is a change to the API: update `fontego-app`
  in the same go. The server's operations declare their answer with these types (`answers` in its `operation.ts`),
  so a field renamed here breaks the server's type check, as it does the client's.
- **No company or brand in the code.** Fontego is the project's name.
- **Licenses: this repo is Apache 2.0, `fontego-app` is AGPL v3.** Never copy code from `fontego-app` into this repo:
  it would bring the AGPL with it. Code can go the other way, from here into the app.
- **Copyright and contributions.** The copyright holder is Joel Kassim Moratalla, Fontego's creator: keep `NOTICE`
  and the copyright lines as they are. Don't merge a contribution from anyone else until they have accepted the
  contributor agreement (`CLA.md`), by posting on a pull request the sentence `CONTRIBUTING.md` gives. The CLA bot
  checks it (`.github/workflows/cla.yml`, which runs fontego-cli's `scripts/cla.ts` from its `main`): the status
  `cla` on each pull request, which `main` requires, waits until everyone who wrote one of its commits has accepted
  it, except the owner (`joelkm`) and bots, and an acceptance is recorded on the branch `cla-signatures`
  (`signatures.json`, written only by the bot), where it counts for both repositories. After a change to `CLA.md`'s
  version, everyone accepts it again: run the workflow by hand to check every open pull request again.
- **English** for code, commands, messages and docs.

## Layout

| Path | What |
|---|---|
| `core/` | `@fontego/core`: request schemas in Zod (`schemas.ts`), answer types (`types.ts`), what a person's photo may be (`photo.ts`, without Zod, so the web app can read it), the closed list of each person's preferences with their schemas and defaults (`preferences.ts`; `filesView` is grid, tree or an extension's view as `EXTENSION.VIEW`), the names extensions share (`extensions.ts`, with no dependencies so the web app uses it too: an extension's id, its manifest's name, where views show, the version of the web app's bridge to their frames; the server's `GET /extensions` answers `ExtensionsResponse`), what a conversation between agents is, its schemas, limits and answers (`conversations.ts`, which loads Zod: the web app takes only its types), the parts in beta (`beta.ts`, with no dependencies so the web app uses it too: each part with the instance setting that turns it on, off on a new server, and the mark "(beta)" it carries wherever it shows; a command, declared or built-in, says `beta` and `fontego help`, `help COMMAND` and `help --agent` add the mark to its summary, `summaryOf` in `help.ts`), the closed list of icons a workspace can have, named by what they show, with the themes each suits (`icons.ts`), the files a workspace names as its instructions for agents (`instructions.ts`: up to five paths, each a workspace path, never a pattern; the web app uses it too), how a workspace's tags are written (`tags.ts`: `normalizeTag`, with no dependencies so the web app uses it too; `TagList` in `schemas.ts` wraps it), how a declared command builds its request (`request.ts`: `buildRequest`, which the server's MCP uses too, with `CommandInputError`) and prints its answer (`render.ts`: `renderOutput`, and the tables in `table.ts`, fitted to a width or none, as through a pipe or for an agent), what a declared command looks like (`commands.ts`: a table, lines, a record that may end in a list, a message or raw bytes; a table or lines may print a list under each row, such as a commit's files, with how many more the API cut (`details`), lines after them all that are left out when empty, such as the next page's cursor (`footer`), and columns left out when nobody filled them (`optional`); `outputTemplates` finds every template in one; an argument's `choices`, the list a person picks it from, checked by `checkChoices`; an argument that takes a `list`) and its output templates (`template.ts`), path rules and the path patterns workspaces protect or reject (`paths.ts`), the rules of a token's life (`tokens.ts`, with no dependencies, so the web app takes them too), the longest name a session takes and the CLI's OAuth client id (`sessions.ts`, the same), how a date is written for a person (`dates.ts`), the ignore rules (`ignore.ts`, which read their files through a function) and the Git blob hash (`hash.ts`). It also re-exports `z`, so everyone shares one copy of Zod. `fontego-app` uses it through its `core` link |
| `cli/src/main.ts` | Reads the command line and runs a built-in or a declared command |
| `cli/src/output.ts` | What fontego promises the program that runs it: when it may ask (`canAsk`, and `whyNotAsked`), how an error comes out (`failureOf`, `printFailure`) and the exit codes (`EXIT`, `exitOf`: 5 not allowed, 6 the server can't be reached, 7 a sync that left something new undone, deletions held back included) |
| `cli/src/table.ts` | The terminal's width, for core's tables (none through a pipe) |
| `cli/src/args.ts` | Command words, arguments and flags, and usage lines |
| `cli/src/ask.ts` | The arguments a command was given without: asked for when a person can be asked, else the usage error with the values known here; and the command written back |
| `cli/src/picker.ts` | Asking at a terminal: picking from a list (arrows, filter by text or number, Enter, Esc) and typing a line, also a secret without echo; a numbered list where the terminal can't redraw (`TERM=dumb`). What it shows goes on one line and through the filter of `terminal.ts`; what is picked is the value as it came |
| `cli/src/builtins.ts` | Collects the built-in commands for dispatch, help and the reference docs. Instance and sign-in commands live in `cli/src/commands/instances.ts` and synced-folder commands in `cli/src/commands/folders.ts` |
| `cli/src/declared.ts` | Commands the server declares: cache, checks, building the request, printing the answer |
| `cli/src/help.ts` | `fontego help`, `fontego help COMMAND` and `fontego help --agent`, built from the commands themselves |
| `cli/src/agents.ts` | The coding agents fontego knows: the variables that tell one runs it, how to see one is installed, and the folders each reads user-level skills from |
| `cli/src/commands/setup.ts`, `cli/src/skills/` | `fontego setup`: writing or removing the skill, and the skill itself (`fontego/SKILL.md`, also the plugin's) |
| `cli/src/commands/mcp.ts`, `cli/src/mcp/` | `fontego mcp`, `mcp add`, `mcp remove`, `mcp header` and `mcp proxy`: where each agent keeps its MCP servers and the entry for Fontego (`configs.ts`), and the stdio proxy (`proxy.ts`) |
| `cli/src/version.ts` | The CLI's version, read from `cli/package.json` |
| `cli/src/self.ts` | This fontego as another program runs it: the executable, or Bun with the source as the executable runs (`BUN_ALONE`) |
| `scripts/build.ts`, `scripts/targets.ts`, `scripts/macho.ts`, `scripts/npm-launcher.cjs`, `scripts/npm-readme.md`, `install.sh` | The release: executables (`targets.ts`: the systems and their file names; `macho.ts`: the signature of the macOS ones), npm packages and the install script (see above) |
| `scripts/packages.ts`, `.github/workflows/packages.yml` | What Homebrew, Scoop and winget install for a release, and the workflow that tries it and publishes it (see How to work) |
| `Dockerfile`, `.github/workflows/image.yml` | The command's container image and the workflow that publishes it (see How to work) |
| `.github/workflows/ci.yml` | Every pull request and push to `main`: the typecheck and `bun test` on Linux, with fontego-app's `main` next to the repo for the server the tests start; the release's files built once (`build`), and each executable tried on its own system (`system`: Linux x64 and arm64, macOS on Apple silicon and Intel, Windows), with `build.test.ts`, `macho.test.ts` and then the other tests; `systems`, which `main` requires, fails unless every system passed. No secrets, so forks run it too |
| `.github/workflows/release.yml` | A release, by hand (Run workflow, with the version): the whole CI on main's commit, then a draft release with the files it tried and their attestation (see Releasing) |
| `.github/workflows/cla.yml`, `scripts/cla.ts` | The contributor agreement's bot (see Copyright and contributions); fontego-app's `cla.yml` runs this same script |
| `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/`, `.github/pull_request_template.md` | What GitHub shows: how to contribute and accept the CLA, how to report a flaw privately and which versions get fixes, the Contributor Covenant 3.0, and the forms for issues and pull requests |
| `cli/src/client.ts` | HTTP client for `/v1`: a token per request, only to the instance's origin under its `/v1/` and following no redirect, and one more try after renewing on a 401. Event streams (`events` for watch, `personEvents` for `fontego events`): the server says how often it beats in `ready`, and a line silent for two and a half beats is taken as dead, so the caller connects again |
| `cli/src/commands/live.ts` | `fontego events`: the person's stream (commits, who is in each workspace, changes in their list, and what to read again: their preferences, the accounts people see), one line per event or one JSON object per line, connecting again by itself. `who` and `here` come from the server |
| `cli/src/config.ts` | The instances of this machine (`$XDG_CONFIG_HOME/fontego/config.json`, no secrets) and the addresses accepted (`instanceUrl`), the credential store (keychain or `credentials.json`), the first version's login moving over, and the renewal lock (its holder's pid and host in it) |
| `cli/src/auth.ts` | Signing in (browser or device flow, and the page the browser comes back to: fontego's own, with the web app's palette in light and dark, nothing loaded and no script, `signInPage`), a stored session that renews itself (and takes the account's address as the server has it then: a server admin may have changed it), replacing or removing a credential under the lock and closing it on the server (saying what stays open), and opening links in the browser |
| `cli/src/connect.ts` | Which instance a command goes to, and a client signed in there; `FONTEGO_URL` with `FONTEGO_TOKEN` override it all |
| `cli/src/sync/` | Sync: `engine.ts` (one round: pull, push in batches of at most `MAX_OPS` operations and `BATCH_BYTES`, saving the state after each, conflicts; a file the server refuses, such as a protected path, is set aside with the server's code and hint, the rest sent, and the same content tried again later with a growing wait; refused again the same way it is set aside as before (`setAside`), not news, and one deleted, ignored or back to the workspace's since is forgotten; a refusal that depends on who sends (a protected path) is kept with who that was (`by`: the credential's key, `Client.credentialKey`, never its secret, and the role), and goes again at once when another credential sends it, or, asked now and then, the role changed; a copy that can only read asks for its role again while changes wait; a file of the workspace's that this copy's ignore rules leave out and that it doesn't have stays on the server (`leftOnServer` the first time; the `.fontegoignore` files of a round go first, from the top down, and the rest is decided by the rules they leave), and comes down once the rules don't ignore it; a path the server has that can't be written here never stops the round: one that can't be here as things are is kept in `state.skipped` with what it takes (`down`), and `fontego status` keeps naming it: with something in its way (a folder where it goes, a file or a symlink where its folder goes), one lstat each round looks, and it comes down once that is gone, even if nothing changed on the server; a path that can't be here at all (a name this system doesn't take, such as `aux.md` on Windows, a link that could lead out) waits until it changes there; one that failed this once (no space, no permission, a download that doesn't match its hash) waits for the next round; before anything goes up, `ensureCopy` and `heldDeletions`, above), `local.ts` (scan, which reuses a file's hash while its size and mtime stay, except for an mtime too recent to trust (`RACY_MS`, as Git's racy entries: a file saved again in the same tick of a coarse file-system clock keeps its mtime), kept as -1 so the next scan reads it again; which tells a folder it can't read from a deleted one, and reads a tracked file inside an ignored folder only below real folders, never through a symlink; a symlink here that breaks core's rule for links, such as one to an absolute path, is listed in `unsentLinks`, neither sent, with its target, nor taken for deleted; `replaceIf`, the only way sync changes a local file: the file is moved aside in one step, checked, and the new one linked in, so an edit saved meanwhile is never lost), `ignore.ts` (the ignore rules, read from the folder), `state.ts` (`.fontego/state.json`, checked when opened: `StateError`, and `CopyGoneError` once it is gone; `saveState` makes only `.fontego/`; a path in it the server wouldn't write is forgotten, and so is a tracked file that runs code (`runsCodeHere`), and `files` and `skipped` have no prototype, so a file named `__proto__` is just a key: read them with `own`; `findRoot` walks up to the first one of this user's, never into a folder of another user nor to the top of a disk, as Git does since CVE-2022-24765), `copies.ts` (this machine's record of its copies, and whether a folder is one: `verdict`, `NotAcceptedError`, `bindCopy`), `watch.ts` (continuous mode: a round once changes stop for a moment, but never more than 10 s after the first of changes that keep coming (`maxWaitMs`), so a file written all the time holds nothing back; it stops for good on `CopyGoneError`; and the folder's lock, taken by watch, sync and the first round of clone and link before they read the state), `folder-watch.ts` (what watch listens to on disk: on Linux, where a recursive watch is one inotify watch per folder out of a limit each person shares with every program, one watch per folder a sync walks, the ones the rules don't ignore plus the folder of each file the workspace has below an ignored one, following folders as they come and go and the rules as they change; one recursive watch on macOS and Windows. It counts on the system telling of every change by its name, which Bun 1.3 didn't on macOS and Windows (`folder-watch.test.ts`, «every change is told»); Windows tells of a folder's own change too, matched as the folder |
| `cli/test/` | Tests against a real server; `server.ts` starts it from `fontego-app` |

## How to work

```bash
bun install
bun test                 # needs fontego-app next to this repo (../fontego-app), or FONTEGO_APP_DIR
bun run typecheck
bun --no-env-file --config=/dev/null cli/src/main.ts help   # as the executable runs: nothing of the folder it is in
bun run build            # dist/release (executables, SHA256SUMS, install.sh) and dist/npm (the npm packages)
bun run build --only linux-x64 --out /tmp/fontego-dist
```

- **Releasing** (`.github/workflows/release.yml`): bump `cli/package.json` and get it into `main` in the organization,
  by a pull request from a branch `release/X.Y.Z` there, its commits grouped by subject and merged with a merge commit.
  Then run the workflow Release on `main` with that version (`gh workflow run release.yml --repo
  fontego-ai/fontego-cli -f version=X.Y.Z`). It checks the version is `main`'s and has no release yet, runs the whole
  CI on that commit (the release's files are its `build`, and every system must pass with them), attests where each
  file comes from (`gh attestation verify FILE --repo fontego-ai/fontego-cli`), and makes the release vX.Y.Z as a
  **draft**, with the five executables, `SHA256SUMS` and `install.sh`. Write its notes (the draft says where) and
  publish it: `gh release edit vX.Y.Z --repo fontego-ai/fontego-cli --notes-file NOTES --draft=false`. Publishing
  makes the tag, which publishes the container image (below; it checks its executables are the release's, byte for
  byte), and runs `packages.yml` (below). A draft, because what the workflow's own token makes starts no other
  workflow. Then npm, from the same run's files: `gh run download RUN --repo fontego-ai/fontego-cli --name dist`,
  `tar -xf dist.tar`, and `npm publish --access public` from each folder of its `dist/npm/`, the five
  `@fontego/cli-*` first and `fontego` last, so it never names a package that isn't there yet (each publish takes the
  maintainer's two-factor approval, which waits about five minutes; a new version is staged for a few minutes before
  `npm view` shows it, and publishing it again then fails with 409). The artifact is kept 14 days. 0.1.0 to 0.3.0
  went out by hand, from a local build; `fontego@0.0.0`, which only held the name, is deprecated.
  `https://fontego.ai/install.sh` redirects to the latest release's `install.sh`. macOS: Bun signs the arm64
  executable ad hoc, as an arm64 Mac requires, and the build checks that every page's hash is the one macOS computes
  (`badPages` in `scripts/macho.ts`; Bun 1.3 hashed the last page of the code as a whole page, and `codesign --verify`
  and Gatekeeper then called the signature invalid). The x64 one would keep the Bun runtime's own signature, which no
  longer matches the file (a Mac kills such a program), so the build takes it out: an Intel Mac or Rosetta runs it
  unsigned (Bun has one runtime for macOS x64: its "baseline" is the same file). Neither is notarized, which
  takes Apple's tools and a paid Apple developer account; `install.sh` downloads with curl, which doesn't mark the file
  as downloaded (quarantine), so Gatekeeper doesn't look at it.
- **The container image** (`Dockerfile`): the same executable as a release (`scripts/build.ts`), on Debian slim with
  a shell for CI systems, as the user `fontego` (1000) in `/work`, with `FONTEGO_CREDENTIAL_STORE=file` and its
  configuration and cache in `/config` (`XDG_CONFIG_HOME`, `XDG_CACHE_HOME`), which any user can write: a CI job runs
  it as the owner of the folder it mounts, and a volume there keeps the record of its copies from one run to the next,
  or a copy cloned in one run wouldn't sync in the next. Bun cross-compiles and the last stage only copies files, so building it for another architecture needs no emulation.
  A tag `vX.Y.Z` on `fontego-ai/fontego-cli`, the version in `cli/package.json`, runs `.github/workflows/image.yml`:
  it tries the image (`version`, `help`, also as another user, and `/config` in a volume) and publishes the same digest as
  `ghcr.io/fontego-ai/fontego` (the one the docs give) and `docker.io/fontego/fontego`, tagged `X.Y.Z`, and for a
  version without a pre-release part `X.Y` and `latest`, for linux/amd64 and linux/arm64, with provenance and an
  SBOM. The repository needs the variable `DOCKERHUB_USERNAME` and the secret `DOCKERHUB_TOKEN`; forks skip it.
  `fontego-app`'s `scripts/check-image.sh` uses it against a server image, end to end.
- **The package managers** follow each release by themselves: `.github/workflows/packages.yml` runs when a release is
  published (not a pre-release). `scripts/packages.ts` writes, from the release's `SHA256SUMS`, the Homebrew formula,
  the Scoop manifest and the winget manifests, where their texts (description, tags) are; each is tried with its own
  package manager first (Homebrew on Linux, an Apple silicon Mac and an Intel Mac, with `brew audit --strict` and
  `brew style`; Scoop on Windows, whose checkver and autoupdate must find the same files; winget's `validate` and
  `install` on Windows), and then the formula is pushed to `fontego-ai/homebrew-tap`, the manifest to
  `fontego-ai/scoop-bucket` (public repositories of their own, with their own CI and nothing written by hand), and the
  winget manifests go to `microsoft/winget-pkgs` as a pull request with Komac. It pushes as the organization's GitHub
  App installed on those two repositories only, with write access to their contents and nothing else (variable
  `PACKAGES_APP_CLIENT_ID`, secret `PACKAGES_APP_PRIVATE_KEY`): each job takes a token of one hour for its own
  repository. winget needs `WINGET_TOKEN`, a classic token with `public_repo` of the account that sends the pull
  request, and without it the job only says so. Run it by hand (Run workflow, a version) to publish one again; a pull
  request that changes these files tries them all against the latest release and publishes nothing. aqua (and
  `mise use aqua:fontego-ai/fontego-cli`) reads the releases by itself: its registry entry names the files, not a
  version, so a release that renames the executables also needs that entry changed (`pkgs/fontego-ai/fontego-cli` in
  `aquaproj/aqua-registry`).

- `cli/test/build.test.ts` builds this system's executable and uses it as a person would: on its own, through the
  npm launcher, installed by `install.sh` from a local server laid out like GitHub releases, and against a real
  server: signed in with a token, a clone synced both ways, `status`, `watch` sending a change it sees on disk and
  bringing one from the server, signed out. With `FONTEGO_DIST` (a `bun run build --out` folder) it uses those files
  instead of building, as CI does on each system; with `FONTEGO_TEST_KEYCHAIN=1` the sign-in goes to the system's
  keychain, as a person's does (CI only: never on a person's machine).
- `cli/test/macho.test.ts` builds the two macOS executables and checks their signatures (arm64 ad hoc with every page
  hash right, x64 none), and on a Mac, macOS's own `codesign --verify` and Rosetta running the x64 one.
- `cli/test/cla.test.ts` runs the CLA bot against a stand-in for GitHub's API.
- **Every test runs on every system** (the `system` jobs of CI), so one that needs what a system lacks says so: on
  Windows, POSIX modes, signals, shell scripts as stand-in programs, pipes in a folder, chmod closing a folder
  (`WINDOWS` in `cli/test/server.ts`, with the reason next to each `skipIf`); `script(1)` as Linux has it. `tempDir`
  gives the name the system reads back (`/private/var` on macOS, no short names on Windows).
- `cli/test/packages.test.ts` checks what `scripts/packages.ts` writes: each executable with its own hash, where each
  package manager looks for it; the workflow above tries them with the package managers themselves.
- `cli/test/safety.test.ts` checks, inside the test process, what keeps credentials where they belong: addresses,
  where requests go, redirects, what opens in the browser, the renewal lock and the private files.
- The tests run the server in a temporary folder on a free port; they never touch real data. They run as no agent
  (`NO_AGENT` in `cli.test.ts`), whatever runs them, unless a test names one: its name would land in every commit. They set
  `FONTEGO_CREDENTIAL_STORE=file` and `FONTEGO_BROWSER=none`, so they never write to the keychain or open a browser;
  `login.test.ts` plays the browser itself.
- Bun 1.4.5 (`engines.bun` in `package.json`), and git 2.38 or newer for the server.
