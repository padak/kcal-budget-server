// Logic of scripts/setup.mjs, kept free of real I/O so it can be tested: wrangler, HTTP,
// files, the clock and the QR renderer all come in as `deps`.
//
// Secret handling rules (checked by test/setup.test.mjs):
// - PROXY_TOKEN is generated here, sent to wrangler only on stdin, and written only to the
//   local state file and the setup-link file (both mode 600). It never goes into a command
//   argument, and every line this script prints passes through `redact`.
// - The QR code (the same credential) is a PNG file; it is printed only with --show-qr.
// - ANTHROPIC_API_KEY is never seen by this script: the user sets it with wrangler directly.
// - An existing Worker is changed only after `proveOwnership` (never someone else's Worker).

export const DEFAULT_NAME = "kcal-budget-server";
export const STATE_DIR_NAME = ".kcal-budget-server";
/** Secrets this Worker uses. A Worker with any other secret is someone else's: never touched. */
export const OWN_SECRETS = ["ANTHROPIC_API_KEY", "PROXY_TOKEN"];
export const SMOKE_MEAL = "2 vejce";

// ---- Setup link: must match Shared/SetupInvite.swift byte for byte ----

// saucer is the scheme since the Saucer rename; the app still accepts kcalbudget:// links.
const URL_SCHEME = "saucer";
const LINK_HOST = "setup";
const MAX_URL_LENGTH = 512;
const MAX_TOKEN_LENGTH = 512;
const MAX_LINK_LENGTH = 2048;

const isUnreserved = (b) =>
  (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) ||
  b === 0x2d || b === 0x2e || b === 0x5f || b === 0x7e;

/** Percent-encodes every UTF-8 byte except A-Z a-z 0-9 - . _ ~ (uppercase hex), like SetupInvite. */
export function encodeComponent(text) {
  let out = "";
  for (const b of new TextEncoder().encode(text)) {
    out += isUnreserved(b) ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** saucer://setup?u=<url>&t=<token>, with SetupInvite's validation; throws when the app would reject it. */
export function buildSetupLink(proxyURL, token) {
  const url = proxyURL.trim();
  const t = token.trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("setup link: the server address is not a URL");
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) throw new Error("setup link: the server address must be https");
  if (url.length > MAX_URL_LENGTH) throw new Error("setup link: the server address is too long");
  if (!t || t.length > MAX_TOKEN_LENGTH || /[\s\p{Cc}]/u.test(t)) throw new Error("setup link: the token is not valid");
  const link = `${URL_SCHEME}://${LINK_HOST}?u=${encodeComponent(url)}&t=${encodeComponent(t)}`;
  if (link.length > MAX_LINK_LENGTH) throw new Error("setup link: too long");
  return link;
}

// ---- Arguments ----

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const USAGE = `Usage: node scripts/setup.mjs [--name <worker-name>] [--rotate] [--url <address>] [--show-qr]

  --name     Cloudflare Worker name (default ${DEFAULT_NAME}). Lowercase letters, digits, dashes.
  --rotate   Make a new access token. Every phone then needs the new setup link.
  --url      This Worker's https://<name>.<subdomain>.workers.dev address. Only needed when
             setup cannot tell on its own that an existing Worker is a Saucer server.
  --show-qr  Also print the QR code in this terminal. Off by default: the QR code is the
             credential, and terminals can be recorded. It is always saved as a PNG file.

Exit codes: 0 done, 3 deployed but waiting for the Anthropic API key, 2 bad arguments, 1 error.`;

/** Parses argv (without node and the script path). Returns { name, rotate, help, showQr, url } or throws. */
export function parseArgs(argv) {
  const out = { name: DEFAULT_NAME, rotate: false, help: false, showQr: false, url: null };
  const value = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--rotate") out.rotate = true;
    else if (a === "--show-qr") out.showQr = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--name") out.name = value(i++, a);
    else if (a.startsWith("--name=")) out.name = a.slice("--name=".length);
    else if (a === "--url") out.url = value(i++, a);
    else if (a.startsWith("--url=")) out.url = a.slice("--url=".length);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!NAME_RE.test(out.name)) {
    throw new Error(`invalid Worker name "${out.name}": use 1-63 lowercase letters, digits and dashes, not starting or ending with a dash`);
  }
  if (out.url !== null) {
    const url = out.url.trim().replace(/\/$/, "");
    if (parseWorkersDevURL(url, out.name) !== url) {
      throw new Error(`--url must be this Worker's address, https://${out.name}.<your-subdomain>.workers.dev`);
    }
    out.url = url;
  }
  return out;
}

