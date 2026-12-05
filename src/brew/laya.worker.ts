// ブラウザ内 Laya 判定(@r4ai/laya-web / onnxruntime-web)。
// Laya は Jev と同じ「判断して確率を返す」ための学習をしたモデル。例からの学習はせず、
// Recipe の instructions(「この投稿は〜である。」)をそのまま noul の質問として渡す。
// モデルは自分で変換したもの(README 参照)。読み込み先は3つ:
//   browser … このブラウザに保存したモデル(OPFS、laya-store.ts)。通信しない
//   url     … URL から毎回読む(ライブラリはモデルを保存しないので、開始のたびに約 934MB)
//   dev     … 手元の開発サーバーの /models/laya/
import { load, type Agent } from "@r4ai/laya-web";
import { setLang, t, type Lang } from "../i18n";
import { isLocalHostname, resolveModelBase } from "../core/policy";
import { clamp01 } from "../core/learn";
import { serveStored, storedModel } from "./laya-store";

const NOT_SAVED = () => t(
  "このブラウザに Laya のモデルが保存されていません。設定 →「Brewer」→「Laya」で、変換したモデルのフォルダを取り込むか、URL から保存してください。",
  "No Laya model is saved in this browser. In Settings → \"Brewer\" → \"Laya\", import the converted model folder or save it from a URL.");

type InitMsg = { type: "init"; source: "browser" | "url" | "dev"; model: string; device: "auto" | "webgpu" | "wasm"; lang: Lang };
type BrewMsg = { type: "brew"; id: number; text: string; questions: Record<string, { instructions: string }> };
type InMsg = InitMsg | BrewMsg;

const ctx = self as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<InMsg>) => void) | null };

let agent: Agent | null = null;

/** 設定の「モデルの URL」。空欄なら、手元の開発サーバーが配信する /models/laya/。 */
const DEFAULT_MODEL_PATH = "/models/laya/";

async function init(msg: InitMsg) {
  setLang(msg.lang);
  try {
    let modelUrl: string;
    if (msg.source === "browser") {
      // このブラウザに保存したモデル(OPFS)。通信しない
      const stored = await storedModel();
      if (!stored) throw new Error(NOT_SAVED());
      modelUrl = serveStored(stored.files);
    } else {
      // 読み込み先の判定は core/policy.ts の resolveModelBase(https:// か同じサイトのパスだけ。公開サイトでは開発サーバー不可)
      const r = resolveModelBase(msg.source === "url" ? msg.model : "", { origin: self.location.origin, local: isLocalHostname(self.location.hostname) }, DEFAULT_MODEL_PATH);
      if (!r.ok)
        throw new Error(r.reason === "need-url"
          ? t("公開サイトでは「この PC の開発サーバー」は使えません。設定の Laya で「このブラウザに保存したモデル」か「URL で指定」を選んでください。",
              "\"Dev server on this PC\" isn't available on the public site. In Settings → Laya, choose \"Model saved in this browser\" or \"From a URL\".")
          : t("モデルの URL は https:// で始めてください", "The model URL must start with https://"));
      modelUrl = r.base;
    }
    agent = await load({
      modelUrl,
      backend: msg.device,
      wasmPaths: new URL("/ort/", self.location.origin).href,
      onProgress: (p) => {
        if (p.phase === "download" && p.file && p.total)
          ctx.postMessage({ type: "progress", info: { status: "progress", file: p.file, progress: ((p.loaded ?? 0) / p.total) * 100 } });
        else if (p.phase === "fallback")
          ctx.postMessage({ type: "progress", info: { status: "fallback", device: "webgpu", error: p.message ?? "fallback" } });
      },
    });
    ctx.postMessage({ type: "ready", device: agent.backend, dtype: "fp32" });
  } catch (err) {
    const s = String(err);
    if (msg.source === "browser") return void ctx.postMessage({ type: "error", id: null, error: s });
    // モデルが配信されていないと、404 か、配信サーバーが代わりに返したトップページの HTML を JSON として読んで失敗する
    const missing = /404|config\.json|Unexpected token|doctype|not valid JSON/i.test(s);
    ctx.postMessage({
      type: "error", id: null,
      error: missing
        ? t("Laya のモデルが見つかりません。設定の「モデルの URL」に、変換したモデルを置いた場所(Hugging Face など)を書いてください。空欄のときは、手元の開発サーバーが配信する /models/laya/ を読みます(docs/README.ja.md の「Laya を使う(上級者向け)」を参照)。",
            "Laya model not found. Enter where you put the converted model (Hugging Face, etc.) in \"Model URL\" in Settings. When empty, /models/laya/ served by your local dev server is used (see \"Using Laya (advanced)\" in README.md).")
        : s,
    });
  }
}

ctx.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === "init") return void (await init(msg));
  if (!agent) return ctx.postMessage({ type: "error", id: msg.id, error: "model not loaded" });
  try {
    const t0 = performance.now();
    const questions = Object.fromEntries(
      Object.entries(msg.questions).map(([k, q]) => [k, { type: "noul" as const, instructions: q.instructions }]),
    );
    const res = await agent.predict(msg.text, questions);
    const scores: Record<string, number> = {};
    for (const [k, a] of Object.entries(res.answers)) scores[k] = a.type === "noul" ? clamp01(a.noul) : 0;
    ctx.postMessage({ type: "result", id: msg.id, scores, ms: performance.now() - t0 });
  } catch (err) {
    ctx.postMessage({ type: "error", id: msg.id, error: String(err) });
  }
};
