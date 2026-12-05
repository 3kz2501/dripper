// 👍/👎 から Recipe ごとの判定精度を出す。純粋な処理だけ。
import type { Feedback } from "./types";

export interface EvalAt {
  threshold: number;
  accuracy: number;
  precision: number; // 通した中で 👍 の割合
  recall: number; // 👍 の中で通した割合
}

export interface RecipeEval {
  n: number;
  positives: number;
  current: EvalAt;
  best: EvalAt; // F1 最大のしきい値
}

export function evalAt(fbs: Pick<Feedback, "score" | "label">[], threshold: number): EvalAt {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  for (const f of fbs) {
    const pass = f.score >= threshold;
    if (pass && f.label === 1) tp++;
    else if (pass) fp++;
    else if (f.label === 1) fn++;
    else tn++;
  }
  const n = fbs.length || 1;
  return {
    threshold,
    accuracy: (tp + tn) / n,
    precision: tp + fp ? tp / (tp + fp) : 0,
    recall: tp + fn ? tp / (tp + fn) : 0,
  };
}

export const f1 = (e: EvalAt) => (e.precision + e.recall ? (2 * e.precision * e.recall) / (e.precision + e.recall) : 0);

/** しきい値の候補(0.05 刻み)。 */
export const THRESHOLD_STEPS = Array.from({ length: 19 }, (_, i) => Math.round((i + 1) * 5) / 100);

export function evaluate(fbs: Pick<Feedback, "score" | "label">[], threshold: number): RecipeEval | null {
  if (fbs.length === 0) return null;
  let best = evalAt(fbs, 0.5);
  for (const tv of THRESHOLD_STEPS) {
    const e = evalAt(fbs, tv);
    if (f1(e) > f1(best)) best = e;
  }
  return {
    n: fbs.length,
    positives: fbs.filter((f) => f.label === 1).length,
    current: evalAt(fbs, threshold),
    best,
  };
}
