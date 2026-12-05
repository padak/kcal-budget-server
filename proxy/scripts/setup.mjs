#!/usr/bin/env node
// Sets up (or updates) your own Kcal Budget server on Cloudflare Workers and makes the setup
// link + QR code for the iPhone app. Safe to re-run. Run inside proxy/ after `npm ci`:
//
//   node scripts/setup.mjs [--name <worker-name>] [--rotate] [--url <address>] [--show-qr]
//
// It talks to Cloudflare only through wrangler, and to the deployed server only for /health
// and the smoke test. It changes a Worker only after proving it is ours. The access token goes
// to wrangler on stdin and is saved only in ~/.kcal-budget-server/ (mode 600); the QR code is
// a file there and reaches the terminal only with --show-qr. The logic lives in setup-lib.mjs.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { run } from "./setup-lib.mjs";

const proxyDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const windows = process.platform === "win32";

/** Runs `npx wrangler ...` in proxy/, non-interactive (stdin is a pipe), output captured. */
function wrangler(args, { input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(windows ? "npx.cmd" : "npx", ["wrangler", ...args], {
      cwd: proxyDir,
      shell: windows,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => resolve({ code: 1, stdout, stderr: stderr + String(e) }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

const code = await run(process.argv.slice(2), {
  wrangler,
  fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) }),
  readFile: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  mkdirPrivate: (path) => {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  },
  // Created with mode 600; chmod again in case the file existed with wider permissions.
  writeSecretFile: (path, data) => {
    writeFileSync(path, data, { mode: 0o600 });
    chmodSync(path, 0o600);
  },
  moveSecretFile: (from, to) => {
    renameSync(from, to);
    chmodSync(to, 0o600);
  },
  homeDir: homedir(),
  randomToken: () => randomBytes(32).toString("base64url"),
  now: () => new Date().toISOString(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  qrTerminal: (text) => QRCode.toString(text, { type: "terminal", small: true }),
  qrPng: (text) => QRCode.toBuffer(text, { type: "png", margin: 2, scale: 8 }),
  out: (line) => console.log(line),
});
process.exit(code);
