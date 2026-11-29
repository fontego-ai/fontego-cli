// A keychain that isn't open is no sign-out. Just after the computer starts the GNOME keychain is locked until the
// person signs in to the desktop, and gives nothing back meanwhile, as if empty: a `fontego watch` started by systemd
// then waits for it, as it waits for a server that can't be reached, instead of leaving with "not signed in". These
// tests use a stand-in for Bun.secrets that can be locked: never the real keychain.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClientError } from "../src/client.ts";
import { keychainStore, KEYCHAIN_UNAVAILABLE, saveInstance, type Credential } from "../src/config.ts";
import { connect } from "../src/connect.ts";
import { failureOf, EXIT } from "../src/output.ts";
import { SyncEngine } from "../src/sync/engine.ts";
import { newState, saveState } from "../src/sync/state.ts";
import { Watcher } from "../src/sync/watch.ts";
import { startTestServer, tempDir, type TestServer } from "./server.ts";

let s: TestServer;
let home: string;
let token: string;
const env = () => ({ ...process.env, XDG_CONFIG_HOME: home, FONTEGO_URL: "", FONTEGO_TOKEN: "", FONTEGO_INSTANCE: "" });

/**
 * Bun.secrets as the GNOME keychain behaves, in this process and in a fresh one (the process of its own fontego goes
 * through when this one's connection fails). Locked: nothing back from get, a set that fails, a delete that does
 * nothing. `broken`: the keychain fails outright, for any process. `restarted`: its service started again since this
 * process connected, which then fails for good, while a fresh one gets through.
 */
function standIn() {
  const items = new Map<string, string>();
  const k = { locked: false, broken: null as string | null, restarted: false, calls: { here: 0, fresh: 0 } };
  const platform = (message: string) => Object.assign(new Error(message), { code: "ERR_SECRETS_PLATFORM_ERROR" });
  const secrets = (where: "here" | "fresh") => {
    const check = () => {
      k.calls[where]++;
      if (k.broken) throw platform(k.broken);
      if (where === "here" && k.restarted) throw platform("The name :1.14 was not provided by any .service files (code: 2)");
    };
    return {
      async get({ name }: { service: string; name: string }) {
        check();
        return k.locked ? null : (items.get(name) ?? null);
      },
      async set({ name, value }: { service: string; name: string; value: string }) {
        check();
        if (k.locked) throw platform("Cannot create an item in a locked collection (code: 2)");
        items.set(name, value);
      },
      async delete({ name }: { service: string; name: string }) {
        check();
        return k.locked ? false : items.delete(name);
      },
    };
  };
  return { k, items, store: keychainStore(secrets("here") as never, env(), () => secrets("fresh") as never) };
}

const errorOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as ClientError);

