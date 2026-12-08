#!/usr/bin/env bun
// The contributor agreement's bot (CLA.md), which .github/workflows/cla.yml runs in fontego-cli and in fontego-app:
// on each pull request, on each comment that may accept the agreement, and by hand for every open pull request.
//
//   bun scripts/cla.ts --pr N     one pull request
//   bun scripts/cla.ts --open     every open pull request
//
// Everyone who wrote one of a pull request's commits accepts the agreement once, for every Fontego repository, by
// posting SENTENCE on a pull request. The project's owner (CLA_ALLOWLIST) and bots don't need to. An acceptance found
// in a pull request's comments is recorded, with who, when and where, in signatures.json on this repository's branch
// CLA_BRANCH, which holds nothing else and which only this bot writes (an orphan branch, made by its first
// acceptance): main stays protected, and the bot never needs to get past that. The signatures of every repository in
// CLA_REPOS count. The pull request's head commit gets the status `cla`, which main requires: success, or pending
// while someone still has to accept it; and one comment of the bot's, kept up to date, says who and how.
//
// It reads and writes only through GitHub's API, and never runs anything from the pull request.
//
// GITHUB_TOKEN        contents, pull requests and statuses: write
// GITHUB_REPOSITORY   owner/repo, the one checked
// CLA_REPOS           owner/repo,... whose signatures count (this one, where acceptances are recorded, is added)
// CLA_ALLOWLIST       logins that don't need to accept it
// CLA_BRANCH          where the signatures are (cla-signatures)
// GITHUB_API_URL, GITHUB_SERVER_URL   set by GitHub Actions; the tests point them at a stand-in

import { parseArgs } from "node:util";

/** What a contributor posts on a pull request to accept CLA.md (CONTRIBUTING.md gives the same) */
export const SENTENCE = "I have read the Fontego Contributor License Agreement (CLA.md) and I accept it.";
/** The status of a pull request's head commit, which main requires */
export const CONTEXT = "cla";
/** Starts the bot's own comment, so it is kept up to date instead of written again */
export const MARK = "<!-- fontego-cla -->";
export const FILE = "signatures.json";

