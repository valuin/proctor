#!/usr/bin/env node
// A PROCTOR_REMOTE_TOKEN command: prints a read-only GitHub token for the app installation that
// holds the repo (so it reads every repo there), for a remote to fetch with and store no credential.
//
//   github-app-token <repo url>
//
// It signs in as a GitHub App with the app's private key, which stays on this machine, and prints
// an installation token that can read code and lasts an hour. A token is kept and printed again
// until it has 5 minutes left. It prints nothing (and exits 0) when the repo isn't on GitHub or the
// app isn't installed for it, and exits 1 when GitHub refuses.
//
//   PROCTOR_GITHUB_APP_ID   the app's ID (required)
//   PROCTOR_GITHUB_APP_KEY  its private key file (default: ~/.config/proctor/github-app.pem)
//   PROCTOR_GITHUB_API      API to ask (default: https://api.github.com), for GitHub Enterprise
//   PROCTOR_REMOTE_CACHE    folder for the kept tokens, which proctor sets for remote programs
import { createSign } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as v from "valibot";

import { configOf } from "./config.ts";
import { readJson, writeAtomic } from "./store.ts";

/** A token is printed again until it has this long left; a fetch needs far less. */
const SPARE_MS = 5 * 60 * 1000;
/** A repo the app isn't installed for is not asked about again for this long. */
const MISSING_MS = 60 * 60 * 1000;

/** The owner and name of a GitHub repo URL (https, ssh or scp style), or undefined when `url` isn't on `host`. */
export function repoOf(url: string, host = "github.com"): { owner: string; repo: string } | undefined {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!match || match[1] !== host || !match[2] || !match[3]) return undefined;
  return { owner: match[2], repo: match[3] };
}

/**
 * A JSON Web Token that signs in as the app for 9 minutes. `now` is in seconds; it is backdated a
 * minute, since GitHub refuses one issued in its future.
 */
function appJwt(appId: string, key: string, now: number): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: appId })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(key, "base64url")}`;
}

/** Installations looked up per repo (no `id`: not installed), and tokens minted per installation. */
const Kept = v.object({
  installations: v.record(v.string(), v.object({ id: v.optional(v.number()), at: v.number() })),
  tokens: v.record(v.string(), v.object({ token: v.string(), expiresAt: v.number() })),
});

async function main(url: string, env: NodeJS.ProcessEnv): Promise<string> {
  const config = configOf(env);
  const appId = config.PROCTOR_GITHUB_APP_ID;
  if (!appId) throw new Error("PROCTOR_GITHUB_APP_ID is not set");
  const api = config.PROCTOR_GITHUB_API.replace(/\/$/, "");
  // GitHub Enterprise serves its API from its own host; github.com's is api.github.com.
  const apiHost = new URL(api).hostname;
  const host = apiHost === "api.github.com" ? "github.com" : apiHost;
  const target = repoOf(url, host);
  if (!target) return "";

  const file = path.join(config.PROCTOR_REMOTE_CACHE ?? path.join(tmpdir(), "proctor-remote"), "github-app-tokens.json");
  const kept = readJson(file, Kept) ?? { installations: {}, tokens: {} };
  const save = () => writeAtomic(file, JSON.stringify(kept), { mode: 0o600 });

  const now = Date.now();
  const keyFile = config.PROCTOR_GITHUB_APP_KEY ?? path.join(homedir(), ".config", "proctor", "github-app.pem");
  const jwt = () => appJwt(appId, readFileSync(keyFile, "utf8"), Math.floor(now / 1000));
  const ask = (method: string, route: string, body?: object) =>
    fetch(`${api}${route}`, {
      method,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${jwt()}`, "x-github-api-version": "2022-11-28" },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });

  const slug = `${target.owner}/${target.repo}`;
  let installation = kept.installations[slug];
  if (!installation || (!installation.id && now - installation.at > MISSING_MS)) {
    const res = await ask("GET", `/repos/${slug}/installation`);
    if (res.status !== 404 && !res.ok) throw new Error(`GitHub answered ${res.status} for ${slug}'s installation`);
    installation = { ...(res.ok && { id: ((await res.json()) as { id: number }).id }), at: now };
    kept.installations[slug] = installation;
    save();
  }
  if (!installation.id) return "";

  const held = kept.tokens[installation.id];
  if (held && held.expiresAt - now > SPARE_MS) return held.token;
  const res = await ask("POST", `/app/installations/${installation.id}/access_tokens`, { permissions: { contents: "read" } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for a token`);
  const { token, expires_at } = (await res.json()) as { token: string; expires_at: string };
  kept.tokens[installation.id] = { token, expiresAt: Date.parse(expires_at) };
  save();
  return token;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = process.argv[2];
  if (!url) {
    process.stderr.write("usage: github-app-token <repo url>\n");
    process.exit(2);
  }
  main(url, process.env).then(
    (token) => void (token && process.stdout.write(`${token}\n`)),
    (error: unknown) => {
      process.stderr.write(`github-app-token: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
