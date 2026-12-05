# Kcal Budget server

[English](#english) · [Česky](#česky)

## English

Your own server for the Kcal Budget iPhone app. It is a small Cloudflare Worker that sends a meal
photo or description to Claude (Anthropic) and returns the calorie and protein estimate. You run it
for yourself and your family; every phone you invite uses it.

**It costs your own money.** Every estimate is billed to your Anthropic API key (about 1-3 US cents per
meal). The Cloudflare free plan is enough for the Worker.

You need:
- a Cloudflare account (free): https://dash.cloudflare.com/sign-up
- an Anthropic API key with a **monthly spend limit**: https://console.anthropic.com (Settings > Limits)
- a computer with Node.js 20 or newer and git

### Quick path: Claude Code

In the app open Settings > Meal evaluation (AI) > Family server > "I want my own server", copy the instructions and
paste them into Claude Code on your computer. It walks you through everything below. You type the
API key into your own terminal, never into the chat.

### Manual path

```sh
git clone --branch server-v1 https://github.com/padak/kcal-budget-server ~/kcal-budget-server
cd ~/kcal-budget-server/proxy
npm ci
npx wrangler login
node scripts/setup.mjs                                                # creates the Worker, then asks for the key
npx wrangler secret put ANTHROPIC_API_KEY --name kcal-budget-server   # paste the key when asked
node scripts/setup.mjs                                                # tests the server, saves the QR code
open ~/.kcal-budget-server/kcal-budget-server-setup.png               # macOS; scan it with the iPhone camera
```

`setup.mjs` makes an access token, deploys the Worker, tests it, and saves the setup link and its
QR code in `~/.kcal-budget-server/` (only on your computer). Scan the QR code with the iPhone camera
to set up the app. The QR code is saved as a file only; add `--show-qr` to also print it in your
terminal (only when nobody records your screen or terminal). Use `--name <name>` for a different
Worker name (then also in the secret command).

`setup.mjs` changes only a Worker it can prove is yours: one it created, one with nothing deployed
yet, or one that answers `/health` like this server (pass its address with `--url`). For any other
Worker with the same name it stops without changing anything; pick another name with `--name`.

**Anyone who has the link or QR code can use your server and spend your Anthropic credit.** Share it
only with your family.

### Update, rotate, remove

- Update: `git fetch --tags && git checkout <new tag>` (or `git pull`), then `npm ci` and `node scripts/setup.mjs` again. The link stays the same.
- Rotate the access token (lost phone, leaked link): `node scripts/setup.mjs --rotate`. Every phone then needs the new QR code.
- Remove: `npx wrangler delete --name kcal-budget-server`, delete `~/.kcal-budget-server/`, and revoke the API key in the Anthropic console.

## Česky

Vlastní server pro iPhone appku Kcal Budget. Je to malý Cloudflare Worker, který pošle fotku nebo
popis jídla Claudovi (Anthropic) a vrátí odhad kalorií a bílkovin. Provozuješ ho pro sebe a rodinu;
používá ho každý telefon, který pozveš.

**Platíš ho ze svého.** Každý odhad jde na tvůj Anthropic API klíč (zhruba 1–3 americké centy za jídlo).
Na Worker stačí bezplatný tarif Cloudflare.

Potřebuješ:
- účet Cloudflare (zdarma): https://dash.cloudflare.com/sign-up
- Anthropic API klíč s **měsíčním limitem útraty**: https://console.anthropic.com (Settings > Limits)
- počítač s Node.js 20 nebo novějším a gitem

### Rychlá cesta: Claude Code

V appce otevři Nastavení > Vyhodnocení jídla (AI) > Rodinný server > „Chci vlastní server“, zkopíruj instrukce
a vlož je do Claude Code na počítači. Provede tě vším níže. API klíč píšeš do vlastního terminálu,
nikdy do chatu.

### Ruční cesta

```sh
git clone --branch server-v1 https://github.com/padak/kcal-budget-server ~/kcal-budget-server
cd ~/kcal-budget-server/proxy
npm ci
npx wrangler login
node scripts/setup.mjs                                                # vytvoří Worker a pak si řekne o klíč
npx wrangler secret put ANTHROPIC_API_KEY --name kcal-budget-server   # klíč vlož, až se zeptá
node scripts/setup.mjs                                                # otestuje server, uloží QR kód
open ~/.kcal-budget-server/kcal-budget-server-setup.png               # Mac; naskenuj fotoaparátem iPhonu
```

`setup.mjs` vytvoří přístupový token, nasadí Worker, otestuje ho a uloží odkaz pro nastavení i jeho
QR kód do `~/.kcal-budget-server/` (jen na tvém počítači). QR kód naskenuj fotoaparátem iPhonu
a appka se nastaví. QR kód se ukládá jen do souboru; s `--show-qr` ho skript vypíše i do terminálu
(jen když ti nikdo nenahrává obrazovku ani terminál). Jiné jméno Workeru zvolíš přes `--name <jméno>`
(pak i v příkazu pro klíč).

`setup.mjs` mění jen Worker, o kterém umí dokázat, že je tvůj: ten, který sám vytvořil, ten, na kterém
ještě nic není nasazené, nebo ten, který na `/health` odpovídá jako tento server (adresu předáš přes
`--url`). U jiného Workeru se stejným jménem skončí a nic nezmění; zvol jiné jméno přes `--name`.

**Kdo má odkaz nebo QR kód, může tvůj server používat a utrácet tvůj Anthropic kredit.** Sdílej ho
jen s rodinou.

### Aktualizace, nový token, odstranění

- Aktualizace: `git fetch --tags && git checkout <nový tag>` (nebo `git pull`), pak `npm ci` a znovu `node scripts/setup.mjs`. Odkaz zůstane stejný.
- Nový přístupový token (ztracený telefon, uniklý odkaz): `node scripts/setup.mjs --rotate`. Každý telefon pak potřebuje nový QR kód.
- Odstranění: `npx wrangler delete --name kcal-budget-server`, smaž `~/.kcal-budget-server/` a zruš API klíč v Anthropic konzoli.

---

This repository is generated from the Kcal Budget app repository; changes go there.
`ai-contract/` holds the prompt and the response schema shared with the app.
