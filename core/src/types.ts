// Types of the HTTP API (version 1): what the server answers. What requests carry is in schemas.ts.

import type { ExtensionViewPlace } from "./extensions.ts";
import type { ConversationEvent } from "./conversations.ts";
import type { WorkspaceIcon } from "./icons.ts";
import type { PreferenceKey, Preferences } from "./preferences.ts";
import { ROLES, type Role } from "./schemas.ts";

/** reader < editor < admin */
export function roleAtLeast(role: Role | null | undefined, needed: Role): boolean {
  if (!role) return false;
  return ROLES.indexOf(role) >= ROLES.indexOf(needed);
}

export interface ErrorBody {
  error: { code: string; message: string; hint?: string; details?: unknown };
}

/**
 * What a token reaches: every workspace of its person (now and later) or these, and whether it only reads. In each,
 * it can do what its person can, up to reading (`read`) or writing files (`write`): never more than its person, and
 * never managing a workspace.
 */
export interface TokenScope {
  workspaces: "all" | string[];
  access: "read" | "write";
}

/**
 * Where someone's photo is, on this server: a path to GET with the same credential (`/v1/people/3/photo?v=…`, which
 * changes when the photo does, so it can be kept for good), or null when they have none or the caller may not see it.
 */
export type PhotoUrl = string | null;

/**
 * How a caller proved who it is: a session (a signed-in browser or CLI), a token (for CI and scripts), or an app its
 * person connected through OAuth (an MCP client, such as claude.ai), which works only on the server's MCP endpoint.
 */
export type Credential =
  | {
      type: "session";
      id: number;
      kind: "web" | "cli";
      /** The browser, or the machine */
      label: string;
      /** When it ends if nothing else happens: unused too long, or at its maximum */
      expiresAt: string;
    }
  | {
      type: "token";
      id: number;
      /** Its name: what it is for */
      label: string;
      /** When it stops working; a token always ends */
      expiresAt: string;
      scope: TokenScope;
    }
  | {
      type: "app";
      id: number;
      /** The app's name, as it gives it */
      label: string;
      /** Its client id: the URL of its metadata document */
      client: string;
      /** When it stops working; an app always ends */
      expiresAt: string;
      scope: TokenScope;
    };

export interface Me {
  user: { id: number; email: string; name: string; isAdmin: boolean; photoUrl: PhotoUrl };
  credential: Credential;
}

/** A signed-in browser or CLI. */
export interface SessionInfo {
  id: number;
  kind: "web" | "cli";
  /** The browser or the machine */
  label: string;
  createdAt: string;
  lastUsedAt: string;
  /** When it ends if nothing else happens: unused too long, or at its maximum */
  expiresAt: string;
  /** The session the request that listed it came with */
  current: boolean;
}

/** Your own open sessions (GET /me/sessions), newest first. */
export interface MySessionsResponse {
  sessions: SessionInfo[];
}

/** A session closed by its owner (DELETE /me/sessions/{id}); when it was the one in use, that was signing out. */
export interface ClosedSession {
  closed: number;
  current: boolean;
}

/** How long sessions last on a server, decided by its admin. */
export interface SessionPolicies {
  web: { idleDays: number; maxDays: number };
  cli: { idleDays: number; maxDays: number };
}

/** What a server says about itself before anyone signs in (GET /v1/instance). */
export interface InstanceInfo {
  name: string;
  software: "fontego";
  version: string;
  sessions: SessionPolicies;
  oauth: {
    /** Where the CLI sends the browser (authorization code with PKCE) */
    authorizationEndpoint: string;
    tokenEndpoint: string;
    deviceAuthorizationEndpoint: string;
    /** The page where a device code is typed */
    verificationUri: string;
    revocationEndpoint: string;
    clientId: string;
  };
  /**
   * Only while nobody can sign in yet, so the sign-in page can say why: `missing`, the server has no account (whoever
   * runs it names the admin); `waiting`, its first admin hasn't chosen a password, with the link the server printed
   * when it was set up (in its log, or the terminal of `fontego-server init`) or mailed them. Absent ever after.
   */
  firstAdmin?: FirstAdmin;
}

/** Why nobody can sign in to a server yet (InstanceInfo.firstAdmin). */
export type FirstAdmin = "missing" | "waiting";

/** The answer of the token endpoint to the CLI (RFC 6749 §5.1), plus when the session ends. */
export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  session: { id: number; expiresAt: string; email: string };
}

/**
 * The answer of the token endpoint to an app (RFC 6749 §5.1): its access token for the MCP endpoint, a new refresh
 * token when its metadata asks for them, and the scope it was given ("read", or "read write").
 */
export interface AppTokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token?: string;
  scope: string;
}

/** The answer of the device authorization endpoint (RFC 8628 §3.2). */
export interface DeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

