// ブラウザ内 埋め込み判定(transformers.js feature-extraction)。
// 「話題の近さ」で判定する。NLI と違い、ライトニング ≈ ビットコインのような分野の関連を捉えやすい。
//
// Recipe ごとの判定方法(上から順に当てはまったもの):
//   学習モード … 正例・負例がそれぞれ MIN_TRAIN 件以上
//     正例(Recipe の文を含む)と負例でロジスティック回帰を学習し、その確率を noul にする。
//     取り込んだ学習済みモデル(prior)があれば、それを出発点にして、そこから大きく離れないように学習する。
//   取り込みモデル … 自分の例が足りないが、他の人の学習済みモデルを取り込んでいる
//     そのモデルの確率をそのまま noul にする。
//   類似度モード … それ以外
//     sp = 投稿と「Recipe の文 + 正例」との最大コサイン類似度
//     最近の投稿の sp の分布(背景)に対してどれだけ抜けているか(z 値)を noul に変換する。
//     負例があれば、正例より負例に近いぶんだけ減点する。
import { pipeline } from "@huggingface/transformers";
import { deviceOrder, resolveDtype } from "./device";
import { configureTransformers, revisionFor } from "./ort-local";
import { setLang, type Lang } from "../i18n";
import { decodePrior as decodePriorModel, dot, encodeWeights, sigmoid, similarityScore, trainLR, type LR as CoreLR } from "../core/learn";

type Prior = { embedder: string; dim: number; w: string; b: number };
type InitMsg = { type: "init"; model: string; device: "auto" | "webgpu" | "wasm"; dtype: string; prefix: string; lang: Lang };
type Q = { instructions: string; examples?: { pos: string[]; neg: string[] }; prior?: Prior };
type BrewMsg = { type: "brew"; id: number; text: string; questions: Record<string, Q>; probe: boolean };
type ExportMsg = { type: "export"; id: number; key: string; question: Q };
type InMsg = InitMsg | BrewMsg | ExportMsg;

interface Tensor {
  data: ArrayLike<number>;
  dims: number[];
}
type Extractor = (texts: string[], opts: { pooling: "mean"; normalize: boolean }) => Promise<Tensor>;

const ctx = self as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<InMsg>) => void) | null };

const MIN_TRAIN = 3; // 正例・負例がそれぞれこれ以上で学習モード
const BG_SIZE = 300; // 背景分布として覚えておく直近の類似度の数
const MAX_CHARS = 1500;

let extractor: Extractor | null = null;
let modelId = "";
let prefix = "query: ";

// ---------- 埋め込み(キャッシュつき) ----------

const cache = new Map<string, Float32Array>();

async function embed(texts: string[]): Promise<Float32Array[]> {
  const missing = [...new Set(texts.filter((t) => !cache.has(t)))];
  for (let i = 0; i < missing.length; i += 16) {
    const batch = missing.slice(i, i + 16);
    const out = await extractor!(batch.map((t) => prefix + t.slice(0, MAX_CHARS)), { pooling: "mean", normalize: true });
    const d = out.dims[1];
    batch.forEach((t, j) => cache.set(t, Float32Array.from({ length: d }, (_, k) => Number(out.data[j * d + k]))));
  }
  while (cache.size > 8000) cache.delete(cache.keys().next().value!);
  return texts.map((t) => cache.get(t)!);
}

// ---------- 学習済みモデルの受け渡し(計算と検査は core/learn.ts) ----------

const priorCache = new Map<string, { w: Float32Array; b: number } | null>();

/** 取り込んだモデルを使える形にする(キャッシュつき)。合わない・壊れている・範囲外なら null。 */
function decodePrior(p: Prior | undefined, dim: number): { w: Float32Array; b: number } | null {
  if (!p) return null;
  const cacheKey = `${p.embedder}\u0000${p.dim}\u0000${p.b}\u0000${p.w}`;
  const hit = priorCache.get(cacheKey);
  if (hit !== undefined) return hit;
  const out = decodePriorModel(p, modelId, dim);
  priorCache.set(cacheKey, out);
  while (priorCache.size > 100) priorCache.delete(priorCache.keys().next().value!);
  return out;
}

// ---------- Recipe ごとの状態 ----------

interface LR extends CoreLR {
  key: string;
}
interface QState {
  bg: number[];
  lr?: LR;
}
const qstates = new Map<string, QState>();

