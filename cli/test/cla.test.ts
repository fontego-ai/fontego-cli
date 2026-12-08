// The contributor agreement's bot (scripts/cla.ts), against a stand-in for GitHub's API that keeps what it is told in
// memory: pull requests, their commits and comments, files on branches, statuses.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { accepts, agreementVersion, checkPullRequest, type Commit, type Config, FILE, GitHub, MARK, SENTENCE, type Signature } from "../../scripts/cla.ts";

interface Pull {
  state: string;
  head: string;
  commits: Commit[];
  comments: { id: number; html_url: string; body: string; user: { id: number; login: string; type: string }; created_at: string }[];
}
interface Repo {
  agreement: string;
  pulls: Map<number, Pull>;
  /** branch → path → content */
  branches: Map<string, Map<string, string>>;
  /** branch → its commits, newest first: [message, parents] */
  history: Map<string, { message: string; parents: string[] }[]>;
  statuses: { sha: string; state: string; context: string; description: string; target_url: string }[];
}

const ANA = { id: 11, login: "ana", type: "User" };
const BEA = { id: 12, login: "bea", type: "User" };
const CARL = { id: 13, login: "carl", type: "User" };
const OWNER = { id: 1, login: "joelkm", type: "User" };
const DEPENDABOT = { id: 49699333, login: "dependabot[bot]", type: "Bot" };
const BOT = { id: 41898282, login: "github-actions[bot]", type: "Bot" };
const CLA = "# Fontego Individual Contributor License Agreement\n\nVersion 1.0, adapted from the Apache Software Foundation's.\n";

const commit = (sha: string, author: typeof ANA | null, name = author?.login ?? "Someone"): Commit => ({
  sha,
  author,
  commit: { author: { name, email: `${name}@example.org` } },
});
const sha1 = (text: string) => new Bun.CryptoHasher("sha1").update(text).digest("hex");

let api: ReturnType<typeof Bun.serve>;
const repos = new Map<string, Repo>();
let nextId = 1000;
/** Runs once before the next write of signatures.json answers, as if another run wrote it first */
let meanwhile: (() => void) | null = null;
/** Comments come this many to a page, whatever per_page asks */
const PAGE = 2;

function repo(name: string): Repo {
  if (!repos.has(name)) repos.set(name, { agreement: CLA, pulls: new Map(), branches: new Map(), history: new Map(), statuses: [] });
  return repos.get(name)!;
}
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(data, { status, headers });
const notFound = () => json({ message: "Not Found" }, 404);
const fileAnswer = (path: string, content: string) => json({ path, sha: sha1(content), content: Buffer.from(content).toString("base64"), encoding: "base64" });

const objects = new Map<string, any>();
function store(o: unknown): string {
  const sha = sha1(JSON.stringify(o) + nextId++);
  objects.set(sha, o);
  return sha;
}

