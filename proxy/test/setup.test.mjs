// scripts/setup.mjs logic with fake wrangler, HTTP and files: nothing here talks to Cloudflare.
import { describe, expect, it } from "vitest";
import {
  buildSetupLink,
  DEFAULT_NAME,
  encodeComponent,
  parseArgs,
  parseSecretNames,
  parseWorkersDevURL,
  redact,
  run,
} from "../scripts/setup-lib.mjs";

const HOME = "/home/u";
const DIR = `${HOME}/.kcal-budget-server`;
const URL_ = "https://kcal-budget-server.acme.workers.dev";
const TOKEN = "Tq9xNEW_token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OLD = "old_token-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

describe("setup link: identical to Shared/SetupInvite.swift (same vectors in SetupInviteTests)", () => {
  it("encodes only unreserved characters as they are", () => {
    expect(buildSetupLink("https://kcal-budget-server.example.workers.dev", "tok_en-1.~")).toBe(
      "saucer://setup?u=https%3A%2F%2Fkcal-budget-server.example.workers.dev&t=tok_en-1.~",
    );
    expect(buildSetupLink("https://a.example/p?x=1&y=2#f", "a+b/c=d%e!*()'é")).toBe(
      "saucer://setup?u=https%3A%2F%2Fa.example%2Fp%3Fx%3D1%26y%3D2%23f&t=a%2Bb%2Fc%3Dd%25e%21%2A%28%29%27%C3%A9",
    );
  });

  it("uses uppercase hex and encodes every non-ASCII byte", () => {
    expect(encodeComponent("ž ~")).toBe("%C5%BE%20~");
  });

  it("rejects what the app would reject", () => {
    expect(() => buildSetupLink("http://x.workers.dev", "t")).toThrow();
    expect(() => buildSetupLink("not a url", "t")).toThrow();
    expect(() => buildSetupLink(URL_, "")).toThrow();
    expect(() => buildSetupLink(URL_, "a b")).toThrow();
    expect(() => buildSetupLink(URL_, "x".repeat(513))).toThrow();
  });
});

describe("arguments", () => {
  it("defaults the name and reads --name, --name=, --rotate, --show-qr and --url", () => {
    expect(parseArgs([])).toEqual({ name: DEFAULT_NAME, rotate: false, help: false, showQr: false, url: null });
    expect(parseArgs(["--name", "my-kcal", "--rotate", "--show-qr"])).toEqual({ name: "my-kcal", rotate: true, help: false, showQr: true, url: null });
    expect(parseArgs(["--name=abc1"]).name).toBe("abc1");
    expect(parseArgs(["--url", `${URL_}/`]).url).toBe(URL_);
    expect(parseArgs(["--name", "fam", "--url=https://fam.acme.workers.dev"]).url).toBe("https://fam.acme.workers.dev");
  });

  it("--url must be this Worker's workers.dev address", () => {
    for (const bad of ["https://other.acme.workers.dev", "http://kcal-budget-server.acme.workers.dev", "https://evil.example/https://kcal-budget-server.acme.workers.dev", ""]) {
      expect(() => parseArgs(["--url", bad]), bad).toThrow(/--url/);
    }
  });

  it("refuses unknown flags and names wrangler would not take (or that escape the state folder)", () => {
    expect(() => parseArgs(["--token", "x"])).toThrow(/unknown/);
    expect(() => parseArgs(["--name"])).toThrow();
    for (const bad of ["", "-x", "x-", "Upper", "../etc", "a/b", "a".repeat(64)]) {
      expect(() => parseArgs(["--name", bad])).toThrow(/invalid Worker name/);
    }
  });
});