/** active: can sign in; invited: has a link waiting to set a password; no-password: neither (a token-only account);
 * disabled: can't sign in, and its sessions and tokens were closed */
export type AccountStatus = "active" | "invited" | "no-password" | "disabled";

export interface UserSummary {
  id: number;
  email: string;
  name: string;
  isAdmin: boolean;
  disabled: boolean;
  status: AccountStatus;
  /** When they last used the API, to the minute; null if never. Only server admins get a UserSummary */
  lastActiveAt: string | null;
  photoUrl: PhotoUrl;
}

/** A workspace someone is in, as another person may see it. */
export interface PersonWorkspace {
  slug: string;
  name: string;
  /** Their role in it */
  role: Role;
  /** Only server admins see archived ones: when it was archived */
  archivedAt?: string;
}

/**
 * Someone with an account, as the people who use this Fontego see each other (GET /people). Anyone signed in sees
 * every account that isn't disabled; a server admin sees them all, with their status and last activity. A token or a
 * connected app sees only the people of the workspaces it reaches, and its own person: anyone else doesn't exist for
 * it (404).
 */
export interface Person {
  id: number;
  email: string;
  name: string;
  /** A server admin of this Fontego */
  isAdmin: boolean;
  photoUrl: PhotoUrl;
  /**
   * The workspaces they are in that the caller sees: the ones both are in, not archived; for a server admin, all of
   * theirs, archived ones too
   */
  workspaces: PersonWorkspace[];
  /** Server admins only */
  status?: AccountStatus;
  /** Server admins only: when they last used the API, to the minute; null if never */
  lastActiveAt?: string | null;
}

export interface PeopleResponse {
  people: Person[];
  /**
   * Only when a token or a connected app asked, which of the two: then `people` holds only the members of the
   * workspaces it reaches (not archived) and its own person, not everyone with an account here
   */
  seenBy?: "token" | "app";
}

/** One person's page (GET /people/{person}). */
export interface PersonDetail extends Person {
  /** Server admins only: where they are signed in, newest first */
  sessions?: SessionInfo[];
}

/** What changed when a server admin edited someone's account (PATCH /admin/users/{person}). */
export interface AccountEdit {
  user: UserSummary;
  /** When the email changed (not just its capitals): what was sent where */
  emailChange?: EmailChange;
}

/**
 * Someone's email changed. Every one-time link sent to the old address stopped working; sessions and tokens stay
 * open, since the person is the same.
 */
export interface EmailChange {
  previous: string;
  /** The notice to the old address */
  previousNotice: Delivery;
  /**
   * What went to the new address: a notice; or, when an invitation was waiting, a new invitation in its place, with
   * its link while the mail is held
   */
  newAddress: { kind: "notice" | "invitation"; delivery: Delivery; expiresAt?: string };
}

// --- For server admins ---

/** Someone, as admin lists show them */
export interface PersonRef {
  email: string;
  name: string;
}

/**
 * The details of a 409 other_account (POST /session with a one-time code): the person this browser is signed in as,
 * and the one the code would sign it in as. The page asks which; `switchAccount` takes the code's.
 */
export interface OtherAccount {
  signedIn: PersonRef;
  code: PersonRef;
}

/** Someone's session, in the lists of server admins */
export interface AdminSession extends SessionInfo {
  user: PersonRef;
}

/** A token, as its person (GET /me/tokens) or a server admin sees it. The secret itself is never there. */
export interface TokenInfo {
  id: number;
  name: string;
  /** Its first characters ("fontego_pat_7f8e3Q"), to know it by: not secret. Null for tokens made before they were kept */
  hint: string | null;
  scope: TokenScope;
  createdAt: string;
  /** Who made it when it wasn't its own person: a server admin. Null when it was, or it isn't known */
  createdBy: PersonRef | null;
  /** When it stops working */
  expiresAt: string;
  lastUsedAt: string | null;
}

/** Your tokens that still work (GET /me/tokens), newest first. */
export interface TokensResponse {
  tokens: TokenInfo[];
}

/** A token just made: the only answer that carries its secret. */
export interface NewToken extends TokenInfo {
  token: string;
}

/** A token revoked: it stopped working at once. */
export interface RevokedToken {
  revoked: number;
}

/** Someone's token, in the lists of server admins */
export interface AdminToken extends TokenInfo {
  user: PersonRef;
}

/**
 * An app its person connected through OAuth (an MCP client: claude.ai, Claude Code...), as they or a server admin see
 * it. Its name is the app's own word; `host` is where its client id lives, the part that was checked.
 */
