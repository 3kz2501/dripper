// 安全のための許可/拒否の判定を、ここに集める(純粋な処理だけ。通信・DOM・保存に触れない)。
// 画面・通信・Worker はこの判定を呼ぶだけにして、同じ判定をあちこちに書かない。

// ---------- 共通 ----------

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** 自分の PC を指すホスト名か。 */
export const isLocalHostname = (h: string) => LOCAL_HOSTS.has(h);

/**
 * URL に使ってはいけない文字(空白・制御文字)を含むか。
 * ブラウザの URL の解釈はタブ・改行を黙って取り除き、前後の空白も無視する。そのため
 * "/\t/evil.example" は "//evil.example"(別のホスト)になるなど、見た目と行き先が食い違う。
 */
export const hasUrlUnsafeChars = (s: string) => /[\u0000- \u007f]/.test(s);

/** URL のオリジン(https://host:port)。読めなければ null。 */
export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// ---------- 接続先 ----------

/**
 * リレーの URL として使えるか。wss:// か、自分の PC(localhost)への ws:// だけを認める。
 * 暗号化されない ws:// では、読んでいる投稿や署名して送るイベントが途中で盗み見られるため。
 */
export function isValidRelay(url: string): boolean {
  if (hasUrlUnsafeChars(url)) return false;
  try {
    const u = new URL(url);
    if (u.protocol === "wss:") return !!u.hostname;
    return u.protocol === "ws:" && isLocalHostname(u.hostname);
  } catch {
    return false;
  }
}

/** /v1/systemone の宛先として使えるか。https か、自分の PC(localhost)への http だけ。 */
export function isSafeEndpoint(url: string): boolean {
  if (hasUrlUnsafeChars(url)) return false;
  try {
    const u = new URL(url);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && isLocalHostname(u.hostname);
  } catch {
    return false;
  }
}

/**
 * 同じサイトのパス("/…")か。"//host" や "/\host"、タブ・改行を挟んだ "/\t/host" は、
 * ブラウザが他のホストとして解釈するので認めない。
 */
export function isSameSitePath(s: string): boolean {
  return /^\/(?![/\\])/.test(s) && !hasUrlUnsafeChars(s);
}

/** Laya のモデルの読み込み先を決める。 */
export type ModelBase = { ok: true; base: string } | { ok: false; reason: "need-url" | "bad-url" };

/**
 * 設定の「モデルの URL」から、読み込み先(末尾 / つきの完全な URL)を決める。
 *   空欄 … 自分の PC で動かしているときだけ、開発サーバーの /models/laya/。公開サイトでは URL の指定が要る
 *   完全な URL … https:// だけ
 *   パス … 同じサイトのパスだけ(isSameSitePath)
 */
export function resolveModelBase(raw: string, opts: { origin: string; local: boolean }, defaultPath = "/models/laya/"): ModelBase {
  const v = raw.trim();
  if (!v && !opts.local) return { ok: false, reason: "need-url" };
  const path = v || defaultPath;
  const withSlash = path.endsWith("/") ? path : `${path}/`;
  try {
    if (/^https:\/\//i.test(path) && !hasUrlUnsafeChars(path)) {
      const u = new URL(withSlash);
      return u.protocol === "https:" && u.hostname ? { ok: true, base: u.href } : { ok: false, reason: "bad-url" };
    }
    if (isSameSitePath(path)) {
      const u = new URL(withSlash, opts.origin);
      // パスを指定したのに別のオリジンになった(解釈の食い違い)なら認めない
      return u.origin === new URL(opts.origin).origin ? { ok: true, base: u.href } : { ok: false, reason: "bad-url" };
    }
  } catch {
    /* 読めない URL */
  }
  return { ok: false, reason: "bad-url" };
}

// ---------- 画面(DOM)の属性 ----------

/** リンクや画像に使ってよい URL: https:・http:(ローカルの開発用)・blob:(書き出し)・同じサイトのパス。 */
export function isSafeLinkUrl(v: string): boolean {
  if (hasUrlUnsafeChars(v)) return false;
  if (isSameSitePath(v)) return true;
  // 先頭の文字だけで判断せず、ブラウザと同じ解釈(URL)で読めて、許可した種類になるものだけ通す
  if (!/^(?:https?:|blob:)/i.test(v)) return false;
  try {
    return ["https:", "http:", "blob:"].includes(new URL(v).protocol);
  } catch {
    return false;
  }
}

