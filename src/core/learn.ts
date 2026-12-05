// 埋め込み判定器の計算(学習・点数・学習済みモデルの受け渡し)。純粋な処理だけで、Worker から呼ぶ。
// 他の人が公開した学習済みモデル(prior)は信用できない入力なので、形と値の範囲を確かめてから使う。
import type { PriorModel } from "../brew/types";

/** 学習済みモデルの重み・切片の絶対値の上限。極端な値は点数を壊す(Infinity・NaN になる)ので受け付けない。 */
export const PARAM_MAX = 1000;

export const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/** 点数を 0..1 にする(数でない・範囲外・NaN は 0)。判定器が壊れた値を返しても、表示や並び順が壊れないように。 */
export const clamp01 = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** 0..1 の確率。大きな値でもあふれない書き方。NaN(壊れた入力)は 0 として扱う。 */
export function sigmoid(z: number): number {
  if (Number.isNaN(z)) return 0;
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

/** Float32Array を base64 にする(公開用)。 */
export function encodeWeights(w: Float32Array): string {
  const bytes = new Uint8Array(w.buffer, w.byteOffset, w.byteLength);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** dim 個の float32 を base64 にしたときの長さ。 */
export const encodedLength = (dim: number) => Math.ceil((dim * 4) / 3) * 4;

/**
 * base64 を dim 個の重みに戻す。長さが合わない・壊れている・範囲外の値があるなら null。
 * 復号する前に長さを確かめる(巨大な文字列を atob しないため)。
 */
export function decodeWeights(b64: unknown, dim: number): Float32Array | null {
  if (typeof b64 !== "string" || !Number.isInteger(dim) || dim <= 0 || b64.length !== encodedLength(dim)) return null;
  try {
    const bin = atob(b64);
    if (bin.length !== dim * 4) return null;
    const w = new Float32Array(Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer);
    return w.every((x) => Number.isFinite(x) && Math.abs(x) <= PARAM_MAX) ? w : null;
  } catch {
    return null;
  }
}

/** 取り込んだモデルを使える形にする。埋め込みモデルや次元が合わない・壊れている・範囲外なら null。 */
export function decodePrior(p: PriorModel | undefined, modelId: string, dim: number): { w: Float32Array; b: number } | null {
  if (!p || p.embedder !== modelId || p.dim !== dim) return null;
  if (typeof p.b !== "number" || !Number.isFinite(p.b) || Math.abs(p.b) > PARAM_MAX) return null;
  const w = decodeWeights(p.w, dim);
  return w ? { w, b: p.b } : null;
}

export interface LR {
  w: Float32Array;
  b: number;
}

/**
 * 重み付き(クラス不均衡を補正)・L2 正則化つきのロジスティック回帰を勾配降下で学習。
 * prior があればそこから始め、prior から離れるほど罰を強くする(他の人の学習を土台に自分好みへ寄せる)。
 * 守ること: 重み・切片は有限で PARAM_MAX 以内(書き出して他の人が取り込めるように)。
 */
export function trainLR(pos: ArrayLike<number>[], neg: ArrayLike<number>[], prior: LR | null, epochs = 300): LR {
  if (pos.length === 0 || neg.length === 0) throw new Error("trainLR: needs both positives and negatives");
  const d = pos[0].length;
  const w0 = prior && prior.w.length === d ? prior.w : new Float32Array(d);
  const w = Float32Array.from(w0);
  let b = prior ? prior.b : 0;
  const data = [...pos.map((x) => ({ x, y: 1 })), ...neg.map((x) => ({ x, y: 0 }))];
  const wPos = data.length / (2 * pos.length);
  const wNeg = data.length / (2 * neg.length);
  const lambda = prior ? 1e-2 : 1e-3;
  const lr = 2.0;
  const grad = new Float32Array(d);
  const clamp = (x: number) => (Number.isFinite(x) ? Math.max(-PARAM_MAX, Math.min(PARAM_MAX, x)) : 0);
  for (let epoch = 0; epoch < epochs; epoch++) {
    grad.fill(0);
    let gb = 0;
    for (const { x, y } of data) {
      const err = (sigmoid(dot(w, x) + b) - y) * (y ? wPos : wNeg);
      for (let i = 0; i < d; i++) grad[i] += err * x[i];
      gb += err;
    }
    for (let i = 0; i < d; i++) w[i] = clamp(w[i] - lr * (grad[i] / data.length + lambda * (w[i] - w0[i])));
    b = clamp(b - (lr * gb) / data.length);
  }
  return { w, b };
}

export function meanStd(xs: number[]): { mean: number; std: number } {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const v = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length;
  return { mean, std: Math.sqrt(v) };
}

/** 背景の分布が少ないうちに仮置きする値(e5 系でよくある値)。 */
const BG_PRIOR = { mean: 0.8, std: 0.03 };
export const BG_MIN = 20;

/**
 * 類似度モードの点数。sp = 正例との最大類似度、sn = 負例との最大類似度(無ければ null)、bg = 最近の sp の分布。
 * 背景より 2σ 上で 0.5。負例に近いぶんだけ減点する。守ること: 0..1 に収まる / sp が大きいほど高い。
 */
export function similarityScore(sp: number, sn: number | null, bg: number[]): number {
  const { mean, std } = bg.length >= BG_MIN ? meanStd(bg) : BG_PRIOR;
  const s = Math.max(std, 0.01);
  let z = (sp - mean) / s;
  if (sn !== null) z -= Math.max(0, sn - sp) / s;
  return sigmoid(z - 2);
}