export interface AppInfo {
  id: number;
  name: string;
  /** Its client id: the URL of its metadata document */
  client: string;
  /** The host of its client id ("claude.ai") */
  host: string;
  /** Where the approval went back: a host, or null for an app on the person's computer (a loopback address) */
  redirectHost: string | null;
  scope: TokenScope;
  createdAt: string;
  /** When it stops working; an app always ends */
  expiresAt: string;
  lastUsedAt: string | null;
}

/** Your connected apps that still work (GET /me/apps), newest first. */
export interface AppsResponse {
  apps: AppInfo[];
}

/** Someone's connected app, in the lists of server admins */
export interface AdminApp extends AppInfo {
  user: PersonRef;
}

/** A connected app taken away: it stopped working at once. */
export interface DisconnectedApp {
  disconnected: number;
}

/**
 * An app asking to connect, as the page shows it to the person before they decide (GET /oauth/authorize): who asks,
 * where the answer goes back, what it asks for, and the workspaces the person can give it.
 */
export interface AuthorizationRequest {
  client: {
    id: string;
    /** As the app calls itself: not checked */
    name: string;
    /** The host of its client id, where its metadata was read from: the part that is checked */
    host: string;
  };
  redirect: {
    uri: string;
    /** Its host; for a loopback address, the address with its port ("localhost:53682") */
    host: string;
    /** It goes back to the person's own computer, where any program could ask with this name */
    loopback: boolean;
    /** It goes back to the same host its client id is on */
    sameHost: boolean;
  };
  /** What it asks for: reading, or reading and writing (which the page offers to start with) */
  asks: "read" | "write";
  /** The workspaces the person can give it (theirs, not archived) */
  workspaces: Array<{ slug: string; name: string }>;
  /** How many days it lasts unless the person says (and at most) */
  days: { default: number; max: number };
}

/** One API call, from the access log */
export interface AccessEntry {
  at: string;
  user: string | null;
  /** How they signed in: "cli joel-laptop", "web Firefox on Linux", "token CI of the website", "app Claude (claude.ai)" */
  credential: string | null;
  agent: string | null;
  /** The client it came through: "fontego" (the CLI), "web", "mcp" or "api"; null for calls logged before 2026-11-23 */
  client: string | null;
  method: string;
  route: string;
  workspace: string | null;
  /** What the call acted on, when the operation says: "token 12" */
  target: string | null;
  status: number;
}

/** One commit, from the change log: who wrote it, whatever its author says */
export interface ChangeEntry {
  at: string;
  workspace: string;
  commit: string;
  user: string | null;
  credential: string | null;
  agent: string | null;
  client: string;
  files: number;
}

/**
 * A path a workspace protects (only its admins change it), rejects (nobody writes it: by default, files that would run
 * code on the machines of everyone who syncs) or joins (union: where two people add lines at the same place at once,
 * both additions stay, the workspace's first, if neither took out or changed a line). Patterns are those of matchPath
 * in paths.ts.
 */
export interface PathRule {
  kind: "protected" | "rejected" | "union";
  pattern: string;
  /**
   * The workspace's own list, or the instance's default while the workspace has none of that kind (the union list is
   * always the workspace's); "instructions": a file the workspace names as its instructions for agents, which is
   * protected for that alone
   */
  from: "workspace" | "instance" | "instructions";
}

export interface AdminWorkspace extends WorkspaceInfo {
  members: number;
}

/**
 * How a repository is packed: "loose", the objects writes left one file each go into a pack; "full", the whole
 * repository again into one pack (and what nothing reaches into another).
 */
export type PackMode = "loose" | "full";

/** One pack of a workspace's repository by the server, and how it went. */
export interface PackAttempt {
  at: string;
  mode: PackMode;
  /** packed; busy: another process was packing it; no_room: not enough free disk for the new packs; failed */
  status: "packed" | "busy" | "no_room" | "failed";
  seconds: number;
  /** What it did, or why it couldn't */
  detail: string;
}

/** What a workspace's repository takes on the server's disk, and how its packing goes (GET /admin/storage). */
export interface WorkspaceStorage {
  slug: string;
  name: string;
  archived: boolean;
  /** Bytes on disk, loose and packed */
  bytes: number;
  /** Objects writes left one file each, until the server packs them */
  looseObjects: number;
  looseBytes: number;
  packs: number;
  packedBytes: number;
  /** What the server does on its next look at it: pack what is loose, pack it whole again, or nothing */
  needs: PackMode | null;
  /** Waiting its turn to be packed, being packed now, or neither */
  state: "queued" | "packing" | null;
  /** Its last pack since the server started */
  last: PackAttempt | null;
}

export interface StorageReport {
  workspaces: WorkspaceStorage[];
  total: { workspaces: number; bytes: number; looseObjects: number; looseBytes: number };
  /** Free bytes on the disk that holds them; null where that can't be read */
  free: number | null;
}