describe("wrangler output", () => {
  it("reads secret names, with or without noise around the JSON", () => {
    expect(parseSecretNames('[{"name":"ANTHROPIC_API_KEY","type":"secret_text"}]')).toEqual(["ANTHROPIC_API_KEY"]);
    expect(parseSecretNames('banner\n[\n {"name":"A"},{"name":"B"}\n]\n')).toEqual(["A", "B"]);
    expect(parseSecretNames("[]")).toEqual([]);
    expect(parseSecretNames("oops")).toBeNull();
  });

  it("finds this Worker's workers.dev address only", () => {
    const out = "Uploaded kcal-budget-server (3.1 sec)\nDeployed kcal-budget-server triggers\n  https://kcal-budget-server.acme.workers.dev\nCurrent Version ID: 1";
    expect(parseWorkersDevURL(out, "kcal-budget-server")).toBe(URL_);
    expect(parseWorkersDevURL("https://other.acme.workers.dev", "kcal-budget-server")).toBeNull();
  });

  it("redacts raw and URL-encoded secrets", () => {
    expect(redact("a SECRET b", ["SECRET"])).toBe("a <redacted> b");
    expect(redact("t=a%2Bb", ["a+b"])).toBe("t=<redacted>");
  });
});

/**
 * A fake world: Cloudflare (secrets, deployments), the deployed server and the local files.
 * By default the Worker exists, holds only ANTHROPIC_API_KEY and was deployed before by
 * someone: setup has no proof that it is ours. Tests add the proof they are about.
 */
