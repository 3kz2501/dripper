// Dripper: Nostr の雑多なタイムラインから、Recipe(抽出条件)に合う投稿だけを抽出する。
//   Grind  … 安い前処理(言語・長さ・リプライ・ミュート)
//   Brew   … Brewer(差し替え式)で Recipe ごとに noul を判定
//   Cup    … Recipe ごとのタイムライン
//   Picks  … 選んだ人だけの時系列 TL(判定なし)
// 設定「ページを開いたら自動で開始する」がオン(初期値)なら、開いた時点でリレー接続とモデル取得を始める。
// オフなら、「開始」を押すまでどこにも接続しない。
//
// レイヤー:
//   core/     純粋な処理(安全の判定・他人のデータの確認・計算)。DOM・通信・保存に触れない。テストはここに集中させる
//   nostr.ts  リレーとの通信と鍵の管理だけ
//   store.ts  localStorage の読み書きだけ
//   brew/     判定器(Web Worker)
//   ui/dom.ts 画面の部品を作る h()(属性の可否は core/policy が決める)
//   main.ts   画面と全体の流れ(このファイル)。判断は core を呼び、自分では書かない
import "./style.css";
import type { Brewer, BrewerStatus } from "./brew/types";
import { EmbedBrowserBrewer } from "./brew/embed";
import { LayaBrowserBrewer } from "./brew/laya";
import { NliBrowserBrewer } from "./brew/nli";
import { SystemOneHttpBrewer } from "./brew/systemone";
import { BACKUP_MAX, makeBackup, newDestinations, parseBackup, restoreBackup } from "./core/backup";
import { evaluate } from "./core/eval";
import { feedSignature, planFeed, type FeedPlan } from "./core/feed";
import { decideFollow, followsAtStart } from "./core/follow";
import { npubOf, shortNpub, toHexPubkey } from "./core/keys";
import { clamp01 } from "./core/learn";
import {
  BoundedSet, enqueueBounded, MAX_QUEUE_LIMIT, questionFor, recipesFor as recipesForCore, takeNewest, trimOldest,
  grind, worthExpanding, type Prepared,
} from "./core/pipeline";
import { isLocalHostname, isValidRelay, MIN_PASSWORD, originOf } from "./core/policy";
import { profileFieldsOf } from "./core/profile";
import { brewerInfo, compat, recipeIdOfD, toShared } from "./core/recipe";
import { buildState, clampForDisplay, isImageUrl, quoteRefs, segments } from "./core/text";
import type { Account, Feedback, NostrEvent, Profile, PublishedRecipe, Recipe, Settings } from "./core/types";
import { getLang, setLang, t } from "./i18n";
import {
  fetchEvent,
  accountIsLocked,
  createLocalAccount,
  encryptLegacyAccount,
  lockAccount,
  setPasswordPrompt,
  fetchContactList,
  fetchProfileRaw,
  publishFollow,
  fetchPublishedRecipes,
  publishProfile,
  importLocalAccount,
  loginNip07,
  publishRecipe,
  unpublishRecipe,
  signerFor,
  fetchFollows,
  fetchProfiles,
  subscribeGlobal,
  subscribePicks,
  subscribeTags,
  type Sub,
} from "./nostr";
import {
  backendKey,
  defaultSettings,
  FEEDBACK_CONTENT_MAX,
  hasSavedSettings,
  loadAccount,
  loadAllContactSeenAt,
  loadContactSeenAt,
  saveAllContactSeenAt,
  loadFeedback,
  loadPickCount,
  saveAccount,
  saveContactSeenAt,
  loadSettings,
  newId,
  requestPersist,
  saveFeedback,
  savePickCount,
  saveSettings,
  toggleFeedback,
} from "./store";
import { h } from "./ui/dom";
import { layaStorePanel } from "./ui/laya-panel";

// ---------- state ----------

/** この投稿を判定・表示する Recipe(core/pipeline の recipesFor に今の設定を渡す)。 */
const recipesFor = (p: Prepared): Recipe[] => recipesForCore(S.settings.recipes, p);

interface Brewed extends Prepared {
  scores: Record<string, number>; // recipeId -> noul
  backend: string; // backendKey
}

const MAX_BREWED = 1500;
const MAX_PICKS = 600;
const MAX_QUOTED = 3000;

const S = {
  settings: loadSettings(),
  feedback: loadFeedback(),
  account: loadAccount() as Account | null, // 公開などの署名に使う。読むだけなら不要
  follows: null as Set<string> | null, // ログイン中のアカウントのフォロー(開始時に取得)
  contactSeenAt: 0, // 見たことのある一番新しいフォロー一覧(kind:3)の日時
  pickAuthors: [] as string[], // いま Picks で購読している人
  running: false,
  runId: 0, // 開始・停止のたびに増える。古い判定ループを止めるため
  brewer: null as Brewer | null,
  brewerStatus: { phase: "idle" } as BrewerStatus,
  subs: [] as Sub[],
  queue: [] as Prepared[],
  seen: new BoundedSet<string>(20000), // 受信済みの投稿 ID(古いものから忘れる)
  recentStates: new BoundedSet<string>(5000), // 判定に回した本文(重複除去用)
  brewed: new Map<string, Brewed>(),
  picks: new Map<string, NostrEvent>(),
  quoted: new Map<string, NostrEvent | null>(), // 表示用: 引用先の投稿(null = 取得できなかった)
  profiles: new Map<string, Profile>(),
  profileWanted: new Set<string>(),
  stats: { received: 0, tagged: 0, dropped: 0, bots: 0, expanded: 0, brewed: 0, overflow: 0, errors: 0, avgMs: 0, lastError: "" },
  tab: "picks" as string, // "picks" | recipeId | "settings"
  showBelow: false,
  sortByScore: false,
  dragging: false, // しきい値のスライダーをドラッグ中(この間はタブを描き直さない)
  editing: false, // しきい値の数値を入力中(この間もタブを描き直さない)
  // タイムラインの自動更新(core/feed.ts)。下を読んでいる間は新しい投稿を差し込まず「新着 N 件」にする
  feedShown: new Map<string, string[]>(), // タブごとに、今画面に出している投稿の ID
  feedSig: "", // 前回描いた内容の要約(同じなら描き直さない)
  feedPending: 0, // まだ出していない新しい投稿の数
  dataVersion: 0, // 表示名・引用が届くたびに増やす(描き直しが要るかの判断に使う)
  revealed: new Set<string>(), // 押してプレビューした画像の URL
  followCandidates: [] as string[],
};

