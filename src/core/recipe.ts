// 公開 Recipe(NIP-78 の kind 30078)の読み書き。純粋な処理だけ。
//   tags:    d = "dripper:recipe:<Recipe の id>"、t = "dripper"(探すため)、title、alt(対応していないクライアント向けの説明)
//   content: SharedRecipe の JSON
// 👍/👎 を付けた投稿の一覧は公開しない(誰のどの投稿を嫌ったかが分かってしまうため)。重みだけなら個々の投稿は分からない。
import * as nip19 from "nostr-tools/nip19";
import { t } from "../i18n";
import type { ExportedModel } from "../brew/types";
import { PARAM_MAX } from "./learn";
import { cleanName } from "./text";
import type { BackendConfig, EventTemplate, NostrEvent, PublishedRecipe, Recipe, SharedRecipe } from "./types";
export const RECIPE_KIND = 30078;
const D_PREFIX = "dripper:recipe:";
/** 公開 Recipe の content の上限。異常に大きいものは読まない。 */
export const SHARED_CONTENT_MAX = 200_000;
/** これより先の日時の公開 Recipe は無視する(最新版のふりをして並び順を乗っ取れるため)。 */
export const FUTURE_SKEW_SEC = 600;

export const dTagOf = (recipeId: string) => D_PREFIX + recipeId;

/** d タグ("dripper:recipe:<id>")から Recipe の id を取り出す。 */
export const recipeIdOfD = (d: string) => (d.startsWith(D_PREFIX) ? d.slice(D_PREFIX.length) : null);

/**
 * 置き換え可能なイベントの日時。リレーは「日時が新しい方」を残すので、PC の時計が遅れていて前の版より古い日時になると、
 * 更新が無視されてしまう。前に公開した日時(lastAt)より必ず1秒以上新しくする。
 */
export const nextCreatedAt = (nowSec: number, lastAt = 0) => Math.max(nowSec, lastAt + 1);

export function toShared(r: Recipe, model: ExportedModel | null, brewer: { kind: string; model: string }): SharedRecipe {
  return { v: 1, name: r.name, instructions: r.instructions, examples: r.examples, tags: r.tags, threshold: r.threshold, model, brewer };
}

const str = (x: unknown, max: number): string | null => (typeof x === "string" && x.length <= max ? x : null);

/**
 * 他の人が書いた公開 Recipe の content を読む。形と大きさを確かめ、おかしければ null。
 * 守ること: 例外を出さない / 文字列は cleanName を通す(改行で確認画面に偽の行を書き込めないように)/
 *           件数・長さ・しきい値・モデルの値の上限を守る。
 */
export function parseShared(content: string): SharedRecipe | null {
  if (typeof content !== "string" || content.length > SHARED_CONTENT_MAX) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  // null・配列・数値などはオブジェクトではないので弾く
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const j = parsed as Record<string, unknown>;
  if (j.v !== 1) return null;
  const clean = (x: unknown, max: number) => {
    const s = str(x, max);
    return s ? cleanName(s, max) || null : null;
  };
  const name = clean(j.name, 100);
  const instructions = clean(j.instructions, 1000);
  if (!name || !instructions) return null;
  const list = (x: unknown, n: number, max: number) =>
    Array.isArray(x) ? x.slice(0, n).map((v) => clean(v, max)).filter((v): v is string => !!v) : [];
  const threshold = typeof j.threshold === "number" && j.threshold >= 0 && j.threshold <= 1 ? j.threshold + 0 : 0.5;
  let model: ExportedModel | null = null;
  const m = j.model as Record<string, unknown> | null | undefined;
  if (m && typeof m === "object" && !Array.isArray(m)) {
    const embedder = clean(m.embedder, 200);
    const w = str(m.w, 20000);
    const dim = typeof m.dim === "number" && Number.isInteger(m.dim) && m.dim > 0 && m.dim <= 4096 ? m.dim : null;
    // 極端な値は点数を壊す(Infinity・NaN になる)ので、学習で出る範囲だけ受け付ける
    const b = typeof m.b === "number" && Number.isFinite(m.b) && Math.abs(m.b) <= PARAM_MAX ? m.b : null;
    // 学習件数は表示にしか使わないが、Infinity や負の数・小数がそのまま出ないよう、0 以上の整数だけ受け付ける
    const count = (x: unknown) => (typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x <= 1_000_000 ? x : 0);
    if (embedder && w && dim && b !== null) model = { embedder, dim, w, b, pos: count(m.pos), neg: count(m.neg) };
  }
  const br = j.brewer as Record<string, unknown> | null | undefined;
  const brKind = br && typeof br === "object" ? clean(br.kind, 50) : null;
  const brModel = br && typeof br === "object" ? clean(br.model, 200) : null;
  const brewer = brKind ? { kind: brKind, model: brModel ?? "" } : undefined;
  return { v: 1, name, instructions, examples: list(j.examples, 50, 500), tags: list(j.tags, 20, 50), threshold, model, brewer };
}