/** The workspaces whose repositories wait their turn to be packed, one at a time (POST /admin/storage/repack). */
export interface RepackQueued {
  queued: string[];
  full: boolean;
}

// --- Taking paths out of a workspace's whole history (server admins) ---

/**
 * Where a removal from the history is. `check`: only what it would take out, nothing done. `running`: the history is
 * being rewritten, and the workspace takes no writes. `freeing`: rewritten, the old objects going from the disk.
 * `done`, `failed` (nothing changed), `undoing` (being put back from its copy, without writes meanwhile), `undone`.
 */
export type HistoryRemovalStatus = "check" | "running" | "freeing" | "done" | "failed" | "undoing" | "undone";

/** Taking files or folders out of every commit of a workspace (POST /admin/workspaces/{ws}/history/removals), or what it would do. */
export interface HistoryRemoval {
  /** Its number among the workspace's removals; null for a check */
  id: number | null;
  workspace: string;
  /** The files and folders taken out, a folder with everything below it */
  paths: string[];
  status: HistoryRemovalStatus;
  /** Paths asked for that no commit has: nothing of them to take out */
  missing: string[];
  /** Files taken out (each path once) */
  files: number;
  /** Their versions: each content a path had */
  versions: number;
  /** What those versions hold, each content once */
  bytes: number;
  /** Commits that change */
  commits: number;
  /** Of those, the ones that go, because they only had what was taken out */
  dropped: number;
  /** Commits in the history before */
  total: number;
  /** Some of the files taken out (at most 20) */
  sample: string[];
  /** What the repository took on the server's disk before, and after once it is done */
  disk: { before: number; after: number | null };
  /** The copy of the repository from before, kept to undo it until `until`; null once it is gone */
  copy: { bytes: number; until: string } | null;
  /** Whether it can be undone now: the last of the workspace, done, with its copy */
  undoable: boolean;
  by: PersonRef | null;
  at: string | null;
  finishedAt: string | null;
  /** Why it failed */
  error: string | null;
  /** What it did or would do, in a sentence */
  summary: string;
  /** What to do next: confirm a check, follow a running one, undo a done one */
  next: string;
}

export interface HistoryRemovalList {
  workspace: string;
  removals: HistoryRemoval[];
}

export type LinkPurpose = "setup" | "invite" | "reset";

/** What a one-time link is for, so the page that opens it can say so. */
export interface LinkInfo {
  purpose: LinkPurpose;
  email: string;
  name: string;
  expiresAt: string;
  /** The server's visible name */
  instance: string;
}

/** What happened to a message: sent by mail, or held for an admin to pass on (no SMTP, or sending failed). */
export interface Delivery {
  status: "sent" | "held";
  /** Why it was held */
  reason?: string;
  /** Only when held, and only to a server admin: the link to pass on by hand */
  link?: string;
}

export interface InvitationResult {
  user: UserSummary;
  expiresAt: string;
  delivery: Delivery;
}

export interface MailStatus {
  transport: "smtp" | "none";
  host: string | null;
  port: number | null;
  from: string | null;
  /** Where the settings come from: the environment, the config file, the admin settings */
  source: string;
  /** Why there is no SMTP although part of it is set (a server without a sender) */
  problem?: string;
}

export type SettingValue = string | number | boolean | string[];

/**
 * One of the instance's settings. Each comes from the first of three places that has it: the server's own config
 * (environment or config file, which wins and can't be changed from the API), what an admin set from the web or the
 * CLI, or the default.
 */
export interface SettingEntry {
  key: string;
  /** "beta": the switches and settings of the parts in beta (core's BETA_FEATURES), off until an admin turns them on */
  group: "general" | "mail" | "sessions" | "workspaces" | "conversations" | "beta";
  /** A list is of text, such as path patterns */
  type: "string" | "number" | "boolean" | "list";
  description: string;
  /** In effect now; null when unset, and always null for a secret */
  value: SettingValue | null;
  /** The value as text, for showing: "(set)" or "(not set)" for a secret, "-" when unset */
  display: string;
  default: SettingValue | null;
  /** Where the value comes from: env and file pin it */
  source: "default" | "admin" | "env" | "file";
  /** Set in the server's config, so it can only be changed there */
  pinned: boolean;
  /** When pinned: the environment variable, or the key in the config file */
  pinnedBy?: string;
  /** A secret (the SMTP password): it can be set, never read back */
  secret?: boolean;
  /** For a secret: whether it is set */
  isSet?: boolean;
  /** When an admin set it, and who */
  updatedAt?: string;
  updatedBy?: string | null;
}

export interface OutboxMessage {
  id: number;
  createdAt: string;
  to: string;
  subject: string;
  kind: string;
  /** The link in it, if any: what an admin passes on when there is no mail */
  link: string | null;
  reason: string | null;
}