// ---- Parsing wrangler output ----

/** Secret names from `wrangler secret list --format json`; null when the output is not that list. */
export function parseSecretNames(stdout) {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start < 0 || end < start) return null;
  try {
    const list = JSON.parse(stdout.slice(start, end + 1));
    if (!Array.isArray(list)) return null;
    return list.map((s) => s?.name).filter((n) => typeof n === "string");
  } catch {
    return null;
  }
}

/** The Worker's workers.dev address from `wrangler deploy` output, or null. */
export function parseWorkersDevURL(output, name) {
  const re = new RegExp(`https://${name}\\.[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.workers\\.dev\\b`, "i");
  return re.exec(output)?.[0] ?? null;
}

/** Replaces the token (raw and URL-encoded) in any text that is about to be printed. */
export function redact(text, secrets) {
  let out = String(text);
  for (const s of secrets) {
    if (!s) continue;
    out = out.split(s).join("<redacted>");
    const enc = encodeComponent(s);
    if (enc !== s) out = out.split(enc).join("<redacted>");
  }
  return out;
}

// ---- The run ----

/** wrangler's answer when the Worker does not exist yet (Cloudflare API error 10007). */
const WORKER_MISSING_RE = /10007|does not exist|not found|could not be found/i;

/** The state file's object, or null when it is not a JSON object. */
function parseState(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The Cloudflare account(s) the login can reach, as a stable key ("id1,id2"), or null when
 * `wrangler whoami --json` cannot be read. The state file remembers it: a state file or an
 * address saved under another account proves nothing about a Worker in this one.
 */
export function accountKey(whoamiStdout) {
  try {
    const start = whoamiStdout.indexOf("{");
    const data = JSON.parse(whoamiStdout.slice(start));
    const ids = (Array.isArray(data.accounts) ? data.accounts : []).map((a) => a && a.id).filter((id) => typeof id === "string" && id);
    return ids.length ? [...new Set(ids)].sort().join(",") : null;
  } catch {
    return null;
  }
}

/** `{"ok":true}` (servers before the contract field) or `{"ok":true,"contract":N}`. */
export function isOurHealth(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || body.ok !== true) return false;
  const keys = Object.keys(body).sort().join(",");
  return keys === "ok" || (keys === "contract,ok" && typeof body.contract === "number");
}

/**
 * Before setup changes anything, the Worker must be provably ours. Returns the proof or null:
 *   "new"            the Worker does not exist yet (setup creates it);
 *   "state"          this computer's state file for this name holds a token (setup writes it
 *                    before its first change, so only setup can have made it);
 *   "no-deployments" the Worker exists but nothing was ever deployed to it;
 *   "health"         a known workers.dev address of this Worker answers our /health shape.
 * Cloudflare never returns secret values, so the token itself cannot be compared here; a
 * token the server does not accept fails the smoke test later (with advice to --rotate).
 * `wrangler deployments list` output includes the account e-mail: parsed, never printed.
 */
