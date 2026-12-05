// 通信(リレー)と鍵の管理。Nostr のリレーに接続するのと、秘密鍵で署名するのは、このファイルだけ。
// 受け取ったデータの確認や、何を送るかの判断は core/(純粋な処理)が行い、ここはそれを呼ぶだけにする。
import { SimplePool } from "nostr-tools/pool";
import * as nip19 from "nostr-tools/nip19";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { decrypt as nip49Decrypt, encrypt as nip49Encrypt } from "nostr-tools/nip49";
import { t } from "./i18n";
import { followTargets, followTemplate, latestValid } from "./core/follow";
import { LOGN_OK, MIN_PASSWORD, ncryptsecHeader, ncryptsecPlan, passwordLongEnough } from "./core/policy";
import { latestProfiles, parseProfileRaw, profileTemplate } from "./core/profile";
import { dTagOf, naddrOf, RECIPE_KIND, recipeTemplate, selectPublishedRecipes, unpublishTemplates } from "./core/recipe";
import type { Account, EventTemplate, NostrEvent, Profile, ProfileFields, PublishedRecipe, QuoteRef, SharedRecipe } from "./core/types";

export type { Account, NostrEvent, Profile, PublishedRecipe } from "./core/types";

const sigFailed = () => t("署名の検証に失敗しました(拡張機能のアカウントを確認してください)", "Signature verification failed (check the account in your extension)");
const nowSec = () => Math.floor(Date.now() / 1000);
const verify = (e: NostrEvent) => verifyEvent(e as Parameters<typeof verifyEvent>[0]);

// nostr-tools の SimplePool は、受け取ったイベントの署名と、問い合わせ条件(filter)に合っているかを確かめてから渡す
export const pool = new SimplePool();

/** 一度きりの問い合わせ(querySync)の待ち時間の上限。応答しないリレーで止まり続けないように。 */
export const QUERY_WAIT = 6000;

export interface Sub {
  close(): void;
}

/** global(全リレーの kind:1)を購読する。直近 lookbackSec 秒分も取得する。 */
export function subscribeGlobal(relays: string[], lookbackSec: number, onEvent: (e: NostrEvent) => void): Sub {
  return pool.subscribe(relays, { kinds: [1], since: nowSec() - lookbackSec }, { onevent: (e) => onEvent(e as NostrEvent) });
}

/** ハッシュタグ(t タグ)付きの kind:1 を、lookbackSec 秒さかのぼって購読する。 */
export function subscribeTags(relays: string[], tags: string[], lookbackSec: number, onEvent: (e: NostrEvent) => void): Sub | null {
  // t タグは小文字で付けるのが慣例だが、そうでない投稿もあるので両方で問い合わせる
  const tt = [...new Set(tags.flatMap((x) => [x, x.toLowerCase()]))].filter(Boolean);
  if (tt.length === 0) return null;
  return pool.subscribe(relays, { kinds: [1], "#t": tt, since: nowSec() - lookbackSec, limit: 500 }, { onevent: (e) => onEvent(e as NostrEvent) });
}

/**
 * Picks: 選んだ人だけの kind:1 を購読する(判定しない)。
 * フォローが多いとリレーが大きすぎるフィルタを拒むので、200 人ずつに分けて購読する。
 */
export function subscribePicks(relays: string[], authors: string[], onEvent: (e: NostrEvent) => void): Sub | null {
  if (authors.length === 0) return null;
  const subs: Sub[] = [];
  for (let i = 0; i < authors.length; i += 200) {
    const chunk = authors.slice(i, i + 200);
    subs.push(pool.subscribe(relays, { kinds: [1], authors: chunk, limit: Math.min(300, chunk.length * 10) }, { onevent: (e) => onEvent(e as NostrEvent) }));
  }
  return { close: () => subs.forEach((s) => s.close()) };
}

/** フォロー一覧(kind:3)の最新版。全リレーから集めて一番新しいものを使う。見つからなければ null。 */
export async function fetchContactList(relays: string[], pubkey: string): Promise<NostrEvent | null> {
  const evs = (await pool.querySync(relays, { kinds: [3], authors: [pubkey] }, { maxWait: QUERY_WAIT })) as NostrEvent[];
  return latestValid(evs, pubkey, verify);
}

/** 指定した人のフォロー(kind:3)の pubkey 一覧。 */
export async function fetchFollows(relays: string[], pubkey: string): Promise<string[]> {
  const ev = await fetchContactList(relays, pubkey);
  return ev ? followTargets(ev) : [];
}

