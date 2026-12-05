// バックアップ(書き出し・読み込み)。純粋な処理だけ。
// データはブラウザの中にしか無いので、消えたときに戻せるのはこのバックアップだけ。
//
// 書き出すもの: 設定(Recipe を含む)・👍/👎・見たことのある一番新しいフォロー一覧の日時
// 書き出さないもの: 秘密鍵(ncryptsec は別に控える)・API キー・Laya のモデル(大きいので取り込み直す)
//
// 読み込みは「合わせる」: 👍/👎 と Recipe は、今あるものとバックアップを合わせ、どちらかにしか無いものは必ず残す。
// それ以外の設定(リレー・Grind・判定器など)はバックアップの内容にする。
import { originOf } from "./policy";
import { defaultSettings, migrateSettings, noteSeenAt, parseFeedback, parseSeenAt } from "./settings";
import type { Feedback, Recipe, Settings } from "./types";

export const BACKUP_FORMAT = "dripper-backup-v1";
/** 読み込むバックアップの大きさの上限(文字数)。ブラウザの保存容量(数 MB)より十分大きく。 */
export const BACKUP_MAX = 50_000_000;

export interface Backup {
  settings: Settings;
  feedback: Feedback[];
  /** 見たことのある一番新しいフォロー一覧の日時(アカウントごと)。古い版での上書きを防ぐのに使う */
  contactSeenAt: Record<string, number>;
}

/** 書き出す中身。API キーと、その送り先の記録は含めない。 */
export function makeBackup(b: Backup, nowMs: number): string {
  const settings: Settings = JSON.parse(JSON.stringify(b.settings));
  settings.backend.systemone.apiKey = "";
  delete settings.backend.systemone.keyOrigin;
  return JSON.stringify({ format: BACKUP_FORMAT, exportedAt: nowMs, settings, feedback: b.feedback, contactSeenAt: b.contactSeenAt }, null, 2);
}

export type ParsedBackup = { ok: true; backup: Backup } | { ok: false; reason: "too-large" | "not-json" | "not-backup" };

/**
 * バックアップのファイルを読む。他の版・手で書き換えたもの・壊れたものかもしれないので、
 * 中身は保存された設定と同じ確認(migrateSettings など)を通す。例外は出さない。
 */
export function parseBackup(text: string): ParsedBackup {
  if (typeof text !== "string" || text.length > BACKUP_MAX) return { ok: false, reason: "too-large" };
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not-json" };
  }
  if (!j || typeof j !== "object" || Array.isArray(j) || (j as { format?: unknown }).format !== BACKUP_FORMAT) return { ok: false, reason: "not-backup" };
  const o = j as Record<string, unknown>;
  const lang = (o.settings as { lang?: unknown } | null)?.lang === "en" ? "en" : "ja";
  // 足りない項目は初期値で埋める。ただし Recipe は埋めない(お試しの Recipe が戻した先に紛れ込まないように)
  const settings = migrateSettings(o.settings, { ...defaultSettings(lang, () => "restored"), recipes: [] });
  // バックアップの中の API キーは使わない(書き出しには含めないので、入っていたら手で書き足したもの)
  settings.backend.systemone.apiKey = "";
  delete settings.backend.systemone.keyOrigin;
  return { ok: true, backup: { settings, feedback: parseFeedback(o.feedback), contactSeenAt: parseSeenAt(o.contactSeenAt) } };
}

const fbKey = (f: Pick<Feedback, "recipeId" | "eventId">) => `${f.recipeId}\u0000${f.eventId}`;

/** 👍/👎 を合わせる。同じ Recipe × 投稿は、付けた日時が新しい方。どちらかにしか無いものは必ず残す。 */
export function mergeFeedback(current: Feedback[], restored: Feedback[]): Feedback[] {
  const m = new Map<string, Feedback>();
  for (const f of [...current, ...restored]) {
    const prev = m.get(fbKey(f));
    if (!prev || f.at > prev.at) m.set(fbKey(f), f);
  }
  return [...m.values()].sort((a, b) => a.at - b.at);
}

/** Recipe を合わせる。同じ id はバックアップの方(戻したくて読み込むので)。どちらかにしか無いものは必ず残す。 */
export function mergeRecipes(current: Recipe[], restored: Recipe[]): Recipe[] {
  const ids = new Set(restored.map((r) => r.id));
  return [...restored, ...current.filter((r) => !ids.has(r.id))];
}

export type Destination = { what: "relay" | "systemone" | "laya" | "embed" | "nli"; value: string };

/**
 * バックアップを読み込むと新しく通信先になるもの(今の設定に無い リレー・判定器のサーバー・モデルの読み込み先)。
 * 人から受け取ったバックアップで、知らないうちに送り先が変わらないよう、読み込む前に見せるのに使う。
 */
export function newDestinations(current: Settings, restored: Settings): Destination[] {
  const out: Destination[] = [];
  const relays = new Set(current.relays);
  for (const r of restored.relays) if (!relays.has(r)) out.push({ what: "relay", value: r });
  const c = current.backend;
  const n = restored.backend;
  if (n.systemone.baseUrl !== c.systemone.baseUrl) out.push({ what: "systemone", value: n.systemone.baseUrl });
  if (n.laya.source === "url" && (c.laya.source !== "url" || n.laya.model !== c.laya.model)) out.push({ what: "laya", value: n.laya.model });
  if (n.embed.model !== c.embed.model) out.push({ what: "embed", value: n.embed.model });
  if (n.nli.model !== c.nli.model) out.push({ what: "nli", value: n.nli.model });
  return out;
}

/**
 * バックアップを今の状態に合わせた結果。
 *   - 👍/👎・Recipe・フォロー一覧の日時 … 合わせる(消えるものは無い)
 *   - その他の設定 … バックアップの内容
 *   - API キー … このブラウザのものを残す。ただし送り先のサーバーがバックアップで変わるなら捨てる(別のサーバーに送らない)
 */
export function restoreBackup(current: Backup, restored: Backup): Backup {
  const cur = current.settings.backend.systemone;
  const next = restored.settings.backend.systemone;
  const keepKey = !!cur.apiKey && !!cur.keyOrigin && cur.keyOrigin === originOf(next.baseUrl);
  const settings: Settings = {
    ...restored.settings,
    recipes: mergeRecipes(current.settings.recipes, restored.settings.recipes),
    backend: {
      ...restored.settings.backend,
      systemone: { ...next, apiKey: keepKey ? cur.apiKey : "", keyOrigin: keepKey ? cur.keyOrigin : undefined },
    },
  };
  let seen = { ...current.contactSeenAt };
  for (const [pk, at] of Object.entries(restored.contactSeenAt)) seen = noteSeenAt(seen, pk, at);
  return { settings, feedback: mergeFeedback(current.feedback, restored.feedback), contactSeenAt: seen };
}