export async function proveOwnership({ name, missing, names, state, urls, account }, deps) {
  if (missing && names.length === 0) return "new";
  // The state file counts only for the same Cloudflare account it was written under.
  const sameAccount = account !== null && account !== undefined && state.account === account;
  if (sameAccount && typeof state.token === "string" && state.token && (state.name === undefined || state.name === name)) return "state";

  const deployments = await deps.wrangler(["deployments", "list", "--name", name, "--json"]);
  if (deployments.code === 0) {
    const start = deployments.stdout.indexOf("[");
    try {
      const list = JSON.parse(deployments.stdout.slice(start));
      if (start >= 0 && Array.isArray(list) && list.length === 0) return "no-deployments";
    } catch {
      // Not the JSON list: no proof from here.
    }
  } else if (/no deployments/i.test(deployments.stdout + deployments.stderr)) {
    return "no-deployments";
  }

  const candidates = [...new Set(urls.filter((u) => typeof u === "string" && parseWorkersDevURL(u, name) === u))];
  for (const url of candidates) {
    try {
      const res = await deps.fetch(new URL("/health", url).toString(), { method: "GET" });
      if (res.status === 200 && isOurHealth(await res.json())) return "health";
    } catch {
      // Unreachable or not JSON: no proof from this address.
    }
  }
  return null;
}

class Stop extends Error {
  constructor(code) {
    super(`stop ${code}`);
    this.code = code;
  }
}

/**
 * The whole setup. `deps`:
 *   wrangler(args, { input? }) -> Promise<{ code, stdout, stderr }>  (never interactive: stdin is a pipe)
 *   fetch(url, init) -> Promise<Response-like>
 *   readFile(path) -> string | null, writeSecretFile(path, data), mkdirPrivate(path),
 *   moveSecretFile(from, to)  (rename, then mode 600)
 *   homeDir, randomToken() -> string, now() -> ISO string, sleep(ms),
 *   qrTerminal(text) -> Promise<string>, qrPng(text) -> Promise<Buffer>, out(line)
 * Returns the exit code.
 */
