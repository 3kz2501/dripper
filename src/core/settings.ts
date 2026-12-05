// 設定・アカウント・👍/👎 の初期値と、保存された内容の読み取り(移行を含む)。純粋な処理だけ。
// 保存された内容は、古い版・壊れた値・手で書き換えた値かもしれないので、型と範囲を1つずつ確かめる。
import type { Lang } from "../i18n";
import { MAX_QUEUE_LIMIT } from "./pipeline";
import { isValidRelay, originOf } from "./policy";
import { HEX64 } from "./keys";
import type { Account, BackendConfig, Feedback, GrindConfig, Recipe, Settings } from "./types";

/** 初めて開いた人がすぐ抽出の様子を見られるよう、Dripper らしいお試しの Recipe を1つだけ入れておく。 */
export function sampleRecipe(lang: Lang, id: string): Recipe {
  return lang === "ja"
    ? {
        id,
        name: "コーヒー",
        instructions: "この投稿はコーヒーの豆・焙煎・抽出・器具についての内容である。",
        examples: [
          "エチオピアの浅煎りをハンドドリップで、湯温 90 度にしたら酸味がきれいに出た",
          "新しいグラインダーにしたら粒度が揃って、エスプレッソの抽出が安定した",
          "近所のロースターでケニアの豆を買った。ベリーっぽい香りがすごい",
        ],
        tags: ["coffee", "コーヒー", "珈琲"],
        threshold: 0.5,
        enabled: true,
      }
    : {
        id,
        name: "Coffee",
        instructions: "This post is about coffee beans, roasting, brewing, or coffee equipment.",
        examples: [
          "Tried a light roast Ethiopian as a pour-over at 90°C and the acidity came out really clean",
          "Got a new grinder and the grind size is so consistent now, my espresso shots are finally stable",
          "Picked up some Kenyan beans from a local roaster. The berry aroma is amazing",
        ],
        tags: ["coffee"],
        threshold: 0.5,
        enabled: true,
      };
}

export const defaultSettings = (lang: Lang, newId: () => string): Settings => ({
  lang,
  relays:
    lang === "ja"
      ? ["wss://yabu.me", "wss://relay-jp.nostr.wirednet.jp", "wss://nos.lol", "wss://relay.damus.io"]
      : ["wss://nos.lol", "wss://relay.damus.io", "wss://relay.primal.net"],
  recipes: [sampleRecipe(lang, newId())],
  picks: [],
  picksFromFollows: true,
  picksFollowListsOf: [],
  autoStart: true,
  grind: { minLength: 20, langOnly: true, skipReplies: true, muteWords: [], mutedAuthors: [], skipBots: true, maxQueue: 200 },
  backend: {
    kind: "embed-browser",
    laya: { source: "browser", model: "", device: "auto" }, // model: source が url のときのモデルの URL
    embed: { model: "Xenova/multilingual-e5-small", device: "auto", dtype: "auto", prefix: "query: " },
    nli: { model: "Xenova/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7", device: "auto", dtype: "auto", scoring: "3way" },
    systemone: { baseUrl: "https://api.typesafe.ai", apiKey: "", model: "jev-latest" },
  },
  display: { showImages: false },
  sources: { tagLookbackHours: 24 },
});

/** 点数の尺度が同じになる単位での Brewer の識別子。device や dtype の違いは同じ尺度として扱う。 */
export function backendKey(b: BackendConfig): string {
  switch (b.kind) {
    case "embed-browser":
      return `embed-browser:${b.embed.model}`;
    case "laya-browser":
      // 保存したモデル・開発サーバーのモデルは、どれも同じ変換済みの Laya として扱う(URL のときは URL ごと)
      return b.laya.source === "url" ? `laya-browser:${b.laya.model}` : `laya-browser:${b.laya.source}`;
    case "nli-browser":
      return `nli-browser:${b.nli.model}:${b.nli.scoring}`;
    case "systemone-http":
      return `systemone-http:${b.systemone.baseUrl}:${b.systemone.model}`;
  }
}

// ---------- 型と範囲を確かめる小さな道具 ----------

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => (x && typeof x === "object" && !Array.isArray(x) ? (x as Obj) : {});
const bool = (x: unknown, d: boolean) => (typeof x === "boolean" ? x : d);
const str = (x: unknown, d: string) => (typeof x === "string" ? x : d);
const num = (x: unknown, d: number, min: number, max: number) =>
  typeof x === "number" && Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : d;
