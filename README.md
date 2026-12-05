# Dripper

English | [日本語](docs/README.ja.md)

A Nostr client that extracts only the posts you want to read from noisy timelines.
Just as a coffee dripper extracts only the good parts from the grounds, Dripper keeps only the global and hashtag posts that match your "Recipes" (filters).

- Scoring runs entirely in your browser (no server or paid API needed)
- The more 👍/👎 you give, the better your Recipes fit your taste
- You can publish trained Recipes on Nostr and share them with others
- **Your data stays only in your browser** (Dripper's server stores nothing)

## Contents

- [Your data stays in your browser](#your-data-stays-in-your-browser)
- [Terms](#terms)
- [Getting started](#getting-started)
- [The screen](#the-screen)
- [Creating a Recipe](#creating-a-recipe)
- [Training a Recipe (👍/👎 and learning)](#training-a-recipe-and-learning)
- [Threshold and accuracy](#threshold-and-accuracy)
- [Picks (timeline of chosen people)](#picks-timeline-of-chosen-people)
- [Account (login)](#account-login)
- [Publishing and sharing Recipes](#publishing-and-sharing-recipes)
- [Choosing a Brewer](#choosing-a-brewer)
- [Using Laya (advanced)](#using-laya-advanced)
- [Settings](#settings)
- [Exporting data](#exporting-data)
- [For developers](#for-developers)
- [Deploying](#deploying)
- [Testing status](#testing-status)
- [Security and privacy](#security-and-privacy)
- [Licenses](#licenses)

## Your data stays in your browser

Dripper has no server that holds user data. The Dripper site only serves the app itself (HTML, JavaScript, WebAssembly).
Receiving posts, scoring, learning, and rendering all happen inside your browser.

```
[Dripper site]  Only serves the app. No login, no database, no analytics
        │ loaded once
        ▼
[Your browser]  Receives, scores, learns, and renders everything here. Data is stored only here
        │                         │
        ▼                         ▼
[Nostr relays]              [Model hosts]
 the ones you configured     Hugging Face etc. (only to download Brewer models)
```

### What is stored only in your browser

| Data | Where | Sent to a server? |
|---|---|---|
| Settings and Recipes | This browser (localStorage) | No (a Recipe goes to Nostr only when you "publish" it) |
| 👍/👎 and the text of those posts | This browser (localStorage) | No. Not included even when you publish a Recipe (it would reveal whose posts you disliked) |
| Learned scoring weights | Browser memory | No (only the weights are included when you publish a Recipe) |
| Secret key (when not using an extension) | This browser (password-encrypted in localStorage) | No. The decrypted key lives only in memory |
| Brewer models | This browser (Cache Storage, OPFS) | No (only downloaded) |
| What you read and what was scored | Browser memory | No. Gone when you close the page |

### Who Dripper talks to

- **Nostr relays** (only the ones you configured): to receive posts and profiles. It sends only when you follow someone, save your profile, or publish a Recipe; these are public by nature on Nostr.
- **Model hosts** (Hugging Face etc.): to download Brewer models. After the first time, the copy saved in your browser is used.
- **`/v1/systemone`** (only if you choose it): sends post text to that server for scoring. Don't choose it if you want everything to stay in the browser.

Dripper never connects to relay hints written inside posts (so others can't collect viewers' IP addresses), and sends no Referer.

### What this design gives you

- **Nothing to leak from the operator**: there is no user data on the server, so none can leak from it.
- **Works even if the operator disappears**: the app is static files, so anyone can host it again (just upload the `dist/` from `bun run build`).
- **Bring your own model**: even a large model like Laya can be saved only in your own browser (see below). It doesn't affect anyone else.

### When your data can be lost (important)

In exchange for not storing anything on a server, **your browser is the only place your data lives**. If the browser deletes it, Dripper has no way to bring it back.

What matters most is **your 👍/👎 records and settings (including Recipes)**. Learned weights are not saved; they are rebuilt from your 👍/👎 and Recipe examples every time you press "Start". So losing the 👍/👎 records means learning starts over.

| Situation | What is lost |
|---|---|
| Clearing **cookies and site data** in the browser | Everything (settings, 👍/👎, encrypted secret key, saved models) |
| Clearing only **cached images and files** | Nothing (some browsers may drop downloaded Brewer models, which are fetched again next time) |
| **Safari** (iPhone, iPad, Mac) when you **don't open the site for 7 days** | Everything may be deleted (Safari's tracking prevention; sites added to the Home Screen are exempt) |
| The device runs low on storage | The browser may delete it automatically (see "Asking the browser to keep it" below) |
| Closing a private window | Everything |
| Dripper moves to a **different domain (URL)** | The old domain's data isn't visible from the new one (looks lost) |
| Extensions or a "clear site data on close" setting | Everything |
| Dripper updates (a new version is published) | Nothing (older settings formats are migrated) |

#### Differences between browsers

The browser decides when data is deleted and how much can be stored. Browsers handle a site's data **as a whole**, so **settings (including Recipes), 👍/👎, the encrypted secret key, and saved models are all treated the same**: they are deleted together, and if "keep" is granted, they are all protected together. The main differences:

| Browser | May it delete data automatically? | Asking to keep data (`persist()`) | Notes |
|---|---|---|---|
| **Chrome / Edge** (desktop, Android) | When storage runs low, data of rarely used sites may be deleted | Decided automatically without asking you (frequently visited, bookmarked, or installed sites are more likely to be allowed) | Large storage (several GB or more, depending on free disk space) |
| **Firefox** | When storage runs low, data of rarely used sites may be deleted | **Asks you** whether to allow the site to store data. If allowed, it isn't deleted automatically | Choose "Allow" when asked |
| **Safari** (Mac) | **May delete everything if you don't open the site for 7 days** (tracking prevention). May also delete when storage runs low | Rarely allowed | If you go 7+ days between uses, always keep a backup |
| **iPhone / iPad** (Safari, and other browsers such as Chrome) | Same as Safari (browsers on iPhone/iPad run on the same engine as Safari) | More likely to be allowed when added to the Home Screen, which also exempts it from the 7-day rule | Share → "Add to Home Screen" is recommended |
| Private / incognito windows in any browser | Everything is deleted when closed | Not available | Use a normal window except for trying things out |

Other browser-specific notes:

- **Saving the Laya model** (writing to OPFS) works in recent Chrome / Edge / Firefox / Safari. In browsers without support, such as older Safari, Settings says so and saving is disabled ("Load from a URL every time" still works).
- Saving about 934MB needs free disk space. When importing from a folder, Dripper checks the space first and shows an error if there isn't enough (when saving from a URL, running out of space midway fails the save, and the partial copy is never used).
- These behaviors come from each browser's own rules and may change with browser updates. In every browser, **keeping a backup is the reliable option**.

What Dripper does:

- **Asking the browser to keep it**: when you create data worth keeping (your first 👍/👎, pressing "Save" in Settings, restoring a backup, or saving the Laya model), Dripper asks the browser to keep the site's data even when storage runs low (`navigator.storage.persist()`). It never asks just because you opened the page (so Firefox doesn't pop up a prompt on load). The browser decides whether to allow it (Firefox may ask you). Even if allowed, data is still lost by clearing site data or by Safari's 7-day rule above.
- **Warning when saving fails**: if storage is full and saving fails, Dripper shows a warning.

What you can do:

- **Export a backup now and then**: "Backup (JSON)" in "Settings" → "Data" writes your settings (including Recipes) and 👍/👎 to a file. If data is lost, or on another browser, load it with "Restore from a backup" (see "[Exporting data](#exporting-data)").
- **Publish your Recipes**: a published Recipe (hypothesis, examples, learned weights) stays on Nostr relays and can be imported again. The list of posts you gave 👍/👎 to is not published.
- **Keep your secret key somewhere else too**: if you don't use an extension, store the backup (ncryptsec) shown at creation together with your password somewhere safe.

Also:

- **Each device and browser is separate**. There is no sync (it would mean storing your data on a server). To move to another PC or browser, export a backup and load it there with "Restore from a backup".

## Terms

| Term | Meaning |
|---|---|
| **Recipe** | A filter. 1 Recipe = 1 timeline (tab). Made of a hypothesis, examples, hashtags, and a threshold |
| **Grind** | Cheap pre-filtering before scoring (selected language only, minimum length, skip replies, mutes, skip bots, etc.) |
| **Brewer** | The scorer that judges whether a post matches a Recipe. Swappable |
| **noul** | The score a Brewer outputs (0–1): "the probability that this post satisfies the Recipe's hypothesis" |
| **Threshold** | Only posts with a noul at or above this are shown in the tab |
| **Picks** | A timeline of chosen people's posts, newest first, without scoring |

## Getting started

### On the public site

Just open the page and it starts (unless you turned off auto-start in Settings).

1. The first time, the Brewer's model (~120MB) is downloaded. After that, the copy cached in your browser is used.
2. A "Coffee" Recipe is included from the start, so you can watch coffee posts being extracted.
3. To make your own Recipe, add one under "Recipes" in the "Settings" tab.

### On your own PC

You need [Bun](https://bun.sh/).

```bash
bun install      # install dependencies
bun run dev      # open http://localhost:5173
```

To check it the same way as production:

```bash
bun run build && bun run preview   # open http://localhost:4173
```

## The screen

```
Dripper  Running: Xenova/multilingual-e5-small (wasm/q8) | received 380 / … / avg 19ms     [Stop]
 Picks (120)   ☕ Coffee   ☕ Bitcoin   Settings
```

- **Status at the top**: the Brewer's state, plus counts of received posts, posts dropped by Grind, queued and scored posts, and time per post. Errors appear in red.
- **Start / Stop**: start or stop connecting to relays and scoring.
- **Tabs**: Picks, one tab per Recipe, and Settings.

### A Recipe tab

```
Threshold  loose ━━━━●━━━ strict  [0.60]   18 shown
[●] Show all   [●] Sort by score                 Learning 👍12 👎8
───────────────────────────────────────────────
Precision 72%   Recall 45%          [Use suggested 0.50]
```

- **Threshold**: change it with the slider or by typing a number. "N shown" updates live while you drag or type.
- **Show all**: also shows posts below the threshold, dimmed (posts you marked 👎 can be checked here too).
- **Sort by score**: sorts by score instead of newest first.
- **Learning status**: "Learning", "Not trained", "Imported model", or "No learning", with your 👍/👎 counts.
- **Precision / Recall**: a rough measure of accuracy (see below).
- **Auto-update**: while running, posts that pass the threshold are added automatically. At the top of the list they appear right away; while you're reading further down they are held back so your place doesn't shift, and a "↑ N new" button appears. Press it or scroll back to the top to show them (Picks works the same way).

### Post cards

- URLs in the text are links; images are shown when you click "image" (you can also show them right away in Settings).
- Quotes (nostr:nevent etc.) are shown as the quoted post in a box.
- Buttons at the bottom right: **Follow** (only when logged in and not yet following), **Mute**, **👍**, **👎**.

## Creating a Recipe

"Settings" → "Recipes" → "+ Add Recipe". Each Recipe is one card.

| Field | How to write it |
|---|---|
| **Name** | The name shown on the tab |
| **Hypothesis** | Write **a statement that can be judged true or false about a post**. Not a request.<br>✗ "Collect technical posts about Bitcoin"<br>✓ "This post contains technical content about Bitcoin L1 or L2 (Lightning, etc.)." |
| **Examples** (one per line) | Sample posts you'd like to see. They guide scoring from the start |
| **Hashtags** | Past posts with these tags are fetched too (space-separated). Posts fetched by tag are scored and shown only in the Recipes that list that tag |
| **Enabled / disabled** | The toggle at the top left. Disable a Recipe to pause it without deleting it |

Finally, press "Save" at the bottom of the Settings screen.

**Tips**
- Be specific in the hypothesis. "Concrete technical content about programming or software development" beats "technology".
- Two or three examples help accuracy from the start.
- For rare topics (e.g. Bitcoin L2 tech), adding hashtags brings in more material.

## Training a Recipe (👍/👎 and learning)

Press 👍 (matches) or 👎 (doesn't match) on a post card.

- Posts marked **👍** stay visible regardless of their score.
- Posts marked **👎** disappear from the tab immediately (shown dimmed only with "Show all").
- With the embedding Brewer, it retrains automatically 2 seconds after you press, and scores of similar posts change too.

Learning stages (embedding Brewer):

| Status | Meaning |
|---|---|
| **Not trained** | Fewer than 3 👍 or 3 👎. Scored by "closeness" to the hypothesis and examples |
| **Learning** | At least 3 👍 and 3 👎. A small classifier is trained in your browser (training takes tens of milliseconds) |
| **Imported model** | Scored by a trained model someone else published. Once you have 3 👍 and 3 👎, it retrains starting from that model |

**Tips**
- Mark 👎 on posts that are "on topic but unwanted" (price talk, scheduled bot posts, etc.) and it learns the quality boundary too.
- Trends start to show at around 10–20 each of 👍 and 👎.
- For bots, muting them or turning on "Skip bots" in Settings is faster.

## Threshold and accuracy

Once you have at least 5 👍/👎 (including at least one 👍), accuracy appears at the top of the tab.

| Metric | Meaning | To raise it |
|---|---|---|
| **Precision** | Share of shown posts that you marked 👍 | Raise the threshold (stricter) |
| **Recall** | Share of 👍 posts that passed the threshold and were shown | Lower the threshold (looser) |

Colors: 70% or more is green, 40–70% orange, under 40% red. When another threshold gives a better balance of both, a "Use suggested …" button appears.

- With a learning Brewer (embeddings), accuracy uses the score at the time you pressed 👍/👎 (scores after training would look too good).
- With non-learning Brewers (Laya etc.), the rated posts are rescored by the current Brewer. This lets you compare Brewers using the same 👍/👎.

## Picks (timeline of chosen people)

Shows chosen people's posts, newest first, without scoring. "Settings" → "Picks".

- **Show follows of the logged-in account**: when on, the people you follow appear in Picks.
- **Add the follow lists of**: everyone followed by the people you add here also appears in Picks. You can add several npubs at once, separated by spaces.
- People you "Follow" from a Recipe tab are added to Picks right away.

Follow lists are refetched every time you press "Start", so new follows are picked up automatically.

## Account (login)

You don't need to log in just to read. Publishing Recipes, following, and editing your profile require logging in. "Settings" → "Account".

| Method | Details |
|---|---|
| **Log in with an extension (recommended)** | Signing is delegated to a NIP-07 extension such as nos2x or Alby. Dripper never sees your secret key |
| **Create a new key** | For a throwaway account to try things out. Choose a password; the key is saved encrypted |
| **Enter a secret key** | Paste an `nsec` or `ncryptsec`. It is saved encrypted with a password |

When using a key directly:
- The secret key is saved in your browser **encrypted with a password using NIP-49 (ncryptsec)**. It is never saved in plain text.
- When signing (publishing, following, etc.), you're asked for the password the first time in a session.
- "Lock" clears the key from memory.
- "Backup (ncryptsec)" lets you copy the encrypted key. Keep it with your password and you can use it in other clients.
- If you import an ncryptsec made by another app with weak settings, it is re-encrypted at the recommended strength with the same password.
- **For your main key, log in with an extension.**

"Edit profile" lets you set your name, about, avatar image, and Lightning address (where zaps go). It fetches your current profile first and rewrites only the fields you edit, so fields set in other clients are kept.

## Publishing and sharing Recipes

### Publishing

On a Recipe's card, under "Publish on Nostr" → "Publish".

- Publishes the name, hypothesis, examples, hashtags, threshold, and the **trained model** (when the embedding Brewer is running and you have at least 3 👍 and 3 👎).
- **The list of posts you rated 👍/👎 is not published** (it would reveal whose posts you disliked).
- The environment it was built with (which Brewer and model) is included too.
- After publishing, the address (`nostr:naddr…`) is copied to your clipboard. Open it in your usual client to zap it, etc.
- Once published, the button becomes "**Update**", which overwrites it. "**Unpublish**" withdraws it (copies others already imported can't be removed).

### Importing

"Settings" → "Published Recipes" → "Search relays".

- Each Recipe shows **whether it works as-is in your setup** (filter with "Only show ones that work as-is in your setup").
- "Import" adds it to your Recipes (then press "Save").
- With a trained model, it works well from the start, and your own 👍/👎 tune it further.
- "Copy address (for zaps)" copies the address for zapping the author.

## Choosing a Brewer

"Settings" → "Brewer (scorer)".

| Brewer | Speed | Learning | Good for |
|---|---|---|---|
| **Embeddings + learn from examples** (recommended) | ~20ms per post | Learns on the fly in your browser | Topic filtering that adapts to your 👍/👎. ~120MB on first run |
| **Laya** | 1s+ per post | None (👍/👎 are used to measure accuracy and for training data export) | A judgment-only model. You prepare the ~934MB model yourself (see below) |
| **NLI (mDeBERTa)** | 300–500ms per post | None | Logical relations between sentences. Weak at judgments that need domain knowledge |
| **/v1/systemone (HTTP)** | Depends on the server | None | Asks a server such as TypeSafe Jev (official), laya-serve, or ollaya |

- Changing the Brewer or scoring method changes the score scale, so already-scored posts are rescored.
- Under "Advanced" you can change the model name, device (auto / GPU / CPU), dtype, etc. The GPU is used when WebGPU with fp16 support is available.
- `/v1/systemone` only accepts `https://` or your own PC (`http://localhost` etc.). The API key is stored in this browser and is sent only to the server it was entered for; if you point the Base URL at another server, re-enter the key.
- Relays must be `wss://` (unencrypted `ws://` is allowed only for `localhost`).

## Using Laya (advanced)

Laya is an open model trained, like TypeSafe Jev, to "make a judgment and return a probability". It runs in the browser via [@r4ai/laya-web](https://github.com/r4ai/laya-web). You need to convert the model yourself.

### 1. Convert the model

You need [uv](https://docs.astral.sh/uv/).

```bash
git clone --depth 1 https://github.com/r4ai/laya-web.git
cd laya-web
uv run python scripts/export_model.py --output ~/laya-model
```

- Downloads the original model (`convaiinnovations/laya-multilingual`, ~644MB) from Hugging Face, plus dependencies such as PyTorch (CPU).
- The output is ~934MB (`config.json` / `model.onnx` / `model.onnx.data` / `embeddings.f16.bin` / `tokenizer/`). Uses about 1.6GB of disk in total.
- Fails if the output directory already exists (it never overwrites).
- Conversion uses PyTorch, so it can't run in the browser. Once converted, the model runs in the browser alone, even on the public site.

### 2. Put the model in your browser

"Settings" → "Brewer" → "Laya" → "Model source".

| Source | When available | Details |
|---|---|---|
| **Model saved in this browser (recommended)** | Always (including the public site) | Save it once with "Import from a folder" or "Save from the URL above" below. After that it loads without any network access |
| **Load from a URL every time** | Always | Enter the URL of a model hosted on Hugging Face etc. Nothing is saved, so ~934MB is downloaded every time you press "Start" |
| **Dev server on this PC** | Only when running on your own PC (opened at `localhost`) | Uses `models/laya/` served by the dev server. For another folder, start with `LAYA_MODEL_DIR=/path/to/laya bun run dev` |

**Saving the model in this browser**

- **Import from a folder**: pick the folder from step 1 (the one with `config.json`, or its parent). The files are only copied into this browser; they are never sent to Dripper's server or anywhere else. No network access happens.
- **Save from the URL above**: downloads once from the "Model URL" and saves it. e.g. `https://huggingface.co/<user>/<repo>/resolve/main/`

About the saved model:

- It is stored in the browser's per-site storage (OPFS). Other sites and other people can't see it. Even on the same site, Laya works only in the browser of the person who saved the model.
- When importing, file sizes are checked against `config.json`. Cancelled or failed saves are never used.
- It uses about 934MB. Dripper asks the browser to keep it, but the browser may still remove it when storage runs low; just import it again.
- To remove it, press "Delete the saved model". Clearing the browser's site data also removes it.

### 3. Training Laya

Laya can't be trained in the browser. Collect 👍/👎 and export them via "Data" → "Training data (JSONL)" to get data for training with Python locally (no training script yet).

## Settings

| Section | Contents |
|---|---|
| **Language** | Display language (日本語 / English). On first visit, Japanese if your browser's language is Japanese, otherwise English |
| **Account** | Login and profile editing (see above) |
| **Recipes** | Create, edit, and publish Recipes (see above) |
| **Published Recipes** | Find and import other people's Recipes (see above) |
| **Picks** | Who appears in Picks (see above) |
| **Brewer (scorer)** | The Brewer type and its settings |
| **Grind (pre-filter)** | Only posts in the selected language / Skip replies / Skip bots / Minimum length / Muted words / Muted people / Max queue size |
| **Display** | Start automatically when the page opens (on your very first visit, nothing connects until you press "Start" once) / Show images right away |
| **Relays** | Relays to connect to / Hashtag lookback time |
| **Data** | Exports, delete all 👍/👎, reset settings |

- "Only posts in the selected language" filters by the language chosen under "Language". For Japanese: posts containing kana or kanji. For English: Latin-script posts containing common English words (the / and / is, etc.) at a certain rate (Spanish, German, etc. are mostly excluded). Turn it off to score posts in all languages.
- The sample Recipe and relays on first visit also follow the language ("コーヒー" and Japanese relays for Japanese; "Coffee" and international relays for English).
- "Skip bots" excludes accounts that declare themselves bots in their profile, or have "bot" in their name.
- Loading an image reveals your IP address to the image's server. By default, only images you click are loaded.

## Exporting data

"Settings" → "Data". Only exports that fit the current Brewer are shown.

| Export | Contents | Available with |
|---|---|---|
| **Training data (JSONL)** | One 👍/👎 per line. Useful for training Laya etc. later | All |
| **Trained models (JSON)** | Each Recipe's trained model (weights and bias) and the embedding model name | Embeddings (only while running) |
| **Backup (JSON)** | All settings (including Recipes) and 👍/👎. Can be loaded with "Restore from a backup" | All |

### Restoring from a backup

"Settings" → "Data" → "Restore from a backup" loads a backup you exported. Use it when data was lost, or to move to another PC or browser.

- **👍/👎 and Recipes are merged with what you have**. Anything that exists on only one side is always kept, so restoring never deletes anything. For the same Recipe the backup wins; for 👍/👎 on the same post the newer one wins.
- **Other settings** (relays, Grind, Brewer, etc.) are replaced by the backup.
- **New places Dripper would connect to** (relays, scoring server, or model locations not in your current settings) are listed in the confirmation before restoring. If someone else gave you the backup, check for unfamiliar destinations before loading it.
- Loading the same backup twice gives the same result.
- The page reloads after restoring.

**Not included** in backups:

| Not included | Why, and what to do instead |
|---|---|
| Secret key | Dangerous if the file leaks. If you don't use an extension, keep the backup (ncryptsec) shown at creation and your password somewhere else |
| API key (`/v1/systemone`) | Same reason. After restoring, the key already in this browser keeps working (if the backup points to a different server, you'll need to enter the key again) |
| Laya model | Too large (~934MB). Import it again |

Backup files contain the text of posts you gave 👍/👎 to. Don't share them.

Each line of the training data looks like:

```json
{"recipe":"Coffee","recipe_id":"ab12cd34","state":"post text (with quotes expanded)","question":{"type":"noul","instructions":"This post is about coffee…"},"label":1}
```

`label` is 👍=1 / 👎=0.

## For developers

```
src/
  core/              Pure logic (no DOM, network, or storage). All safety decisions and validation of others' data live here
    policy.ts        Allow/deny rules for URLs, relays, DOM attributes, passwords, ncryptsec
    text.ts          Cleaning, splitting, quotes, language detection
    follow.ts        Whether a follow list may be overwritten (never with an older version)
    profile.ts       Reading and updating profiles (keeps fields Dripper doesn't edit)
    recipe.ts        Reading and writing published Recipes
    learn.ts         Embedding Brewer training and scoring, validation of imported models
    pipeline.ts      Grind, the brew queue, and its limits
    settings.ts      Default settings and reading saved data (migration)
    eval.ts          Accuracy (precision / recall)
    backup.ts        Backup export / restore (merged with current data)
    feed.ts          Timeline auto-update (shows "N new" while you're reading further down)
    laya-files.ts    Rules for saving the Laya model in the browser (required files, size checks)
    keys.ts / types.ts
  ui/dom.ts          h(), which builds UI elements (attribute rules come from core/policy)
  ui/laya-panel.ts   The "Model saved in this browser" panel in Settings
  main.ts            UI and overall flow (decisions are delegated to core)
  i18n.ts            Display language (strings are written side by side as t("日本語", "English"))
  nostr.ts           Relay I/O and key management / signing only
  store.ts           localStorage access only
  brew/              Brewers (run inside Web Workers)
    embed.*          Embeddings + in-browser learning
    laya.*           Laya (laya-store.ts saves the model in the browser via OPFS)
    nli.*            NLI
    systemone.ts     /v1/systemone (HTTP)
    worker-brewer.ts Shared Worker messaging
    ort-local.ts     Where transformers.js loads its runtime and models from
tests/                   Property-based tests (fast-check). arch.test.ts checks the layering rules against the source
scripts/check-nip49.ts   NIP-49 (key encryption) check
scripts/check-lang.ts    Check for "Only posts in the selected language"
scripts/check-guards.ts  Safety checks (API key destination, signature checks, password length, relay URLs)
```

```bash
bun run typecheck   # type check
bun run test        # property-based tests (tests/, fast-check) + scripts/check-*.ts (no network)
bun run build       # production build (dist/)
```

Brewer input and output follow TypeSafe Jev's `/v1/systemone` format (returns the probability that a `noul` question holds).

## Deploying

Serve the `dist/` folder produced by `bun run build`.

- **Also send the CSP as a server header**: `index.html` includes a CSP meta tag, but a meta CSP only applies to the page, not to the Brewers' Web Workers. Also, blocking embedding in other sites (`frame-ancestors`) only works as a header. Send these headers from your server:
  ```
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' wss: https: http://localhost:* http://127.0.0.1:* http://[::1]:*; img-src 'self' https: data: blob:; style-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  ```
- **The Laya model is not included**: users who want Laya on the public site import the converted model into their own browser, or set a URL (see above). Laya's runtime is included in `dist/ort/`.
- **Watch the per-file size limit**: some runtime wasm files exceed 25MB (up to ~28MB). Hosts with a per-file limit (Cloudflare Pages: 25MiB) can't serve them as is.

## Testing status

This is a personal project, and some parts have not been verified. To be upfront about it:

**Covered by automated tests (`bun run test`)**

- Logic that doesn't touch the network or the screen (`src/core/`): scoring, learning, follow-list safety checks, publishing and importing Recipes, backups, URL safety checks, and how UI elements are built. Most of it uses property-based tests (fast-check) that generate many inputs automatically.
- The tests themselves are checked by deliberately breaking the code and confirming they fail (lightweight mutation testing).
- Layer rules (which files may touch the network, storage, or the DOM) and the absence of dangerous patterns.

**Checked in a browser**

- The basic flow (Start → scoring → posts in a Recipe tab → "N new"), in one browser on the developer's machine.

**Not yet verified**

- **Other browsers**: not run on Firefox, Safari, or iPhone / iPad. The "[Differences between browsers](#differences-between-browsers)" table is based on each browser's published behavior, not on testing.
- **Asking the browser to keep data** (`navigator.storage.persist()`): whether Firefox shows its prompt, and whether each browser grants it.
- **Saving the Laya model in the browser**: importing a folder, saving from a URL, loading the saved model offline, and running out of space.
- **Restoring a backup** in a real browser, including the confirmation dialog.
- **Data eviction** by the browser when storage runs low.

If you find a bug, please open an Issue (include your browser and OS).

## Security and privacy

- When using a key directly, it is saved encrypted with a password (NIP-49), and the decrypted key is kept only in memory.
- Post text, names, etc. are always displayed as text, never interpreted as HTML. Line breaks and control characters in names are removed.
- Relay hints written in posts are not connected to (to prevent collecting viewers' IP addresses).
- Scoring happens in your browser; post contents are not sent to external servers (except when you choose `/v1/systemone`).
- Follow lists are fetched fresh, one person is added, and then saved. If only an older version than one seen before, or one with fewer people, can be fetched, saving is stopped or you're asked to confirm (the newest timestamp seen is stored per account).
- Profiles are fetched as the newest version among responding relays, and only the fields you edit are rewritten. If all relays return an old version, recent changes made in another client may be lost. If the profile can't be fetched, you're warned before saving.
- To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Licenses

Dripper is released under the [MIT License](LICENSE).

Third-party software bundled in the built site, and their notices, are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (also copied into `dist/`). In short:

- [@r4ai/laya-web](https://github.com/r4ai/laya-web): Apache-2.0
- Laya model ([convaiinnovations/laya-multilingual](https://huggingface.co/convaiinnovations/laya-multilingual)): Apache-2.0 (downloaded at run time, not bundled)
- Icons: based on thumbs-up / thumbs-down / volume-x from [Lucide](https://lucide.dev/) (ISC)
