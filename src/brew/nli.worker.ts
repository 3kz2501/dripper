// ブラウザ内 NLI 判定(transformers.js / onnxruntime-web)。
// 投稿を前提文、Recipe の instructions を仮説文として NLI モデルに通し、noul を出す。
//   scoring = "3way": softmax(含意, 中立, 矛盾) の含意の確率(既定)
//   scoring = "2way": softmax(含意, 矛盾) の含意の確率。transformers.js の multi_label と同じ
// 注: mDeBERTa NLI は分野の知識が要る判定(ライトニング ≈ ビットコインなど)では区別できなかった。
import { AutoModelForSequenceClassification, AutoTokenizer } from "@huggingface/transformers";
import { deviceOrder, resolveDtype } from "./device";
import { configureTransformers, revisionFor } from "./ort-local";
import { setLang, t, type Lang } from "../i18n";

type InitMsg = { type: "init"; model: string; device: "auto" | "webgpu" | "wasm"; dtype: string; scoring: "3way" | "2way"; lang: Lang };
type BrewMsg = { type: "brew"; id: number; text: string; questions: Record<string, { instructions: string }> };
type InMsg = InitMsg | BrewMsg;

interface Tensor {
  data: ArrayLike<number>;
  dims: number[];
}
type Tokenizer = (text: string[], opts: { text_pair: string[]; padding: boolean; truncation: boolean }) => Record<string, unknown>;
type Model = ((inputs: Record<string, unknown>) => Promise<{ logits: Tensor }>) & {
  config: { label2id?: Record<string, number>; id2label?: Record<string, string> };
};

const ctx = self as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<InMsg>) => void) | null };

let tokenizer: Tokenizer | null = null;
let model: Model | null = null;
let scoring: "3way" | "2way" = "3way";
let entIdx = 0;
let conIdx = 2;

function findIndex(m: Model, name: string): number | undefined {
  for (const [k, v] of Object.entries(m.config.label2id ?? {})) if (k.toLowerCase().startsWith(name)) return Number(v);
  for (const [k, v] of Object.entries(m.config.id2label ?? {})) if (String(v).toLowerCase().startsWith(name)) return Number(k);
  return undefined;
}

async function load(msg: InitMsg): Promise<void> {
  setLang(msg.lang);
  scoring = msg.scoring;
  configureTransformers(msg.model);
  const progress_callback = (info: unknown) => ctx.postMessage({ type: "progress", info });
  const order = await deviceOrder(msg.device, msg.dtype, (error) =>
    ctx.postMessage({ type: "progress", info: { status: "fallback", device: "webgpu", error } }));
  try {
    tokenizer = (await AutoTokenizer.from_pretrained(msg.model, { revision: revisionFor(msg.model), progress_callback })) as unknown as Tokenizer;
  } catch (err) {
    ctx.postMessage({ type: "error", id: null, error: `tokenizer: ${String(err)}` });
    return;
  }
  let lastErr: unknown = null;
  for (const device of order) {
    const dtype = resolveDtype(msg.dtype, device);
    try {
      model = (await AutoModelForSequenceClassification.from_pretrained(msg.model, {
        device,
        dtype: dtype as never,
        revision: revisionFor(msg.model),
        progress_callback,
      })) as unknown as Model;
      const e = findIndex(model, "entail");
      const c = findIndex(model, "contra");
      if (e === undefined || c === undefined) throw new Error(t("NLI モデルではありません(label2id に entailment/contradiction がない)", "Not an NLI model (label2id has no entailment/contradiction)"));
      entIdx = e;
      conIdx = c;
      ctx.postMessage({ type: "ready", device, dtype: `${dtype}/${scoring}` });
      return;
    } catch (err) {
      lastErr = err;
      ctx.postMessage({ type: "progress", info: { status: "fallback", device, error: String(err) } });
    }
  }
  ctx.postMessage({ type: "error", id: null, error: String(lastErr) });
}

function softmax(xs: number[]): number[] {
  const m = Math.max(...xs);
  const ex = xs.map((x) => Math.exp(x - m));
  const s = ex.reduce((a, b) => a + b, 0);
  return ex.map((x) => x / s);
}

ctx.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === "init") return void (await load(msg));
  if (!tokenizer || !model) return ctx.postMessage({ type: "error", id: msg.id, error: "model not loaded" });
  try {
    const t0 = performance.now();
    const keys = Object.keys(msg.questions);
    const labels = [...new Set(keys.map((k) => msg.questions[k].instructions))]; // 同じ文面は1回だけ
    const inputs = tokenizer(Array(labels.length).fill(msg.text), { text_pair: labels, padding: true, truncation: true });
    const { logits } = await model(inputs);
    const k = logits.dims[1];
    const byLabel = new Map<string, number>();
    labels.forEach((label, i) => {
      const row = Array.from({ length: k }, (_, j) => Number(logits.data[i * k + j]));
      byLabel.set(label, scoring === "3way" ? softmax(row)[entIdx] : softmax([row[conIdx], row[entIdx]])[1]);
    });
    const scores = Object.fromEntries(keys.map((key) => [key, byLabel.get(msg.questions[key].instructions) ?? 0]));
    ctx.postMessage({ type: "result", id: msg.id, scores, ms: performance.now() - t0 });
  } catch (err) {
    ctx.postMessage({ type: "error", id: msg.id, error: String(err) });
  }
};
