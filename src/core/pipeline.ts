// 受信した投稿の流れ(前処理・判定待ちの列・重複の除去)。純粋な処理だけ。
// 他人が大量に投稿を流してきても、メモリや判定待ちが際限なく増えないように、上限をここで決めて守る。
import type { Question } from "../brew/types";
import { type Lang } from "../i18n";
import { quoteRefs, inLang } from "./text";
import type { Feedback, GrindConfig, NostrEvent, Recipe } from "./types";

/** 判定待ちの上限として設定できる最大値(設定で極端な値を入れても、メモリを使い切らないように)。 */
export const MAX_QUEUE_LIMIT = 5000;
/** 1件の投稿として扱う本文の上限。これを超える投稿は判定しない(本文の解析や判定が重くなりすぎるため)。 */
export const MAX_CONTENT = 100_000;

/** base64 や16進のような、空白なしの長い英数字の羅列(暗号化データ・bot の出力)。読める文章ではない。 */
const BLOB = /[A-Za-z0-9+/=_-]{60,}/;

const isReply = (e: Pick<NostrEvent, "tags">) => e.tags.some((tag) => tag[0] === "e" && tag[3] !== "mention");
const hasCw = (e: Pick<NostrEvent, "tags">) => e.tags.some((tag) => tag[0] === "content-warning");

/**
 * Grind: 安い前処理。false なら判定に回さず捨てる。
 * state は buildState() の結果(URL・参照を除き、引用を展開した文章)。
 */
export function grind(e: Pick<NostrEvent, "pubkey" | "tags">, state: string, g: GrindConfig, lang: Lang): boolean {
  if (g.mutedAuthors.includes(e.pubkey)) return false;
  if (state.length < g.minLength || state.length > MAX_CONTENT) return false;
  if (BLOB.test(state)) return false;
  if (g.langOnly && !inLang(state, lang)) return false;
  if (g.skipReplies && isReply(e)) return false;
  if (hasCw(e)) return false;
  const lower = state.toLowerCase();
  if (g.muteWords.some((w) => w && lower.includes(w.toLowerCase()))) return false;
  return true;
}

/** 引用が必要かを、取得する前に安く判定する(捨てられる投稿や、引用のない投稿は取得しない)。 */
export function worthExpanding(e: Pick<NostrEvent, "pubkey" | "tags" | "content">, g: GrindConfig): boolean {
  if (g.mutedAuthors.includes(e.pubkey) || e.content.length > MAX_CONTENT) return false;
  if (hasCw(e)) return false;
  if (g.skipReplies && isReply(e)) return false;
  return quoteRefs(e).length > 0;
}

/** Grind を通って判定待ちになった投稿。state は判定器に渡す文章(引用を展開済み)。 */
export interface Prepared {
  ev: NostrEvent;
  state: string;
  /** ハッシュタグで取ってきた投稿か。true なら、そのタグを登録した Recipe だけで判定・表示する */
  viaTag?: boolean;
}

/** この投稿を判定・表示する Recipe。global 由来なら有効な全 Recipe、タグ由来ならタグが一致する Recipe だけ。 */
export function recipesFor(recipes: Recipe[], p: Prepared): Recipe[] {
  const enabled = recipes.filter((r) => r.enabled);
  if (!p.viaTag) return enabled;
  const tags = new Set(p.ev.tags.filter((x) => x[0] === "t" && x[1]).map((x) => x[1].toLowerCase()));
  return enabled.filter((r) => r.tags.some((x) => tags.has(x.toLowerCase())));
}

/** 判定器に渡す例の上限(新しいものから)。 */
export const MAX_EXAMPLES = 200;

/** Recipe を判定器への質問にする。正例 = Recipe の例 + 👍、負例 = 👎(どの判定器で付けたかは問わない)。 */
export function questionFor(r: Recipe, feedback: Feedback[]): Question {
  const fb = feedback.filter((f) => f.recipeId === r.id);
  const recent = (xs: string[]) => xs.slice(-MAX_EXAMPLES);
  return {
    type: "noul",
    instructions: r.instructions,
    examples: {
      pos: recent([...r.examples, ...fb.filter((f) => f.label === 1).map((f) => f.content)]),
      neg: recent(fb.filter((f) => f.label === 0).map((f) => f.content)),
    },
    prior: r.prior,
  };
}

/**
 * 判定待ちの列に1件足す。上限を超えたら、古い投稿(created_at が小さいもの)から捨てる。
 * 捨てた件数を返す。新しい投稿を優先して判定するため。
 */
export function enqueueBounded(queue: Prepared[], item: Prepared, max: number): number {
  const limit = Math.max(1, Math.min(MAX_QUEUE_LIMIT, Math.floor(max) || 1));
  queue.push(item);
  let dropped = 0;
  while (queue.length > limit) {
    let oldest = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i].ev.created_at < queue[oldest].ev.created_at) oldest = i;
    queue.splice(oldest, 1);
    dropped++;
  }
  return dropped;
}

/** 判定待ちの列から、一番新しい投稿を取り出す。空なら undefined。 */
export function takeNewest(queue: Prepared[]): Prepared | undefined {
  if (queue.length === 0) return undefined;
  let newest = 0;
  for (let i = 1; i < queue.length; i++) if (queue[i].ev.created_at > queue[newest].ev.created_at) newest = i;
  return queue.splice(newest, 1)[0];
}

/** 上限つきの Set。上限を超えたら、古く追加したものから忘れる(受信済みの ID・本文の重複除去用)。 */
export class BoundedSet<T> {
  private s = new Set<T>();
  constructor(readonly max: number) {}
  has(x: T) {
    return this.s.has(x);
  }
  /** 追加する。すでにあれば false。 */
  add(x: T): boolean {
    if (this.s.has(x)) return false;
    this.s.add(x);
    while (this.s.size > this.max) this.s.delete(this.s.values().next().value as T);
    return true;
  }
  get size() {
    return this.s.size;
  }
  clear() {
    this.s.clear();
  }
}

/** Map が上限を超えたら、古く追加したものから消す。 */
export function trimOldest<K, V>(m: Map<K, V>, max: number) {
  while (m.size > max) m.delete(m.keys().next().value as K);
}
