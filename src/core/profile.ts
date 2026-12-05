// プロフィール(kind:0)の読み取りと書き換え。純粋な処理だけ。
// kind:0 は保存すると中身が丸ごと置き換わる。Dripper で編集しない項目(他のクライアントで設定したもの)を
// 消さないよう、今の中身に、編集した項目だけを上書きする。
import { cleanName } from "./text";
import type { EventTemplate, NostrEvent, Profile, ProfileFields } from "./types";

const BOT_NAME = /bot\b|ボット/i;
/** 読み取る kind:0 の content の上限。異常に大きいものは読まない。 */
export const PROFILE_CONTENT_MAX = 50_000;

/** kind:0 の content(JSON)を表示用のプロフィールにする。読めなければ null。名前は必ず cleanName を通す。 */
export function parseProfileContent(content: string): Profile | null {
  if (typeof content !== "string" || content.length > PROFILE_CONTENT_MAX) return null;
  let m: unknown;
  try {
    m = JSON.parse(content);
  } catch {
    return null;
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  const o = m as { name?: unknown; display_name?: unknown; picture?: unknown; bot?: unknown };
  const nm = typeof o.name === "string" ? o.name : "";
  const dn = typeof o.display_name === "string" ? o.display_name : "";
  const bot = o.bot === true || BOT_NAME.test(nm) || BOT_NAME.test(dn);
  return { name: cleanName(dn || nm), picture: typeof o.picture === "string" ? o.picture : undefined, bot };
}

/** 集めた kind:0 から、人ごとに一番新しく、読めるものを選ぶ。 */
export function latestProfiles(evs: Pick<NostrEvent, "pubkey" | "created_at" | "content">[]): Map<string, Profile> {
  const latest = new Map<string, { at: number; p: Profile }>();
  for (const e of evs) {
    const prev = latest.get(e.pubkey);
    if (prev && prev.at >= e.created_at) continue;
    const p = parseProfileContent(e.content);
    if (p) latest.set(e.pubkey, { at: e.created_at, p });
  }
  return new Map([...latest].map(([k, v]) => [k, v.p]));
}

/** kind:0 の content を、書き換え用の生の中身として読む(オブジェクトでなければ null)。 */
export function parseProfileRaw(content: string): Record<string, unknown> | null {
  try {
    const j = JSON.parse(content) as unknown;
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function profileFieldsOf(raw: Record<string, unknown>): ProfileFields {
  const s = (x: unknown) => (typeof x === "string" ? x : "");
  return { name: s(raw.display_name) || s(raw.name), about: s(raw.about), picture: s(raw.picture), lud16: s(raw.lud16) };
}

/**
 * 今の中身(raw)に、編集した項目だけを上書きした中身。
 *   - 編集しない項目(website・nip05・banner など)はそのまま残す
 *   - name は元の値があれば残し(ユーザー名として使われることがある)、display_name を表示名にする
 *   - 空にした about・picture・lud16 は消す
 */
export function mergeProfileContent(raw: Record<string, unknown>, f: ProfileFields): Record<string, unknown> {
  const content: Record<string, unknown> = { ...raw, display_name: f.name, about: f.about, picture: f.picture, lud16: f.lud16 };
  if (typeof raw.name !== "string" || !raw.name) content.name = f.name;
  for (const k of ["about", "picture", "lud16"] as const) if (!f[k]) delete content[k];
  return content;
}

/** プロフィールを公開するイベント(署名前)。created_at は取得した版より必ず新しくする。 */
export function profileTemplate(current: { raw: Record<string, unknown>; createdAt: number } | null, f: ProfileFields, nowSec: number): EventTemplate {
  return {
    kind: 0,
    created_at: Math.max(nowSec, (current?.createdAt ?? 0) + 1),
    tags: [],
    content: JSON.stringify(mergeProfileContent(current?.raw ?? {}, f)),
  };
}