/** HTML として解釈される・使い方を誤りやすいプロパティ。h() では使わせない。 */
export const UNSAFE_DOM_PROPS: ReadonlySet<string> = new Set(["innerHTML", "outerHTML", "insertAdjacentHTML", "srcdoc", "srcset", "style"]);
/** URL を値に取る属性。isSafeLinkUrl を満たさない値は付けない。 */
const URL_PROPS = new Set(["href", "src", "action", "formAction", "formaction", "poster", "xlink:href", "data", "cite", "background"]);

/** h() が属性・プロパティをどう扱うか。 */
export type DomPropAction = "skip" | "reject" | "listener" | "class" | "set";

/**
 * h() に渡された属性・プロパティの扱いを決める。
 *   reject   … 例外にする(HTML として解釈されるもの、関数でない on〜)
 *   skip     … 付けない(空の値、安全でない URL)
 *   listener … イベントリスナーとして登録する
 *   class    … className に入れる
 *   set      … プロパティか属性として設定する(文字列は必ずテキストとして扱われる)
 */
export function domPropAction(key: string, value: unknown): DomPropAction {
  if (UNSAFE_DOM_PROPS.has(key)) return "reject";
  // onclick="..." のような文字列のハンドラは、属性として付くとスクリプトとして動くので認めない
  if (/^on/i.test(key)) return typeof value === "function" ? "listener" : value === undefined || value === null || value === false ? "skip" : "reject";
  if (value === undefined || value === null || value === false) return "skip";
  if (URL_PROPS.has(key)) return typeof value === "string" && isSafeLinkUrl(value) ? "set" : "skip";
  if (key === "class") return "class";
  return "set";
}

// ---------- パスワードと ncryptsec(NIP-49) ----------

/** パスワードの最低文字数。短すぎると、ncryptsec が漏れたときに総当たりされやすい。 */
export const MIN_PASSWORD = 8;

export const passwordLongEnough = (pw: string) => pw.length >= MIN_PASSWORD;

// ncryptsec の暗号強度(logn = scrypt のコスト 2^logn)。
//   16 … NIP-49 の推奨の最低ライン。保存するときはこれで暗号化する
//   20 超 … scrypt のメモリは 128×8×2^logn バイト。logn=20 で 1GiB、22 だと 4GiB になり、
//          しかも画面と同じスレッドで動くので、ブラウザが固まるか落ちる。受け付けない
export const LOGN_OK = 16;
export const LOGN_MAX = 20;
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** ncryptsec の先頭2バイト(版と logn)だけを読む。チェックサムは復号のときに検査される。 */
export function ncryptsecHeader(s: string): { version: number; logn: number } | null {
  const data = s.slice(s.lastIndexOf("1") + 1).toLowerCase();
  const words = [...data].map((c) => BECH32_CHARSET.indexOf(c));
  if (words.length < 10 || words.some((w) => w < 0)) return null;
  // 5 ビットずつの値を 8 ビットのバイトに詰め直す(先頭2バイトに必要な 4 語だけ)
  let acc = 0;
  let bits = 0;
  const bytes: number[] = [];
  for (const w of words.slice(0, 4)) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8 && bytes.length < 2) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  return bytes.length === 2 ? { version: bytes[0], logn: bytes[1] } : null;
}

/**
 * 取り込む ncryptsec をどう扱うか。
 *   invalid   … 形式が違う(版 2 以外を含む)
 *   too-heavy … 復号にブラウザが耐えられない
 *   keep      … そのまま保存してよい
 *   reencrypt … 推奨の強さ(LOGN_OK)で暗号化し直して保存する
 * パスワードが短い場合は、強さに関係なく新しいパスワードで暗号化し直す(呼び出し側)。
 */
export function ncryptsecPlan(s: string): "invalid" | "too-heavy" | "keep" | "reencrypt" {
  if (!s.startsWith("ncryptsec1")) return "invalid";
  const head = ncryptsecHeader(s);
  if (!head || head.version !== 2) return "invalid";
  if (head.logn > LOGN_MAX) return "too-heavy";
  return head.logn === LOGN_OK ? "keep" : "reencrypt";
}