function relTime(sec: number): string {
  const d = Math.floor(Date.now() / 1000) - sec;
  if (d < 60) return t(`${Math.max(d, 0)}秒前`, `${Math.max(d, 0)}s ago`);
  if (d < 3600) return t(`${Math.floor(d / 60)}分前`, `${Math.floor(d / 60)}m ago`);
  if (d < 86400) return t(`${Math.floor(d / 3600)}時間前`, `${Math.floor(d / 3600)}h ago`);
  return new Date(sec * 1000).toLocaleString(getLang() === "ja" ? "ja-JP" : "en-US");
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

// ---------- brewer / pipeline ----------

function makeBrewer(s: Settings): Brewer {
  switch (s.backend.kind) {
    case "systemone-http":
      return new SystemOneHttpBrewer(s.backend.systemone);
    case "nli-browser":
      return new NliBrowserBrewer(s.backend.nli);
    case "embed-browser":
      return new EmbedBrowserBrewer(s.backend.embed);
    case "laya-browser":
      return new LayaBrowserBrewer(s.backend.laya);
  }
}

/** 自分の PC で動かしている(bun run dev / preview を localhost で開いている)か。公開サイトなら false。 */
const IS_LOCAL = isLocalHostname(location.hostname);

const brewerName = (kind: string): string =>
  ({
    "embed-browser": t("埋め込み+例から学習", "Embeddings + learn from examples"),
    "laya-browser": "Laya",
    "nli-browser": "NLI",
    "systemone-http": "/v1/systemone (HTTP)",
  })[kind] ?? kind;


/**
 * 👍/👎 のあと、少し待ってから判定し直す(続けて押したときに毎回やり直さないため)。
 * 例から学習する判定器(埋め込み)のときだけ。Laya・NLI・HTTP は 👍/👎 で点数が変わらないので何もしない。
 */
let rebrewTimer: number | undefined;
function scheduleRebrew() {
  if (S.settings.backend.kind !== "embed-browser" || !S.running) return;
  clearTimeout(rebrewTimer);
  rebrewTimer = window.setTimeout(rebrewAll, 2000);
}

/** 判定済みの投稿をすべて判定し直す(👍/👎 や Recipe の変更を反映するため)。 */
function rebrewAll() {
  const queued = new Set(S.queue.map((p) => p.ev.id));
  for (const b of S.brewed.values()) if (!queued.has(b.ev.id)) S.queue.push({ ev: b.ev, state: b.state, viaTag: b.viaTag });
  renderStatus();
}

function onStatus(st: BrewerStatus) {
  S.brewerStatus = st;
  renderStatus();
}

async function start() {
  if (S.running) return;
  const s = S.settings;
  if (s.relays.length === 0) {
    alert(t("リレーが設定されていません", "No relays configured"));
    return;
  }
  S.running = true;
  // 一度自分で開始したら設定を保存する。次から「自動で開始する」が効くようになる(hasSavedSettings を参照)
  if (!hasSavedSettings()) saveSettings(S.settings);
  const runId = ++S.runId;
  S.stats.lastError = "";
  S.stats.errors = 0;
  renderAll();

  // Picks は判定不要なので、判定器の読み込みを待たずに始める
  void startPicks(runId);

  const enabled = s.recipes.filter((r) => r.enabled);
  if (enabled.length === 0) {
    // Recipe が無ければ global は購読せず、モデルも読み込まない
    onStatus({ phase: "ready", detail: t("Picks のみ(有効な Recipe なし)", "Picks only (no enabled Recipes)") });
    return;
  }

  const brewer = makeBrewer(s);
  S.brewer = brewer;
  try {
    await brewer.init((st) => { if (S.runId === runId) onStatus(st); });
  } catch (err) {
    if (S.runId === runId) {
      S.stats.lastError = String(err);
      renderStatus();
    }
    return;
  }
  if (S.runId !== runId) return; // 読み込み中に停止・再起動された

  // Recipe を追加・変更した後の再起動では、判定済みの投稿のうち
  // まだ判定していない Recipe があるものを判定し直す
  for (const b of S.brewed.values()) {
    if (recipesFor(b).some((r) => b.scores[r.id] === undefined)) S.queue.push({ ev: b.ev, state: b.state, viaTag: b.viaTag });
  }

  S.subs.push(subscribeGlobal(s.relays, 15 * 60, (e) => void receive(e, false)));
  // Recipe ごとの仕入れ先: ハッシュタグの投稿をさかのぼって取る。
  // タグで取った投稿は、そのタグを登録した Recipe だけで判定する(recipesFor)
  const tags = [...new Set(enabled.flatMap((r) => r.tags))];
  const ts = subscribeTags(s.relays, tags, s.sources.tagLookbackHours * 3600, (e) => {
    if (!S.seen.has(e.id)) S.stats.tagged++;
    void receive(e, true);
  });
  if (ts) S.subs.push(ts);
  void pump(runId, brewer);
}

/** 見たことのある一番新しいフォロー一覧の日時を、メモリと保存の両方で進める(戻さない)。 */
function noteContactSeenAt(pubkey: string, at: number) {
  S.contactSeenAt = Math.max(S.contactSeenAt, at);
  saveContactSeenAt(pubkey, at);
}

function onPick(e: NostrEvent) {
  if (S.picks.has(e.id)) return;
  S.picks.set(e.id, e);
  if (S.picks.size > MAX_PICKS) {
    // 一番古い投稿を1件消す(全体を並べ替えずに探す)
    let oldest: NostrEvent | null = null;
    for (const p of S.picks.values()) if (!oldest || p.created_at < oldest.created_at) oldest = p;
    if (oldest) S.picks.delete(oldest.id);
  }
  wantProfile(e.pubkey);
  scheduleRender();
}

/** Picks: ログイン中のアカウントのフォロー(設定でオンのとき)+手入力で追加した人の投稿を購読する。 */
async function startPicks(runId: number) {
  const s = S.settings;
  let authors = [...s.picks];
  // ログイン中ならフォロー一覧は常に取得する(Recipe のタブの「フォロー」ボタンを、未フォローの人にだけ出すため)
  if (S.account) {
    try {
      const ev = await fetchContactList(s.relays, S.account.pubkey);
      if (S.runId !== runId) return;
      // リレーが前に見たものより古い版を返したときは、手元の一覧(フォローした直後の最新)を残す(core/follow.ts)
      const f = followsAtStart(ev, S.follows, S.contactSeenAt);
      S.follows = new Set(f);
      // 見たことのある一番新しいフォロー一覧の日時。フォローするときに、これより古い一覧で上書きしないため
      if (ev) noteContactSeenAt(S.account.pubkey, ev.created_at);
      if (s.picksFromFollows) authors = [...new Set([...f, ...authors])];
    } catch (err) {
      S.stats.lastError = t(`フォロー一覧を取得できませんでした: ${String(err)}`, `Could not fetch your follow list: ${String(err)}`);
    }
  }
  // 選んだ人のフォロー一覧も加える(開始のたびに取り直すので、その人がフォローを増やせば反映される)
  for (const pk of s.picksFollowListsOf) {
    try {
      const f = await fetchFollows(s.relays, pk);
      if (S.runId !== runId) return;
      authors = [...new Set([...authors, ...f])];
    } catch {
      /* 1人分取れなくても他は続ける */
    }
  }
  if (S.account) void syncPublished(S.account.pubkey, runId);
  S.pickAuthors = authors;
  // 次に開いたとき、開始前でもタブに人数を出せるよう覚えておく
  savePickCount(authors.length);
  renderTabs();
  if (S.tab === "picks") renderMain();
  const ps = subscribePicks(s.relays, authors, onPick);
  if (ps) S.subs.push(ps);
}

/**
 * 自分が公開済みの Recipe をリレーに問い合わせて、手元の Recipe に「公開済み」の印を付ける。
 * 印の機能を入れる前に公開したものや、別の端末で公開したものも「更新」と表示できるようにするため。
 */
async function syncPublished(pubkey: string, runId: number) {
  try {
    const mine = await fetchPublishedRecipes(S.settings.relays, pubkey);
    if (S.runId !== runId) return;
    let changed = false;
    for (const p of mine) {
      const id = recipeIdOfD(p.d);
      const r = S.settings.recipes.find((x) => x.id === id);
      if (r && (!r.published || r.published.pubkey !== pubkey || r.published.at < p.createdAt)) {
        r.published = { at: p.createdAt, pubkey };
        changed = true;
      }
    }
    if (changed) saveSettings(S.settings);
  } catch {
    // 取れなくても、公開や更新そのものには影響しない
  }
}

/**
 * 1人フォローする。kind:3 は丸ごと置き換わるので、押すたびに最新のフォロー一覧を取得し直し、そこに1人足して保存する。
 * 一覧が見つからないとき(取得失敗を含む)に空から作ると既存のフォローが全部消えるので、必ず確認する。
 */
async function follow(pk: string) {
  if (!S.account) return alert(t("フォローするにはログインが必要です。設定の「アカウント」でログインしてください。", "You need to log in to follow. Log in under Settings → \"Account\"."));
  const relays = S.settings.relays;
  const name = S.profiles.get(pk)?.name || shortNpub(pk);
  let current: NostrEvent | null;
  try {
    current = await fetchContactList(relays, S.account.pubkey);
  } catch (err) {
    return alert(t(
      `フォロー一覧を取得できませんでした。既存のフォローを消さないよう、フォローは中止します。\n${String(err)}`,
      `Could not fetch your follow list. Following was cancelled so your existing follows aren't lost.\n${String(err)}`));
  }
  // 保存してよいかの判断は core/follow.ts の decideFollow(古い版・消えた一覧での上書きを止める)
  const decision = decideFollow(current, pk, S.contactSeenAt, S.follows ? S.follows.size : null);
  if (decision.action === "abort") {
    if (decision.reason === "already") {
      S.follows = new Set([...(S.follows ?? []), pk]);
      return renderMain("keep");
    }
    return alert(decision.reason === "stale"
      ? t("リレーから返ってきたフォロー一覧が、前に見たものより古い版でした。このまま保存すると最近のフォローが消えるので、中止します。時間をおいてもう一度試してください。",
          "The relays returned an older version of your follow list than one seen before. Saving it would drop your recent follows, so this was cancelled. Please try again later.")
      : t("前にはフォロー一覧があったのに、今回は取得できませんでした。既存のフォローを消さないよう、中止します。時間をおいてもう一度試してください。",
          "Your follow list existed before but could not be fetched this time. Cancelled so your existing follows aren't lost. Please try again later."));
  }
  const before = decision.before;
  if (decision.confirmShrunk && S.follows &&
      !confirm(t(
        `取得したフォロー一覧(${before} 人)が、開始時に見た人数(${S.follows.size} 人)より少なくなっています。古い版の可能性があります。\nこのまま ${name} を加えて保存すると、差分の人のフォローが外れるかもしれません。続けますか?`,
        `The fetched follow list (${before}) is smaller than the one seen at start (${S.follows.size}). It may be an old version.\nIf you add ${name} and save it, the missing people may be unfollowed. Continue?`)))
    return;
  if (decision.create) {
    const ok = confirm(t(
      `このアカウントのフォロー一覧がリレーに見つかりません。\n\n` +
      `新しく一覧を作って ${name} だけをフォローします。\n` +
      `もし他のクライアントでフォローしている人がいる場合、その一覧が消えてしまいます(リレーの不調で見つからないだけの可能性もあります)。\n\n` +
      `捨てアカウントなど、フォローがまだ1人もいないことが確実な場合だけ OK を押してください。`,
      `No follow list for this account was found on the relays.\n\n` +
      `A new list will be created that follows only ${name}.\n` +
      `If you follow people from other clients, that list will be lost (the relays may just be failing to return it).\n\n` +
      `Press OK only if you're sure this account follows no one yet, e.g. a throwaway account.`));
    if (!ok) return;
  } else if (!confirm(t(
    `${name} をフォローします。\n\nフォロー数: ${before} 人 → ${before + 1} 人\n送信先:\n${relays.join("\n")}`,
    `Follow ${name}?\n\nFollowing: ${before} → ${before + 1}\nRelays:\n${relays.join("\n")}`))) return;
  try {
    const res = await publishFollow(relays, signerFor(S.account), current, pk);
    S.follows = new Set(res.follows);
    noteContactSeenAt(S.account.pubkey, res.createdAt);
    // Picks にも反映する(この人の投稿を購読に追加)
    if (S.settings.picksFromFollows && S.running && !S.pickAuthors.includes(pk)) {
      S.pickAuthors = [...S.pickAuthors, pk];
      const sub = subscribePicks(relays, [pk], onPick);
      if (sub) S.subs.push(sub);
      renderTabs();
    }
    renderMain("keep"); // 読んでいる場所でフォローしたので、上に新しい投稿を差し込まない
    if (res.ok === 0) alert(t("どのリレーにも保存できませんでした。", "Could not save to any relay."));
  } catch (err) {
    alert(t(`フォローに失敗しました: ${String(err)}`, `Failed to follow: ${String(err)}`));
  }
}

/** 1件受け取る: 必要なら引用を展開 → Grind → 判定待ちへ。viaTag = ハッシュタグ取得で来た投稿か。 */
async function receive(e: NostrEvent, viaTag: boolean) {
  // 受信済みの ID・引用・本文は上限つき(古いものから忘れる)。大量に流されてもメモリが増え続けないように
  if (!S.seen.add(e.id)) return;
  trimOldest(S.quoted, MAX_QUOTED);
  S.stats.received++;
  const g = S.settings.grind;
  let quotes: NostrEvent[] = [];
  if (worthExpanding(e, g)) {
    const got = await Promise.all(quoteRefs(e).map((r) => fetchEvent(S.settings.relays, r)));
    quotes = got.filter((x): x is NostrEvent => !!x);
    for (const q of quotes) S.quoted.set(q.id, q);
    if (quotes.length) S.stats.expanded++;
    if (!S.running) return;
  }
  const state = buildState(e, quotes);
  // 本文が同じ投稿(bot の繰り返し・コピペ)は最初の1件だけ判定する
  const dup = S.recentStates.has(state);
  if (dup || !grind(e, state, g, S.settings.lang)) {
    S.stats.dropped++;
    renderStatus();
    return;
  }
  S.recentStates.add(state);
  // bot 除外: 安い Grind を通ったものだけプロフィールを確認する(取れなければ bot ではない扱い)
  if (g.skipBots) {
    const p = await Promise.race([wantProfile(e.pubkey), new Promise<undefined>((r) => setTimeout(() => r(undefined), 4000))]);
    if (!S.running) return;
    if (p?.bot) {
      S.stats.bots++;
      renderStatus();
      return;
    }
  }
  // 上限を超えたら古い投稿から捨てる(新しい投稿を優先して判定する)
  S.stats.overflow += enqueueBounded(S.queue, { ev: e, state, viaTag }, g.maxQueue);
  renderStatus();
}

function stop() {
  S.running = false;
  S.runId++; // 動いている判定ループ・読み込みを無効にする
  for (const sub of S.subs) sub.close();
  S.subs = [];
  S.brewer?.dispose();
  S.brewer = null;
  S.queue = [];
  S.brewerStatus = { phase: "idle" };
  renderAll();
}

async function pump(runId: number, brewer: Brewer) {
  while (S.runId === runId) {
    const item = takeNewest(S.queue); // 最新から判定
    if (!item) {
      await new Promise((r) => setTimeout(r, 200));
      continue;
    }
    const { ev, state, viaTag } = item;
    const recipes = recipesFor(item);
    if (recipes.length === 0) continue; // タグ由来で、そのタグを登録した Recipe がもう無い
    const questions = Object.fromEntries(recipes.map((r) => [r.id, questionFor(r, S.feedback)]));
    try {
      const res = await brewer.brew({ state, questions });
      if (S.runId !== runId) return; // 判定中に停止された。結果は捨てる
      const scores: Record<string, number> = {};
      // 判定器が壊れた値(NaN・範囲外)を返しても、表示や並び順が壊れないよう 0..1 に収める
      for (const [k, a] of Object.entries(res.answers)) scores[k] = clamp01(a.noul);
      S.brewed.delete(ev.id); // 判定し直しのときも挿入順(古い順の削除)を保つ
      S.brewed.set(ev.id, { ev, state, viaTag, scores, backend: backendKey(S.settings.backend) });
      trimOldest(S.brewed, MAX_BREWED);
      S.stats.brewed++;
      S.stats.avgMs = S.stats.avgMs ? S.stats.avgMs * 0.9 + res.ms * 0.1 : res.ms;
      if (recipes.some((r) => (scores[r.id] ?? 0) >= r.threshold)) wantProfile(ev.pubkey);
      scheduleRender();
    } catch (err) {
      if (S.runId !== runId) return; // 停止による中断はエラー扱いしない
      S.stats.errors++;
      S.stats.lastError = String(err);
      renderStatus();
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

// ---------- profiles(表示名)をまとめて取得 ----------

// 少し待ってからまとめて取得する(リレーへの問い合わせ回数を減らすため)。
// 結果を待ちたい呼び出し元(bot 判定)には Promise で返す。
let profileTimer: number | undefined;
const profileWaiters = new Map<string, ((p: Profile | undefined) => void)[]>();

function wantProfile(pk: string): Promise<Profile | undefined> {
  const have = S.profiles.get(pk);
  if (have) return Promise.resolve(have);
  return new Promise((resolve) => {
    profileWaiters.set(pk, [...(profileWaiters.get(pk) ?? []), resolve]);
    S.profileWanted.add(pk);
    profileTimer ??= window.setTimeout(flushProfiles, 500);
  });
}

function settleProfile(pk: string, p: Profile | undefined) {
  for (const resolve of profileWaiters.get(pk) ?? []) resolve(p);
  profileWaiters.delete(pk);
}

async function flushProfiles() {
  profileTimer = undefined;
  if (!S.running) {
    for (const pk of S.profileWanted) settleProfile(pk, undefined);
    S.profileWanted.clear();
    return;
  }
  const batch = [...S.profileWanted].slice(0, 100);
  for (const pk of batch) S.profileWanted.delete(pk);
  if (batch.length === 0) return;
  if (S.profileWanted.size) profileTimer = window.setTimeout(flushProfiles, 500);
  try {
    const got = await fetchProfiles(S.settings.relays, batch);
    for (const pk of batch) {
      const p = got.get(pk) ?? { name: "", bot: false };
      S.profiles.set(pk, p);
      settleProfile(pk, p);
    }
    S.dataVersion++;
    scheduleRender();
  } catch {
    // 表示名が取れなくても致命的ではない
    for (const pk of batch) settleProfile(pk, undefined);
  }
}

/** 表示用に引用先を取得する(Picks など、判定を通らない投稿のため)。 */
function wantQuote(id: string) {
  if (!S.running || S.quoted.has(id)) return;
  S.quoted.set(id, null);
  trimOldest(S.quoted, MAX_QUOTED);
  void fetchEvent(S.settings.relays, { id }).then((q) => {
    if (!q) return;
    S.quoted.set(id, q);
    wantProfile(q.pubkey);
    S.dataVersion++;
    scheduleRender();
  });
}

// ---------- render ----------

const app = document.getElementById("app")!;
let rafPending = false;

function scheduleRender() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    // 設定タブは入力中に消えないよう自動再描画しない。
    // しきい値のスライダーをドラッグ中も、スライダーごと作り直すとドラッグが切れるので描き直さない
    if (S.tab !== "settings" && !S.dragging && !S.editing) renderMain("auto");
    renderStatus();
  });
}

/** 一番上を見ているか(このときだけ、新しい投稿を一覧にそのまま入れる)。 */
const atTop = () => (document.scrollingElement?.scrollTop ?? window.scrollY) < 80;

// 下を読んでいて「新着」がたまっている状態で一番上まで戻ったら、新しい投稿を出す
window.addEventListener("scroll", () => {
  if (S.feedPending > 0 && atTop()) scheduleRender();
}, { passive: true });

/**
 * 描き直しの種類:
 *   full … 全部を出す(タブの切り替え・しきい値や並び順の変更・「新着」を押したときなど)
 *   keep … 今出ている投稿を保ったまま描き直す(👍/👎・ミュートなど、読んでいる場所で操作したとき)
 *   auto … keep と同じ。さらに、見た目が変わらないなら描き直さない(判定が進んだとき)
 */
type RenderMode = "full" | "keep" | "auto";

/** タイムラインに出す投稿を決める(core/feed.ts)。null なら描き直さない。 */
function feedPlan(view: string, next: string[], mode: RenderMode, parts: string[]): FeedPlan | null {
  const plan = planFeed(mode === "full" ? null : S.feedShown.get(view) ?? null, next, atTop());
  const sig = feedSignature(view, plan, [...parts, String(S.dataVersion), String(S.running)]);
  // 描き直さないときも、新着の数は今の値にしておく(呼び出し側が先に 0 にしているため)
  S.feedPending = plan.pending;
  if (mode === "auto" && sig === S.feedSig) return null;
  S.feedShown.set(view, plan.show);
  S.feedSig = sig;
  return plan;
}

/** 「新着 N 件」のボタン。押すと一番上に戻って全部を出す。 */
function newPostsBar(): HTMLElement | "" {
  if (S.feedPending === 0) return "";
  return h("button", {
    class: "new-posts",
    onclick: () => {
      window.scrollTo({ top: 0 });
      renderMain();
    },
  }, t(`↑ 新着 ${S.feedPending} 件`, `↑ ${S.feedPending} new`));
}

// スライダーの外で指を離したときなど、change が来ない場合でもドラッグ中の印を外し、たまった更新を描く
window.addEventListener("pointerup", () => {
  if (!S.dragging) return;
  S.dragging = false;
  scheduleRender();
});

function renderAll() {
  app.replaceChildren(
    h("header", { class: "top" }, h("h1", {}, "Dripper"), h("div", { id: "status", class: "status" }), controls()),
    h("nav", { id: "tabs", class: "tabs" }),
    h("main", { id: "main" }),
  );
  renderTabs();
  renderMain();
  renderStatus();
}

function controls(): HTMLElement {
  return S.running
    ? h("button", { class: "btn stop", onclick: stop }, t("停止", "Stop"))
    : h("button", { class: "btn start", onclick: () => void start(), title: t("リレーに接続し、判定モデルを読み込みます", "Connect to relays and load the model") }, t("開始", "Start"));
}

function renderTabs() {
  const nav = document.getElementById("tabs")!;
  const tab = (id: string, label: string) =>
    h("button", { class: `tab${S.tab === id ? " active" : ""}`, onclick: () => { S.tab = id; renderTabs(); renderMain(); } }, label);
  nav.replaceChildren(
    tab("picks", `Picks (${S.running && S.pickAuthors.length ? S.pickAuthors.length : loadPickCount() ?? S.settings.picks.length})`),
    ...S.settings.recipes.filter((r) => r.enabled).map((r) => tab(r.id, `☕ ${r.name}`)),
    tab("settings", t("設定", "Settings")),
  );
}

function renderStatus() {
  const el = document.getElementById("status");
  if (!el) return;
  const st = S.brewerStatus;
  const s = S.stats;
  const phase =
    !S.running ? t("停止中(未接続)", "Stopped (not connected)")
    : st.phase === "loading"
      ? t("モデル準備中", "Preparing model") + `${st.progress !== undefined ? ` ${pct(st.progress)}` : ""}: ${st.detail ?? ""}` +
        (st.progress !== undefined ? t("(初回のみダウンロード。以後はブラウザに保存されます)", " (downloaded only the first time; cached in your browser afterwards)") : "")
    : st.phase === "ready" ? t("稼働中", "Running") + `: ${st.detail ?? ""}`
    : st.phase === "error" ? t("エラー", "Error") + `: ${st.detail ?? ""}`
    : t("接続中", "Connecting");
  el.replaceChildren(
    h("span", {}, phase),
    S.running && st.phase === "ready"
      ? h("span", { class: "muted" }, t(
          ` | 受信 ${s.received}(うちタグ ${s.tagged})/ 引用展開 ${s.expanded} / Grindで除外 ${s.dropped} / bot除外 ${s.bots} / 判定待ち ${S.queue.length} / 判定済 ${s.brewed}` +
          ` / 溢れ ${s.overflow} / 平均 ${Math.round(s.avgMs)}ms` + (s.errors ? ` / 失敗 ${s.errors}` : ""),
          ` | received ${s.received} (tags ${s.tagged}) / quotes ${s.expanded} / ground out ${s.dropped} / bots ${s.bots} / queued ${S.queue.length} / brewed ${s.brewed}` +
          ` / overflow ${s.overflow} / avg ${Math.round(s.avgMs)}ms` + (s.errors ? ` / failed ${s.errors}` : "")))
      : "",
    s.lastError ? h("div", { class: "err" }, s.lastError) : "",
  );
}

function renderMain(mode: RenderMode = "full") {
  const main = document.getElementById("main")!;
  if (S.tab === "settings") {
    S.feedSig = "";
    S.feedPending = 0;
    return main.replaceChildren(settingsView());
  }
  const r = S.tab === "picks" ? null : S.settings.recipes.find((x) => x.id === S.tab);
  if (S.tab !== "picks" && !r) {
    S.tab = "picks";
    return renderMain();
  }
  const view = r ? recipeView(r, mode) : picksView(mode);
  if (view) main.replaceChildren(view);
}

function authorLine(ev: NostrEvent): HTMLElement {
  const p = S.profiles.get(ev.pubkey);
  return h("div", { class: "author" },
    h("span", { class: "name" }, p?.name || shortNpub(ev.pubkey)),
    h("span", { class: "muted" }, ` ${shortNpub(ev.pubkey)} · ${relTime(ev.created_at)}`),
  );
}

/** 本文を表示用に組み立てる。URL はリンク、メンションは表示名、引用は本文の下に枠で出す。 */
function contentView(ev: NostrEvent, depth: number): HTMLElement[] {
  const body = h("div", { class: "content" });
  const images: string[] = [];
  const quotes: string[] = [];
  // 巨大な投稿で画面が固まらないよう、表示する本文は上限で切る(Picks の投稿は Grind を通らないため、ここで守る)
  const { text, truncated } = clampForDisplay(ev.content);
  for (const seg of segments(text)) {
    if (seg.t === "text") body.append(seg.v);
    else if (seg.t === "url") {
      if (isImageUrl(seg.v)) {
        images.push(seg.v);
        // 自動表示がオフでも、押したらその場でプレビューする(押した画像だけ読み込む)
        // 押した画像は覚えておく(タイムラインは判定のたびに描き直されるため)
        const url = seg.v;
        const img = () => h("a", { href: url, target: "_blank", rel: "noopener noreferrer" },
          h("img", { src: url, class: "inline-img", referrerPolicy: "no-referrer", alt: "" }));
        if (!S.settings.display.showImages && S.revealed.has(url)) body.append(img());
        else body.append(h("a", {
          href: url, target: "_blank", rel: "noopener noreferrer", class: "img-link",
          onclick: (e: Event) => {
            if (S.settings.display.showImages) return; // 自動表示中は下に画像が出ているので、普通にリンクとして開く
            e.preventDefault();
            S.revealed.add(url);
            (e.currentTarget as HTMLElement).replaceWith(img());
          },
        }, S.settings.display.showImages ? t("🖼 画像", "🖼 image") : t("🖼 画像(押すと表示)", "🖼 image (click to show)")));
      } else body.append(h("a", { href: seg.v, target: "_blank", rel: "noopener noreferrer" }, seg.v));
    } else if (seg.t === "mention") {
      wantProfile(seg.pubkey);
      body.append(h("span", { class: "mention" }, `@${S.profiles.get(seg.pubkey)?.name || shortNpub(seg.pubkey)}`));
    } else if (seg.t === "quote") quotes.push(seg.id);
    else body.append(h("span", { class: "muted" }, t("[参照]", "[ref]")));
  }
  if (truncated) body.append(h("span", { class: "muted" }, t("…(長いので省略)", "… (truncated)")));
  // 引用は本文中の参照と q タグから(core/text の quoteRefs と同じ規則。最大 3 件)
  for (const q of quoteRefs(ev)) if (!quotes.includes(q.id)) quotes.push(q.id);

  const out: HTMLElement[] = [body];
  if (images.length && S.settings.display.showImages)
    out.push(h("div", { class: "images" }, ...images.slice(0, 4).map((u) => h("img", { src: u, loading: "lazy", referrerPolicy: "no-referrer", alt: "" }))));
  if (depth === 0) {
    for (const id of quotes.slice(0, 3)) {
      const q = S.quoted.get(id);
      if (q === undefined) wantQuote(id);
      out.push(q
        ? h("blockquote", { class: "quote" }, authorLine(q), ...contentView(q, depth + 1))
        : h("blockquote", { class: "quote muted" }, S.running
            ? t("引用を取得中…(取得できない場合もあります)", "Fetching quote… (it may not be available)")
            : t("引用(未取得)", "Quote (not fetched)")));
    }
  } else if (quotes.length) out.push(h("div", { class: "muted" }, t(`引用 ${quotes.length} 件`, `${quotes.length} quote(s)`)));
  return out;
}

function noteCard(ev: NostrEvent, extra?: HTMLElement): HTMLElement {
  return h("article", { class: "note" }, authorLine(ev), ...contentView(ev, 0), extra);
}

function picksView(mode: RenderMode): HTMLElement | null {
  S.feedPending = 0;
  const fromFollows = S.settings.picksFromFollows && S.account;
  if (S.settings.picks.length === 0 && !fromFollows)
    return h("div", { class: "empty" },
      S.settings.picksFromFollows
        ? t("ログインすると、フォローしている人の投稿を新しい順に表示します(設定 →「アカウント」)。",
            "Log in to see posts from people you follow, newest first (Settings → \"Account\").")
        : t("設定 →「Picks」で、見たい人を追加してください。", "Add people you want to see under Settings → \"Picks\"."));
  if (!S.running)
    return h("div", { class: "empty" }, fromFollows
      ? t("「開始」を押すと、フォローしている人の投稿を新しい順に表示します。", "Press \"Start\" to see posts from people you follow, newest first.")
      : t("「開始」を押すと、選んだ人の投稿を新しい順に表示します。", "Press \"Start\" to see posts from the people you picked, newest first."));
  const all = [...S.picks.values()].sort((a, b) => b.created_at - a.created_at);
  if (all.length === 0)
    return h("div", { class: "empty" }, S.pickAuthors.length || !fromFollows
      ? t("読み込み中…", "Loading…")
      : t("フォローしている人がまだいません。Recipe のタブから気になる人をフォローできます。", "You don't follow anyone yet. You can follow people from a Recipe tab."));
  // 下を読んでいる間は、新しい投稿を差し込まず「新着 N 件」にする(core/feed.ts)
  const plan = feedPlan("picks", all.map((e) => e.id), mode, [String(S.follows?.size ?? 0)]);
  if (!plan) return null;
  const show = new Set(plan.show);
  return h("div", {}, newPostsBar(), h("div", { class: "feed" }, ...all.filter((e) => show.has(e.id)).map((e) => noteCard(e))));
}

/** 0〜1 の割合を、良い(緑)・まあまあ(橙)・悪い(赤)の色付きの数字にする。 */
function rate(label: string, x: number, title: string): HTMLElement {
  const level = x >= 0.7 ? "good" : x >= 0.4 ? "mid" : "bad";
  return h("span", { class: "metric", title }, h("span", { class: "metric-label" }, label), h("b", { class: `metric-val ${level}` }, pct(x)));
}

function recipeView(r: Recipe, mode: RenderMode): HTMLElement | null {
  S.feedPending = 0;
  const fbs = S.feedback.filter((f) => f.recipeId === r.id);
  // 精度の計算に使う点数(点数の尺度は判定器ごとに違うので、今の判定器の点数で揃える):
  //   学習する判定器(埋め込み) … 👍/👎 を押した時点の点数。今の点数はその 👍/👎 で学習済みなので、甘く出てしまう
  //   学習しない判定器(Laya など)… 👍/👎 を付けた投稿を今の判定器で採点した点数。👍/👎 は人の判断なので
  //                                  どの判定器で付けたものでも使え、同じ 👍/👎 で判定器どうしを比べられる
  const key = backendKey(S.settings.backend);
  const evalSet = S.settings.backend.kind === "embed-browser"
    ? fbs.filter((f) => f.backend === key)
    : fbs.flatMap((f) => {
        const b = S.brewed.get(f.eventId);
        return b && b.backend === key && b.scores[r.id] !== undefined ? [{ ...f, score: b.scores[r.id] }] : [];
      });
  const ev = evaluate(evalSet, r.threshold);
  const g = S.settings.grind;
  const voted = new Map(fbs.map((f) => [f.eventId, f.label]));
  // この Recipe のタブに出しうる投稿(しきい値で絞る前)
  const candidates = [...S.brewed.values()]
    // 判定した後で bot 除外をオンにした・ミュートした場合も表示から外す
    .filter((b) => !g.mutedAuthors.includes(b.ev.pubkey) && !(g.skipBots && S.profiles.get(b.ev.pubkey)?.bot))
    // タグ由来の投稿は、そのタグを登録した Recipe のタブにだけ出す(以前の判定で付いた点数が残っていても出さない)
    .filter((b) => recipesFor(b).some((x) => x.id === r.id) && b.scores[r.id] !== undefined);
  // 人の判断を点数より優先する: 👍 は常に出す、👎 は「全部表示」のときだけ(薄く)出す
  const shown = (b: Brewed, t: number) => {
    const label = voted.get(b.ev.id);
    if (label === 1) return true;
    if (label === 0) return S.showBelow;
    return S.showBelow || b.scores[r.id] >= t;
  };
  const countAt = (t: number) => candidates.filter((b) => shown(b, t)).length;
  const allItems = candidates
    .filter((b) => shown(b, r.threshold))
    .sort((a, b) => (S.sortByScore ? b.scores[r.id] - a.scores[r.id] : b.ev.created_at - a.ev.created_at));
  // 下を読んでいる間は、新しい投稿を差し込まず「新着 N 件」にする。見た目が変わらないなら描き直さない(core/feed.ts)
  const plan = feedPlan(`recipe:${r.id}`, allItems.map((b) => b.ev.id), mode, [
    String(r.threshold), String(S.showBelow), String(S.sortByScore), String(S.follows?.size ?? 0), String(S.feedback.length),
    ...allItems.map((b) => `${b.ev.id}:${b.scores[r.id].toFixed(2)}:${voted.get(b.ev.id) ?? ""}`),
  ]);
  if (!plan) return null;
  const showIds = new Set(plan.show);
  const items = allItems.filter((b) => showIds.has(b.ev.id));

  // ---- しきい値: ドラッグ中は件数だけその場で更新し、離したら一覧を描き直す ----
  const shownText = (n: number) => t(`${n} 件表示`, `${n} shown`);
  const countText = h("span", { class: "th-count" }, shownText(countAt(r.threshold)));
  const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, Math.round(v * 100) / 100)) : r.threshold);
  const commit = (v: number) => {
    S.dragging = false;
    S.editing = false;
    r.threshold = clamp01(v);
    saveSettings(S.settings);
    renderMain();
  };
  // 数値の直接入力。入力中はスライダーと件数だけ更新し、Enter かフォーカスが外れたときに確定する。
  // 入力中にタブが描き直されると打っている途中の値が消えるので、その間は描き直さない(S.editing)
  const valueInput = h("input", {
    type: "number", min: "0", max: "1", step: "0.01", value: r.threshold.toFixed(2), class: "th-value",
    onfocus: () => { S.editing = true; },
    oninput: (e: Event) => {
      const v = Number((e.target as HTMLInputElement).value);
      if (!Number.isFinite(v)) return;
      slider.value = String(clamp01(v));
      countText.textContent = shownText(countAt(clamp01(v)));
    },
    onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); },
    onblur: (e: Event) => commit(Number((e.target as HTMLInputElement).value)),
  });
  const slider = h("input", {
    type: "range", min: "0", max: "1", step: "0.01", value: String(r.threshold), class: "th-slider",
    onpointerdown: () => { S.dragging = true; },
    oninput: (e: Event) => {
      const v = Number((e.target as HTMLInputElement).value);
      valueInput.value = v.toFixed(2);
      countText.textContent = shownText(countAt(v));
    },
    onchange: (e: Event) => commit(Number((e.target as HTMLInputElement).value)),
  });
  const threshold = h("div", { class: "th" },
    h("span", { class: "th-label" }, t("しきい値", "Threshold")),
    h("span", { class: "th-end muted" }, t("ゆるい", "loose")), slider, h("span", { class: "th-end muted" }, t("きびしい", "strict")),
    valueInput, countText);

  // ---- 学習の状態(埋め込みのときだけ) ----
  const q = questionFor(r, S.feedback);
  const nPos = q.examples!.pos.length;
  const nNeg = q.examples!.neg.length;
  const learnBadge = S.settings.backend.kind === "embed-browser"
    ? h("span", {
        class: `badge ${nPos >= 3 && nNeg >= 3 ? "on" : ""}`,
        title: nPos >= 3 && nNeg >= 3 ? t("👍/👎 から学習した分類器で判定しています", "Scored by a classifier trained on your 👍/👎")
          : r.prior ? t("取り込んだ学習済みモデルで判定しています。👍/👎 が3件ずつたまると、それを出発点に学習します",
                        "Scored by the imported trained model. Once you have 3 👍 and 3 👎, it trains starting from that model")
          : t("👍 と 👎 がそれぞれ3件以上たまると学習を始めます", "Training starts once you have at least 3 👍 and 3 👎"),
      }, nPos >= 3 && nNeg >= 3 ? t("学習中", "Learning") : r.prior ? t("取り込みモデル", "Imported model") : t("学習前", "Not trained"),
      iconCount("up", nPos), iconCount("down", nNeg))
    : h("span", {
        class: "badge",
        title: t("この判定器は 👍/👎 からその場では学習しません。👍/👎 は精度の計測と、学習用データの書き出し(設定 →「データ」)に使います",
          "This Brewer doesn't learn from 👍/👎 on the fly. 👍/👎 are used to measure accuracy and to export training data (Settings → \"Data\")"),
      }, t("学習なし", "No learning"));

  // ---- 精度(👍/👎 が 5 件以上、👍 が 1 件以上あるときだけ。少ないと当てにならないため) ----
  const metrics = ev && ev.n >= 5 && ev.positives > 0
    ? h("div", { class: "metrics" },
        rate(t("当たり率", "Precision"), ev.current.precision, t("表示されている投稿のうち、👍 だった割合(適合率)", "Share of shown posts that you marked 👍")),
        rate(t("拾えた率", "Recall"), ev.current.recall, t("👍 を付けた投稿のうち、しきい値を超えて表示できた割合(再現率)", "Share of 👍 posts that passed the threshold and were shown")),
        Math.abs(ev.best.threshold - r.threshold) >= 0.05
          ? h("button", { class: "btn small", title: t("当たり率と拾えた率のバランスが一番よいしきい値", "The threshold with the best balance of precision and recall"),
              onclick: () => { r.threshold = ev.best.threshold; saveSettings(S.settings); renderMain(); } },
              t(`おすすめ ${ev.best.threshold.toFixed(2)} に合わせる`, `Use suggested ${ev.best.threshold.toFixed(2)}`))
          : "")
    : h("div", { class: "metrics muted", title: t(
          "当たり率・拾えた率は、今の判定器で採点できた 👍/👎 が5件以上(うち 👍 が1件以上)で表示します",
          "Precision and recall appear once at least 5 👍/👎 (including at least one 👍) are scored by the current Brewer") },
        t("精度: 評価が足りません", "Accuracy: not enough ratings"),
        iconCount("up", evalSet.filter((f) => f.label === 1).length), iconCount("down", evalSet.filter((f) => f.label === 0).length));

  const header = h("section", { class: "recipe-head" },
    threshold,
    h("div", { class: "head-row" },
      h("label", { class: "mini-toggle" }, sw(S.showBelow, (v) => { S.showBelow = v; renderMain(); }), t("全部表示", "Show all")),
      h("label", { class: "mini-toggle" }, sw(S.sortByScore, (v) => { S.sortByScore = v; renderMain(); }), t("点数順", "Sort by score")),
      learnBadge),
    metrics,
  );

  if (!S.running && items.length === 0)
    return h("div", {}, header, h("div", { class: "empty" }, t("「開始」を押すと global から抽出を始めます。", "Press \"Start\" to begin extracting from the global feed.")));

  const cards = items.map((b) => {
    const score = b.scores[r.id];
    const mine = fbs.find((f) => f.eventId === b.ev.id)?.label;
    const vote = (label: 0 | 1) => () => {
      // content には判定器が実際に見た文章(引用展開後)を残す。別モデルとの比較・学習用
      const fb: Feedback = { recipeId: r.id, eventId: b.ev.id, content: b.state.slice(0, FEEDBACK_CONTENT_MAX), score, backend: b.backend, label, at: Date.now() };
      S.feedback = toggleFeedback(S.feedback, fb);
      saveFeedback(S.feedback);
      scheduleRebrew();
      renderMain("keep"); // 読んでいる場所で押すので、上に新しい投稿を差し込まない
    };
    const mute = () => {
      const name = S.profiles.get(b.ev.pubkey)?.name || shortNpub(b.ev.pubkey);
      if (!confirm(t(`${name} をミュートしますか?(以後この人の投稿は判定しません。設定の Grind から解除できます)`,
        `Mute ${name}? (Their posts won't be scored anymore. You can unmute under Settings → Grind)`))) return;
      S.settings.grind.mutedAuthors = [...new Set([...S.settings.grind.mutedAuthors, b.ev.pubkey])];
      saveSettings(S.settings);
      for (const [id, x] of S.brewed) if (x.ev.pubkey === b.ev.pubkey) S.brewed.delete(id);
      S.queue = S.queue.filter((p) => p.ev.pubkey !== b.ev.pubkey);
      renderMain("keep");
    };
    // 👍/👎 はどの判定器でも出す。埋め込みではその場で学習に使い、Laya など学習しない判定器では
    // 精度の計測と、あとで Laya などを学習させるためのデータ(書き出し)に使う
    const learns = S.settings.backend.kind === "embed-browser";
    const voteHint = learns
      ? t("(その場で学習に使われます)", " (used for learning right away)")
      : t("(精度の計測と、学習用データの書き出しに使われます)", " (used to measure accuracy and for training data export)");
    // ログイン中で、まだフォローしていない人(自分以外)にだけフォローボタンを出す
    const canFollow = S.account && S.follows && b.ev.pubkey !== S.account.pubkey && !S.follows.has(b.ev.pubkey);
    const bar = h("div", { class: "judge" },
      h("span", { class: `score${score >= r.threshold ? " pass" : ""}` }, `noul ${score.toFixed(2)}`),
      canFollow ? h("button", { class: "vote text", onclick: () => void follow(b.ev.pubkey), title: t("この人をフォローして Picks に加えます", "Follow this person and add them to Picks") }, t("フォロー", "Follow")) : "",
      h("button", { class: "vote", onclick: mute, title: t("この人をミュート(bot など)", "Mute this person (bots, etc.)"), "aria-label": t("ミュート", "Mute") }, icon("mute")),
      h("button", { class: `vote${mine === 1 ? " on" : ""}`, onclick: vote(1), title: t("この Recipe に合っている", "Matches this Recipe") + voteHint, "aria-label": t("合っている", "Matches") }, icon("up")),
      h("button", { class: `vote${mine === 0 ? " on" : ""}`, onclick: vote(0), title: t("合っていない。タブから消します", "Doesn't match. Removes it from the tab") + voteHint, "aria-label": t("合っていない", "Doesn't match") }, icon("down")),
    );
    const card = noteCard(b.ev, bar);
    if (mine === 0 || (mine !== 1 && score < r.threshold)) card.classList.add("below");
    return card;
  });
  return h("div", {}, header, newPostsBar(),
    h("div", { class: "feed" }, ...(cards.length ? cards : [h("div", { class: "empty" }, t("まだ抽出された投稿はありません。", "No posts extracted yet."))])));
}