/**
 * 1人フォローする。呼び出し側が直前に取得した最新の一覧(current)に1人足して保存する
 * (保存してよいかの判断は core/follow.ts の decideFollow で先に行うこと)。
 */
export async function publishFollow(relays: string[], signer: Signer, current: NostrEvent | null, target: string): Promise<{ ok: number; total: number; follows: string[]; createdAt: number }> {
  if (current && current.pubkey !== signer.pubkey) throw new Error(t("ログイン中のアカウントのフォロー一覧ではありません", "This follow list does not belong to the logged-in account"));
  const signed = await signer.sign(followTemplate(current, target, nowSec()));
  const results = await Promise.allSettled(pool.publish(relays, signed as Parameters<typeof pool.publish>[1]));
  return { ok: results.filter((r) => r.status === "fulfilled").length, total: relays.length, follows: followTargets(signed), createdAt: signed.created_at };
}

/** 表示名などを人ごとの最新版で取得する。 */
export async function fetchProfiles(relays: string[], pubkeys: string[]): Promise<Map<string, Profile>> {
  if (pubkeys.length === 0) return new Map();
  const evs = (await pool.querySync(relays, { kinds: [0], authors: pubkeys }, { maxWait: QUERY_WAIT })) as NostrEvent[];
  const wanted = new Set(pubkeys);
  return latestProfiles(evs.filter((e) => wanted.has(e.pubkey)));
}

const eventCache = new Map<string, Promise<NostrEvent | null>>();

/** ID で投稿を1件取得(キャッシュつき、タイムアウトつき)。接続先は自分で設定したリレーだけ。 */
export function fetchEvent(relays: string[], ref: QuoteRef, timeoutMs = 4000): Promise<NostrEvent | null> {
  const hit = eventCache.get(ref.id);
  if (hit) return hit;
  const p = Promise.race([
    // 頼んだ ID と違うイベントが返ってきたら使わない(すり替え対策。pool も確かめているが、ここでも確かめる)
    pool.get(relays, { ids: [ref.id] }).then((e) => ((e as NostrEvent | null)?.id === ref.id ? (e as NostrEvent) : null)),
    new Promise<null>((r) => setTimeout(() => r(null), timeoutMs)),
  ]).catch(() => null);
  eventCache.set(ref.id, p);
  // 取れなかった(タイムアウト・失敗)ものは覚えておかない。リレーが一時的に遅かっただけなら、次は取れるように
  void p.then((e) => { if (!e && eventCache.get(ref.id) === p) eventCache.delete(ref.id); });
  if (eventCache.size > 3000) eventCache.delete(eventCache.keys().next().value!);
  return p;
}

/**
 * 今のプロフィール(kind:0)の中身をそのまま返す。見つからない・読めないときは null。
 * null のまま保存すると他のクライアントで設定した項目が消えるので、呼び出し側で必ず確認すること。
 */
export async function fetchProfileRaw(relays: string[], pubkey: string): Promise<{ raw: Record<string, unknown>; createdAt: number } | null> {
  const evs = (await pool.querySync(relays, { kinds: [0], authors: [pubkey] }, { maxWait: QUERY_WAIT })) as NostrEvent[];
  const latest = latestValid(evs, pubkey, verify);
  const raw = latest ? parseProfileRaw(latest.content) : null;
  return latest && raw ? { raw, createdAt: latest.created_at } : null;
}

/** 取得済みの中身に、編集した項目だけを上書きして公開する(中身は core/profile.ts の mergeProfileContent)。 */
export async function publishProfile(relays: string[], signer: Signer, current: { raw: Record<string, unknown>; createdAt: number } | null, f: ProfileFields): Promise<{ ok: number; total: number }> {
  const signed = await signer.sign(profileTemplate(current, f, nowSec()));
  const results = await Promise.allSettled(pool.publish(relays, signed as Parameters<typeof pool.publish>[1]));
  return { ok: results.filter((r) => r.status === "fulfilled").length, total: relays.length };
}

// ---------- Recipe の公開・取り込み(NIP-78 の kind 30078。形は core/recipe.ts) ----------

/** ログイン中のアカウントで署名して公開する。lastAt = 前に公開した日時(更新のとき)。成功したリレーの数を返す。 */
export async function publishRecipe(relays: string[], signer: Signer, recipeId: string, shared: SharedRecipe, lastAt?: number): Promise<{ ok: number; total: number; naddr: string; createdAt: number }> {
  const signed = await signer.sign(recipeTemplate(recipeId, shared, nowSec(), lastAt));
  const results = await Promise.allSettled(pool.publish(relays, signed as Parameters<typeof pool.publish>[1]));
  return {
    ok: results.filter((r) => r.status === "fulfilled").length,
    total: relays.length,
    naddr: naddrOf(signed.pubkey, dTagOf(recipeId), relays),
    createdAt: signed.created_at,
  };
}