beforeAll(() => {
  api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== "Bearer the-token") return json({ message: "Bad credentials" }, 401);
      const m = /^\/repos\/([^/]+\/[^/]+)\/(.+)$/.exec(url.pathname);
      if (!m) return notFound();
      const r = repo(m[1]!);
      const rest = m[2]!;
      const body: any = req.method === "GET" ? null : await req.json();
      let p: RegExpExecArray | null;
      if ((p = /^pulls\/(\d+)$/.exec(rest))) {
        const pull = r.pulls.get(+p[1]!);
        return pull ? json({ number: +p[1]!, state: pull.state, head: { sha: pull.head } }) : notFound();
      }
      if (rest === "pulls") return json([...r.pulls].filter(([, x]) => x.state === "open").map(([number]) => ({ number })));
      if ((p = /^pulls\/(\d+)\/commits$/.exec(rest))) return json(r.pulls.get(+p[1]!)!.commits);
      if ((p = /^issues\/(\d+)\/comments$/.exec(rest))) {
        const pull = r.pulls.get(+p[1]!)!;
        if (req.method === "POST") {
          const id = nextId++;
          const c = { id, html_url: `https://github.com/${m[1]}/pull/${p[1]}#issuecomment-${id}`, body: body.body, user: BOT, created_at: new Date().toISOString() };
          pull.comments.push(c);
          return json(c, 201);
        }
        const page = +(url.searchParams.get("page") ?? 1);
        const items = pull.comments.slice((page - 1) * PAGE, page * PAGE);
        const more = page * PAGE < pull.comments.length;
        return json(items, 200, more ? { link: `<${url.origin}${url.pathname}?per_page=100&page=${page + 1}>; rel="next"` } : {});
      }
      if ((p = /^issues\/comments\/(\d+)$/.exec(rest)) && req.method === "PATCH") {
        const c = [...r.pulls.values()].flatMap((x) => x.comments).find((c) => c.id === +p![1]!);
        if (!c) return notFound();
        if (c.user.id !== BOT.id) return json({ message: "Forbidden" }, 403);
        c.body = body.body;
        return json(c);
      }
      if ((p = /^statuses\/(\w+)$/.exec(rest))) {
        r.statuses.push({ sha: p[1]!, ...body });
        return json(body, 201);
      }
      if (rest === "contents/CLA.md") return fileAnswer("CLA.md", r.agreement);
      if (rest === `contents/${FILE}`) {
        if (req.method === "GET") {
          const content = r.branches.get(url.searchParams.get("ref")!)?.get(FILE);
          return content === undefined ? notFound() : fileAnswer(FILE, content);
        }
        meanwhile?.();
        meanwhile = null;
        const files = r.branches.get(body.branch);
        if (!files) return json({ message: `Branch ${body.branch} not found` }, 404);
        const now = files.get(FILE);
        if (now !== undefined && body.sha !== sha1(now)) return json({ message: `${FILE} does not match ${body.sha}` }, 409);
        if (now === undefined && body.sha) return json({ message: "sha wasn't supplied" }, 422);
        files.set(FILE, Buffer.from(body.content, "base64").toString("utf8"));
        r.history.get(body.branch)!.unshift({ message: body.message, parents: ["previous"] });
        return json({ content: { sha: sha1(files.get(FILE)!) } }, now === undefined ? 201 : 200);
      }
      if ((p = /^git\/ref\/heads\/(.+)$/.exec(rest))) return r.branches.has(decodeURIComponent(p[1]!)) ? json({ ref: `refs/heads/${p[1]}` }) : notFound();
      if (rest === "git/blobs") return json({ sha: store({ blob: body.content }) }, 201);
      if (rest === "git/trees") return json({ sha: store({ tree: body.tree }) }, 201);
      if (rest === "git/commits") return json({ sha: store({ commit: body }) }, 201);
      if (rest === "git/refs") {
        const branch = body.ref.replace("refs/heads/", "");
        if (r.branches.has(branch)) return json({ message: "Reference already exists" }, 422);
        const c = objects.get(body.sha).commit;
        const files = new Map<string, string>();
        for (const e of objects.get(c.tree).tree) files.set(e.path, objects.get(e.sha).blob);
        r.branches.set(branch, files);
        r.history.set(branch, [{ message: c.message, parents: c.parents }]);
        return json({ ref: body.ref }, 201);
      }
      return notFound();
    },
  });
});
afterAll(() => api.stop(true));

const CLI = "fontego-ai/fontego-cli";
const APP = "fontego-ai/fontego-app";
const config = (repository: string): Config => ({ repository, repos: [CLI, APP], allowlist: ["joelkm"], branch: "cla-signatures", server: "https://github.com" });
const gh = () => new GitHub("the-token", `http://127.0.0.1:${api.port}`);
const check = (repository: string, n: number) => checkPullRequest(gh(), config(repository), n);
const pull = (repository: string, n: number, commits: Commit[]) => {
  const p: Pull = { state: "open", head: sha1(`head of ${repository}#${n}`), commits, comments: [] };
  repo(repository).pulls.set(n, p);
  return p;
};
const say = (p: Pull, who: typeof ANA, body: string) =>
  p.comments.push({ id: nextId++, html_url: `https://github.com/x/pull/1#issuecomment-${nextId}`, body, user: who, created_at: "2026-12-08T10:00:00Z" });