export interface WorkspaceInfo {
  slug: string;
  name: string;
  description: string;
  category: string;
  createdAt: string;
  head: string | null;
  /** What the credential asking may do in it: a token or a connected app never manages a workspace (editor at most), and one that only reads, reads */
  role: Role | null;
  /**
   * Its person's own role, only when the credential asking (a token, a connected app) may do less than them: what to
   * tell that person they are, where `role` is what this credential can do for them
   */
  personRole?: Role;
  /** Date of the last change, if any */
  updatedAt: string | null;
  /** Who made the last change: their account's name of today, else the commit's author */
  updatedBy: string | null;
  /** The last change, with who made it (their agent too) */
  lastChange?: LastChange | null;
  /** When a server admin archived it: hidden from lists and read-only until brought back */
  archivedAt?: string;
  /** The icon its admins chose from core's list (icons.ts), or none */
  icon: WorkspaceIcon | null;
  /** Its tags, as they are kept (normalizeTag), in the order its admins gave them */
  tags: string[];
  /**
   * The files its admins name for agents to read before working in it, in that order (instructions.ts). Only its
   * admins can write them: naming a file protects it.
   */
  instructions: string[];
}

/**
 * A top-level folder of a workspace and the line its admins wrote to say what goes in it. A description stays when its
 * folder goes (deleted, or moved under another name), marked as not there, until an admin takes it away; if the folder
 * comes back, so does its line.
 */
export interface FolderInfo {
  /** The folder's name: only top-level folders take a description */
  path: string;
  /** What goes in it; null when nobody has said */
  description: string | null;
  /** Whether the folder is in the workspace now (at its head); false: its description waits to be taken away */
  exists: boolean;
  /** With a description: when it was last set, and by whom (their name, or their email) */
  updatedAt?: string;
  updatedBy?: string | null;
}

/** The top-level folders of a workspace with their descriptions, then the descriptions whose folder is gone. */
export interface FoldersResponse {
  folders: FolderInfo[];
}

/** One workspace (GET /workspaces/{workspace}): what lists show, plus its top-level folders. */
export interface WorkspaceDetails extends WorkspaceInfo {
  folders: FolderInfo[];
}

/** The workspaces someone can see, with their role in each (GET /workspaces). */
export interface WorkspacesResponse {
  workspaces: WorkspaceInfo[];
}

/** A file an import left out, and why: the same refusals as any write, or the ignore rules the source carries. */
export interface SkippedFile {
  /** A file, or a folder (ending in /) whose files the ignore rules kept out */
  path: string;
  /** ignored, path_rejected, secret_file, secret_content, file_too_large, invalid_path, submodule... */
  code: string;
  message: string;
  hint?: string;
  /** From a Git history: how many versions of it were left out */
  versions?: number;
}

/** What filled a new workspace. */
export interface WorkspaceImport {
  kind: "empty" | "template" | "folder" | "zip" | "git";
  /** What it came from, for people: "template demo", "zip notes.zip", "https://example.org/notes.git (main)" */
  source: string;
  /** Files in the workspace after the import */
  files: number;
  commits: number;
  head: string | null;
  /** From Git: whether its history came in, and whether commits had to be rewritten to leave files out */
  history?: boolean;
  rewritten?: boolean;
  skipped: SkippedFile[];
  /** For people: "14 files from the template demo, in 1 commit; 2 left out." */
  summary: string;
}

/** A new workspace, and what it was filled with. */
export interface CreatedWorkspace extends WorkspaceInfo {
  imported: WorkspaceImport;
}

/** A template new workspaces can start from: one that ships with the server, or the instance's own. */
export interface TemplateInfo {
  name: string;
  /** The first line of its README */
  description: string;
  from: "built-in" | "instance";
  /** What a workspace made from it starts with besides its files (its .fontego/template.toml): an icon, tags... */
  icon: WorkspaceIcon | null;
  tags: string[];
  /** ...and how many top-level folders it gives a line */
  folders: number;
  /** What is wrong with its .fontego/template.toml, when something is: nothing can be made from it until it's fixed */
  problem?: string;
}

/** The templates a new workspace can start from (GET /templates). */
export interface TemplatesResponse {
  templates: TemplateInfo[];
}

/** A view an extension adds: a page the web app shows in a sandboxed frame. */
export interface ExtensionView {
  id: string;
  /** What the web app's switch calls it: "Map" */
  name: string;
  /** Where it shows: "files", one more way to see a workspace's files (beside Grid and Tree) */
  where: ExtensionViewPlace;
  /** Its page, on this server: "/x/<extension>/<page>" */
  url: string;
}