beforeAll(async () => {
  s = await startTestServer();
  home = tempDir("fontego-keychain-");
  await s.person("ana@example.org", "Ana");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "kc" });
  await s.call(s.adminToken, "PUT", "/v1/workspaces/kc/members/ana@example.org", { role: "editor" });
  token = s.token("ana@example.org");
  for (const alias of ["here", "never"]) {
    saveInstance({ alias, url: alias === "here" ? s.url : "https://never.example.org", name: alias, email: null, addedAt: new Date().toISOString() }, {}, env());
  }
});
afterAll(async () => {
  await s.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("a keychain that isn't open", () => {
  test("locked, with the sign-in kept there: no sign-out; requests wait (exit 6), and go once it opens", async () => {
    const { k, store } = standIn();
    await store.set(s.url, { type: "token", token } satisfies Credential);
    expect(store.kept!(s.url)).toBe(true);
    k.locked = true;
    const conn = await connect({ alias: "here", store }, env()); // not "you aren't signed in"
    const e = (await errorOf(conn.client.me()))!;
    expect([e.status, e.code]).toEqual([0, KEYCHAIN_UNAVAILABLE]);
    expect(e.message).toBe("The system keychain didn't give fontego the sign-in for here: it is locked, or not open yet (as just after the computer starts).");
    expect(e.hint).toContain("fontego login here");
    expect(failureOf(e, "").exit).toBe(EXIT.unreachable);
    k.locked = false;
    expect((await conn.client.me()).user.email).toBe("ana@example.org");
  });

  test("nothing kept there for that Fontego: not signed in, as before", async () => {
    const { k, store } = standIn();
    k.locked = true;
    const e = (await errorOf(connect({ alias: "never", store }, env())))!;
    expect([e.status, e.code]).toEqual([401, "not_logged_in"]);
  });

  test("a keychain that fails (no session bus, a service that doesn't start): waits too, and says why", async () => {
    const { k, store } = standIn();
    await store.set(s.url, { type: "token", token });
    k.broken = "Could not connect: No such file or directory (code: 1)";
    const conn = await connect({ alias: "here", store }, env());
    const e = (await errorOf(conn.client.me()))!;
    expect([e.status, e.code, e.message]).toEqual([0, KEYCHAIN_UNAVAILABLE, "The system keychain can't be used now: Could not connect: No such file or directory (code: 1)."]);
    k.broken = null;
    expect((await conn.client.me()).user.email).toBe("ana@example.org");
  });

  test("its service started again since this process connected: from then on each call goes through a fresh process", async () => {
    const { k, store } = standIn();
    await store.set(s.url, { type: "token", token });
    k.restarted = true; // GNOME's keychain, started again after it crashed, while a watch runs
    const conn = await connect({ alias: "here", store }, env());
    expect((await conn.client.me()).user.email).toBe("ana@example.org");
    const here = k.calls.here;
    await store.set(s.url, { type: "token", token });
    expect(await store.get(s.url)).toEqual({ type: "token", token });
    expect(k.calls.here).toBe(here); // this process's connection isn't tried again
    expect(k.calls.fresh).toBe(3);
  });

  test("a sign-in an earlier fontego kept there is noted the first time it is read; signing out forgets it", async () => {
    const { k, items, store } = standIn();
    items.set(s.url, JSON.stringify({ type: "token", token }));
    const raw = join(home, "fontego/config.json");
    const config = JSON.parse(await Bun.file(raw).text());
    writeFileSync(raw, JSON.stringify({ ...config, keychain: undefined }));
    expect(store.kept!(s.url)).toBe(false);
    await connect({ alias: "here", store }, env());
    expect(store.kept!(s.url)).toBe(true);
    await store.delete(s.url);
    expect(store.kept!(s.url)).toBe(false);
    k.locked = true;
    expect((await errorOf(connect({ alias: "here", store }, env())))!.code).toBe("not_logged_in");
  });

  test("a set while it is locked says so, for the person to unlock it", async () => {
    const { k, store } = standIn();
    k.locked = true;
    const e = (await errorOf(store.set(s.url, { type: "token", token })))!;
    expect([e.code, e.message]).toEqual([KEYCHAIN_UNAVAILABLE, "The system keychain can't be used now: Cannot create an item in a locked collection (code: 2)."]);
  });

  test("a watch started while it is locked waits, says so once, and syncs once it opens", async () => {
    const { k, store } = standIn();
    await store.set(s.url, { type: "token", token });
    k.locked = true;
    const dir = tempDir("fontego-keychain-watch-");
    const state = newState(s.url, "kc", "Ana");
    await saveState(dir, state);
    const conn = await connect({ alias: "here", store }, env());
    const errors: string[] = [];
    const events: string[] = [];
    const engine = new SyncEngine(dir, conn.client, state);
    const w = new Watcher(engine, conn.client, { debounceMs: 100, safetyMs: 300, onError: (e) => errors.push(e.message), onEvent: (m) => events.push(m) });
    await w.start(); // it doesn't leave
    mkdirSync(join(dir, "notes"));
    writeFileSync(join(dir, "notes/boot.md"), "written before the keychain opened\n");
    await Bun.sleep(700);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((m) => m.includes("keychain"))).toBe(true);
    expect(events.filter((m) => m.startsWith("live events lost"))).toEqual([]); // the round says it, not the stream too
    k.locked = false;
    const t0 = Date.now();
    let synced = false;
    while (!synced && Date.now() - t0 < 10_000) {
      await Bun.sleep(100);
      synced = (await s.call(token, "GET", "/v1/workspaces/kc/files/notes/boot.md")).status === 200;
    }
    await w.stop();
    rmSync(dir, { recursive: true, force: true });
    expect(synced).toBe(true);
  });
});