export async function run(argv, deps) {
  const secrets = [];
  const say = (line = "") => deps.out(redact(line, secrets));
  const join = (...parts) => parts.join("/");

  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    say(`Error: ${e.message}`);
    say(USAGE);
    return 2;
  }
  if (args.help) {
    say(USAGE);
    return 0;
  }
  const { name } = args;
  const stateDir = join(deps.homeDir, STATE_DIR_NAME);
  const statePath = join(stateDir, `${name}.json`);
  const linkPath = join(stateDir, `${name}-setup.txt`);
  const pngPath = join(stateDir, `${name}-setup.png`);

  try {
    // 1. Cloudflare login. Only the exit code is used: whoami prints the account e-mail.
    const who = await deps.wrangler(["whoami", "--json"]);
    if (who.code !== 0) {
      say("You are not logged in to Cloudflare. Run this, finish the login in the browser, then run setup again:");
      say("  npx wrangler login");
      throw new Stop(1);
    }
    const account = accountKey(who.stdout);
    say("Cloudflare: logged in.");
    say(`Worker name: ${name}`);

    // 2. The Worker's secrets. A Worker with any other secret is someone else's.
    const listed = await deps.wrangler(["secret", "list", "--name", name, "--format", "json"]);
    const missing = listed.code !== 0 && WORKER_MISSING_RE.test(listed.stdout + listed.stderr);
    if (listed.code !== 0 && !missing) {
      say("Could not list the Worker's secrets:");
      say(listed.stdout + listed.stderr);
      throw new Stop(1);
    }
    const names = missing ? [] : parseSecretNames(listed.stdout);
    if (names === null) {
      say("Could not read the Worker's secret list from wrangler:");
      say(listed.stdout + listed.stderr);
      throw new Stop(1);
    }
    const foreign = names.filter((n) => !OWN_SECRETS.includes(n));
    if (foreign.length > 0) {
      say(`A Worker called "${name}" already exists and has other secrets (${foreign.join(", ")}).`);
      say("It looks like a different Worker, so nothing was changed. Pick another name:");
      say(`  node scripts/setup.mjs --name ${name}-kcal`);
      throw new Stop(1);
    }

    // 3. The local state file. A damaged one blocks the run, except with --rotate: then it is
    //    kept aside (mode 600) and the run starts over with a new token.
    deps.mkdirPrivate(stateDir);
    let stateRaw = deps.readFile(statePath);
    let state = {};
    if (stateRaw) {
      const parsed = parseState(stateRaw);
      if (parsed) {
        state = parsed;
      } else if (!args.rotate) {
        say(`The local file ${statePath} is damaged.`);
        say("Run setup again with --rotate: it keeps the damaged file aside and makes a new token (every phone then needs the new QR code):");
        say(`  node scripts/setup.mjs --name ${name} --rotate`);
        throw new Stop(1);
      } else {
        const aside = `${statePath}.corrupt-${deps.now().replace(/[:.]/g, "-")}`;
        deps.moveSecretFile(statePath, aside);
        say(`The local file ${statePath} was damaged; moved it to ${aside}.`);
        stateRaw = null;
      }
    }
    if (typeof state.token === "string") secrets.push(state.token);

    // 4. Proof that the Worker is ours, before any change to it.
    // Addresses remembered by this computer count only for the account they were saved under;
    // an address typed with --url is the user's own statement.
    const remembered = account !== null && state.account === account ? [state.url] : [];
    const proof = await proveOwnership({ name, missing, names, state, urls: [args.url, ...remembered], account }, deps);
    if (!proof) {
      say(`A Worker called "${name}" already exists in your Cloudflare account, and setup cannot confirm that it is a Saucer server`);
      say("(this computer has no setup file for it, it has been deployed before, and it does not answer /health like this server).");
      say("Nothing was changed.");
      say("- If it is a different Worker, pick another name:");
      say(`    node scripts/setup.mjs --name ${name}-kcal`);
      say("- If it is your Saucer server, run setup again with its address (Cloudflare dashboard > Workers):");
      say(`    node scripts/setup.mjs --name ${name} --url https://${name}.<your-subdomain>.workers.dev`);
      say(`- Only if you created it yourself a moment ago and nothing else uses it: npx wrangler delete --name ${name}, then run setup again.`);
      throw new Stop(1);
    }
    say(
      {
        new: "No Worker with this name yet: setup creates it.",
        state: "This computer set up this Worker before.",
        "no-deployments": "The Worker has nothing deployed yet.",
        health: "The Worker answers /health like a Saucer server.",
      }[proof],
    );

    // 5. The access token the phones use.
    const workerHasToken = names.includes("PROXY_TOKEN");
    let token = typeof state.token === "string" ? state.token : null;
    if (workerHasToken && !token && !args.rotate) {
      say("This Worker already has an access token, but this computer does not know it, so the setup link cannot be rebuilt.");
      say("Run setup again with --rotate to make a new token (phones set up with the old link will need the new one):");
      say(`  node scripts/setup.mjs --name ${name} --rotate`);
      throw new Stop(1);
    }
    if (args.rotate || !workerHasToken || !token) {
      token = deps.randomToken();
      secrets.push(token);
      // Saved before the upload: a token on the server that nobody has would be useless.
      deps.writeSecretFile(statePath, JSON.stringify({ ...state, name, token, updatedAt: deps.now() }, null, 2) + "\n");
      const put = await deps.wrangler(["secret", "put", "PROXY_TOKEN", "--name", name], { input: token });
      if (put.code !== 0) {
        if (stateRaw) deps.writeSecretFile(statePath, stateRaw);
        say("Setting the access token failed:");
        say(put.stdout + put.stderr);
        throw new Stop(1);
      }
      say(args.rotate ? "New access token set. Phones with the old link stop working." : "Access token set.");
      state = { ...state, name, token, account };
    } else {
      say("Access token: keeping the existing one.");
    }

    // 6. Deploy. wrangler's output is shown (redacted like everything else); the address is read from it.
    say("Deploying...");
    const dep = await deps.wrangler(["deploy", "--name", name]);
    say(dep.stdout + dep.stderr);
    if (dep.code !== 0) {
      say("Deploy failed (see the wrangler output above).");
      throw new Stop(1);
    }
    const url = parseWorkersDevURL(dep.stdout + "\n" + dep.stderr, name);
    if (!url) {
      say("Deployed, but no workers.dev address was found in wrangler's output.");
      say("Turn on the workers.dev route for this Worker in the Cloudflare dashboard, then run setup again.");
      throw new Stop(1);
    }
    say(`Server address: ${url}`);
    state = { ...state, url, account };
    deps.writeSecretFile(statePath, JSON.stringify({ ...state, updatedAt: deps.now() }, null, 2) + "\n");

    // 7. The Anthropic key: set by the user in their own terminal, once the Worker exists.
    if (!names.includes("ANTHROPIC_API_KEY")) {
      say("");
      say("The server is deployed, but it has no Anthropic API key yet. In a separate terminal, inside the proxy folder, run:");
      say(`  npx wrangler secret put ANTHROPIC_API_KEY --name ${name}`);
      say("and paste the key there when asked (never into a chat).");
      say("Set a monthly spend limit for the key at https://console.anthropic.com first. Then run setup again:");
      say(`  node scripts/setup.mjs --name ${name}`);
      throw new Stop(3);
    }

    // 8. Smoke test.
    await smokeTest(url, token, deps, say);

    // 9. The setup link and its QR code: files only, so the credential stays out of terminal
    //    recordings and agent transcripts unless a human asks for it with --show-qr.
    const link = buildSetupLink(url, token);
    deps.writeSecretFile(linkPath, link + "\n");
    deps.writeSecretFile(pngPath, await deps.qrPng(link));
    say("");
    say("Done. The setup link and its QR code are saved on this computer only:");
    say(`  ${linkPath}`);
    say(`  ${pngPath}`);
    say("Open the PNG on this computer and scan it with the iPhone camera (Saucer installed).");
    if (args.showQr) {
      say("QR code (--show-qr):");
      deps.out(await deps.qrTerminal(link));
    }
    say("");
    say("Important:");
    say("- Anyone who has this link or QR code can use the server and spend your Anthropic credit. Share it only with your family.");
    say(`- Lost or leaked link: node scripts/setup.mjs --name ${name} --rotate  (then every phone needs the new QR).`);
    say(`- Update the server: git pull, then npm ci and node scripts/setup.mjs --name ${name} again.`);
    say(`- Remove the server: npx wrangler delete --name ${name}  (and delete ${stateDir}).`);
    return 0;
  } catch (e) {
    if (e instanceof Stop) return e.code;
    say(`Error: ${e?.message ?? e}`);
    return 1;
  }
}