function world({
  loggedIn = true,
  secrets = ["ANTHROPIC_API_KEY"],
  files = {},
  serverToken = null,
  estimateStatus = 200,
  workerMissing = false,
  deployments = [{ id: "d1", source: "wrangler" }],
  health = { status: 200, body: { ok: true, contract: 1 } },
} = {}) {
  const w = {
    files: { ...files },
    writes: [],
    moves: [],
    calls: [],
    /** Every state write and Cloudflare change, in order. */
    timeline: [],
    out: [],
    secrets: [...secrets],
    serverToken,
    workerMissing,
    deployments,
    health,
    healthCalls: [],
    deploys: 0,
  };
  w.deps = {
    homeDir: HOME,
    now: () => "2026-12-05T00:00:00.000Z",
    sleep: async () => {},
    randomToken: () => TOKEN,
    out: (line) => w.out.push(String(line)),
    readFile: (p) => w.files[p] ?? null,
    mkdirPrivate: () => {},
    writeSecretFile: (p, data) => {
      w.files[p] = typeof data === "string" ? data : `<png ${data.length}>`;
      w.writes.push(p);
      w.timeline.push(`write ${p}`);
    },
    moveSecretFile: (from, to) => {
      w.files[to] = w.files[from];
      delete w.files[from];
      w.moves.push([from, to]);
    },
    qrTerminal: async () => "<qr>",
    qrPng: async (text) => Buffer.from(text),
    wrangler: async (args, opts = {}) => {
      w.calls.push({ args, input: opts.input });
      const [cmd, sub] = args;
      if (cmd === "whoami") return { code: loggedIn ? 0 : 1, stdout: loggedIn ? JSON.stringify({ email: "x@y.z", accounts: [{ id: w.accountId ?? "acc-1" }] }) : "", stderr: "" };
      if (cmd === "secret" && sub === "list") {
        if (w.workerMissing) return { code: 1, stdout: "", stderr: "This Worker does not exist on your account. [code: 10007]" };
        return { code: 0, stdout: JSON.stringify(w.secrets.map((name) => ({ name, type: "secret_text" }))), stderr: "" };
      }
      if (cmd === "deployments" && sub === "list") {
        if (w.deployments === "error") return { code: 1, stdout: "", stderr: "There are no deployments for this Worker." };
        return { code: 0, stdout: JSON.stringify(w.deployments.map((d) => ({ ...d, author_email: "x@y.z" }))), stderr: "" };
      }
      if (cmd === "secret" && sub === "put") {
        w.timeline.push("put");
        w.workerMissing = false; // wrangler creates a draft Worker for a new name
        if (!w.secrets.includes(args[2])) w.secrets.push(args[2]);
        w.serverToken = opts.input;
        return { code: 0, stdout: "Success! Uploaded secret PROXY_TOKEN", stderr: "" };
      }
      if (cmd === "deploy") {
        w.timeline.push("deploy");
        w.deploys++;
        w.workerMissing = false;
        w.health = { status: 200, body: { ok: true, contract: 1 } };
        return { code: 0, stdout: `Uploaded ${args[2]}\n  https://${args[2]}.acme.workers.dev\nCurrent Version ID: abc`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const respond = (status, body) => ({ status, json: async () => body });
      if (path === "/health") {
        w.healthCalls.push(url);
        if (w.health === "offline") throw new Error("ENOTFOUND");
        return respond(w.health.status, w.health.body);
      }
      const auth = init.headers.authorization;
      if (!auth || auth !== `Bearer ${w.serverToken}`) return respond(401, { error: "unauthorized" });
      w.estimateBody = JSON.parse(init.body);
      if (estimateStatus !== 200) return respond(estimateStatus, { error: "upstream_error" });
      return respond(200, { is_food: true, total: { kcal: 143, protein_g: 12, carbs_g: 1, fat_g: 10 } });
    },
  };
  return w;
}

const printed = (w) => w.out.join("\n");
const STATE = `${DIR}/${DEFAULT_NAME}.json`;
const LINK = `${DIR}/${DEFAULT_NAME}-setup.txt`;
const PNG = `${DIR}/${DEFAULT_NAME}-setup.png`;
const secretFiles = [STATE, LINK, PNG];
const mutated = (w) => w.calls.some((c) => c.args[0] === "deploy" || c.args[1] === "put");
/** A Worker the user just made with `secret put` and nothing deployed: provably free to use. */
const fresh = (opts = {}) => world({ deployments: [], ...opts });

describe("setup run", () => {
  it("first run on a new name: creates the Worker, then asks for the key; second run finishes", async () => {
    const w = world({ workerMissing: true, secrets: [] });
    expect(await run(["--name", "fam-kcal"], w.deps)).toBe(3);
    expect(w.timeline[0]).toBe(`write ${DIR}/fam-kcal.json`); // the ownership record comes first
    expect(w.calls.find((c) => c.args[1] === "put").args).toEqual(["secret", "put", "PROXY_TOKEN", "--name", "fam-kcal"]);
    expect(w.deploys).toBe(1);
    expect(printed(w)).toContain("npx wrangler secret put ANTHROPIC_API_KEY --name fam-kcal");
    expect(printed(w)).toContain("console.anthropic.com");
    expect(w.estimateBody).toBeUndefined();
    expect(w.writes).not.toContain(`${DIR}/fam-kcal-setup.txt`);
    expect(printed(w)).not.toContain(TOKEN);

    w.secrets.push("ANTHROPIC_API_KEY"); // the user, in their own terminal
    w.out = [];
    w.deps.randomToken = () => "should-not-be-used";
    expect(await run(["--name", "fam-kcal"], w.deps)).toBe(0);
    expect(printed(w)).toContain("This computer set up this Worker before.");
    expect(w.files[`${DIR}/fam-kcal-setup.txt`]).toBe(buildSetupLink("https://fam-kcal.acme.workers.dev", TOKEN) + "\n");
    expect(printed(w)).not.toContain(TOKEN);
  });

  it("fresh Worker: token on stdin only, deploy under the chosen name, smoke test, link + QR saved", async () => {
    const w = fresh();
    expect(await run([], w.deps)).toBe(0);
    expect(printed(w)).toContain("The Worker has nothing deployed yet.");

    const put = w.calls.find((c) => c.args[0] === "secret" && c.args[1] === "put");
    expect(put.args).toEqual(["secret", "put", "PROXY_TOKEN", "--name", DEFAULT_NAME]);
    expect(put.input).toBe(TOKEN);
    for (const c of w.calls) expect(c.args.join(" ")).not.toContain(TOKEN);
    expect(w.calls.find((c) => c.args[0] === "deploy").args).toEqual(["deploy", "--name", DEFAULT_NAME]);
    expect(w.timeline.slice(0, 3)).toEqual([`write ${STATE}`, "put", "deploy"]);

    expect(w.estimateBody.text).toBe("2 vejce");
    expect(w.files[LINK]).toBe(buildSetupLink(URL_, TOKEN) + "\n");
    expect(JSON.parse(w.files[STATE])).toMatchObject({ name: DEFAULT_NAME, token: TOKEN, url: URL_ });
    expect(new Set(w.writes)).toEqual(new Set(secretFiles));

    const text = printed(w);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(encodeComponent(TOKEN));
    expect(text).not.toContain("saucer://");
    expect(text).not.toContain("kcalbudget://");
    expect(text).not.toContain("x@y.z");
    expect(text).toMatch(/spend your Anthropic credit/);
    expect(text).toMatch(/--rotate/);
    expect(text).toMatch(/git pull/);
    expect(text).toMatch(/wrangler delete --name kcal-budget-server/);
  });

  it("wrangler's documented 'no deployments' error also counts as nothing deployed", async () => {
    const w = fresh({ deployments: "error" });
    expect(await run([], w.deps)).toBe(0);
  });

  it("never prints the token even when wrangler echoes it back", async () => {
    const w = fresh();
    const real = w.deps.wrangler;
    w.deps.wrangler = async (args, opts) => {
      const r = await real(args, opts);
      return args[0] === "deploy" ? { ...r, stdout: r.stdout + `\nleak ${TOKEN} ${encodeComponent(TOKEN)}` } : r;
    };
    expect(await run([], w.deps)).toBe(0);
    expect(printed(w)).not.toContain(TOKEN);
  });

  // Regression (review P1): the QR code is the credential; it used to be printed on any TTY.
  it("QR code goes to the PNG only; the terminal gets it only with --show-qr", async () => {
    const w = fresh();
    expect(await run([], w.deps)).toBe(0);
    expect(w.out).not.toContain("<qr>");
    expect(printed(w)).toContain(PNG);
    expect(w.files[PNG]).toBeDefined();

    const s = fresh();
    expect(await run(["--show-qr"], s.deps)).toBe(0);
    expect(s.out).toContain("<qr>");
  });

  it("re-run keeps the token, redeploys and rebuilds the same link", async () => {
    const w = fresh();
    await run([], w.deps);
    const link = w.files[LINK];
    w.deps.randomToken = () => "should-not-be-used";
    w.deployments = [{ id: "d1" }];
    w.calls = [];
    expect(await run([], w.deps)).toBe(0);
    expect(w.calls.some((c) => c.args[1] === "put")).toBe(false);
    expect(w.deploys).toBe(2);
    expect(w.files[LINK]).toBe(link);
  });

  it("--rotate makes and uploads a new token", async () => {
    const state = JSON.stringify({ name: DEFAULT_NAME, token: OLD, url: URL_, account: "acc-1" });
    const w = world({ secrets: ["ANTHROPIC_API_KEY", "PROXY_TOKEN"], serverToken: OLD, files: { [STATE]: state } });
    expect(await run(["--rotate"], w.deps)).toBe(0);
    expect(w.serverToken).toBe(TOKEN);
    expect(w.files[LINK]).toContain(TOKEN);
    expect(printed(w)).not.toContain(TOKEN);
    expect(printed(w)).not.toContain(OLD);
  });

  it("not logged in: tells the user to run wrangler login and changes nothing", async () => {
    const w = world({ loggedIn: false });
    expect(await run([], w.deps)).toBe(1);
    expect(printed(w)).toContain("npx wrangler login");
    expect(w.calls.map((c) => c.args[0])).toEqual(["whoami"]);
    expect(w.writes).toEqual([]);
  });

  it("a Worker with other secrets is someone else's: never overwritten", async () => {
    const w = fresh({ secrets: ["ANTHROPIC_API_KEY", "DATABASE_URL"] });
    expect(await run([], w.deps)).toBe(1);
    expect(printed(w)).toMatch(/different Worker/);
    expect(mutated(w)).toBe(false);
  });

  // Regression (review P1): an unrelated Worker with only ANTHROPIC_API_KEY used to be overwritten.
  describe("an existing Worker is changed only with proof that it is ours", () => {
    const refused = (w) => {
      expect(mutated(w)).toBe(false);
      expect(w.writes).toEqual([]);
      expect(printed(w)).toContain(`node scripts/setup.mjs --name ${DEFAULT_NAME}-kcal`);
      expect(printed(w)).toContain("--url https://kcal-budget-server.<your-subdomain>.workers.dev");
      expect(printed(w)).toMatch(/Nothing was changed/);
      expect(printed(w)).not.toContain("x@y.z");
    };

    it("deployed, no local state, no known address: refused", async () => {
      const w = world();
      expect(await run([], w.deps)).toBe(1);
      refused(w);
      expect(w.healthCalls).toEqual([]);
    });

    it("deployed, and the given address does not answer our /health: refused", async () => {
      for (const health of [
        { status: 404, body: { error: "not_found" } },
        { status: 200, body: { ok: false } },
        { status: 200, body: { ok: true, version: "2.0" } },
        { status: 200, body: { status: "ok" } },
        { status: 500, body: null },
        "offline",
      ]) {
        const w = world({ health });
        expect(await run(["--url", URL_], w.deps), JSON.stringify(health)).toBe(1);
        refused(w);
        expect(w.healthCalls).toEqual([`${URL_}/health`]);
      }
    });

    it("a state file for another Worker name is no proof", async () => {
      const w = world({ files: { [STATE]: JSON.stringify({ name: "something-else", token: OLD }) } });
      expect(await run([], w.deps)).toBe(1);
      expect(mutated(w)).toBe(false);
    });

    it("our /health shape at the given address (with or without contract) is proof", async () => {
      for (const body of [{ ok: true }, { ok: true, contract: 1 }]) {
        const w = world({ health: { status: 200, body } });
        expect(await run(["--url", URL_], w.deps)).toBe(0);
        expect(printed(w)).toContain("answers /health like a Saucer server");
      }
    });

    it("the address from the local state file is used for the /health proof", async () => {
      const state = JSON.stringify({ name: DEFAULT_NAME, url: URL_, account: "acc-1" });
      const w = world({ files: { [STATE]: state }, health: { status: 200, body: { ok: true } } });
      expect(await run([], w.deps)).toBe(0);
      expect(w.healthCalls[0]).toBe(`${URL_}/health`);
    });

    it("an existing Worker with only the key but nothing deployed is set up", async () => {
      const w = fresh();
      expect(await run([], w.deps)).toBe(0);
      expect(w.calls.find((c) => c.args[0] === "deployments").args).toEqual(["deployments", "list", "--name", DEFAULT_NAME, "--json"]);
    });
  });

  it("Worker has a token this computer does not know: asks for --rotate instead of replacing it", async () => {
    const w = world({ secrets: ["ANTHROPIC_API_KEY", "PROXY_TOKEN"], serverToken: OLD });
    expect(await run(["--url", URL_], w.deps)).toBe(1);
    expect(printed(w)).toContain("--rotate");
    expect(w.serverToken).toBe(OLD);
    expect(w.deploys).toBe(0);
  });

  it("a failed estimate fails the run, with the server's error code only", async () => {
    const w = fresh({ estimateStatus: 502 });
    expect(await run([], w.deps)).toBe(1);
    expect(printed(w)).toMatch(/HTTP 502 \(upstream_error\)/);
    expect(w.writes).not.toContain(LINK);
  });

  it("a saved token the server does not accept: smoke test says to rotate", async () => {
    const state = JSON.stringify({ name: DEFAULT_NAME, token: OLD, account: "acc-1" });
    const w = world({ secrets: ["ANTHROPIC_API_KEY", "PROXY_TOKEN"], serverToken: "different", files: { [STATE]: state } });
    expect(await run([], w.deps)).toBe(1);
    expect(printed(w)).toMatch(/--rotate/);
    expect(printed(w)).not.toContain(OLD);
  });

  it("failed token upload restores the previous state file", async () => {
    const state = JSON.stringify({ name: DEFAULT_NAME, token: OLD, url: URL_, account: "acc-1" });
    const w = world({ secrets: ["ANTHROPIC_API_KEY", "PROXY_TOKEN"], serverToken: OLD, files: { [STATE]: state } });
    const real = w.deps.wrangler;
    w.deps.wrangler = async (args, opts) => (args[1] === "put" ? { code: 1, stdout: "", stderr: "network" } : real(args, opts));
    expect(await run(["--rotate"], w.deps)).toBe(1);
    expect(w.files[STATE]).toBe(state);
    expect(w.deploys).toBe(0);
  });

  // Regression (review round 2): a state file written under another Cloudflare account proved
  // ownership of a same-named Worker in the account now logged in.
  it("a state file from another Cloudflare account proves nothing", async () => {
    const state = JSON.stringify({ name: DEFAULT_NAME, token: OLD, url: URL_, account: "acc-1" });
    const w = world({ secrets: ["ANTHROPIC_API_KEY"], deployments: [{ id: "d1" }], files: { [STATE]: state } });
    w.accountId = "acc-2";
    expect(await run([], w.deps)).toBe(1);
    expect(mutated(w)).toBe(false);
    expect(w.healthCalls).toEqual([]);
    expect(printed(w)).not.toContain(OLD);
  });

  // Regression (review P2): --rotate could not get past a damaged state file.
  describe("damaged state file", () => {
    const damaged = `{"name":"${DEFAULT_NAME}","token":"${OLD}","url":"${URL_}"`; // cut off mid-write
    const aside = `${STATE}.corrupt-2026-12-05T00-00-00-000Z`;

    it("without --rotate: stops, points to --rotate, leaves the file alone", async () => {
      const w = world({ secrets: ["ANTHROPIC_API_KEY", "PROXY_TOKEN"], files: { [STATE]: damaged } });
      expect(await run([], w.deps)).toBe(1);
      expect(printed(w)).toContain("--rotate");
      expect(w.files[STATE]).toBe(damaged);
      expect(w.moves).toEqual([]);
      expect(mutated(w)).toBe(false);
      expect(printed(w)).not.toContain(OLD);
    });

    // A damaged file cannot say which Cloudflare account it belongs to, so the address must be typed.
    it("with --rotate and --url: moves it aside and finishes with a new token", async () => {
      const w = world({ secrets: ["ANTHROPIC_API_KEY", "PROXY_TOKEN"], serverToken: OLD, files: { [STATE]: damaged } });
      expect(await run(["--rotate", "--url", URL_], w.deps)).toBe(0);
      expect(w.moves).toEqual([[STATE, aside]]);
      expect(w.files[aside]).toBe(damaged);
      expect(w.healthCalls[0]).toBe(`${URL_}/health`);
      expect(w.serverToken).toBe(TOKEN);
      expect(JSON.parse(w.files[STATE])).toMatchObject({ name: DEFAULT_NAME, token: TOKEN, url: URL_ });
      expect(printed(w)).toContain(aside);
      expect(printed(w)).not.toContain(TOKEN);
    });

    it("with --rotate, a non-object JSON counts as damaged too, and ownership is still required", async () => {
      const w = world({ files: { [STATE]: "[]" }, health: { status: 404, body: {} } });
      expect(await run(["--rotate"], w.deps)).toBe(1);
      expect(w.moves).toEqual([[STATE, aside]]);
      expect(mutated(w)).toBe(false);
    });
  });
});