const lastStatus = (repository: string, p: Pull) => repo(repository).statuses.filter((s) => s.sha === p.head).at(-1);
const signatures = (repository: string): Signature[] => JSON.parse(repo(repository).branches.get("cla-signatures")?.get(FILE) ?? '{"signatures":[]}').signatures;

describe("what accepts it", () => {
  test("the sentence alone, as written or quoted, in any capitals, the full stop optional", () => {
    expect(accepts(SENTENCE)).toBe(true);
    expect(accepts(`> ${SENTENCE}\n`)).toBe(true);
    expect(accepts(`  ${SENTENCE.toLowerCase().replace(/\.$/, "")}  `)).toBe(true);
    expect(accepts("I have read the Fontego Contributor License Agreement (CLA.md)\nand I accept it.")).toBe(true);
    expect(accepts(`${SENTENCE} But not section 3.`)).toBe(false);
    expect(accepts("I accept it.")).toBe(false);
    expect(accepts(null)).toBe(false);
  });

  test("the agreement's version comes from CLA.md", () => {
    expect(agreementVersion(CLA)).toBe("1.0");
    expect(() => agreementVersion("# An agreement\n")).toThrow("doesn't say its version");
  });
});

describe("the bot, on pull requests", () => {
  test("the project's owner and bots don't need to accept it: the check passes, and nothing is said", async () => {
    const p = pull(CLI, 1, [commit("a1", OWNER), commit("a2", DEPENDABOT)]);
    expect(await check(CLI, 1)).toMatchObject({ state: "success", description: "Nobody here needs to accept the CLA" });
    expect(lastStatus(CLI, p)).toMatchObject({ state: "success", context: "cla", target_url: `https://github.com/${CLI}/blob/HEAD/CLA.md` });
    expect(p.comments).toEqual([]);
    expect(repo(CLI).branches.size).toBe(0);
  });

  test("anyone else who wrote a commit is asked, in one comment of the bot's, and the check waits", async () => {
    const p = pull(CLI, 2, [commit("b1", ANA), commit("b2", OWNER), commit("b3", ANA)]);
    expect(await check(CLI, 2)).toMatchObject({ state: "pending", description: "Waiting for @ana to accept the CLA" });
    expect(p.comments).toHaveLength(1);
    const ask = p.comments[0]!;
    expect(ask.body.startsWith(MARK)).toBe(true);
    expect(ask.body).toContain(`> ${SENTENCE}`);
    expect(ask.body).toContain("Still to accept it: @ana");
    expect(lastStatus(CLI, p)).toMatchObject({ state: "pending", target_url: ask.html_url });
    // Again: the same comment, not another one
    await check(CLI, 2);
    expect(p.comments).toHaveLength(1);
  });

  test("the sentence from someone who wrote none of the commits doesn't count for those who did", async () => {
    const p = repo(CLI).pulls.get(2)!;
    say(p, BEA, SENTENCE);
    expect(await check(CLI, 2)).toMatchObject({ state: "pending", recorded: [] });
    expect(repo(CLI).branches.size).toBe(0);
  });

  test("her acceptance is recorded, with who, when and where, on a branch of its own that it makes, and the check passes", async () => {
    const p = repo(CLI).pulls.get(2)!;
    say(p, ANA, `> ${SENTENCE.toLowerCase()}`);
    const said = p.comments.at(-1)!;
    expect(await check(CLI, 2)).toMatchObject({ state: "success", description: "Everyone who wrote these commits has accepted the CLA", recorded: ["ana"] });
    expect(signatures(CLI)).toEqual([{ id: ANA.id, login: "ana", version: "1.0", date: said.created_at, repository: CLI, pullRequest: 2, comment: said.html_url }]);
    expect([...repo(CLI).branches.get("cla-signatures")!.keys()]).toEqual([FILE]);
    expect(repo(CLI).history.get("cla-signatures")).toEqual([{ message: `ana accepts the CLA 1.0 (${CLI}#2)`, parents: [] }]);
    // The bot's comment now only thanks
    expect(p.comments.filter((c) => c.user.id === BOT.id).map((c) => c.body)).toEqual([expect.stringContaining("Thank you!")]);
    expect(p.comments[0]!.body).not.toContain(SENTENCE);
    // Nothing more to record the next time
    expect(await check(CLI, 2)).toMatchObject({ state: "success", recorded: [] });
    expect(signatures(CLI)).toHaveLength(1);
  });

  test("once accepted, it counts in every Fontego repository", async () => {
    const p = pull(APP, 7, [commit("c1", ANA)]);
    expect(await check(APP, 7)).toMatchObject({ state: "success", recorded: [] });
    expect(p.comments).toEqual([]);
    expect(repo(APP).branches.size).toBe(0);
  });

  test("an acceptance of another version of the agreement doesn't count", async () => {
    repo(APP).agreement = CLA.replace("Version 1.0", "Version 2.0");
    try {
      const p = pull(APP, 8, [commit("d1", ANA)]);
      expect(await check(APP, 8)).toMatchObject({ state: "pending", description: "Waiting for @ana to accept the CLA" });
      say(p, ANA, SENTENCE);
      expect(await check(APP, 8)).toMatchObject({ state: "success", recorded: ["ana"] });
      expect(signatures(APP).map((s) => [s.login, s.version])).toEqual([["ana", "2.0"]]);
    } finally {
      repo(APP).agreement = CLA;
    }
  });

  test("a commit whose author's email is no GitHub account's: nobody can accept it for that commit", async () => {
    const p = pull(CLI, 3, [commit("e1e1e1e1e1", null, "Dana Doe")]);
    const r = await check(CLI, 3);
    expect(r.state).toBe("pending");
    expect(r.description).toContain("has no GitHub account");
    expect(p.comments[0]!.body).toContain("e1e1e1e (Dana Doe)");
    expect(p.comments[0]!.body).toContain("Add the commits' email to your GitHub account");
    expect(p.comments[0]!.body).not.toContain("post this comment");
  });

  test("an acceptance far down the comments is found, page after page", async () => {
    const p = pull(CLI, 4, [commit("f1", CARL)]);
    for (let i = 0; i < 5; i++) say(p, CARL, `A thought, number ${i}.`);
    say(p, CARL, SENTENCE);
    expect(await check(CLI, 4)).toMatchObject({ state: "success", recorded: ["carl"] });
  });

  test("two runs that record at once each keep the other's acceptance", async () => {
    const p = pull(CLI, 5, [commit("g1", BEA)]);
    say(p, BEA, SENTENCE);
    meanwhile = () => {
      const files = repo(CLI).branches.get("cla-signatures")!;
      const file = JSON.parse(files.get(FILE)!);
      file.signatures.push({ id: 99, login: "eve", version: "1.0", date: "2026-12-08T10:00:00Z", repository: APP, pullRequest: 9, comment: "https://github.com/x" });
      files.set(FILE, JSON.stringify(file, null, 2) + "\n");
    };
    expect(await check(CLI, 5)).toMatchObject({ state: "success", recorded: ["bea"] });
    expect(signatures(CLI).map((s) => s.login)).toEqual(["ana", "carl", "eve", "bea"]);
  });

  test("a pull request that isn't open is left as it is", async () => {
    const p = pull(CLI, 6, [commit("h1", BEA)]);
    p.state = "closed";
    expect(await check(CLI, 6)).toMatchObject({ state: "closed" });
    expect(lastStatus(CLI, p)).toBeUndefined();
  });
});