const plain = (text: string) =>
  text
    .split("\n")
    .map((l) => l.replace(/^\s*>\s?/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.$/, "")
    .toLowerCase();

/** A comment that accepts it: the sentence and nothing else, as written or quoted, in any capitals, the full stop optional */
export const accepts = (body: string | undefined | null) => !!body && plain(body) === plain(SENTENCE);

/** The agreement's version, from CLA.md's line "Version 1.0, ..." */
export function agreementVersion(text: string): string {
  const m = /^Version (\d+(?:\.\d+)*)\b/m.exec(text);
  if (!m) throw new Error('CLA.md doesn\'t say its version: a line that starts "Version X.Y"');
  return m[1]!;
}

export interface Account {
  id: number;
  login: string;
  type?: string;
}
/** A pull request's commit, as GitHub lists it: `author` is the GitHub account of its author's email, if any */
export interface Commit {
  sha: string;
  author: Account | null;
  commit: { author: { name: string; email: string } | null };
}
export interface Comment {
  id: number;
  html_url: string;
  body?: string | null;
  user: Account | null;
  created_at: string;
}
export interface Signature {
  id: number;
  login: string;
  /** The agreement's version accepted */
  version: string;
  /** When the comment that accepts it was posted */
  date: string;
  repository: string;
  pullRequest: number;
  comment: string;
}
export interface SignaturesFile {
  agreement: string;
  signatures: Signature[];
}

/** Who doesn't need to accept it: the logins of the allowlist and bots (GitHub Apps, Dependabot) */
export const exempt = (a: Account, allowlist: string[]) =>
  a.type === "Bot" || a.login.endsWith("[bot]") || allowlist.some((l) => l.toLowerCase() === a.login.toLowerCase());

export interface Verdict {
  /** Who wrote commits here and still has to accept it */
  pending: Account[];
  /** Commits whose author's email belongs to no GitHub account: nobody can accept it for them */
  unlinked: { sha: string; name: string }[];
  /** Acceptances in this pull request's comments not recorded yet */
  found: Signature[];
  /** Whether anyone here had to accept it */
  anyone: boolean;
}

export function judge(o: {
  commits: Commit[];
  comments: Comment[];
  signatures: Signature[];
  version: string;
  allowlist: string[];
  repository: string;
  number: number;
}): Verdict {
  const accounts = new Map<number, Account>();
  const unlinked: Verdict["unlinked"] = [];
  for (const c of o.commits) {
    if (c.author) {
      if (!exempt(c.author, o.allowlist)) accounts.set(c.author.id, c.author);
    } else unlinked.push({ sha: c.sha, name: c.commit.author?.name || "unknown" });
  }
  const signed = new Set(o.signatures.filter((s) => s.version === o.version).map((s) => s.id));
  const pending: Account[] = [];
  const found: Signature[] = [];
  for (const a of accounts.values()) {
    if (signed.has(a.id)) continue;
    const c = o.comments.find((c) => c.user?.id === a.id && accepts(c.body));
    if (c) found.push({ id: a.id, login: a.login, version: o.version, date: c.created_at, repository: o.repository, pullRequest: o.number, comment: c.html_url });
    else pending.push(a);
  }
  return { pending, unlinked, found, anyone: accounts.size > 0 || unlinked.length > 0 };
}

/** The status of the pull request's head (a description has at most 140 characters) */
export function status(v: Verdict): { state: "success" | "pending"; description: string } {
  if (v.pending.length) {
    const who = v.pending.map((a) => `@${a.login}`).join(", ");
    const line = `Waiting for ${who} to accept the CLA`;
    return { state: "pending", description: line.length <= 140 ? line : `Waiting for ${v.pending.length} people to accept the CLA` };
  }
  if (v.unlinked.length) return { state: "pending", description: "A commit's author has no GitHub account, so can't accept the CLA: see the comment" };
  return { state: "success", description: v.anyone ? "Everyone who wrote these commits has accepted the CLA" : "Nobody here needs to accept the CLA" };
}

/** The bot's comment: what to do while something is missing, a thank-you once nothing is */
export function commentBody(v: Verdict, agreement: string): string {
  if (!v.pending.length && !v.unlinked.length) {
    return `${MARK}\nEveryone who wrote these commits has accepted the Fontego Contributor License Agreement ([CLA.md](${agreement})). Thank you!\n`;
  }
  const lines = [
    MARK,
    `Thank you for your pull request! Before it can be merged, everyone who wrote its commits accepts the Fontego Contributor License Agreement ([CLA.md](${agreement})), once for every Fontego repository. Your contribution stays yours: you give Fontego a license to use it ([CONTRIBUTING.md](${agreement.replace(/CLA\.md$/, "CONTRIBUTING.md")}) says more).`,
    "",
  ];
  if (v.pending.length) {
    lines.push("To accept it, post this comment on this pull request, as you:", "", `> ${SENTENCE}`, "", `Still to accept it: ${v.pending.map((a) => `@${a.login}`).join(", ")}`, "");
  }
  if (v.unlinked.length) {
    lines.push(
      `The author of ${v.unlinked.length === 1 ? "this commit isn't" : "these commits isn't"} a GitHub account, so nobody can accept it for ${v.unlinked.length === 1 ? "it" : "them"} yet: ${v.unlinked.map((u) => `${u.sha.slice(0, 7)} (${u.name})`).join(", ")}. Add the commits' email to your GitHub account (Settings, Emails), or commit them again with an email that is there, and push.`,
      "",
    );
  }
  lines.push("This comment and the check `cla` follow by themselves.");
  return lines.join("\n") + "\n";
}

// --- GitHub's API ---

export class GitHub {
  constructor(
    private token: string,
    private api = process.env.GITHUB_API_URL || "https://api.github.com",
  ) {}

  /** `allow`: statuses that answer instead of throwing (a 404 for something not there yet) */
  async request<T = any>(method: string, path: string, body?: unknown, allow: number[] = []): Promise<{ status: number; data: T; res: Response }> {
    const res = await fetch(path.startsWith("http") ? path : this.api + path, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "fontego-cla",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} ${path}: ${res.status} ${data?.message ?? text}`);
    return { status: res.status, data, res };
  }

  /** Every page of a list */
  async all<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let next: string | null = `${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    while (next) {
      const page: { data: T[]; res: Response } = await this.request<T[]>("GET", next);
      items.push(...page.data);
      next = /<([^>]+)>;\s*rel="next"/.exec(page.res.headers.get("link") ?? "")?.[1] ?? null;
    }
    return items;
  }
}

const branchPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

export async function readSignatures(gh: GitHub, repo: string, branch: string): Promise<{ sha: string | null; file: SignaturesFile }> {
  const r = await gh.request("GET", `/repos/${repo}/contents/${FILE}?ref=${encodeURIComponent(branch)}`, undefined, [404]);
  if (r.status === 404) return { sha: null, file: { agreement: "CLA.md", signatures: [] } };
  const file = JSON.parse(Buffer.from(r.data.content, "base64").toString("utf8")) as SignaturesFile;
  if (!Array.isArray(file?.signatures)) throw new Error(`${repo}, ${branch}: ${FILE} has no list of signatures`);
  return { sha: r.data.sha, file };
}

/** Adds the acceptances to this repository's signatures.json, from the latest one: two runs at once each keep the other's */
export async function record(gh: GitHub, repo: string, branch: string, added: Signature[]): Promise<Signature[]> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { sha, file } = await readSignatures(gh, repo, branch);
    const fresh = added.filter((a) => !file.signatures.some((s) => s.id === a.id && s.version === a.version));
    if (!fresh.length) return [];
    const text = JSON.stringify({ ...file, signatures: [...file.signatures, ...fresh] }, null, 2) + "\n";
    const message = fresh.map((s) => `${s.login} accepts the CLA ${s.version} (${s.repository}#${s.pullRequest})`).join("\n");
    if (sha === null && (await gh.request("GET", `/repos/${repo}/git/ref/heads/${branchPath(branch)}`, undefined, [404])).status === 404) {
      // The first acceptance: a branch of its own, with no history but this file's
      const blob = await gh.request("POST", `/repos/${repo}/git/blobs`, { content: text, encoding: "utf-8" });
      const tree = await gh.request("POST", `/repos/${repo}/git/trees`, { tree: [{ path: FILE, mode: "100644", type: "blob", sha: blob.data.sha }] });
      const commit = await gh.request("POST", `/repos/${repo}/git/commits`, { message, tree: tree.data.sha, parents: [] });
      const ref = await gh.request("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.data.sha }, [422]);
      if (ref.status === 201) return fresh;
      continue; // another run made it meanwhile
    }
    const put = await gh.request(
      "PUT",
      `/repos/${repo}/contents/${FILE}`,
      { message, content: Buffer.from(text).toString("base64"), branch, ...(sha ? { sha } : {}) },
      [409, 422],
    );
    if (put.status < 300) return fresh;
    // Written by another run meanwhile: read it again
  }
  throw new Error(`couldn't record ${added.map((s) => s.login).join(", ")} in ${repo}, ${branch}: it kept changing`);
}

export interface Config {
  repository: string;
  repos: string[];
  allowlist: string[];
  branch: string;
  server: string;
}

/** Looks at one pull request: records what its comments accept, then its comment and its status */
export async function checkPullRequest(gh: GitHub, cfg: Config, number: number): Promise<{ state: string; description: string; recorded: string[] }> {
  const repo = cfg.repository;
  const pr = (await gh.request("GET", `/repos/${repo}/pulls/${number}`)).data;
  if (pr.state !== "open") return { state: "closed", description: `#${number} isn't open`, recorded: [] };
  const [commits, comments, agreement, ...stores] = await Promise.all([
    gh.all<Commit>(`/repos/${repo}/pulls/${number}/commits`),
    gh.all<Comment>(`/repos/${repo}/issues/${number}/comments`),
    gh.request("GET", `/repos/${repo}/contents/CLA.md`),
    ...cfg.repos.map((r) => readSignatures(gh, r, cfg.branch)),
  ]);
  const version = agreementVersion(Buffer.from(agreement.data.content, "base64").toString("utf8"));
  const verdict = judge({ commits, comments, signatures: stores.flatMap((s) => s.file.signatures), version, allowlist: cfg.allowlist, repository: repo, number });
  const recorded = verdict.found.length ? await record(gh, repo, cfg.branch, verdict.found) : [];

  const agreementUrl = `${cfg.server}/${repo}/blob/HEAD/CLA.md`;
  const body = commentBody(verdict, agreementUrl);
  const missing = verdict.pending.length > 0 || verdict.unlinked.length > 0;
  let ours = comments.find((c) => c.user?.type === "Bot" && c.body?.startsWith(MARK));
  if (ours && ours.body !== body) {
    const edited = await gh.request("PATCH", `/repos/${repo}/issues/comments/${ours.id}`, { body }, [403, 404]);
    if (edited.status >= 300) ours = undefined;
  }
  if (!ours && missing) ours = (await gh.request("POST", `/repos/${repo}/issues/${number}/comments`, { body })).data;

  const st = status(verdict);
  await gh.request("POST", `/repos/${repo}/statuses/${pr.head.sha}`, { state: st.state, context: CONTEXT, description: st.description, target_url: ours?.html_url ?? agreementUrl });
  return { ...st, recorded: recorded.map((s) => s.login) };
}

export function configFromEnv(env = process.env): Config {
  const repository = env.GITHUB_REPOSITORY;
  if (!repository || !env.GITHUB_TOKEN) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are needed");
  const list = (v: string | undefined) => (v ?? "").split(/[\s,]+/).filter(Boolean);
  return {
    repository,
    repos: [...new Set([repository, ...list(env.CLA_REPOS)])],
    allowlist: list(env.CLA_ALLOWLIST),
    branch: env.CLA_BRANCH || "cla-signatures",
    server: env.GITHUB_SERVER_URL || "https://github.com",
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { pr: { type: "string" }, open: { type: "boolean" } } });
  const cfg = configFromEnv();
  const gh = new GitHub(process.env.GITHUB_TOKEN!);
  const numbers = values.pr ? [Number(values.pr)] : values.open ? (await gh.all<{ number: number }>(`/repos/${cfg.repository}/pulls?state=open`)).map((p) => p.number) : [];
  if (!values.pr && !values.open) throw new Error("bun scripts/cla.ts --pr N | --open");
  let failed = 0;
  for (const n of numbers) {
    try {
      const r = await checkPullRequest(gh, cfg, n);
      console.log(`#${n}: ${r.state}, ${r.description}${r.recorded.length ? ` (recorded: ${r.recorded.join(", ")})` : ""}`);
    } catch (e) {
      failed++;
      console.error(`::error::#${n}: ${(e as Error).message}`);
    }
  }
  if (failed) process.exit(1);
}