// ---------- settings ----------

// ---------- アイコン(線画の SVG。色は文字色に合わせる) ----------
// 絵文字だと OS の色(黄色など)で描かれて UI の色と混ざるので、currentColor で描く SVG にそろえる。
// 形は Lucide(ISC ライセンス)の thumbs-up / thumbs-down / volume-x を元にしている。
const ICONS: Record<"up" | "down" | "mute", string[]> = {
  up: ["M7 10v12", "M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"],
  down: ["M17 14V2", "M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"],
  mute: ["M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z", "M22 9l-6 6", "M16 9l6 6"],
};

function icon(name: keyof typeof ICONS): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", class: "icon", "aria-hidden": "true" }))
    svg.setAttribute(k, v);
  for (const d of ICONS[name]) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

/** アイコンと数字の組(例: 👍 12)。 */
const iconCount = (name: keyof typeof ICONS, n: number) => h("span", { class: "icon-count" }, icon(name), String(n));

/** 書き出しの1項目(名前・説明・ボタン)。 */
function exportItem(name: string, desc: string, run: () => void): HTMLElement {
  return h("div", { class: "export-item" },
    h("div", { class: "tlabel" }, h("b", {}, name), h("small", { class: "muted" }, desc)),
    h("button", { class: "btn small", onclick: run }, t("書き出す", "Export")));
}