/** Recipe を公開するイベント(署名前)。 */
export function recipeTemplate(recipeId: string, shared: SharedRecipe, nowSec: number, lastAt?: number): EventTemplate {
  return {
    kind: RECIPE_KIND,
    created_at: nextCreatedAt(nowSec, lastAt),
    tags: [["d", dTagOf(recipeId)], ["t", "dripper"], ["title", shared.name], ["alt", t(`Dripper の Recipe「${shared.name}」`, `Dripper Recipe "${shared.name}"`)]],
    content: JSON.stringify(shared),
  };
}

/**
 * 公開を取り消すイベント(署名前)を2つ。
 *   1. 中身を空にし、#dripper タグも外した版で上書き(削除依頼に従わないリレーでも、最新版が空になり一覧に出なくなる)
 *   2. NIP-09 の削除依頼(kind 5、a タグでこの Recipe を指す)
 * どちらも、公開中の版より必ず新しい日時にする(古いと上書きにならず、取り消しが効かない)。
 */
export function unpublishTemplates(pubkey: string, recipeId: string, nowSec: number, lastAt?: number): [EventTemplate, EventTemplate] {
  const d = dTagOf(recipeId);
  const at = nextCreatedAt(nowSec, lastAt);
  return [
    { kind: RECIPE_KIND, created_at: at, tags: [["d", d]], content: "" },
    {
      kind: 5, created_at: at,
      tags: [["a", `${RECIPE_KIND}:${pubkey}:${d}`], ["k", String(RECIPE_KIND)]],
      content: t("Dripper の Recipe の公開を取り消しました", "Unpublished a Dripper Recipe"),
    },
  ];
}

export const naddrOf = (pubkey: string, d: string, relays: string[]) =>
  nip19.naddrEncode({ kind: RECIPE_KIND, pubkey, identifier: d, relays: relays.slice(0, 3) });

/**
 * リレーから集めた kind 30078 から、公開 Recipe の一覧を作る(新しい順)。
 *   - d タグが Dripper のもので、未来すぎず、署名が正しく、中身が読めるものだけ
 *   - 同じ人の同じ Recipe は一番新しい版だけ
 *   - 1件おかしなものが混ざっても、一覧全体は止めない
 * verify は署名の検証(テストで差し替えられるよう、外から渡す)。
 */
export function selectPublishedRecipes(evs: NostrEvent[], opts: { nowSec: number; relays: string[]; verify: (e: NostrEvent) => boolean }): PublishedRecipe[] {
  // 人 × Recipe ごとに、署名の正しい一番新しい版。中身が読めない版(取り消し済みの空の版など)も「最新」として覚え、
  // それより古い版は出さない(届く順番に関係なく、同じ結果になるように)
  const latest = new Map<string, { at: number; item: PublishedRecipe | null }>();
  const future = opts.nowSec + FUTURE_SKEW_SEC;
  for (const e of evs) {
    try {
      if (e.kind !== RECIPE_KIND) continue;
      const d = e.tags.find((tag) => tag[0] === "d")?.[1] ?? "";
      if (!d.startsWith(D_PREFIX) || !(e.created_at <= future)) continue;
      const key = `${e.pubkey}:${d}`;
      const prev = latest.get(key);
      if (prev && prev.at >= e.created_at) continue;
      if (!opts.verify(e)) continue;
      const recipe = parseShared(typeof e.content === "string" ? e.content : "");
      latest.set(key, {
        at: e.created_at,
        item: recipe ? { pubkey: e.pubkey, d, createdAt: e.created_at, recipe, naddr: naddrOf(e.pubkey, d, opts.relays) } : null,
      });
    } catch {
      continue;
    }
  }
  return [...latest.values()].flatMap((v) => (v.item ? [v.item] : [])).sort((a, b) => b.createdAt - a.createdAt);
}

/** 公開する Recipe に載せる「作った環境」。 */
export function brewerInfo(b: BackendConfig): { kind: string; model: string } {
  switch (b.kind) {
    case "embed-browser": return { kind: b.kind, model: b.embed.model };
    case "laya-browser": return { kind: b.kind, model: "convaiinnovations/laya-multilingual" };
    case "nli-browser": return { kind: b.kind, model: b.nli.model };
    case "systemone-http": return { kind: b.kind, model: b.systemone.model };
  }
}

/** 公開 Recipe が、今の自分の環境でどこまで使えるか。 */
export function compat(sr: SharedRecipe, b: BackendConfig): { level: "ok" | "switch" | "partial" | "plain"; text: string } {
  if (!sr.model) return { level: "plain", text: t("Recipe の定義だけです(どの判定器でも使えます)", "Recipe definition only (works with any Brewer)") };
  if (sr.model.embedder !== b.embed.model)
    return { level: "partial", text: t(
      `学習済みモデルは別の埋め込みモデル(${sr.model.embedder})用なので使えません。仮説文と例だけ使えます`,
      `The trained model is for a different embedding model (${sr.model.embedder}), so it can't be used. Only the hypothesis and examples apply`) };
  if (b.kind !== "embed-browser")
    return { level: "switch", text: t(
      "判定器を「埋め込み+例から学習」に切り替えると、学習済みモデルが使えます",
      "Switch the Brewer to \"Embeddings + learn from examples\" to use the trained model") };
  return { level: "ok", text: t("今の環境でそのまま使えます(学習済みモデルも有効)", "Works as-is in your setup (trained model included)") };
}