/** /health (with a short wait for a fresh deploy), 401 without the token, a real estimate with it. */
async function smokeTest(url, token, deps, say) {
  const estimateURL = new URL("/v1/estimate", url).toString();
  let health = null;
  for (let attempt = 0; attempt < 10 && !health; attempt++) {
    if (attempt > 0) await deps.sleep(3000);
    try {
      const res = await deps.fetch(new URL("/health", url).toString(), { method: "GET" });
      if (res.status === 200) health = await res.json();
    } catch {
      // A fresh workers.dev address can take a few seconds to resolve.
    }
  }
  if (!health || health.ok !== true || typeof health.contract !== "number") {
    say("Smoke test failed: /health does not answer with the contract version.");
    throw new Stop(1);
  }
  say(`Smoke test: /health OK (contract ${health.contract}).`);

  const body = JSON.stringify({ mode: "new", text: SMOKE_MEAL, logged_at: new Date().toISOString(), favorites: [], recent: [] });
  const anon = await deps.fetch(estimateURL, { method: "POST", headers: { "content-type": "application/json" }, body });
  if (anon.status !== 401) {
    say(`Smoke test failed: a request without the token got HTTP ${anon.status}, expected 401.`);
    throw new Stop(1);
  }
  say("Smoke test: request without the token is refused (401).");

  const res = await deps.fetch(estimateURL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body,
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (res.status === 401) {
    say("Smoke test failed: the server does not accept the saved token. Run setup again with --rotate.");
    throw new Stop(1);
  }
  if (res.status !== 200 || typeof payload?.total?.kcal !== "number") {
    const why = typeof payload?.error === "string" ? ` (${payload.error})` : "";
    say(`Smoke test failed: "${SMOKE_MEAL}" got HTTP ${res.status}${why}.`);
    say("Check that the Anthropic key is valid and has credit, then run setup again.");
    throw new Stop(1);
  }
  say(`Smoke test: "${SMOKE_MEAL}" estimated at ${Math.round(payload.total.kcal)} kcal.`);
}