/** 公開を取り消す(空の版で上書き + NIP-09 の削除依頼)。すでに取り込んだ人の手元のコピーは消せない。 */
export async function unpublishRecipe(relays: string[], signer: Signer, recipeId: string, lastAt?: number): Promise<{ ok: number; total: number }> {
  const [tomb, del] = unpublishTemplates(signer.pubkey, recipeId, nowSec(), lastAt);
  const tombstone = await signer.sign(tomb);
  const deletion = await signer.sign(del);
  const results = await Promise.allSettled([
    ...pool.publish(relays, tombstone as Parameters<typeof pool.publish>[1]),
    ...pool.publish(relays, deletion as Parameters<typeof pool.publish>[1]),
  ]);
  // 上書き(1つ目)が届いたリレーの数を成功数とする
  return { ok: results.slice(0, relays.length).filter((r) => r.status === "fulfilled").length, total: relays.length };
}

/** 公開されている Recipe を探す(同じ人の同じ Recipe は最新版だけ)。author を渡すとその人の分だけ。 */
export async function fetchPublishedRecipes(relays: string[], author?: string): Promise<PublishedRecipe[]> {
  const evs = (await pool.querySync(relays, {
    kinds: [RECIPE_KIND], "#t": ["dripper"], limit: 200, ...(author ? { authors: [author] } : {}),
  }, { maxWait: QUERY_WAIT })) as NostrEvent[];
  return selectPublishedRecipes(author ? evs.filter((e) => e.pubkey === author) : evs, { nowSec: nowSec(), relays, verify });
}

// ---------- アカウント(署名) ----------
//   nip07 … 拡張機能(nos2x / Alby など)に署名を任せる。秘密鍵は Dripper に渡らない(推奨)
//   local … 秘密鍵を NIP-49(ncryptsec: scrypt + XChaCha20-Poly1305)でパスワード暗号化して
//           このブラウザに保存し、自分で署名する。復号した鍵はメモリにだけ置き、保存しない。
//           sk(平文の hex)は暗号化の機能を入れる前に保存された古い形式。読み込めるが、暗号化を促す。

interface Nip07 {
  getPublicKey(): Promise<string>;
  signEvent(e: EventTemplate): Promise<NostrEvent>;
}

export function nip07(): Nip07 | null {
  return (globalThis as unknown as { window?: { nostr?: Nip07 } }).window?.nostr ?? null;
}

export interface Signer {
  pubkey: string;
  sign(t: EventTemplate): Promise<NostrEvent>;
}

const hexToBytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

/** パスワードを聞く UI(main.ts が登録する)。キャンセルなら null。 */
type PasswordPrompt = (opts: { title: string; message: string; confirm: boolean }) => Promise<string | null>;
let askPassword: PasswordPrompt = async () => null;
export function setPasswordPrompt(fn: PasswordPrompt) {
  askPassword = fn;
}

/** 復号した秘密鍵(pubkey ごと)。メモリにだけ置く。ページを閉じる・ロック・ログアウトで消える。 */
const unlocked = new Map<string, Uint8Array>();

/** ロック解除で聞き直す回数。 */
export const UNLOCK_TRIES = 3;

/** 秘密鍵をパスワードで暗号化する(NIP-49)。scrypt で数秒かかることがある。 */
function encryptKey(sk: Uint8Array, password: string): string {
  // 入力画面でも確かめているが、他の経路から短いパスワードで暗号化されないよう、ここでも必ず確かめる
  if (!passwordLongEnough(password))
    throw new Error(t(`パスワードは ${MIN_PASSWORD} 文字以上にしてください`, `The password must be at least ${MIN_PASSWORD} characters`));
  return nip49Encrypt(sk, password.normalize("NFKC"), LOGN_OK);
}

/** 秘密鍵がロック中(署名にパスワードが要る)か。 */
export function accountIsLocked(a: Account): boolean {
  return a.type === "local" && !a.sk && !unlocked.has(a.pubkey);
}