const strs = (x: unknown, max = 1000) => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string").slice(0, max) : []);
const oneOf = <T extends string>(x: unknown, opts: readonly T[], d: T): T => (opts.includes(x as T) ? (x as T) : d);
const hexes = (x: unknown) => [...new Set(strs(x, 10000).filter((v) => HEX64.test(v)))];

const DEVICES = ["auto", "webgpu", "wasm"] as const;
const KINDS = ["embed-browser", "laya-browser", "nli-browser", "systemone-http"] as const;

function readRecipe(x: unknown): Recipe | null {
  const r = obj(x);
  if (typeof r.id !== "string" || !r.id || typeof r.instructions !== "string") return null;
  const prior = obj(r.prior);
  const origin = obj(r.origin);
  const published = obj(r.published);
  return {
    id: r.id,
    name: str(r.name, ""),
    instructions: r.instructions,
    examples: strs(r.examples),
    tags: strs(r.tags, 100),
    threshold: num(r.threshold, 0.5, 0, 1),
    enabled: bool(r.enabled, true),
    prior: typeof prior.embedder === "string" && typeof prior.w === "string" && typeof prior.dim === "number" && typeof prior.b === "number"
      ? { embedder: prior.embedder, w: prior.w, dim: prior.dim, b: prior.b }
      : undefined,
    origin: typeof origin.pubkey === "string" && typeof origin.d === "string"
      ? { pubkey: origin.pubkey, d: origin.d, name: str(origin.name, "") }
      : undefined,
    published: typeof published.at === "number" && typeof published.pubkey === "string"
      ? { at: published.at, pubkey: published.pubkey }
      : undefined,
  };
}

/**
 * 保存されていた設定(JSON を読んだもの)を、今の形の設定にする。足りない項目は base の値で埋める。
 * 移行:
 *   - lang が無い … 言語の設定を入れる前の保存は、日本語だけの版で作ったものなので日本語として読む
 *   - grind.japaneseOnly(日本語を含む投稿だけ)→ grind.langOnly(選んだ言語の投稿だけ)
 *   - API キーに送り先の記録が無い → 保存してあった Base URL 用に入力したものとみなす
 *   - 使えないリレー(暗号化されない ws:// など)は外す
 * 守ること: 何が保存されていても例外を出さず、すべての項目が正しい型と範囲になる。
 */
export function migrateSettings(raw: unknown, base: Settings): Settings {
  const s = obj(raw);
  const g = obj(s.grind);
  const b = obj(s.backend);
  const bg = base.grind;
  const bb = base.backend;
  const laya = obj(b.laya);
  const embed = obj(b.embed);
  const nli = obj(b.nli);
  const so = obj(b.systemone);
  const grind: GrindConfig = {
    minLength: num(g.minLength, bg.minLength, 0, 10_000),
    langOnly: bool(g.langOnly, bool(g.japaneseOnly, bg.langOnly)),
    skipReplies: bool(g.skipReplies, bg.skipReplies),
    muteWords: strs(g.muteWords),
    mutedAuthors: hexes(g.mutedAuthors),
    skipBots: bool(g.skipBots, bg.skipBots),
    maxQueue: Math.round(num(g.maxQueue, bg.maxQueue, 10, MAX_QUEUE_LIMIT)),
  };
  const apiKey = str(so.apiKey, bb.systemone.apiKey);
  const baseUrl = str(so.baseUrl, bb.systemone.baseUrl);
  const keyOrigin = typeof so.keyOrigin === "string" ? so.keyOrigin : apiKey ? originOf(baseUrl) ?? undefined : undefined;
  return {
    lang: s.lang === "en" || s.lang === "ja" ? s.lang : "ja",
    relays: Array.isArray(s.relays) ? [...new Set(strs(s.relays).filter(isValidRelay))] : base.relays,
    recipes: Array.isArray(s.recipes) ? s.recipes.map(readRecipe).filter((r): r is Recipe => !!r) : base.recipes,
    picks: hexes(s.picks),
    picksFromFollows: bool(s.picksFromFollows, base.picksFromFollows),
    picksFollowListsOf: hexes(s.picksFollowListsOf),
    autoStart: bool(s.autoStart, base.autoStart),
    grind,
    backend: {
      kind: oneOf(b.kind, KINDS, bb.kind),
      laya: {
        // source が無いのは、保存の機能を入れる前の設定。URL が書いてあれば URL、空欄なら開発サーバー(前と同じ動き)
        source: oneOf(laya.source, ["browser", "url", "dev"] as const,
          typeof laya.model === "string" ? (/^https:/i.test(laya.model) ? "url" : "dev") : bb.laya.source),
        model: str(laya.model, bb.laya.model),
        device: oneOf(laya.device, DEVICES, bb.laya.device),
      },
      embed: {
        model: str(embed.model, bb.embed.model),
        device: oneOf(embed.device, DEVICES, bb.embed.device),
        dtype: str(embed.dtype, bb.embed.dtype),
        prefix: str(embed.prefix, bb.embed.prefix),
      },
      nli: {
        model: str(nli.model, bb.nli.model),
        device: oneOf(nli.device, DEVICES, bb.nli.device),
        dtype: str(nli.dtype, bb.nli.dtype),
        scoring: oneOf(nli.scoring, ["3way", "2way"] as const, bb.nli.scoring),
      },
      systemone: { baseUrl, apiKey, keyOrigin, model: str(so.model, bb.systemone.model) },
    },
    display: { showImages: bool(obj(s.display).showImages, base.display.showImages) },
    sources: { tagLookbackHours: Math.round(num(obj(s.sources).tagLookbackHours, base.sources.tagLookbackHours, 1, 168)) },
  };
}