/** 「バックアップから戻す」の項目(ファイルを選ぶ)。 */
function restoreItem(): HTMLElement {
  const input = h("input", { type: "file", accept: ".json,application/json" });
  input.hidden = true;
  input.addEventListener("change", () => {
    const f = input.files?.[0];
    input.value = "";
    if (f) void restoreFromFile(f);
  });
  return h("div", { class: "export-item" },
    h("div", { class: "tlabel" }, h("b", {}, t("バックアップから戻す", "Restore from a backup")),
      h("small", { class: "muted" }, t(
        "書き出したバックアップ(JSON)を読み込みます。👍/👎 と Recipe は今あるものと合わせるので、消えるものはありません。",
        "Loads a backup (JSON) you exported. 👍/👎 and Recipes are merged with what you have, so nothing is lost."))),
    input,
    h("button", { class: "btn small", onclick: () => input.click() }, t("読み込む", "Load")));
}

/** トグルスイッチ(見た目を変えたチェックボックス)。 */
function sw(checked: boolean, onChange?: (v: boolean) => void): HTMLInputElement {
  return h("input", {
    type: "checkbox", class: "switch", checked,
    onchange: onChange ? (e: Event) => onChange((e.target as HTMLInputElement).checked) : undefined,
  });
}

function settingsView(): HTMLElement {
  // 編集用のコピー。「保存」で反映する
  const d: Settings = JSON.parse(JSON.stringify(S.settings));
  const lines = (s: string) => s.split(/\s*\n\s*/).map((x) => x.trim()).filter(Boolean);

  const relays = h("textarea", { rows: 4, value: d.relays.join("\n") });
  /** 入力欄のリレー。使えないもの(ws:// など)があれば知らせて null(その操作は行わない)。 */
  const relayInput = (): string[] | null => {
    const all = lines(relays.value);
    const bad = all.filter((r) => !isValidRelay(r));
    if (bad.length === 0) return all;
    alert(t(
      `次のリレーは使えません。wss:// で始まる URL にしてください(暗号化されない ws:// は、自分の PC の localhost だけ使えます)。\n\n${bad.join("\n")}`,
      `These relays can't be used. Use URLs starting with wss:// (unencrypted ws:// is only allowed for localhost on your own computer).\n\n${bad.join("\n")}`));
    return null;
  };
  const minLen = h("input", { type: "number", min: "0", value: String(d.grind.minLength) });
  const langOnly = sw(d.grind.langOnly);
  const langSelect = h("select", {}, ...([["ja", "日本語"], ["en", "English"]] as const)
    .map(([v, label]) => h("option", { value: v, selected: d.lang === v }, label)));
  const noReply = sw(d.grind.skipReplies);
  const mute = h("textarea", { rows: 3, value: d.grind.muteWords.join("\n") });
  const maxQ = h("input", { type: "number", min: "10", max: String(MAX_QUEUE_LIMIT), value: String(d.grind.maxQueue) });
  const skipBots = sw(d.grind.skipBots);
  const tagHours = h("input", { type: "number", min: "1", max: "168", value: String(d.sources.tagLookbackHours) });
  const mutedAuthors = h("textarea", { rows: 3, value: d.grind.mutedAuthors.map(npubOf).join("\n"), placeholder: t("npub1…(1行に1人)", "npub1… (one per line)") });

  // 判定器の種類: 選んだものの設定だけを下に出す
  type Kind = Settings["backend"]["kind"];
  const KINDS: { value: Kind; name: string; desc: string }[] = [
    { value: "embed-browser", name: brewerName("embed-browser"),
      desc: t("おすすめ。速い(1件 20ms 前後)。👍/👎 で学習して育つ。初回 約120MB", "Recommended. Fast (~20ms per post). Learns from 👍/👎. ~120MB on first run") },
    { value: "laya-browser", name: "Laya",
      desc: t("判定専用モデル。学習しない。遅い(1件 1秒以上)。要モデル変換、約 934MB", "A judgment-only model. No learning. Slow (1s+ per post). Needs model conversion, ~934MB") },
    { value: "nli-browser", name: "NLI (mDeBERTa)",
      desc: t("学習しない。分野の知識が要る判定は苦手。約 340〜560MB", "No learning. Weak at judgments that need domain knowledge. ~340–560MB") },
    { value: "systemone-http", name: brewerName("systemone-http"),
      desc: t("Jev 本家 / laya-serve / ollaya などのサーバーに問い合わせる", "Asks a server such as Jev (official), laya-serve, or ollaya") },
  ];
  let kindValue: Kind = d.backend.kind;
  const panels = new Map<Kind, HTMLElement>();
  const showPanel = () => { for (const [k, el] of panels) el.hidden = k !== kindValue; };
  const kindBox = h("div", { class: "choices" },
    ...KINDS.map((k) => h("label", { class: "choice" },
      h("input", { type: "radio", name: "brewer-kind", value: k.value, checked: k.value === kindValue,
        onchange: () => { kindValue = k.value; showPanel(); } }),
      h("span", {}, h("b", {}, k.name), h("small", { class: "muted" }, k.desc)))));

  const devSelect = (v: string) => h("select", {}, ...[
    ["auto", t("自動(GPU が使えれば GPU)", "Auto (GPU if available)")], ["webgpu", "GPU (WebGPU)"], ["wasm", "CPU (wasm)"]]
    .map(([val, label]) => h("option", { value: val, selected: v === val }, label)));
  // Laya のモデルの読み込み先。
  //   browser … このブラウザに保存したモデル(フォルダから取り込む / URL から保存する)。サーバーには何も送らない
  //   url     … URL から毎回読み込む
  //   dev     … 手元の開発サーバーのモデル(localhost で開いているときだけ)
  type LayaSource = Settings["backend"]["laya"]["source"];
  const layaUrlInput = h("input", { type: "url", value: d.backend.laya.model,
    placeholder: t("https://huggingface.co/<ユーザー>/<リポジトリ>/resolve/main/", "https://huggingface.co/<user>/<repo>/resolve/main/") });
  let layaSource: LayaSource = d.backend.laya.source === "dev" && !IS_LOCAL ? "browser" : d.backend.laya.source;
  const layaUrlField = h("label", { class: "field" }, h("span", {}, t("モデルの URL", "Model URL")), layaUrlInput,
    h("small", { class: "muted" }, t(
      "変換したモデルを置いた場所(Hugging Face など)。https:// で始まる URL",
      "Where you put the converted model (Hugging Face, etc.). Must start with https://")));
  const layaStore = layaStorePanel(layaUrlInput);
  const showLayaSource = () => {
    layaStore.hidden = layaSource !== "browser";
    layaUrlField.hidden = layaSource === "dev";
  };
  const layaChoice = (value: LayaSource, name: string, desc: string) =>
    h("label", { class: "choice" },
      h("input", { type: "radio", name: "laya-source", checked: layaSource === value, onchange: () => { layaSource = value; showLayaSource(); } }),
      h("span", {}, h("b", {}, name), h("small", { class: "muted" }, desc)));
  const layaSourceBox = h("div", { class: "choices" },
    layaChoice("browser", t("このブラウザに保存したモデル(おすすめ)", "Model saved in this browser (recommended)"), t(
      "一度保存すれば、次からは通信せずに使えます。モデルはこのブラウザの中にだけ置かれ、サーバーには送られません",
      "Once saved, it loads without any network access. The model stays only in this browser and is never sent to a server")),
    layaChoice("url", t("URL から毎回読み込む", "Load from a URL every time"), t(
      "保存せず、開始のたびに約 934MB を読み込みます", "Doesn't save; downloads ~934MB on every start")),
    IS_LOCAL && layaChoice("dev", t("この PC の開発サーバー", "Dev server on this PC"), t(
      "開発サーバーが配信しているモデルを使います(既定はプロジェクト直下の models/laya。別の場所にするときは LAYA_MODEL_DIR=… bun run dev で起動)",
      "Uses the model served by the dev server (models/laya in the project by default; for another location, start with LAYA_MODEL_DIR=… bun run dev)")));
  showLayaSource();
  const layaDevice = devSelect(d.backend.laya.device);
  const embModel = h("input", { type: "text", value: d.backend.embed.model });
  const embDevice = devSelect(d.backend.embed.device);
  const embDtype = h("select", {}, ...["auto", "fp32", "fp16", "q8"].map((v) => h("option", { value: v, selected: d.backend.embed.dtype === v }, v)));
  const embPrefix = h("input", { type: "text", value: d.backend.embed.prefix });
  const nliModel = h("input", { type: "text", value: d.backend.nli.model });
  const nliDevice = devSelect(d.backend.nli.device);
  const nliDtype = h("select", {}, ...["auto", "fp32", "fp16", "q8", "q4f16"].map((v) => h("option", { value: v, selected: d.backend.nli.dtype === v }, v)));
  const nliScoring = sw(d.backend.nli.scoring === "3way");
  const showImages = sw(d.display.showImages);
  const soUrl = h("input", { type: "text", value: d.backend.systemone.baseUrl });
  const soKey = h("input", { type: "password", value: d.backend.systemone.apiKey, autocomplete: "off" });
  const soModel = h("input", { type: "text", value: d.backend.systemone.model });

  // Recipe は1つ1枚のカード。上が手元の Recipe の管理(有効・名前・削除と中身)、下が Nostr での公開(外部の管理)。
  const recipeBox = h("div", { class: "recipes" });
  const drawRecipes = () => {
    recipeBox.replaceChildren(
      ...d.recipes.map((r) => {
        const mine = !!(r.published && r.published.pubkey === S.account?.pubkey);
        const remove = async () => {
          // 公開したまま消すと、あとから取り消せなくなるので先に聞く
          if (mine) {
            if (confirm(t(`「${r.name}」は公開中です。削除する前に公開も取り消しますか?\n(キャンセルすると、公開は残したまま削除するかを次に聞きます)`,
                `"${r.name}" is published. Unpublish it before deleting?\n(If you cancel, you'll be asked whether to delete it and keep it published)`))) {
              await unpublish(r);
              if (r.published) return; // 取り消しをやめた・失敗したときは削除もしない
            } else if (!confirm(t(`公開は残したまま「${r.name}」を削除しますか?(あとから公開を取り消せなくなります)`,
                `Delete "${r.name}" and keep it published? (You won't be able to unpublish it later)`))) return;
          } else if (!confirm(t(`「${r.name}」を削除しますか?(「保存」を押すまでは元に戻せます)`,
              `Delete "${r.name}"? (You can undo until you press "Save")`))) return;
          d.recipes.splice(d.recipes.indexOf(r), 1);
          drawRecipes();
        };
        const rfield = (label: string, input: HTMLElement, note?: string) =>
          h("label", { class: "rfield" }, h("span", { class: "rlabel" }, label), input, note ? h("small", { class: "muted" }, note) : null);

        return h("div", { class: `recipe-card${r.enabled ? "" : " disabled"}` },
          // ---- 手元の Recipe ----
          h("div", { class: "recipe-top" },
            h("input", { type: "checkbox", class: "switch", checked: r.enabled, title: t("有効 / 無効", "Enabled / disabled"),
              onchange: (e: Event) => { r.enabled = (e.target as HTMLInputElement).checked; drawRecipes(); } }),
            h("input", { type: "text", class: "rname", value: r.name, placeholder: t("名前", "Name"), oninput: (e: Event) => { r.name = (e.target as HTMLInputElement).value; } }),
            h("button", { class: "link-btn danger", onclick: () => void remove() }, t("削除", "Delete"))),
          h("div", { class: "recipe-body" },
            rfield(t("仮説文", "Hypothesis"), h("textarea", { rows: 2, value: r.instructions,
              placeholder: t("この投稿は〜についての内容である。", "This post is about …"),
              oninput: (e: Event) => { r.instructions = (e.target as HTMLTextAreaElement).value; } })),
            rfield(t("例(1行に1つ)", "Examples (one per line)"), h("textarea", { rows: 3, value: r.examples.join("\n"),
              placeholder: t("こういう投稿が欲しい、という文", "A post you'd like to see"),
              oninput: (e: Event) => { r.examples = lines((e.target as HTMLTextAreaElement).value); } }),
              t("埋め込み判定で、正解の例として使います", "Used as positive examples by the embedding Brewer")),
            rfield(t("ハッシュタグ", "Hashtags"), h("input", { type: "text", value: r.tags.map((x) => `#${x}`).join(" "), placeholder: "#nostr #coffee",
              oninput: (e: Event) => {
                r.tags = (e.target as HTMLInputElement).value.split(/[\s,、]+/).map((x) => x.replace(/^#+/, "").trim()).filter(Boolean);
              } }), t("このタグの付いた投稿もさかのぼって取ってきます(空白区切り)", "Also fetches past posts with these tags (space-separated)")),
            r.origin
              ? h("small", { class: "muted" },
                  t(`取り込み元: ${S.profiles.get(r.origin.pubkey)?.name || shortNpub(r.origin.pubkey)} の「${r.origin.name}」`,
                    `Imported from: "${r.origin.name}" by ${S.profiles.get(r.origin.pubkey)?.name || shortNpub(r.origin.pubkey)}`) +
                  (r.prior ? t("(学習済みモデルつき)", " (with trained model)") : ""))
              : ""),
          // ---- Nostr での公開 ----
          h("div", { class: "recipe-publish" },
            h("div", { class: "pub-status" },
              h("span", { class: "rlabel" }, t("Nostr での公開", "Publish on Nostr")),
              h("span", { class: mine ? "pub-on" : "muted" },
                mine ? t(`公開中・${relTime(r.published!.at)}に更新`, `Published · updated ${relTime(r.published!.at)}`)
                : S.account ? t("未公開", "Not published") : t("未公開(ログインすると公開できます)", "Not published (log in to publish)"))),
            S.account
              ? h("div", { class: "pub-btns" },
                  h("button", { class: "btn small", onclick: () => void publish(r),
                    title: mine ? t("公開中の内容を、今の内容で上書きします", "Overwrite the published version with the current one")
                      : t("この Recipe を Nostr に公開します", "Publish this Recipe on Nostr") },
                    mine ? t("更新", "Update") : t("公開", "Publish")),
                  mine ? h("button", { class: "btn small danger", onclick: () => void unpublish(r), title: t("Nostr での公開を取り消します", "Unpublish from Nostr") }, t("取消", "Unpublish")) : "")
              : ""),
        );
      }),
      h("button", { class: "btn small", onclick: () => {
        d.recipes.push({ id: newId(), name: t("新しい Recipe", "New Recipe"), instructions: "", examples: [], tags: [], threshold: 0.5, enabled: true });
        drawRecipes();
      } }, t("+ Recipe を追加", "+ Add Recipe")),
    );
  };
  drawRecipes();

  // ---- Recipe の公開 ----
  const publish = async (r: Recipe) => {
    if (!r.instructions.trim()) return alert(t("仮説文が空の Recipe は公開できません", "A Recipe with an empty hypothesis can't be published"));
    if (!S.account) return alert(t("公開にはログインが必要です。設定の「アカウント」でログインしてください。", "You need to log in to publish. Log in under Settings → \"Account\"."));
    const signer = signerFor(S.account);
    const relayList = relayInput();
    if (!relayList) return;
    // 学習済みモデルは、埋め込み判定器で動いているときだけ書き出せる
    let model = null;
    const brewer = S.brewer;
    if (S.settings.backend.kind === "embed-browser" && brewer?.exportModel && S.brewerStatus.phase === "ready") {
      try {
        model = await brewer.exportModel(r.id, questionFor(r, S.feedback));
      } catch (err) {
        return alert(t(`学習済みモデルの書き出しに失敗しました: ${String(err)}`, `Failed to export the trained model: ${String(err)}`));
      }
    }
    const env = brewerInfo(S.settings.backend);
    const modelLine = t("作った環境", "Built with") + `: ${brewerName(env.kind)} (${env.model})\n` + (model
      ? t(`学習済みモデル: あり(正例 ${model.pos} / 負例 ${model.neg} で学習)`, `Trained model: included (trained on ${model.pos} positive / ${model.neg} negative)`)
      : t("学習済みモデル: なし(埋め込み判定器で「開始」中で、正例・負例が3件ずつ以上あると含められます)",
          "Trained model: none (included when the embedding Brewer is running and you have at least 3 positives and 3 negatives)"));
    const again = r.published?.pubkey === signer.pubkey;
    const tagText = r.tags.map((x) => `#${x}`).join(" ") || t("なし", "none");
    const ok = confirm(
      (again
        ? t(`この Recipe の公開を更新します(${relTime(r.published!.at)}に公開したものを上書きします)。\n\n`,
            `Update this published Recipe (overwrites the version published ${relTime(r.published!.at)}).\n\n`)
        : t(`この Recipe を Nostr に公開します。誰でも見られ、取り込めるようになります。\n\n`,
            `Publish this Recipe on Nostr. Anyone will be able to see and import it.\n\n`)) +
      t(`名前: ${r.name}\n仮説文: ${r.instructions}\n例: ${r.examples.length} 件\nハッシュタグ: ${tagText}\n${modelLine}\n\n` +
        `👍/👎 を付けた投稿の一覧は公開しません。\n公開するアカウント: ${npubOf(signer.pubkey)}\n送信先:\n${relayList.join("\n")}`,
        `Name: ${r.name}\nHypothesis: ${r.instructions}\nExamples: ${r.examples.length}\nHashtags: ${tagText}\n${modelLine}\n\n` +
        `The posts you rated 👍/👎 are not published.\nAccount: ${npubOf(signer.pubkey)}\nRelays:\n${relayList.join("\n")}`));
    if (!ok) return;
    try {
      // 前に公開した日時より必ず新しい日時で出す(PC の時計が遅れていても更新が無視されないように)
      const lastAt = r.published?.pubkey === signer.pubkey ? r.published.at : undefined;
      const res = await publishRecipe(relayList, signer, r.id, toShared(r, model, brewerInfo(S.settings.backend)), lastAt);
      if (res.ok > 0) {
        // 公開済みの印を、編集中のコピーと保存済みの設定の両方に付ける(未保存の他の編集は保存しない)
        const mark = { at: res.createdAt, pubkey: signer.pubkey };
        r.published = mark;
        const saved = S.settings.recipes.find((x) => x.id === r.id);
        if (saved) {
          saved.published = mark;
          saveSettings(S.settings);
        }
        drawRecipes();
      }
      try { await navigator.clipboard.writeText(`nostr:${res.naddr}`); } catch { /* コピーできなくても公開は成功 */ }
      alert(t(
        `${res.total} 件中 ${res.ok} 件のリレーに公開しました。\n\nアドレス(クリップボードにコピー済み):\nnostr:${res.naddr}\n\n普段のクライアントでこのアドレスを開くと、zap などができます。`,
        `Published to ${res.ok} of ${res.total} relays.\n\nAddress (copied to clipboard):\nnostr:${res.naddr}\n\nOpen this address in your usual client to zap it, etc.`));
    } catch (err) {
      alert(t(`公開に失敗しました: ${String(err)}`, `Failed to publish: ${String(err)}`));
    }
  };

  // ---- 公開の取り消し ----
  const unpublish = async (r: Recipe) => {
    if (!S.account) return alert(t("取り消しにはログインが必要です。", "You need to log in to unpublish."));
    const relayList = relayInput();
    if (!relayList) return;
    const ok = confirm(t(
      `「${r.name}」の公開を取り消します。\n\n` +
      `・リレーに削除を依頼し、あわせて中身を空にした版で上書きします。Dripper の一覧には出なくなります。\n` +
      `・削除依頼に従わないリレーには、古い版が残ることがあります。\n` +
      `・すでに取り込んだ人の手元のコピーは消せません。\n` +
      `・この Recipe 自体(手元の設定や 👍/👎)は消えません。\n\n送信先:\n${relayList.join("\n")}`,
      `Unpublish "${r.name}".\n\n` +
      `- Asks the relays to delete it and overwrites it with an empty version. It will no longer appear in Dripper's list.\n` +
      `- Relays that ignore deletion requests may keep the old version.\n` +
      `- Copies already imported by others can't be removed.\n` +
      `- This Recipe itself (your local settings and 👍/👎) is kept.\n\nRelays:\n${relayList.join("\n")}`));
    if (!ok) return;
    try {
      const res = await unpublishRecipe(relayList, signerFor(S.account), r.id, r.published?.at);
      if (res.ok === 0) return alert(t("どのリレーにも届きませんでした。時間をおいて試してください。", "Couldn't reach any relay. Please try again later."));
      r.published = undefined;
      const saved = S.settings.recipes.find((x) => x.id === r.id);
      if (saved) {
        saved.published = undefined;
        saveSettings(S.settings);
      }
      drawRecipes();
      alert(t(`${res.total} 件中 ${res.ok} 件のリレーで取り消しました。`, `Unpublished on ${res.ok} of ${res.total} relays.`));
    } catch (err) {
      alert(t(`取り消しに失敗しました: ${String(err)}`, `Failed to unpublish: ${String(err)}`));
    }
  };

  // ---- 公開されている Recipe を探す・取り込む ----
  const sharedBox = h("div", { class: "shared" }, h("p", { class: "muted" },
    t("「リレーから探す」を押すと、公開されている Recipe を一覧します。", "Press \"Search relays\" to list published Recipes.")));
  const importRecipe = (p: PublishedRecipe) => {
    const sr = p.recipe;
    const mismatch = sr.model && sr.model.embedder !== d.backend.embed.model;
    d.recipes.push({
      id: newId(), name: sr.name, instructions: sr.instructions, examples: [...sr.examples], tags: [...sr.tags],
      threshold: sr.threshold, enabled: true,
      prior: sr.model ? { embedder: sr.model.embedder, dim: sr.model.dim, w: sr.model.w, b: sr.model.b } : undefined,
      origin: { pubkey: p.pubkey, d: p.d, name: sr.name },
    });
    drawRecipes();
    alert(t(`「${sr.name}」を Recipe に追加しました。下の「保存」を押すと反映されます。`, `Added "${sr.name}" to your Recipes. Press "Save" below to apply.`) +
      (mismatch ? t(
        `\n\n注意: この学習済みモデルは ${sr.model!.embedder} で学習されています。今の埋め込みモデル(${d.backend.embed.model})とは違うので、モデルは使われず、仮説文と例だけで判定します。`,
        `\n\nNote: this trained model was trained with ${sr.model!.embedder}, which differs from your current embedding model (${d.backend.embed.model}). The model won't be used; only the hypothesis and examples apply.`) : ""));
  };
  // 今の環境で使えるものだけ表示するか(判定器の設定は、画面上で選び中のものではなく保存済みのもので比べる)
  const onlyUsable = sw(false);
  let sharedList: PublishedRecipe[] | null = null;
  onlyUsable.addEventListener("change", () => { if (sharedList) drawShared(sharedList); });
  const drawShared = (all: PublishedRecipe[]) => {
    sharedList = all;
    const b = S.settings.backend;
    const list = onlyUsable.checked ? all.filter((p) => ["ok", "plain"].includes(compat(p.recipe, b).level)) : all;
    if (list.length === 0)
      return sharedBox.replaceChildren(h("p", { class: "muted" }, all.length
        ? t("今の環境でそのまま使える Recipe はありませんでした。", "No Recipes work as-is in your setup.")
        : t("公開されている Recipe は見つかりませんでした。", "No published Recipes found.")));
    sharedBox.replaceChildren(...list.map((p) => {
      const sr = p.recipe;
      const author = S.profiles.get(p.pubkey)?.name || shortNpub(p.pubkey);
      const c = compat(sr, b);
      const env = sr.brewer ? `${brewerName(sr.brewer.kind)} (${sr.brewer.model})` : t("不明(古い形式で公開)", "unknown (published in an old format)");
      return h("div", { class: "shared-item" },
        h("div", { class: "shared-head" }, h("b", {}, sr.name), h("span", { class: "muted" }, ` by ${author} · ${relTime(p.createdAt)}`)),
        h("div", { class: "shared-instr" }, sr.instructions),
        h("small", { class: "muted" }, t("作った環境", "Built with") + `: ${env}`),
        h("small", { class: "muted" },
          t(`例 ${sr.examples.length} 件`, `${sr.examples.length} examples`) + (sr.tags.length ? ` · ${sr.tags.map((x) => `#${x}`).join(" ")}` : "") +
          (sr.model
            ? t(` · 学習済みモデル(正例 ${sr.model.pos} / 負例 ${sr.model.neg})`, ` · trained model (${sr.model.pos} positive / ${sr.model.neg} negative)`)
            : t(" · 学習済みモデルなし", " · no trained model"))),
        h("div", { class: `compat compat-${c.level}` }, (c.level === "ok" ? "✓ " : c.level === "plain" ? "" : "⚠ ") + c.text),
        h("div", { class: "row" },
          h("button", { class: "btn small", onclick: () => importRecipe(p) }, t("取り込む", "Import")),
          h("button", {
            class: "btn small", title: t("普段のクライアントで開いて zap するためのアドレス", "Address to open in your usual client and zap"),
            onclick: async (e: Event) => {
              const btn = e.currentTarget as HTMLButtonElement;
              try { await navigator.clipboard.writeText(`nostr:${p.naddr}`); btn.textContent = t("コピーしました", "Copied"); }
              catch { prompt(t("アドレス", "Address"), `nostr:${p.naddr}`); }
            },
          }, t("アドレスをコピー(zap 用)", "Copy address (for zaps)"))));
    }));
  };
  const searchShared = async () => {
    const relayList = relayInput();
    if (!relayList) return;
    sharedBox.replaceChildren(h("p", { class: "muted" }, t("探しています…", "Searching…")));
    try {
      const list = await fetchPublishedRecipes(relayList);
      const profs = await fetchProfiles(relayList, [...new Set(list.map((p) => p.pubkey))].slice(0, 100));
      for (const [k, v] of profs) S.profiles.set(k, v);
      drawShared(list);
    } catch (err) {
      sharedBox.replaceChildren(h("p", { class: "err" }, String(err)));
    }
  };

  const picksFollow = sw(d.picksFromFollows);
  const autoStart = sw(d.autoStart);
  // ---- フォロー一覧を加える人: 選んだ人がフォローしている人全員を Picks に出す ----
  const listsOf: string[] = [...d.picksFollowListsOf];
  const listInput = h("input", { type: "text", placeholder: t("npub1…(複数ならスペース区切りで)", "npub1… (space-separated for several)"), autocomplete: "off",
    onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); void addList(); } } });
  const listBox = h("div", { class: "follows" });
  const drawLists = () => {
    if (listsOf.length === 0)
      return listBox.replaceChildren(h("small", { class: "muted" }, t("まだいません。", "No one yet.")));
    listBox.replaceChildren(...listsOf.map((pk) => {
      const p = S.profiles.get(pk);
      return h("div", { class: "follow" },
        h("span", { class: "follow-name" }, p?.name || shortNpub(pk)),
        p?.name ? h("span", { class: "muted" }, shortNpub(pk)) : "",
        h("button", { class: "link-btn danger push-right", onclick: () => { listsOf.splice(listsOf.indexOf(pk), 1); drawLists(); } }, t("外す", "Remove")));
    }));
  };
  drawLists();
  // 複数人をまとめて追加できる(空白・改行・カンマ・読点で区切る)
  const addList = async () => {
    const tokens = listInput.value.split(/[\s,、]+/).filter(Boolean);
    if (tokens.length === 0) return;
    const added: string[] = [];
    const bad: string[] = [];
    let self = false;
    for (const t of tokens) {
      const pk = toHexPubkey(t);
      if (!pk) bad.push(t);
      else if (S.account && pk === S.account.pubkey) self = true;
      else if (!listsOf.includes(pk)) {
        listsOf.push(pk);
        added.push(pk);
      }
    }
    listInput.value = bad.join(" "); // 読めなかったものだけ入力欄に残して直せるようにする
    drawLists();
    if (bad.length || self)
      alert([
        bad.length ? t(`読めなかったもの(入力欄に残しています):\n${bad.join("\n")}`, `Couldn't read (left in the input):\n${bad.join("\n")}`) : "",
        self ? t("自分のフォローは、上の「ログイン中のアカウントのフォローを表示する」で入っているので追加していません。",
          "Your own follows are already covered by \"Show follows of the logged-in account\" above, so you weren't added.") : "",
      ].filter(Boolean).join("\n\n"));
    if (added.length === 0) return;
    // 名前が分かるように表示名だけ取ってくる(取れなくても npub で表示する)
    try {
      // 表示名を取るだけなので、使えないリレーは黙って除く(知らせるのは保存・公開のとき)
      const profs = await fetchProfiles(lines(relays.value).filter(isValidRelay), added);
      for (const [k, v] of profs) S.profiles.set(k, v);
      drawLists();
    } catch {
      /* 表示名が取れなくても困らない */
    }
  };

  // ---- アカウント ----
  const accountBox = h("div", {});
  const setAccount = (a: Account | null) => {
    // アカウントが変わったら、前のアカウントのフォロー一覧の情報を捨てる
    // (残すと、巻き戻り対策が前のアカウントの日時・人数と比べてしまい、新しいアカウントでフォローできなくなる)
    const changed = a?.pubkey !== S.account?.pubkey;
    if (changed) {
      S.contactSeenAt = a ? loadContactSeenAt(a.pubkey) : 0;
      S.follows = null;
    }
    S.account = a;
    // 動いている最中に切り替えたら、前のアカウントのフォロー一覧の取得が後から書き込まないよう、開始し直す
    if (changed && S.running) {
      stop();
      void start();
    }
    try {
      saveAccount(a);
    } catch (err) {
      // 保存できなくても、このセッションでは使えるようにしておき、バックアップを促す
      alert(String(err));
    }
    drawAccount();
  };
  const drawAccount = () => {
    const a = S.account;
    if (!a) {
      const nsecInput = h("input", { type: "password", placeholder: "nsec1…", autocomplete: "off" });
      accountBox.replaceChildren(
        h("p", { class: "muted" }, t(
          "ログインしていません。読むだけならログインは不要です。Recipe の公開にはログインが必要です。",
          "Not logged in. You don't need to log in just to read. Publishing Recipes requires logging in.")),
        h("div", { class: "login-opts" },
          h("div", { class: "login-opt" },
            h("b", {}, t("拡張機能でログイン(推奨)", "Log in with an extension (recommended)")),
            h("small", { class: "muted" }, t(
              "nos2x / Alby などの NIP-07 拡張に署名を任せます。秘密鍵は Dripper に渡りません。",
              "Signing is delegated to a NIP-07 extension such as nos2x or Alby. Dripper never sees your secret key.")),
            h("button", { class: "btn small", onclick: async () => {
              try { setAccount(await loginNip07()); } catch (err) { alert(String(err)); }
            } }, t("拡張機能でログイン", "Log in with extension"))),
          h("div", { class: "login-opt" },
            h("b", {}, t("新しい鍵を作る", "Create a new key")),
            h("small", { class: "muted" }, t(
              "試し用の捨てアカウント向け。秘密鍵はパスワードで暗号化して(NIP-49)このブラウザに保存します。",
              "For a throwaway account to try things out. The secret key is encrypted with a password (NIP-49) and saved in this browser.")),
            h("button", { class: "btn small", onclick: async () => {
              try {
                const res = await createLocalAccount();
                if (!res) return;
                setAccount(res.account);
                prompt(t(
                  "バックアップ用の暗号化した秘密鍵(ncryptsec)です。パスワードと一緒に保管すれば、他のクライアントでも使えます。",
                  "Your encrypted secret key (ncryptsec) for backup. Keep it with your password and you can use it in other clients."), res.ncryptsec);
              } catch (err) { alert(String(err)); }
            } }, t("鍵を作る", "Create key"))),
          h("div", { class: "login-opt" },
            h("b", {}, t("秘密鍵を入力(nsec / ncryptsec)", "Enter a secret key (nsec / ncryptsec)")),
            h("small", { class: "muted" }, t(
              "パスワードで暗号化して保存します。ただし、ブラウザの拡張機能などが悪意を持つと盗まれる可能性はゼロではありません。普段使いのメインの鍵は、拡張機能でのログインを使ってください。",
              "Saved encrypted with a password. Still, a malicious browser extension could steal it. For your main key, log in with an extension instead.")),
            h("div", { class: "row" }, nsecInput,
              h("button", { class: "btn small", onclick: async () => {
                try {
                  const acc = await importLocalAccount(nsecInput.value);
                  nsecInput.value = "";
                  if (acc) setAccount(acc);
                } catch (err) { alert(t(`読めませんでした: ${String(err)}`, `Couldn't read it: ${String(err)}`)); }
              } }, t("ログイン", "Log in"))))),
      );
      return;
    }
    // 古い形式(平文で保存した秘密鍵)なら、暗号化を促す
    const legacyWarn = a.type === "local" && a.sk
      ? h("div", { class: "warn-box" },
          h("b", {}, t("⚠ 秘密鍵が暗号化されていません", "⚠ Your secret key is not encrypted")),
          h("small", {}, t(
            "以前のバージョンで保存した鍵は、平文でこのブラウザに保存されています。パスワードを決めて暗号化してください。",
            "Keys saved by older versions are stored in plain text in this browser. Choose a password to encrypt it.")),
          h("button", { class: "btn small", onclick: async () => {
            try {
              const next = await encryptLegacyAccount(a);
              if (next) setAccount(next);
            } catch (err) { alert(String(err)); }
          } }, t("パスワードを設定して暗号化", "Set a password and encrypt")))
      : "";
    const name = S.profiles.get(a.pubkey)?.name;
    // プロフィール編集: 押したときに今のプロフィールを取得し、変えた項目だけ上書きして保存する
    const profileBox = h("div", { class: "profile-edit" });
    const openProfile = async () => {
      const relayList = relayInput();
      if (!relayList) return;
      profileBox.replaceChildren(h("p", { class: "muted" }, t("今のプロフィールを取得しています…", "Fetching your current profile…")));
      let current: Awaited<ReturnType<typeof fetchProfileRaw>>;
      try {
        current = await fetchProfileRaw(relayList, a.pubkey);
      } catch (err) {
        return profileBox.replaceChildren(h("p", { class: "err" }, String(err)));
      }
      const f = profileFieldsOf(current?.raw ?? {});
      const nameIn = h("input", { type: "text", value: f.name, placeholder: t("表示名", "Display name") });
      const aboutIn = h("textarea", { rows: 2, value: f.about, placeholder: t("自己紹介", "About") });
      const picIn = h("input", { type: "text", value: f.picture, placeholder: t("https://…(アイコン画像の URL)", "https://… (avatar image URL)") });
      const ludIn = h("input", { type: "text", value: f.lud16, placeholder: "name@example.com" });
      const save = async () => {
        const next = { name: nameIn.value.trim(), about: aboutIn.value.trim(), picture: picIn.value.trim(), lud16: ludIn.value.trim() };
        if (!next.name) return alert(t("名前を入れてください", "Please enter a name"));
        const keepNote = current
          ? t("ここで編集していない項目(Web サイトや NIP-05 など)は、今の内容のまま残します。",
              "Fields not edited here (website, NIP-05, etc.) are kept as they are.")
          : t("⚠ 今のプロフィールをリレーから取得できませんでした。このまま保存すると、他のクライアントで設定した項目(Web サイトや NIP-05 など)が消える可能性があります。プロフィールを一度も作っていない場合だけ続けてください。",
              "⚠ Couldn't fetch your current profile from the relays. Saving now may erase fields set in other clients (website, NIP-05, etc.). Continue only if you've never created a profile.");
        if (!confirm(t(
          `プロフィールを公開します(誰でも見られます)。\n\n名前: ${next.name}\n\n${keepNote}\n\n送信先:\n${relayList.join("\n")}`,
          `Publish your profile (visible to everyone).\n\nName: ${next.name}\n\n${keepNote}\n\nRelays:\n${relayList.join("\n")}`))) return;
        try {
          const res = await publishProfile(relayList, signerFor(a), current, next);
          S.profiles.set(a.pubkey, { name: next.name, picture: next.picture || undefined, bot: false });
          alert(t(`${res.total} 件中 ${res.ok} 件のリレーに保存しました。`, `Saved to ${res.ok} of ${res.total} relays.`));
          drawAccount();
        } catch (err) {
          alert(t(`保存に失敗しました: ${String(err)}`, `Failed to save: ${String(err)}`));
        }
      };
      profileBox.replaceChildren(
        current ? "" : h("div", { class: "warn-box" }, h("small", {}, t(
          "今のプロフィールをリレーから取得できませんでした。保存すると、他のクライアントで設定した項目が消える可能性があります。",
          "Couldn't fetch your current profile from the relays. Saving may erase fields set in other clients."))),
        field(t("名前", "Name"), nameIn),
        field(t("自己紹介", "About"), aboutIn),
        field(t("アイコン画像の URL", "Avatar image URL"), picIn),
        field(t("ライトニングアドレス", "Lightning address"), ludIn,
          t("公開した Recipe に zap してもらうための受け取り先。空ならそのまま", "Where zaps for your published Recipes go. Leave empty to keep as is")),
        h("div", { class: "row" },
          h("button", { class: "btn small", onclick: () => void save() }, t("プロフィールを保存", "Save profile")),
          h("button", { class: "btn small", onclick: () => profileBox.replaceChildren() }, t("閉じる", "Close"))),
      );
    };
    const locked = accountIsLocked(a);
    accountBox.replaceChildren(
      legacyWarn,
      h("div", { class: "account-now" },
        h("div", {},
          h("b", {}, name || shortNpub(a.pubkey)), " ",
          h("span", { class: "muted" },
            a.type === "nip07" ? t("(拡張機能)", "(extension)")
            : a.sk ? t("(このブラウザに保存した鍵・暗号化なし)", "(key saved in this browser, not encrypted)")
            : locked ? t("(暗号化して保存した鍵・ロック中)", "(encrypted key, locked)")
            : t("(暗号化して保存した鍵・ロック解除中)", "(encrypted key, unlocked)"))),
        h("small", { class: "muted mono" }, npubOf(a.pubkey))),
      h("div", { class: "row" },
        h("button", { class: "btn small", onclick: () => void openProfile(), title: t("リレーから今のプロフィールを取得して編集します", "Fetch your current profile from the relays and edit it") },
          t("プロフィールを編集", "Edit profile")),
        a.type === "local" && !a.sk && !locked
          ? h("button", { class: "btn small", onclick: () => { lockAccount(a); drawAccount(); },
              title: t("メモリ上の秘密鍵を消します。次に署名するときにパスワードを聞きます", "Clears the key from memory. You'll be asked for the password next time you sign") }, t("ロック", "Lock"))
          : "",
        a.type === "local" && a.ncryptsec
          ? h("button", { class: "btn small", onclick: () => prompt(t("暗号化した秘密鍵(ncryptsec)。パスワードと一緒に保管してください。", "Your encrypted secret key (ncryptsec). Keep it together with your password."), a.ncryptsec) },
              t("バックアップ(ncryptsec)", "Backup (ncryptsec)"))
          : "",
        h("button", { class: "btn small", onclick: () => {
          const msg = a.type === "local"
            ? t("ログアウトすると、このブラウザに保存した秘密鍵を削除します。バックアップしていない鍵は二度と使えなくなります。よろしいですか?",
                "Logging out deletes the secret key saved in this browser. Without a backup, the key is gone for good. Continue?")
            : t("ログアウトしますか?", "Log out?");
          if (!confirm(msg)) return;
          lockAccount(a);
          setAccount(null);
        } }, t("ログアウト", "Log out"))),
      profileBox,
    );
  };
  drawAccount();

  const save = () => {
    const relayList = relayInput();
    if (!relayList) return; // 使えないリレーがあるときは保存しない(直してもらう)
    const key0 = backendKey(S.settings.backend);
    // API キーは「入力したときの送り先」に結び付ける。キーをそのままに Base URL だけ別のサーバーに変えたら、
    // 前のサーバー用のキーが新しいサーバーに送られないよう、キーを消して入れ直してもらう
    const so0 = S.settings.backend.systemone;
    const soBase = soUrl.value.trim();
    let soApiKey = soKey.value;
    let soKeyOrigin: string | undefined = soApiKey ? originOf(soBase) ?? undefined : undefined;
    if (soApiKey && soApiKey === so0.apiKey && so0.keyOrigin && so0.keyOrigin !== soKeyOrigin) {
      soApiKey = "";
      soKeyOrigin = undefined;
      alert(t(
        "Base URL を別のサーバーに変えたので、前のサーバー用の API キーは消しました(新しいサーバーに送らないため)。新しいサーバーの API キーを入れ直してください。",
        "Because the Base URL now points to a different server, the API key for the previous server was cleared (so it isn't sent to the new one). Enter the API key for the new server."));
    }
    const empty = d.recipes.filter((r) => !r.instructions.trim());
    if (empty.length) alert(t(`仮説文が空の Recipe は保存されません:\n${empty.map((r) => r.name).join("\n")}`,
      `Recipes with an empty hypothesis are not saved:\n${empty.map((r) => r.name).join("\n")}`));
    S.settings = {
      lang: langSelect.value === "ja" ? "ja" : "en",
      relays: relayList,
      recipes: d.recipes.map((r) => ({ ...r, name: r.name.trim() || t("無題", "Untitled"), instructions: r.instructions.trim() })).filter((r) => r.instructions),
      picks: d.picks,
      picksFromFollows: picksFollow.checked,
      picksFollowListsOf: [...listsOf],
      autoStart: autoStart.checked,
      grind: {
        minLength: Number(minLen.value) || 0,
        langOnly: langOnly.checked,
        skipReplies: noReply.checked,
        muteWords: lines(mute.value),
        skipBots: skipBots.checked,
        mutedAuthors: [...new Set(lines(mutedAuthors.value).map(toHexPubkey).filter((x): x is string => !!x))],
        maxQueue: Math.min(MAX_QUEUE_LIMIT, Math.max(10, Math.round(Number(maxQ.value)) || 200)),
      },
      backend: {
        kind: kindValue,
        // URL は「URL から保存」でも使うので、どの読み込み先でも残しておく
        laya: { source: layaSource, model: layaUrlInput.value.trim(), device: layaDevice.value as Settings["backend"]["laya"]["device"] },
        embed: {
          model: embModel.value.trim(),
          device: embDevice.value as Settings["backend"]["embed"]["device"],
          dtype: embDtype.value,
          prefix: embPrefix.value,
        },
        nli: {
          model: nliModel.value.trim(),
          device: nliDevice.value as Settings["backend"]["nli"]["device"],
          dtype: nliDtype.value,
          scoring: nliScoring.checked ? "3way" : "2way",
        },
        systemone: { baseUrl: soBase, apiKey: soApiKey, keyOrigin: soKeyOrigin, model: soModel.value.trim() },
      },
      display: { showImages: showImages.checked },
      sources: { tagLookbackHours: Math.min(168, Math.max(1, Number(tagHours.value) || 24)) },
    };
    // 判定器や採点方式が変わると点数の尺度が変わるので、判定済みの点数は捨てて判定し直す
    if (backendKey(S.settings.backend) !== key0) S.brewed.clear();
    saveSettings(S.settings);
    // 作り込んだ設定が、容量不足でブラウザに消されないよう頼む(利用者が「保存」を押したときだけ。Firefox は確認を出すため)
    requestPersist();
    setLang(S.settings.lang);
    const wasRunning = S.running;
    if (wasRunning) stop();
    renderAll();
    if (wasRunning) void start();
  };

  const field = (label: string, input: HTMLElement, note?: string) =>
    h("label", { class: "field" }, h("span", {}, label), input, note ? h("small", { class: "muted" }, note) : null);
  // オン・オフの設定は、左にラベル・右にトグルスイッチ
  const toggle = (input: HTMLInputElement, label: string, note?: string) =>
    h("label", { class: "toggle" }, h("span", { class: "tlabel" }, label, note ? h("small", { class: "muted" }, note) : null), input);
  // 普段触らない細かい設定は折りたたむ
  const advanced = (...children: HTMLElement[]) => h("details", { class: "advanced" }, h("summary", {}, t("詳細設定", "Advanced")), ...children);
  const deviceLabel = t("実行場所", "Device");

  panels.set("embed-browser", h("div", { class: "panel" },
    h("p", { class: "muted" }, t("Recipe の「例」と 👍/👎 から学習します。設定は通常このままで大丈夫です。",
      "Learns from each Recipe's examples and your 👍/👎. The defaults are usually fine.")),
    advanced(
      field(t("モデル", "Model"), embModel, t("既定: Xenova/multilingual-e5-small", "Default: Xenova/multilingual-e5-small")),
      field(deviceLabel, embDevice, t("自動 = fp16 対応の GPU があれば GPU、なければ CPU", "Auto = GPU if it supports fp16, otherwise CPU")),
      field("dtype", embDtype),
      field(t("接頭辞", "Prefix"), embPrefix, t("e5 系は「query: 」。他のモデルでは空にする", "\"query: \" for e5 models. Leave empty for other models")))));
  panels.set("laya-browser", h("div", { class: "panel" },
    h("span", { class: "rlabel" }, t("モデルの読み込み先", "Model source")),
    layaSourceBox,
    layaUrlField,
    layaStore,
    advanced(field(deviceLabel, layaDevice, t("自動 = GPU を試し、ダメなら CPU", "Auto = try GPU, fall back to CPU")))));
  panels.set("nli-browser", h("div", { class: "panel" },
    toggle(nliScoring, t("「中立」も考慮して採点する(推奨)", "Also consider \"neutral\" when scoring (recommended)"),
      t("オフにすると旧方式。無関係な投稿でも 0.5 前後になりがち", "Off = the old method; unrelated posts tend to score around 0.5")),
    advanced(
      field(t("モデル", "Model"), nliModel),
      field(deviceLabel, nliDevice),
      field("dtype", nliDtype, t("auto = GPU なら fp16(約560MB)、CPU なら q8(約340MB)", "auto = fp16 on GPU (~560MB), q8 on CPU (~340MB)")))));
  panels.set("systemone-http", h("div", { class: "panel" },
    field("Base URL", soUrl, t("Jev 本家: https://api.typesafe.ai / ローカル: http://localhost:<port>", "Jev (official): https://api.typesafe.ai / local: http://localhost:<port>")),
    field(t("API キー", "API key"), soKey, t("このブラウザの localStorage に平文で保存されます", "Stored in plain text in this browser's localStorage")),
    field("model", soModel)));
  showPanel();

  // 大項目: 見出しと説明はカードの外、設定の中身はカードの中
  const group = (title: string, desc: string | null, ...children: (HTMLElement | string)[]) =>
    h("section", { class: "group" },
      h("h2", { class: "group-title" }, title),
      desc ? h("p", { class: "group-desc muted" }, desc) : null,
      h("div", { class: "card" }, ...children));
  // 中身が自分でカードになっているもの(Recipe の一覧)は、外側のカードで包まない
  const plainGroup = (title: string, desc: string | null, ...children: (HTMLElement | string)[]) =>
    h("section", { class: "group" },
      h("h2", { class: "group-title" }, title),
      desc ? h("p", { class: "group-desc muted" }, desc) : null,
      ...children);

  return h("div", { class: "settings" },
    group(t("言語", "Language"), null,
      field(t("画面の言語", "Display language"), langSelect,
        t("「保存」で切り替わります。Grind の「選んだ言語の投稿だけ」も、この言語で絞ります。",
          "Applied when you press \"Save\". Grind's \"Only posts in the selected language\" also filters by this language."))),
    group(t("アカウント", "Account"), t("Recipe の公開に使います。投稿を読むだけならログインは不要です。", "Used to publish Recipes. You don't need to log in just to read."), accountBox),
    plainGroup(t("Recipes(抽出条件)", "Recipes (filters)"),
      t("1つの Recipe = 1つのタイムライン。依頼文(「〜をまとめてほしい」)ではなく、投稿について成り立つかを判定できる文で書きます。" +
        "例: ✗「Bitcoin の技術的な投稿をまとめてほしい」→ ○「この投稿はビットコインの L1 や L2(ライトニング等)の技術的な内容を含んでいる。」",
        "One Recipe = one timeline. Write a statement that can be judged true or false about a post, not a request (\"collect posts about …\"). " +
        "e.g. ✗ \"Collect technical posts about Bitcoin\" → ✓ \"This post contains technical content about Bitcoin L1 or L2 (Lightning, etc.).\""),
      recipeBox),
    group(t("公開されている Recipe", "Published Recipes"),
      t("他の人が育てて公開した Recipe を取り込めます。学習済みモデルつきなら、最初から育った状態で使えます。自分の 👍/👎 でさらに自分好みに育ちます。",
        "Import Recipes that others trained and published. With a trained model, it works well from the start, and your 👍/👎 tune it further to your taste."),
      h("div", { class: "row" }, h("button", { class: "btn small", onclick: () => void searchShared() }, t("リレーから探す", "Search relays"))),
      toggle(onlyUsable, t("今の環境でそのまま使えるものだけ表示", "Only show ones that work as-is in your setup"), t("保存済みの判定器の設定と比べます", "Compared with your saved Brewer settings")),
      sharedBox),
    group(t("Picks(選んだ人だけの TL)", "Picks (timeline of chosen people)"), t("選んだ人の投稿を、判定せずに新しい順で並べます。", "Shows posts from chosen people, newest first, without scoring."),
      toggle(picksFollow, t("ログイン中のアカウントのフォローを表示する", "Show follows of the logged-in account"),
        t("Recipe のタブで「フォロー」した人もここに加わります", "People you \"Follow\" from a Recipe tab are added here too")),
      h("div", { class: "rfield" },
        h("span", { class: "rlabel" }, t("フォロー一覧を加える人", "Add the follow lists of")),
        h("small", { class: "muted" }, t("この人がフォローしている人全員の投稿も Picks に出します。開始のたびに取り直します。",
          "Posts from everyone these people follow are also shown in Picks. Refetched every time you start.")),
        h("div", { class: "row" }, listInput, h("button", { class: "btn small", onclick: () => void addList() }, t("追加", "Add"))),
        listBox)),
    group(t("Brewer(判定器)", "Brewer (scorer)"), t("投稿が Recipe に合うかを判定する仕組みを選びます。選んだものの設定だけが下に出ます。",
      "Choose how posts are judged against your Recipes. Only the selected one's settings are shown below."),
      kindBox,
      ...panels.values()),
    group(t("Grind(前処理)", "Grind (pre-filter)"), t("判定の前に、明らかに不要な投稿を安く捨てます。", "Cheaply drops obviously unwanted posts before scoring."),
      toggle(langOnly, t("選んだ言語の投稿だけ", "Only posts in the selected language"),
        t("いまは日本語(かな・漢字を含む投稿)。言語は上の「言語」で選びます",
          "Currently English (Latin-script posts with common English words). Choose the language under \"Language\" above")),
      toggle(noReply, t("リプライを除外", "Skip replies")),
      toggle(skipBots, t("bot を除外", "Skip bots"), t("プロフィールで bot と申告している人、名前に bot / ボット を含む人", "Accounts that declare themselves bots in their profile, or have \"bot\" in their name")),
      field(t("最小文字数", "Minimum length (characters)"), minLen),
      field(t("ミュート語(1行に1つ)", "Muted words (one per line)"), mute),
      field(t("ミュートした人", "Muted people"), mutedAuthors, t("カードの 🔇 で追加。行を消して保存すると解除", "Add with 🔇 on a card. Delete the line and save to unmute")),
      advanced(field(t("判定待ちの上限", "Max queue size"), maxQ, t("超えたら古いものから捨てる", "Oldest posts are dropped beyond this")))),
    group(t("表示", "Display"), null,
      toggle(autoStart, t("ページを開いたら自動で開始する", "Start automatically when the page opens"),
        t("オフなら、右上の「開始」を押すまでリレーに接続せず、モデルも読み込みません。初めて開いたときは、オンでも一度「開始」を押すまでつながりません",
          "If off, nothing connects to relays or loads a model until you press \"Start\" at the top right. On your very first visit, nothing connects until you press \"Start\" once, even if this is on")),
      toggle(showImages, t("画像を最初から表示する", "Show images right away"),
        t("オフなら「🖼 画像」を押したものだけ表示。読み込むと画像のサーバーにあなたの IP アドレスが伝わります",
          "If off, only images you click \"🖼 image\" on are shown. Loading an image reveals your IP address to its server"))),
    group(t("リレー", "Relays"), t("投稿を取ってくる接続先です。", "Where posts are fetched from."),
      field(t("接続先(1行に1つ)", "Relays (one per line)"), relays),
      field(t("ハッシュタグ取得でさかのぼる時間(時間)", "Hashtag lookback (hours)"), tagHours,
        t("Recipe にハッシュタグを書いたときだけ使います(最大 168 = 7日)", "Only used when a Recipe has hashtags (max 168 = 7 days)"))),
    group(t("データ", "Data"), t(
      `保存済みの 👍/👎 ${S.feedback.length} 件。書き出せるものは、今の判定器(${brewerName(S.settings.backend.kind)})に合わせて出します。`,
      `${S.feedback.length} saved 👍/👎. Exports match the current Brewer (${brewerName(S.settings.backend.kind)}).`),
      h("div", { class: "export-list" },
        exportItem(t("学習データ(JSONL)", "Training data (JSONL)"),
          t("👍/👎 1件を1行に。投稿の本文・Recipe の仮説文・正解(1/0)の組で、Laya などをあとで学習させるのに使えます。",
            "One 👍/👎 per line: post text, Recipe hypothesis, and label (1/0). Useful for training Laya etc. later."),
          exportTrainingData),
        S.settings.backend.kind === "embed-browser"
          ? exportItem(t("学習済みモデル(JSON)", "Trained models (JSON)"),
              t("Recipe ごとの学習済みモデル(重みと切片)と、学習に使った埋め込みモデル名。「開始」中だけ書き出せます。",
                "Each Recipe's trained model (weights and bias) and the embedding model used. Only available while running."),
              () => void exportEmbedModels())
          : "",
        exportItem(t("バックアップ(JSON)", "Backup (JSON)"), t(
          "設定(Recipe を含む)と 👍/👎 のすべて。下の「バックアップから戻す」で読み込めます。秘密鍵・API キーは含めません。",
          "All settings (including Recipes) and 👍/👎. Load it with \"Restore from a backup\" below. Secret keys and API keys are excluded."), exportBackup),
        restoreItem()),
      h("div", { class: "row danger-zone" },
        h("button", { class: "btn small danger", onclick: () => {
          if (confirm(t("👍/👎 の記録を全部消しますか?(元に戻せません)", "Delete all 👍/👎 records? (This can't be undone)"))) { S.feedback = []; saveFeedback([]); renderMain(); }
        } }, t("👍/👎 を全消去", "Delete all 👍/👎")),
        h("button", { class: "btn small danger", onclick: () => {
          if (confirm(t("設定を初期値に戻しますか?", "Reset settings to defaults?"))) { S.settings = defaultSettings(S.settings.lang); saveSettings(S.settings); renderAll(); }
        } }, t("設定を初期化", "Reset settings")))),
    h("div", { class: "save" }, h("button", { class: "btn start", onclick: save }, t("保存", "Save"))),
  );
}

