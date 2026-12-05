// フォロー一覧(kind:3)の扱い。純粋な処理だけ。
// kind:3 は保存すると丸ごと置き換わる。古い版や一部しかない版で上書きすると、利用者のフォローが消える。
// その判断をここに集めて、テストで固定する。
import { HEX64 } from "./keys";
import type { EventTemplate, NostrEvent } from "./types";

/** フォロー一覧に入っている人(p タグの有効な hex pubkey、重複なし)。 */
export const followTargets = (ev: Pick<NostrEvent, "tags">): string[] =>
  [...new Set(ev.tags.filter((tag) => tag[0] === "p" && HEX64.test(tag[1] ?? "")).map((tag) => tag[1]))];

/**
 * 集めたイベントのうち、その人のもので、署名が正しく、一番新しいもの。無ければ null。
 * リレーごとに古い版が残っていることがあるので、全リレーから集めて一番新しいものを使う。
 * verify は署名の検証(テストで差し替えられるよう、外から渡す)。
 */
export function latestValid<T extends NostrEvent>(evs: T[], pubkey: string, verify: (e: T) => boolean): T | null {
  let best: T | null = null;
  for (const e of evs) {
    if (e.pubkey !== pubkey || (best && best.created_at >= e.created_at) || !verify(e)) continue;
    best = e;
  }
  return best;
}

/**
 * 1人足したフォロー一覧のイベント(署名前)。current のタグと content(リレー設定などが入っていることがある)は
 * そのまま残す。created_at は current より必ず新しくする(端末の時計が遅れていても、古い版に負けないように)。
 */
export function followTemplate(current: Pick<NostrEvent, "tags" | "content" | "created_at"> | null, target: string, nowSec: number): EventTemplate {
  const tags = current ? current.tags.map((tag) => [...tag]) : [];
  if (!tags.some((tag) => tag[0] === "p" && tag[1] === target)) tags.push(["p", target]);
  return { kind: 3, created_at: Math.max(nowSec, (current?.created_at ?? 0) + 1), tags, content: current?.content ?? "" };
}

/** フォローしてよいかの判断。 */
export type FollowDecision =
  | { action: "abort"; reason: "stale" | "missing" | "already" }
  | {
      action: "proceed";
      /** 取得した一覧が、前に見た人数より少ない(古い版の疑い)。保存する前に確認が要る */
      confirmShrunk: boolean;
      /** 一覧が見つからないので新しく作る。既存の一覧を消す恐れがあるので確認が要る */
      create: boolean;
      before: number;
    };

/**
 * フォローする前の判断。
 *   current       … 今取得した、その人の最新のフォロー一覧(無ければ null)
 *   seenAt        … これまでに見た一番新しいフォロー一覧の日時(0 = 見たことがない)
 *   knownCount    … 開始時などに見た一覧の人数(分からなければ null)
 * 前に見たものより古い一覧・前はあったのに今は無い一覧で上書きすると、フォローが消えるので止める。
 */
export function decideFollow(current: Pick<NostrEvent, "tags" | "created_at"> | null, target: string, seenAt: number, knownCount: number | null): FollowDecision {
  if (current && current.created_at < seenAt) return { action: "abort", reason: "stale" };
  if (!current && seenAt > 0) return { action: "abort", reason: "missing" };
  const list = current ? followTargets(current) : [];
  if (list.includes(target)) return { action: "abort", reason: "already" };
  return {
    action: "proceed",
    confirmShrunk: !!current && knownCount !== null && knownCount > list.length,
    create: !current,
    before: list.length,
  };
}

/**
 * 開始時に表示・購読に使うフォロー一覧。
 * リレーが前に見たものより古い版を返したとき・取得できなかったときは、手元の一覧(フォローした直後の最新)を残す。
 */
export function followsAtStart(ev: Pick<NostrEvent, "tags" | "created_at"> | null, known: ReadonlySet<string> | null, seenAt: number): string[] {
  const stale = ev !== null && known !== null && ev.created_at < seenAt;
  return stale || !ev ? [...(known ?? [])] : followTargets(ev);
}
