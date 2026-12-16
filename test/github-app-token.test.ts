import { afterEach, beforeEach, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { repoOf } from "../src/github-app-token.ts";

const program = path.join(import.meta.dir, "..", "scripts", "github-app-token");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

let home: string;
let server: ReturnType<typeof Bun.serve>;
let asked: string[];
/** Repos the app is installed for, and how long a minted token lasts. */
let installed: Set<string>;
let lifetimeMs: number;
let minted: number;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-app-token-"));
  writeFileSync(path.join(home, "app.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
  asked = [];
  installed = new Set(["acme/app"]);
  lifetimeMs = 60 * 60 * 1000;
  minted = 0;
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      asked.push(`${req.method} ${url.pathname}`);
      const [head, body, signature] = (req.headers.get("authorization") ?? "").replace("Bearer ", "").split(".");
      const claims = JSON.parse(Buffer.from(body ?? "", "base64url").toString());
      const signed = createVerify("RSA-SHA256").update(`${head}.${body}`).verify(publicKey, signature ?? "", "base64url");
      if (!signed || claims.iss !== "42") return new Response("bad jwt", { status: 401 });
      const installation = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname);
      if (installation) return installed.has(installation[1] ?? "") ? Response.json({ id: 7 }) : new Response("", { status: 404 });
      if (req.method === "POST" && url.pathname === "/app/installations/7/access_tokens") {
        expect(await req.json()).toEqual({ permissions: { contents: "read" } });
        minted++;
        return Response.json({ token: `ghs_${minted}`, expires_at: new Date(Date.now() + lifetimeMs).toISOString() });
      }
      return new Response("", { status: 500 });
    },
  });
});
afterEach(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

// Async, since the fake API answers on this process's event loop.
const token = async (url: string, env: Record<string, string> = {}) => {
  const child = Bun.spawn([program, url], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PROCTOR_GITHUB_APP_ID: "42",
      PROCTOR_GITHUB_APP_KEY: path.join(home, "app.pem"),
      PROCTOR_GITHUB_API: `http://localhost:${server.port}`,
      PROCTOR_REMOTE_CACHE: home,
      ...env,
    },
  });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, status };
};

test("repoOf reads https, ssh and scp-style URLs, and only for its host", () => {
  expect(repoOf("https://github.com/acme/app.git")).toEqual({ owner: "acme", repo: "app" });
  expect(repoOf("https://x-access-token@github.com/acme/app")).toEqual({ owner: "acme", repo: "app" });
  expect(repoOf("git@github.com:acme/app.git")).toEqual({ owner: "acme", repo: "app" });
  expect(repoOf("ssh://git@github.com:22/acme/app.git/")).toEqual({ owner: "acme", repo: "app" });
  expect(repoOf("git@gitlab.com:acme/app.git")).toBeUndefined();
  expect(repoOf("/srv/git/app.git")).toBeUndefined();
});

test("prints a token, and the same one again until it is near expiry, kept in a file only its owner reads", async () => {
  const url = "git@localhost:acme/app.git";
  const first = await token(url);
  expect(first.stderr).toBe("");
  expect(first.stdout).toBe("ghs_1\n");
  expect((await token(url)).stdout).toBe("ghs_1\n");
  expect(asked).toEqual(["GET /repos/acme/app/installation", "POST /app/installations/7/access_tokens"]);
  expect(statSync(path.join(home, "github-app-tokens.json")).mode & 0o777).toBe(0o600);
  expect(readFileSync(path.join(home, "github-app-tokens.json"), "utf8")).toContain("ghs_1");
});

test("a token with under 5 minutes left is replaced", async () => {
  lifetimeMs = 4 * 60 * 1000;
  expect((await token("https://localhost/acme/app")).stdout).toBe("ghs_1\n");
  expect((await token("https://localhost/acme/app")).stdout).toBe("ghs_2\n");
});

test("prints nothing for a repo the app isn't installed for, or one on another host, and asks once an hour", async () => {
  const other = await token("https://localhost/acme/other.git");
  expect(other.status).toBe(0);
  expect(other.stdout).toBe("");
  expect((await token("https://localhost/acme/other.git")).stdout).toBe("");
  expect((await token("https://github.com/acme/app.git")).stdout).toBe("");
  expect(asked).toEqual(["GET /repos/acme/other/installation"]);
});

test("a key GitHub refuses fails with its answer, so proctor falls back to the remote's credentials", async () => {
  const res = await token("https://localhost/acme/app", { PROCTOR_GITHUB_APP_ID: "41" });
  expect(res.status).toBe(1);
  expect(res.stdout).toBe("");
  expect(res.stderr).toContain("GitHub answered 401");
});
