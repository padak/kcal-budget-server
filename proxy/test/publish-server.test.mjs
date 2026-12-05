// scripts/publish-server.sh (app repository only) run against a temporary git repository.
// Skipped in the public server repository, which does not contain the script.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/publish-server.sh");
const SECRET = "sk-test-VALUE-0123456789abcdef";
const TOKEN = "tok-VALUE-abcdef0123456789";

const dirs = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

/** A minimal app repository: tracked proxy/, ai-contract/, server-repo/, and the script. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "publish-server-"));
  dirs.push(root);
  const repo = join(root, "repo");
  const put = (path, text) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  put("scripts/publish-server.sh", readFileSync(script, "utf8"));
  chmodSync(join(repo, "scripts/publish-server.sh"), 0o755);
  put("proxy/wrangler.toml", 'name = "kcal-budget-proxy"\nmain = "src/index.ts"\n');
  put("proxy/src/index.ts", "export default {};\n");
  put("ai-contract/VERSION", "1\n");
  put("server-repo/README.md", "# server\n");
  put("server-repo/LICENSE", "MIT\n");
  cpSync(join(dirname(script), "../server-repo/.gitignore"), join(repo, "server-repo/.gitignore"));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("add", "-A");
  // Untracked local files that must never be published.
  put("proxy/.env", `ANTHROPIC_API_KEY=${SECRET}\n`);
  put("proxy/.dev.vars", `ANTHROPIC_API_KEY="${SECRET}"\nACCESS_TOKEN=${TOKEN}\n`);
  put("proxy/notes-untracked.txt", "local\n");
  put("proxy/key.pem", "-----BEGIN PRIVATE KEY-----\n");

  // grep that records its arguments: a secret must never be a command-line argument.
  const bin = join(root, "bin");
  mkdirSync(bin);
  const argLog = join(root, "grep-args.log");
  const realGrep = execFileSync("sh", ["-c", "command -v grep"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "grep"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argLog}'\nexec '${realGrep}' "$@"\n`);
  chmodSync(join(bin, "grep"), 0o755);

  const target = join(root, "out");
  const run = () =>
    spawnSync("bash", [join(repo, "scripts/publish-server.sh"), target], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
  return { repo, target, put, git, run, argLog: () => (existsSync(argLog) ? readFileSync(argLog, "utf8") : "") };
}

describe.skipIf(!existsSync(script))("scripts/publish-server.sh", () => {
  it("copies only git-tracked files and never puts secret values on a command line", () => {
    const f = fixture();
    const r = f.run();
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(f.target, "proxy/src/index.ts"))).toBe(true);
    expect(existsSync(join(f.target, "ai-contract/VERSION"))).toBe(true);
    for (const local of ["proxy/.env", "proxy/.dev.vars", "proxy/notes-untracked.txt", "proxy/key.pem"]) {
      expect(existsSync(join(f.target, local)), local).toBe(false);
    }
    expect(readFileSync(join(f.target, "proxy/wrangler.toml"), "utf8")).toContain('name = "kcal-budget-server"');
    const ignore = readFileSync(join(f.target, ".gitignore"), "utf8").split("\n");
    expect(ignore).toContain(".env*");
    expect(ignore).toContain(".dev.vars*");

    const args = f.argLog();
    expect(args).toMatch(/-f /);
    expect(args).not.toContain(SECRET);
    expect(args).not.toContain(TOKEN);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it("still finds a .dev.vars value in a tracked file, without exposing it", () => {
    const f = fixture();
    f.put("proxy/src/config.ts", `export const k = "${TOKEN}";\n`);
    f.git("add", "proxy/src/config.ts");
    const r = f.run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("proxy/src/config.ts");
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
    expect(f.argLog()).not.toContain(TOKEN);
    expect(existsSync(join(f.target, "proxy"))).toBe(false);
  });

  it("refuses tracked .env*, .dev.vars* and *.pem files", () => {
    for (const path of ["proxy/.env.example", "proxy/.dev.vars.example", "ai-contract/cert.pem"]) {
      const f = fixture();
      f.put(path, "x\n");
      f.git("add", "-f", path);
      const r = f.run();
      expect(r.status, path).toBe(1);
      expect(r.stderr).toContain(path);
      expect(existsSync(join(f.target, "proxy"))).toBe(false);
    }
  });
});
