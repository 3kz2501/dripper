// localStorage への保存と読み込み。ブラウザの保存領域に触るのはこのファイルだけ。
// 読み込んだ内容の確認・移行は core/settings.ts(純粋な処理)が行う。
import { detectLang, t, type Lang } from "./i18n";
import {
  defaultSettings as coreDefaults,
  migrateSettings,
  noteSeenAt,
  parseAccount,
  parseFeedback,
  parseSeenAt,
} from "./core/settings";
import type { Account, Feedback, Settings } from "./core/types";

export type { Account, BackendConfig, Feedback, GrindConfig, Recipe, Settings } from "./core/types";
export { backendKey, FEEDBACK_CONTENT_MAX, toggleFeedback } from "./core/settings";

const SETTINGS_KEY = "dripper.settings.v1";
const FEEDBACK_KEY = "dripper.feedback.v1";
// アカウントは設定とは別のキーに保存する(設定の書き出しなどに秘密鍵が混ざらないように)
const ACCOUNT_KEY = "dripper.account.v1";
const SEEN_AT_KEY = "dripper.contactSeenAt.v1";
const PICK_COUNT_KEY = "dripper.pickCount.v1";

/** Recipe などの ID(秘密ではない。公開する Recipe の識別子にも使う)。 */
export function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => x.toString(36).padStart(2, "0")).join("").slice(0, 12);
}

export const defaultSettings = (lang: Lang = detectLang()): Settings => coreDefaults(lang, newId);

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/** 設定が保存されているか(= 一度でも保存したか、自分で開始したことがある)。初回の自動開始を止めるのに使う。 */
export function hasSavedSettings(): boolean {
  try {
    return localStorage.getItem(SETTINGS_KEY) !== null;
  } catch {
    return false;
  }
}

export function loadSettings(): Settings {
  const raw = readJson(SETTINGS_KEY);
  const base = defaultSettings();
  return raw === null ? base : migrateSettings(raw, base);
}

export function saveSettings(s: Settings): void {
  safeSet(SETTINGS_KEY, JSON.stringify(s));
}

export function loadAccount(): Account | null {
  return parseAccount(readJson(ACCOUNT_KEY));
}

/**
 * アカウントを保存する。保存に失敗すると(容量超過など)、新しく作った鍵が失われるので必ず例外にして知らせる。
 */
export function saveAccount(a: Account | null): void {
  if (!a) return localStorage.removeItem(ACCOUNT_KEY);
  try {
    localStorage.setItem(ACCOUNT_KEY, JSON.stringify(a));
  } catch (err) {
    throw new Error(t(
      `アカウントを保存できませんでした(ブラウザの保存容量が足りない可能性があります)。秘密鍵のバックアップを必ず取ってください: ${String(err)}`,
      `Could not save the account (browser storage may be full). Be sure to back up your secret key: ${String(err)}`));
  }
}

/** 設定や 👍/👎 の保存。容量超過などで失敗しても画面は止めず、一度だけ知らせる。 */
let warnedQuota = false;
function safeSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch (err) {
    if (!warnedQuota) {
      warnedQuota = true;
      alert(t(
        `ブラウザに保存できませんでした(保存容量が足りない可能性があります)。設定 →「データ」でバックアップを書き出し、👍/👎 の記録を整理してください。\n${String(err)}`,
        `Could not save to the browser (storage may be full). Export a backup from Settings → "Data", then clear some 👍/👎 records.\n${String(err)}`));
    }
  }
}

export function loadFeedback(): Feedback[] {
  return parseFeedback(readJson(FEEDBACK_KEY));
}

export function saveFeedback(list: Feedback[]): void {
  safeSet(FEEDBACK_KEY, JSON.stringify(list));
  if (list.length > 0) requestPersist();
}

/**
 * このサイトのデータを「容量が足りなくても消さない」扱いにするよう、ブラウザに頼む(1回だけ)。
 * 頼まないと、容量が足りなくなったときにブラウザが 👍/👎 や設定を消すことがある。
 * 断られても(ブラウザが判断する)動作は変わらない。Firefox は許可を聞く画面を出すことがあるので、
 * ページを開いたときではなく、利用者の操作で残しておきたいデータができたときに頼む
 * (👍/👎 を付けた・設定の「保存」を押した・バックアップから戻した・Laya のモデルを保存した)。
 */
let persistAsked = false;
export function requestPersist(): void {
  if (persistAsked || typeof navigator === "undefined" || !navigator.storage?.persist) return;
  persistAsked = true;
  void navigator.storage.persisted().then((done) => (done ? true : navigator.storage.persist())).catch(() => false);
}

/**
 * 見たことのある一番新しいフォロー一覧(kind:3)の日時を、アカウントごとに保存する。
 * メモリにだけ置くと、再読み込みのあとに古い一覧で上書きするのを防げないため。
 */
export function loadContactSeenAt(pubkey: string): number {
  return parseSeenAt(readJson(SEEN_AT_KEY))[pubkey] ?? 0;
}

/** フォロー一覧の日時を全アカウント分(バックアップ用)。 */
export function loadAllContactSeenAt(): Record<string, number> {
  return parseSeenAt(readJson(SEEN_AT_KEY));
}

export function saveAllContactSeenAt(m: Record<string, number>): void {
  safeSet(SEEN_AT_KEY, JSON.stringify(parseSeenAt(m)));
}

export function saveContactSeenAt(pubkey: string, at: number): void {
  try {
    localStorage.setItem(SEEN_AT_KEY, JSON.stringify(noteSeenAt(parseSeenAt(readJson(SEEN_AT_KEY)), pubkey, at)));
  } catch {
    /* 保存できなくても、このセッションの間はメモリの値で守れる */
  }
}

/** Picks の人数(次に開いたとき、開始前でもタブに人数を出すため)。 */
export function loadPickCount(): number | null {
  const v = readJson(PICK_COUNT_KEY);
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export function savePickCount(n: number): void {
  try {
    localStorage.setItem(PICK_COUNT_KEY, String(n));
  } catch {
    /* 表示用の数字なので、保存できなくても困らない */
  }
}