/** An extension installed with this server (its config's extensionsDir), and the views it adds. */
export interface ExtensionInfo {
  id: string;
  name: string;
  version: string;
  description: string | null;
  /** Empty when it has a problem: nothing of it is offered until it is fixed */
  views: ExtensionView[];
  /** What is wrong with its fontego-extension.json, when something is */
  problem?: string;
}

/**
 * The extensions installed with this server (GET /extensions). Extensions are in beta: off until a server admin turns
 * them on (the setting extensions.enabled), and while off none is offered, so the list is empty.
 */
export interface ExtensionsResponse {
  /** Whether this server offers its extensions */
  enabled: boolean;
  extensions: ExtensionInfo[];
  /** While off: what says so and how to turn them on, for people */
  off?: string;
}

/** The icons a workspace can have here (GET /workspace-icons), in the order they are offered. */
export interface WorkspaceIconsResponse {
  icons: Array<{
    name: WorkspaceIcon;
    /** What it suits: "legal, contracts, compliance" */
    themes: string;
  }>;
}

/** The tags of the workspaces you see (GET /tags), by name, each with how many of those workspaces have it. */
export interface TagsResponse {
  tags: Array<{ name: string; workspaces: number }>;
}

/**
 * Every tag of this Fontego (GET /admin/tags, server admins), by name: how many workspaces have it, archived ones
 * included, and how many of those are archived.
 */
export interface AdminTagsResponse {
  tags: Array<{ name: string; workspaces: number; archived: number }>;
}

/** A tag renamed or removed in every workspace that had it (PATCH and DELETE /admin/tags/{tag}). */
export interface TagChange {
  /** The tag, as it is kept */
  tag: string;
  /** Its new name; null when it was removed */
  to: string | null;
  /** The workspaces that changed (the ones that had it, archived ones too), by id */
  workspaces: string[];
}

/**
 * The categories of a Fontego (GET /categories). With `fixed`, its admins chose the list, and a workspace's category is
 * one of these or none; otherwise a category is any text, and these are the ones in use.
 */
export interface CategoriesResponse {
  fixed: boolean;
  categories: Array<{
    name: string;
    /** How many of the workspaces you see have it */
    workspaces: number;
  }>;
}

/** One of your preferences, with the type of its key. */
export type PreferenceEntry = {
  [K in PreferenceKey]: {
    key: K;
    /** In effect now: what you set, or the default */
    value: Preferences[K];
    default: Preferences[K];
    /** Whether you set it; false while the default applies */
    set: boolean;
    description: string;
    /** The value as text, for showing: "notes, handbook", "(none)" */
    display: string;
    /** When you last set it */
    updatedAt: string | null;
  };
}[PreferenceKey];

export interface PreferencesResponse {
  preferences: PreferenceEntry[];
}

/** Someone in a workspace. Anyone who reads the workspace sees whether they can sign in and when they last came. */
export interface Member {
  userId: number;
  email: string;
  name: string;
  role: Role;
  status: AccountStatus;
  /** When they last used the API, to the minute; null if never */
  lastActiveAt: string | null;
  /** Null for a disabled account, whoever asks: what a workspace shows of its members is the same for all its readers */
  photoUrl: PhotoUrl;
}

/** Who is in a workspace (GET /workspaces/{ws}/members, and what changing a member answers). */
export interface MembersResponse {
  members: Member[];
}

export interface TreeEntry {
  path: string;
  type: "blob" | "tree";
  mode: string;
  hash: string;
  size: number | null;
  /** A top-level folder's description, when it has one */
  description?: string;
  /**
   * With last=1: the newest commit that changed it (a folder: anything below it). Null when the server stopped reading
   * the history before reaching it (lastComplete is false then).
   */
  last?: LastChange | null;
}

export interface TreeResponse {
  rev: string | null;
  entries: TreeEntry[];
  /** With last=1: the newest change in the folder listed (at the top, in the whole workspace) */
  last?: LastChange | null;
  /**
   * With last=1: false when the server stopped reading the history before finding every entry's last change (a very
   * long history); those entries have last: null, and asking again goes on from where it stopped.
   */
  lastComplete?: boolean;
}

/**
 * The newest commit that changed a file or folder, on the line the workspace's head moved along (first parents): a
 * merge counts for what it brought.
 */
export interface LastChange {
  commit: string;
  date: string;
  /** The first line of its message */
  subject: string;
  author: { name: string; email: string };
  by: ChangeBy;
}

export interface FileMeta {
  path: string;
  hash: string;
  mode: string;
  size: number;
  rev: string;
  text: boolean;
}

/**
 * One change: a commit. GET /history and GET /activity answer with the same shape; `workspace` only in activity,
 * `files` and `filesTotal` only when asked for (files=1).
 */