// ---------- 書き出し(判定器の種類ごとに中身を分ける) ----------

function download(name: string, text: string, mime: string) {
  const blob = new Blob([text], { type: mime });
  const a = h("a", { href: URL.createObjectURL(blob), download: name });
  a.click();
  URL.revokeObjectURL(a.href);
}

const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");

/**
 * 学習データ(JSONL、どの判定器でも共通)。👍/👎 1件 = 1行。
 * Laya / NLI と同じ「投稿(state)+ 質問(仮説文)→ 正解」の形なので、そのまま学習に使える。
 *   {"recipe":"名前","recipe_id":"…","state":"投稿の本文(引用展開後)","question":{"type":"noul","instructions":"仮説文"},"label":1}
 */
function exportTrainingData() {
  const recipes = new Map(S.settings.recipes.map((r) => [r.id, r]));
  const rows = S.feedback.flatMap((f) => {
    const r = recipes.get(f.recipeId);
    if (!r) return []; // 消した Recipe の分は、仮説文が分からないので出さない
    return [JSON.stringify({ recipe: r.name, recipe_id: r.id, state: f.content, question: { type: "noul", instructions: r.instructions }, label: f.label })];
  });
  if (rows.length === 0) return alert(t("書き出せる 👍/👎 がありません。", "No 👍/👎 to export."));
  download(`dripper-training-${stamp()}.jsonl`, rows.join("\n") + "\n", "application/x-ndjson");
}