/**
 * 保存されていたアカウントを読む。形が正しくなければ null(ログアウトした状態)。
 * local は ncryptsec(暗号化した秘密鍵)を優先する。sk(平文の hex)は暗号化の機能を入れる前の古い形式。
 */
export function parseAccount(raw: unknown): Account | null {
  const a = obj(raw);
  if (typeof a.pubkey !== "string" || !HEX64.test(a.pubkey)) return null;
  if (a.type === "nip07") return { type: "nip07", pubkey: a.pubkey };
  if (a.type !== "local") return null;
  if (typeof a.ncryptsec === "string" && /^ncryptsec1[02-9ac-hj-np-z]+$/.test(a.ncryptsec))
    return { type: "local", pubkey: a.pubkey, ncryptsec: a.ncryptsec };
  if (typeof a.sk === "string" && HEX64.test(a.sk)) return { type: "local", pubkey: a.pubkey, sk: a.sk };
  return null;
}

/** 👍/👎 1件に残す本文の長さの上限(巨大な投稿で保存容量があふれないように)。 */
export const FEEDBACK_CONTENT_MAX = 2000;

/** 保存されていた 👍/👎 の一覧を読む。形の正しいものだけ残す。 */
export function parseFeedback(raw: unknown): Feedback[] {
  if (!Array.isArray(raw)) return [];
  const out: Feedback[] = [];
  for (const x of raw) {
    const f = obj(x);
    if (typeof f.recipeId !== "string" || typeof f.eventId !== "string" || (f.label !== 0 && f.label !== 1)) continue;
    out.push({
      recipeId: f.recipeId,
      eventId: f.eventId,
      content: str(f.content, "").slice(0, FEEDBACK_CONTENT_MAX),
      score: num(f.score, 0, 0, 1),
      backend: str(f.backend, ""),
      label: f.label,
      at: num(f.at, 0, 0, Number.MAX_SAFE_INTEGER),
    });
  }
  return out;
}

/** 同じ Recipe × 投稿のフィードバックは上書き。同じラベルをもう一度押したら取り消し。 */
export function toggleFeedback(list: Feedback[], fb: Feedback): Feedback[] {
  const i = list.findIndex((f) => f.recipeId === fb.recipeId && f.eventId === fb.eventId);
  if (i >= 0 && list[i].label === fb.label) return list.filter((_, j) => j !== i);
  const next = list.filter((_, j) => j !== i);
  next.push(fb);
  return next;
}

/** 見たことのある一番新しいフォロー一覧の日時(アカウントごと)を読む。 */
export function parseSeenAt(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj(raw))) if (HEX64.test(k) && typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  return out;
}

/** 日時を記録する。前より古い日時では上書きしない(一度見た一番新しい日時は戻らない)。 */
export const noteSeenAt = (m: Record<string, number>, pubkey: string, at: number): Record<string, number> =>
  ({ ...m, [pubkey]: Math.max(m[pubkey] ?? 0, Number.isFinite(at) ? at : 0) });