/** ロック中ならパスワードを聞いて復号する。キャンセル・失敗なら例外。 */
async function unlock(a: Account & { type: "local" }): Promise<Uint8Array> {
  const have = unlocked.get(a.pubkey);
  if (have) return have;
  if (a.sk) {
    // 古い平文の形式。パスワードなしで署名できてしまうので、先に暗号化してもらう
    throw new Error(t(
      "この秘密鍵は暗号化されていません。設定 →「アカウント」の「パスワードを設定して暗号化」を先に行ってください。",
      "This secret key is not encrypted. First use \"Set a password and encrypt\" in Settings → \"Account\"."));
  }
  if (!a.ncryptsec) throw new Error(t("秘密鍵が保存されていません", "No secret key is stored"));
  for (let tries = 0; tries < UNLOCK_TRIES; tries++) {
    const pw = await askPassword({
      title: t("パスワードを入力", "Enter password"),
      message: tries === 0
        ? t("署名のために、秘密鍵のロックを解除します。", "Unlock your secret key to sign.")
        : t("パスワードが違います。もう一度入力してください。", "Wrong password. Please try again."),
      confirm: false,
    });
    if (pw === null) throw new Error(t("キャンセルしました", "Cancelled"));
    try {
      const sk = nip49Decrypt(a.ncryptsec, pw.normalize("NFKC"));
      // 保存されている公開鍵と違う鍵が出てきたら使わない(ncryptsec と pubkey の組み合わせが壊れている)
      if (getPublicKey(sk) !== a.pubkey) throw new Error("key mismatch");
      unlocked.set(a.pubkey, sk);
      return sk;
    } catch {
      /* 次の試行へ */
    }
  }
  throw new Error(t("パスワードが違います", "Wrong password"));
}

const noNip07 = () => t("NIP-07 拡張(nos2x / Alby など)が見つかりません", "No NIP-07 extension (nos2x, Alby, etc.) found");

/** メモリ上の復号済みの鍵を消す(ベストエフォートで中身もゼロにする)。 */
export function lockAccount(a: Account) {
  const sk = unlocked.get(a.pubkey);
  if (sk) sk.fill(0);
  unlocked.delete(a.pubkey);
}

/**
 * 署名者。sign() は署名を検証し、ログイン中のアカウントの鍵で署名されたことまで確かめてから返す。
 * 呼び出し側で確かめ忘れても、壊れた署名や別のアカウントの署名が送られないように、確認はここで必ず行う。
 */
export function signerFor(a: Account): Signer {
  const raw = a.type === "local"
    ? async (tpl: EventTemplate) => finalizeEvent(tpl, await unlock(a)) as NostrEvent
    : async (tpl: EventTemplate) => {
        const n = nip07();
        if (!n) throw new Error(noNip07());
        return n.signEvent(tpl);
      };
  return {
    pubkey: a.pubkey,
    sign: async (tpl) => {
      const signed = await raw(tpl);
      if (!signed || !verify(signed)) throw new Error(sigFailed());
      if (signed.pubkey !== a.pubkey)
        throw new Error(t("ログイン中のアカウントと違う鍵で署名されました(拡張機能のアカウントを確認してください)",
          "Signed with a key different from the logged-in account (check the account in your extension)"));
      // 拡張機能が頼んだ内容と違うイベントに署名して返してきたら使わない
      if (signed.kind !== tpl.kind || signed.content !== tpl.content || signed.created_at !== tpl.created_at ||
          JSON.stringify(signed.tags) !== JSON.stringify(tpl.tags))
        throw new Error(t("拡張機能が、頼んだ内容と違うイベントに署名しました", "The extension signed an event different from the one requested"));
      return signed;
    },
  };
}

/** NIP-07 でログイン(公開鍵をもらうだけ)。 */
export async function loginNip07(): Promise<Account> {
  const n = nip07();
  if (!n) throw new Error(noNip07());
  const pubkey = await n.getPublicKey();
  if (!/^[0-9a-f]{64}$/.test(pubkey)) throw new Error(t("拡張機能から公開鍵を受け取れませんでした", "Could not get a public key from the extension"));
  return { type: "nip07", pubkey };
}

/** 新しいパスワードを2回聞く。キャンセルなら null。 */
async function askNewPassword(message: string): Promise<string | null> {
  return askPassword({ title: t("パスワードを決める", "Choose a password"), message, confirm: true });
}

/** 新しい鍵ペアを作り、パスワードで暗号化する。バックアップ用の ncryptsec / nsec も返す。キャンセルなら null。 */
export async function createLocalAccount(): Promise<{ account: Account; ncryptsec: string; nsec: string } | null> {
  const pw = await askNewPassword(t(
    "秘密鍵を暗号化して保存するためのパスワードです。忘れると、この鍵は二度と使えません。",
    "This password encrypts your secret key before it is saved. If you forget it, the key can never be used again."));
  if (pw === null) return null;
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const ncryptsec = encryptKey(sk, pw);
  unlocked.set(pubkey, sk);
  return { account: { type: "local", pubkey, ncryptsec }, ncryptsec, nsec: nip19.nsecEncode(sk) };
}