/** 埋め込み判定器の学習済みモデル(Recipe ごと)。判定器が「開始」中のときだけ書き出せる。 */
async function exportEmbedModels() {
  const brewer = S.brewer;
  if (S.settings.backend.kind !== "embed-browser" || !brewer?.exportModel || S.brewerStatus.phase !== "ready")
    return alert(t("埋め込み判定器で「開始」している間だけ書き出せます。", "Only available while running with the embedding Brewer."));
  const out = [];
  for (const r of S.settings.recipes) {
    const model = await brewer.exportModel(r.id, questionFor(r, S.feedback));
    out.push({ id: r.id, name: r.name, instructions: r.instructions, threshold: r.threshold, model });
  }
  const trained = out.filter((x) => x.model).length;
  if (trained === 0) return alert(t("学習済みの Recipe がありません(👍 と 👎 がそれぞれ3件以上で学習します)。", "No trained Recipes (training needs at least 3 👍 and 3 👎)."));
  download(`dripper-embed-models-${stamp()}.json`,
    JSON.stringify({ format: "dripper-embed-v1", embedder: S.settings.backend.embed.model, prefix: S.settings.backend.embed.prefix, recipes: out }, null, 2),
    "application/json");
}

/** バックアップ(設定と 👍/👎)。API キーなどの秘密は含めない。 */
function exportBackup() {
  download(`dripper-backup-${stamp()}.json`,
    makeBackup({ settings: S.settings, feedback: S.feedback, contactSeenAt: loadAllContactSeenAt() }, Date.now()), "application/json");
}

