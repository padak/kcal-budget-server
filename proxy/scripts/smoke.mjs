// Usage: node scripts/smoke.mjs <url> <token>   (or PROXY_URL / PROXY_TOKEN env vars)
// Sends a text-only estimate request and prints the result and latency.
const url = process.argv[2] ?? process.env.PROXY_URL;
const token = process.argv[3] ?? process.env.PROXY_TOKEN;
if (!url || !token) {
  console.error("usage: node scripts/smoke.mjs <url> <token>");
  process.exit(2);
}

const body = {
  mode: "new",
  text: "Dvě vejce a krajíc chleba s máslem",
  logged_at: new Date().toISOString(),
  favorites: [],
  recent: [],
};

const t0 = performance.now();
const res = await fetch(new URL("/v1/estimate", url), {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify(body),
});
const ms = Math.round(performance.now() - t0);
console.log(`HTTP ${res.status} in ${ms} ms`);
console.log(JSON.stringify(await res.json(), null, 2));
process.exit(res.ok ? 0 : 1);
