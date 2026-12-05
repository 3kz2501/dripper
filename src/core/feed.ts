// タイムライン(Recipe のタブ・Picks)の自動更新の決め方。純粋な処理だけ。
//
// 判定が進むたびに一覧を作り直すと、下のほうを読んでいるときに上に新しい投稿が入って、読んでいた投稿が押し下げられる。
// そこで、自動の更新では:
//   - 一番上を見ているとき … 新しい投稿をそのまま一覧に入れる
//   - 下を読んでいるとき   … 今出ている投稿だけを出し続け、新しい投稿は「新着 N 件」として数えるだけにする
// 利用者の操作(しきい値・並び順・👍/👎・タブの切り替え・「新着」を押す)では、いつも全部を出す。

export interface FeedPlan {
  /** 画面に出す投稿の ID(next の並び順のまま) */
  show: string[];
  /** まだ出していない新しい投稿の数(「新着 N 件」) */
  pending: number;
}

/**
 * 次に出す一覧を決める。
 *   shown … 今画面に出している ID(初めて描くとき・利用者の操作で描き直すときは null)
 *   next  … 今の状態で出すべき ID(並び順どおり)
 *   atTop … 一番上を見ているか
 * 守ること: 出すのは next にあるものだけ(消えた投稿・👎 した投稿を出し続けない)/ 並び順は next のまま /
 *           下を読んでいるときは、今出ていない投稿を足さない(= 読んでいる投稿の上に何も入らない)/
 *           出したもの + 新着 = next の全部。
 */
export function planFeed(shown: readonly string[] | null, next: readonly string[], atTop: boolean): FeedPlan {
  if (shown === null || atTop) return { show: [...next], pending: 0 };
  const visible = new Set(shown);
  const show = next.filter((id) => visible.has(id));
  // 出していた投稿が全部消えたら、守る読み位置が無いので、新しい投稿をそのまま出す(空の画面に「新着」だけ出さない)
  if (show.length === 0) return { show: [...next], pending: 0 };
  return { show, pending: next.length - show.length };
}

/**
 * 画面に出る内容の要約。前回と同じなら描き直さない(しきい値に届かなかった投稿の判定などで、無駄に作り直さないように)。
 * parts には、表示に影響するもの(ID と点数・表示名が取れたか・引用が取れたか など)を入れる。
 */
export function feedSignature(view: string, plan: FeedPlan, parts: readonly string[]): string {
  return JSON.stringify([view, plan.pending, plan.show.length, parts]);
}