/**
 * バックアップを読み込んで戻す。👍/👎 と Recipe は今のものと合わせ(消えるものは無い)、その他の設定はバックアップの内容にする。
 * 中身の確認と合わせ方は core/backup.ts。反映したら、ページを読み込み直して最初から始める。
 */
async function restoreFromFile(file: File) {
  const r = file.size > BACKUP_MAX ? ({ ok: false, reason: "too-large" } as const) : parseBackup(await file.text());
  if (!r.ok)
    return alert(r.reason === "too-large" ? t("ファイルが大きすぎます", "The file is too large")
      : t("Dripper のバックアップ(dripper-backup-v1)ではないようです", "This doesn't look like a Dripper backup (dripper-backup-v1)"));
  const b = r.backup;
  // 人から受け取ったバックアップで、知らないうちに通信先が変わらないよう、新しく通信先になるものを見せる
  const label = { relay: t("リレー", "Relay"), systemone: t("判定サーバー", "Scoring server"), laya: t("Laya のモデル", "Laya model"),
    embed: t("埋め込みモデル", "Embedding model"), nli: t("NLI モデル", "NLI model") };
  const dests = newDestinations(S.settings, b.settings);
  const destText = dests.length === 0 ? ""
    : t("\n\n⚠ 新しく通信先になるもの(自分で作ったバックアップでなければ、よく確かめてください):\n",
        "\n\n⚠ New places Dripper will connect to (check carefully if you didn't make this backup yourself):\n") +
      dests.slice(0, 15).map((d) => `・${label[d.what]}: ${d.value.slice(0, 200)}`).join("\n") +
      (dests.length > 15 ? t(`\n…ほか ${dests.length - 15} 件`, `\n…and ${dests.length - 15} more`) : "");
  if (!confirm(t(
    `バックアップを読み込みます。\n\nRecipe ${b.settings.recipes.length} 件・👍/👎 ${b.feedback.length} 件${destText}\n\n` +
    `・Recipe と 👍/👎 は、今あるものと合わせます(どちらかにしか無いものは残ります。同じものはバックアップ/新しい方を使います)\n` +
    `・リレー・判定器などの設定は、バックアップの内容になります\n` +
    `・秘密鍵と API キーはバックアップに含まれないので、今のものがそのまま使われます\n\n読み込んだら、ページを開き直します。`,
    `Restore this backup?\n\n${b.settings.recipes.length} Recipes, ${b.feedback.length} 👍/👎${destText}\n\n` +
    `• Recipes and 👍/👎 are merged with what you have (nothing is dropped; for duplicates the backup / newer one wins)\n` +
    `• Other settings such as relays and the Brewer are replaced by the backup\n` +
    `• Secret keys and API keys aren't in backups, so your current ones stay\n\nThe page will reload afterwards.`))) return;
  const next = restoreBackup({ settings: S.settings, feedback: S.feedback, contactSeenAt: loadAllContactSeenAt() }, b);
  stop();
  saveSettings(next.settings);
  saveFeedback(next.feedback);
  saveAllContactSeenAt(next.contactSeenAt);
  requestPersist();
  location.reload();
}