export interface Commit {
  commit: string;
  parents: string[];
  author: { name: string; email: string };
  date: string;
  message: string;
  trailers: Record<string, string>;
  /** Who made it, resolved by the server */
  by?: ChangeBy;
  /** In activity: the workspace it is in (its id) */
  workspace?: string;
  /** What it changed, against its first parent (a merge: what it brought), the first FILES_PER_CHANGE of them */
  files?: CommitFile[];
  /** How many files it changed in all; more than files.length when the list was cut */
  filesTotal?: number;
}

/** At most this many files of one change come in an answer; filesTotal says how many there are. */
export const FILES_PER_CHANGE = 100;

/** A file a commit changed. Renames aren't followed: moving a file is deleting it and adding it, as in sync. */
export interface CommitFile {
  /** A change of type (a file becoming a link) is "modified" */
  status: "added" | "modified" | "deleted";
  path: string;
  /** Its new mode, unless it was deleted */
  mode?: string;
  /** The workspace rejects this path today, so sync leaves this change out of everyone's copies */
  rejected?: true;
}

/**
 * Who made a change, as the server resolves it. A commit the gate wrote is the person its change log names (checked
 * against the ids in the commit, so a commit brought in from elsewhere can't claim anyone); any other commit (an
 * imported history) is the account that has its author's email today.
 */
export interface ChangeBy {
  /**
   * The account, with its name, email and photo of today (no photo for a disabled account); null when none matches
   * (the author is all there is). A change by an agent still names its person: clients show the agent, not the photo.
   */
  user: { id: number; name: string; email: string; photoUrl: PhotoUrl } | null;
  /** The agent the client said it ran under (claude-code, codex...); only for changes written through the gate */
  agent: string | null;
  /** The client that sent it: fontego (the CLI), web, api... */
  client: string | null;
  /**
   * How the writer had signed in, with the label it has today: a session ("cli", "joel-laptop"), a token (its name) or
   * a connected app (its name, as it gives it)
   */
  credential:
    | { type: "session"; id: number; kind: "web" | "cli"; label: string }
    | { type: "token"; id: number; label: string }
    | { type: "app"; id: number; label: string }
    | null;
}

/** GET /history: commits, newest first, a page at a time. */
export interface HistoryResponse {
  commits: Commit[];
  /**
   * Ask with cursor=next for the older ones; null when there are none. It names a place in the history the first page
   * read (that revision, that path), so commits made since never move it.
   */
  next: string | null;
}

/** GET /activity: changes of every workspace someone can read, newest first, a page at a time. */
export interface ActivityResponse {
  /** Each with its workspace and who made it */
  commits: Commit[];
  /** Ask with cursor=next for the older ones; null when there are none */
  next: string | null;
  /**
   * Workspaces whose history the server is still reading (just upgraded, or catching up after a failure): their
   * changes may be missing from this answer for now. Absent when there are none.
   */
  indexing?: string[];
}

export interface SyncChange {
  status: "put" | "delete";
  path: string;
  hash?: string;
  mode?: string;
}

export interface SyncResponse {
  head: string | null;
  since: string | null;
  /** true when "since" is unknown to the server and the client must treat "changes" as the full tree */
  reset: boolean;
  changes: SyncChange[];
  /**
   * Files and folders taken out of the workspace's whole history since "since" (a folder, with everything below it).
   * "changes" leaves them out: whatever a copy has of them stays there, and the server never takes their contents
   * again. Only when there were some.
   */
  removed?: string[];
}

/** A line that has the text: its file, its number and the line (around the text, when it is long). */
export interface SearchHit {
  path: string;
  line: number;
  text: string;
}

/** With files=1: a file that has the text, and how many of its lines do. */
export interface SearchFile {
  path: string;
  lines: number;
}

interface SearchAnswer {
  /** The commit searched (null in an empty workspace): what fontego rm --rev takes, to delete what was found */
  rev: string | null;
  /** false when there is more than the answer holds: past the limit, or past what one answer carries */
  complete: boolean;
}

/** GET /workspaces/{ws}/search: each line that has the text, in the order of the files. */
export interface SearchLinesResponse extends SearchAnswer {
  hits: SearchHit[];
}

/** GET /workspaces/{ws}/search?files=1: each file that has the text, and the totals, past the limit too. */
export interface SearchFilesResponse extends SearchAnswer {
  hits: SearchFile[];
  total: { files: number; lines: number };
}

export type SearchResponse = SearchLinesResponse | SearchFilesResponse;

// --- Writing ---

export interface Conflict {
  path: string;
  reason: "changed" | "exists" | "missing" | "binary" | "merge";
  currentHash: string | null;
  message: string;
}

export interface ChangeSetResult {
  status: "committed" | "unchanged";
  commit: string;
  parent: string | null;
  changes: Array<{ status: "put" | "delete"; path: string; hash?: string; merged?: boolean }>;
}