/**
 * 秘密鍵から。nsec / 64 桁の hex なら新しいパスワードで暗号化し、ncryptsec ならそのパスワードで確かめる。
 * 不正なら例外、キャンセルなら null。
 */
export async function importLocalAccount(input: string): Promise<Account | null> {
  const key = input.trim();
  if (key.startsWith("ncryptsec1")) {
    const plan = ncryptsecPlan(key);
    if (plan === "invalid") throw new Error(t("ncryptsec の形式が正しくありません", "Invalid ncryptsec format"));
    if (plan === "too-heavy") {
      const logn = ncryptsecHeader(key)?.logn;
      throw new Error(t(`この ncryptsec は暗号化の設定が重すぎて(logn=${logn})、ブラウザでは復号できません`,
        `This ncryptsec uses too heavy settings (logn=${logn}) to decrypt in a browser`));
    }
    const pw = await askPassword({
      title: t("パスワードを入力", "Enter password"),
      message: t("この ncryptsec を作ったときのパスワードを入力してください。", "Enter the password used to create this ncryptsec."),
      confirm: false,
    });
    if (pw === null) return null;
    let sk: Uint8Array;
    try {
      sk = nip49Decrypt(key, pw.normalize("NFKC"));
    } catch {
      throw new Error(t("パスワードが違うか、ncryptsec が壊れています", "Wrong password, or the ncryptsec is corrupted"));
    }
    const pubkey = getPublicKey(sk);
    // 他のアプリで作った ncryptsec は、短いパスワードで作られていることがある。
    // そのまま保存すると漏れたときに総当たりされやすいので、新しいパスワードを決めてもらう
    let newPw = pw;
    if (!passwordLongEnough(pw)) {
      const next = await askNewPassword(t(
        `この ncryptsec のパスワードは短すぎます(${MIN_PASSWORD} 文字未満)。このブラウザに保存するための、新しいパスワードを決めてください。`,
        `This ncryptsec's password is too short (under ${MIN_PASSWORD} characters). Choose a new password for saving it in this browser.`));
      if (next === null) {
        sk.fill(0);
        return null;
      }
      newPw = next;
    }
    unlocked.set(pubkey, sk);
    // 推奨の強さ以外で作られたもの・パスワードを変えたものは、推奨の強さで暗号化し直して保存する
    const ncryptsec = plan === "reencrypt" || newPw !== pw ? encryptKey(sk, newPw) : key;
    return { type: "local", pubkey, ncryptsec };
  }
  let sk: Uint8Array;
  if (/^[0-9a-f]{64}$/i.test(key)) sk = hexToBytes(key.toLowerCase());
  else {
    let d: ReturnType<typeof nip19.decode>;
    try {
      d = nip19.decode(key);
    } catch {
      throw new Error(t("nsec / ncryptsec ではありません", "Not an nsec / ncryptsec"));
    }
    if (d.type !== "nsec") throw new Error(t("nsec / ncryptsec ではありません", "Not an nsec / ncryptsec"));
    sk = d.data as Uint8Array;
  }
  const pubkey = getPublicKey(sk);
  const pw = await askNewPassword(t("この秘密鍵を暗号化して保存するためのパスワードです。", "This password encrypts the secret key before it is saved."));
  if (pw === null) return null;
  const ncryptsec = encryptKey(sk, pw);
  unlocked.set(pubkey, sk);
  return { type: "local", pubkey, ncryptsec };
}

/** 古い平文の形式を、パスワードで暗号化した形式に移す。キャンセルなら null。 */
export async function encryptLegacyAccount(a: Account): Promise<Account | null> {
  if (a.type !== "local" || !a.sk) return a;
  const pw = await askNewPassword(t(
    "保存してある秘密鍵を暗号化するためのパスワードです。忘れると、この鍵は二度と使えません。",
    "This password encrypts the saved secret key. If you forget it, the key can never be used again."));
  if (pw === null) return null;
  const sk = hexToBytes(a.sk);
  if (getPublicKey(sk) !== a.pubkey) throw new Error(t("保存されている秘密鍵と公開鍵が一致しません", "The saved secret key does not match the public key"));
  const ncryptsec = encryptKey(sk, pw);
  unlocked.set(a.pubkey, sk);
  return { type: "local", pubkey: a.pubkey, ncryptsec };
}