/**
 * パスワード入力のダイアログ。ブラウザの prompt() は入力した文字が見えてしまうので使わない。
 * confirm = true のときは2回入力させ、一致と長さを確かめる(新しいパスワードを決めるとき)。
 */
function passwordDialog(opts: { title: string; message: string; confirm: boolean }): Promise<string | null> {
  return new Promise((resolve) => {
    const pw1 = h("input", { type: "password", autocomplete: opts.confirm ? "new-password" : "current-password", placeholder: t("パスワード", "Password") });
    const pw2 = h("input", { type: "password", autocomplete: "new-password", placeholder: t("もう一度入力", "Enter again") });
    const err = h("div", { class: "err" });
    const dlg = h("dialog", { class: "pw-dialog" });
    const done = (v: string | null) => {
      pw1.value = "";
      pw2.value = "";
      dlg.close();
      dlg.remove();
      resolve(v);
    };
    const ok = () => {
      const v = pw1.value;
      if (opts.confirm) {
        if (v.length < MIN_PASSWORD) return void (err.textContent = t(`${MIN_PASSWORD} 文字以上にしてください`, `Use at least ${MIN_PASSWORD} characters`));
        if (v !== pw2.value) return void (err.textContent = t("2回の入力が一致しません", "The two entries don't match"));
      } else if (!v) return void (err.textContent = t("パスワードを入力してください", "Please enter the password"));
      done(v);
    };
    const form = h("form", { onsubmit: (e: Event) => { e.preventDefault(); ok(); } },
      h("h3", {}, opts.title),
      h("p", { class: "muted" }, opts.message),
      pw1,
      opts.confirm ? pw2 : "",
      err,
      h("div", { class: "row" },
        h("button", { type: "submit", class: "btn start" }, "OK"),
        h("button", { type: "button", class: "btn small", onclick: () => done(null) }, t("キャンセル", "Cancel"))));
    dlg.append(form);
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); done(null); }); // Esc キー
    document.body.append(dlg);
    dlg.showModal();
    pw1.focus();
  });
}

setLang(S.settings.lang);
setPasswordPrompt(passwordDialog);
if (S.account) S.contactSeenAt = loadContactSeenAt(S.account.pubkey);
renderAll();
// 初めて開いた人(設定がまだ保存されていない)は、自分で「開始」を押すまでリレーにもモデルの配布元にもつながない。
// 開くだけで IP アドレスが外部に伝わったり、大きなモデルのダウンロードが始まったりしないように
if (S.settings.autoStart && hasSavedSettings()) void start();