/** What editing a file by pieces answers (PATCH /workspaces/{ws}/files/{path}): the write, and what each edit did. */
export interface FileEditResult extends ChangeSetResult {
  /** How many times the old text of each edit was replaced, in order: 1, or more with `all` */
  replaced: number[];
}

// --- Live: the event streams and who is in each workspace now ---

/** A new commit in a workspace (GET /workspaces/{ws}/events, and GET /events for every workspace someone reads). */
export interface CommitEvent {
  type: "commit";
  workspace: string;
  commit: string;
  parent: string | null;
  author: { name: string; email: string };
  client: string;
  /** The agent the writer's client said it runs under ("claude-code"), or null for the person themself */
  agent: string | null;
  /** The first line of the commit's message */
  message: string;
  changes: Array<{ status: "put" | "delete"; path: string }>;
  at: string;
}

/** What someone is doing in a workspace: reading it, editing a file in the web, or working in it (writing). */
export type PresenceActivity = "reading" | "editing" | "working";

/** Someone in a workspace now: a person, or one of their agents (each shows once, with what it does most). */
export interface PresenceEntry {
  workspace: string;
  /** The account, as it is today (its name may have changed since it last wrote). An agent's entry names its person too */
  user: { id: number; name: string; email: string; photoUrl: PhotoUrl };
  /** The agent ("claude-code"), or null for the person themself */
  agent: string | null;
  activity: PresenceActivity;
  /** The file or folder (a folder ends in /), or null for the whole workspace */
  path: string | null;
  /** Where it comes from: a tab of the web app, the CLI, or another client of the API */
  via: "web" | "cli" | "api";
  /** For people: "working in clients/harbor-cafe/", "reading in the web", "editing notes.md in the web" */
  doing: string;
  since: string;
  /** When it fades if nothing renews it */
  until: string;
}

/** Who is around: in every workspace someone reads, or in one (GET /presence). */
export interface PresenceResponse {
  here: PresenceEntry[];
}

/** After announcing yourself in a workspace: your entry there, and everyone in it now. */
export interface PresenceAnnouncement {
  workspace: string;
  you: PresenceEntry;
  here: PresenceEntry[];
}

/** After clearing your announcement: who is still there. */
export interface PresenceCleared {
  workspace: string;
  here: PresenceEntry[];
}

/** First event of GET /events, on every (re)connection: compare what you show, here is everyone around. */
export interface ReadyEvent {
  type: "ready";
  /** How often the server sends something; a client that hears nothing for two of these can take the line as dead */
  heartbeat: number;
  presence: PresenceEntry[];
}

/** Who is in a workspace now, whole, each time it changes */
export interface PresenceEvent {
  type: "presence";
  workspace: string;
  here: PresenceEntry[];
}

/**
 * The workspaces someone sees, or what GET /workspaces says of one, changed (added to one, removed, a new role,
 * renamed, archived, deleted): read the list again.
 */
export interface WorkspacesEvent {
  type: "workspaces";
  workspace: string | null;
}

/**
 * The lines that say what goes in a workspace's top-level folders changed (one set, or taken away): read GET
 * /workspaces/{ws}/folders again if you show them. To whoever reads the workspace.
 */
export interface FoldersEvent {
  type: "folders";
  workspace: string;
}

/**
 * Your own preferences changed (in another tab or browser, or with the CLI: a pin, grid or tree): read them again
 * (GET /me/preferences). Only to your sessions, which are what reads them; it says nothing else.
 */
export interface PreferencesEvent {
  type: "preferences";
}

/**
 * An account people see changed: someone new or invited, a name, an email or a photo, a server admin made or no
 * longer one, an account disabled, enabled or removed, a password set. Read GET /people (or the person) again if you
 * show them; it says nothing else, not even whose, so it goes to everyone, tokens too.
 */
export interface PeopleEvent {
  type: "people";
}

/**
 * A workspace's history was rewritten, or is being: paths taken out of every commit (a removal), or put back (undone).
 * Its commits have other ids from `done` on: read again what you show of its history. To whoever reads the workspace,
 * and on the workspace's own stream.
 */
export interface HistoryEvent {
  type: "history";
  workspace: string;
  removal: number;
  status: Exclude<HistoryRemovalStatus, "check">;
  paths: string[];
}

/** What GET /events sends after ready */
export type LiveEvent = CommitEvent | PresenceEvent | WorkspacesEvent | FoldersEvent | PreferencesEvent | PeopleEvent | ConversationEvent | HistoryEvent;

/**
 * The last event of a stream the server closes on purpose: this person opened more streams than they may keep, and
 * this one is the oldest. Connecting again at once would close another one: wait, or close the others.
 */
export interface ClosedEvent {
  type: "closed";
  reason: "too_many_streams";
  message: string;
}