function hashKey(q: Q): string {
  const s = [q.instructions, ...(q.examples?.pos ?? []), "\u0000", ...(q.examples?.neg ?? []), "\u0000", q.prior?.w ?? ""].join("\u0001");
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return `${s.length}:${h >>> 0}`;
}

/** 学習モードに入れるならモデルを返す(必要なら学習する)。入れないなら null。 */
async function learned(key: string, q: Q, dim: number): Promise<LR | null> {
  const st = qstates.get(key) ?? { bg: [] };
  qstates.set(key, st);
  const negTexts = (q.examples?.neg ?? []).filter(Boolean);
  if ((q.examples?.pos.length ?? 0) < MIN_TRAIN || negTexts.length < MIN_TRAIN) return null;
  const k = hashKey(q);
  if (st.lr?.key !== k) {
    const P = await embed([q.instructions, ...(q.examples?.pos ?? [])].filter(Boolean));
    const N = await embed(negTexts);
    st.lr = { key: k, ...trainLR(P, N, decodePrior(q.prior, dim)) };
  }
  return st.lr;
}

async function score(key: string, q: Q, x: Float32Array, probe: boolean): Promise<number> {
  const lr = await learned(key, q, x.length);
  if (lr) return sigmoid(dot(lr.w, x) + lr.b);

  const prior = decodePrior(q.prior, x.length);
  if (prior) return sigmoid(dot(prior.w, x) + prior.b);

  // 類似度モード
  const st = qstates.get(key)!;
  const P = await embed([q.instructions, ...(q.examples?.pos ?? [])].filter(Boolean));
  const N = await embed((q.examples?.neg ?? []).filter(Boolean));
  const sp = Math.max(...P.map((p) => dot(x, p)));
  if (!probe) {
    st.bg.push(sp);
    if (st.bg.length > BG_SIZE) st.bg.shift();
  }
  const sn = N.length ? Math.max(...N.map((n) => dot(x, n))) : null;
  return similarityScore(sp, sn, st.bg);
}

// ---------- 読み込み・メッセージ処理 ----------

async function load(msg: InitMsg): Promise<void> {
  setLang(msg.lang);
  prefix = msg.prefix;
  modelId = msg.model;
  configureTransformers(msg.model);
  const progress_callback = (info: unknown) => ctx.postMessage({ type: "progress", info });
  const order = await deviceOrder(msg.device, msg.dtype, (error) =>
    ctx.postMessage({ type: "progress", info: { status: "fallback", device: "webgpu", error } }));
  let lastErr: unknown = null;
  for (const device of order) {
    const dtype = resolveDtype(msg.dtype, device);
    try {
      const p = await pipeline("feature-extraction", msg.model, { device, dtype: dtype as never, revision: revisionFor(msg.model), progress_callback });
      extractor = p as unknown as Extractor;
      ctx.postMessage({ type: "ready", device, dtype });
      return;
    } catch (err) {
      lastErr = err;
      ctx.postMessage({ type: "progress", info: { status: "fallback", device, error: String(err) } });
    }
  }
  ctx.postMessage({ type: "error", id: null, error: String(lastErr) });
}

ctx.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === "init") return void (await load(msg));
  if (!extractor) return ctx.postMessage({ type: "error", id: msg.id, error: "model not loaded" });
  try {
    if (msg.type === "export") {
      // 次元を知るために Recipe の文を1回埋め込む
      const [probe] = await embed([msg.question.instructions || " "]);
      const lr = await learned(msg.key, msg.question, probe.length);
      const prior = decodePrior(msg.question.prior, probe.length);
      const m = lr ?? prior;
      const model = m
        ? {
            embedder: modelId,
            dim: probe.length,
            w: encodeWeights(m.w),
            b: m.b,
            pos: lr ? (msg.question.examples?.pos.length ?? 0) : 0,
            neg: lr ? (msg.question.examples?.neg.length ?? 0) : 0,
          }
        : null;
      return ctx.postMessage({ type: "exported", id: msg.id, model });
    }
    const t0 = performance.now();
    const [x] = await embed([msg.text]);
    if (msg.probe) cache.delete(msg.text); // 試し判定の文はキャッシュに残さない
    const scores: Record<string, number> = {};
    for (const [key, q] of Object.entries(msg.questions)) scores[key] = await score(key, q, x, msg.probe);
    ctx.postMessage({ type: "result", id: msg.id, scores, ms: performance.now() - t0 });
  } catch (err) {
    ctx.postMessage({ type: "error", id: msg.id, error: String(err) });
  }
};
