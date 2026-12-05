// transformers.js の読み込み先の設定。Worker の中で、モデルを読み込む直前に呼ぶ。
//
// 1. onnxruntime-web の実行ファイル(mjs / wasm)
//    何も指定しないと、実行時に cdn.jsdelivr.net から整合性チェック(SRI)なしで読み込む。
//    改ざんされた CDN からコードが入るのを防ぐため、手元の node_modules にあるものを
//    ビルド成果物に含め、同じオリジンから配信する(Vite が new URL(..., import.meta.url) を資産として扱う)。
//    版の選び方は transformers.js の既定と同じ: 通常は asyncify 版、WebGPU の無い Safari 26 未満だけ通常版。
//
// 2. モデルの置き場所
//    既定では、Hugging Face より先に同じサイトの /models/<モデル名>/ を探しにいく。
//    本番の配信サーバー(vite preview や静的ホスティング)は無いパスにもトップページの HTML を返すことがあり、
//    それを JSON として読もうとして失敗する。なので、モデル名が Hugging Face の ID のときは同じサイトを探さない。
//    設定でモデル名を "/" で始まるパス(同じサイトに置いたモデル)にしたときだけ、同じサイトから読む。
import { env } from "@huggingface/transformers";
import { isSameSitePath } from "../core/policy";

// 3. モデルの版(Hugging Face のコミット)
//    版を決めないと、リポジトリの最新版(main)を読むので、持ち主がモデルを差し替えると気づかないうちに中身が変わる。
//    既定のモデルは、確かめた版(コミット ID)に固定する。利用者が自分で指定したモデルは main を読む。
//    版を上げるときは、Hugging Face のモデルのページの「Files and versions」で中身を確かめてから ID を書き換える。
const PINNED_REVISIONS: Record<string, string> = {
  "Xenova/multilingual-e5-small": "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
  "Xenova/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7": "0864ced79bf1ef851bfaf9dd9de0aa54d735d9d0",
};

/** モデルを読むときの版。既定のモデルは固定した版、それ以外は main。 */
export function revisionFor(model: string): string {
  return PINNED_REVISIONS[model] ?? "main";
}

/** WebGPU の無い Safari 26 未満か(asyncify 版の wasm が動かない環境)。 */
function oldSafariWithoutWebGpu(): boolean {
  const ua = navigator.userAgent;
  if (!/Safari\//.test(ua) || /Chrome\/|Chromium\/|Edg\//.test(ua)) return false;
  const m = /Version\/(\d+)/.exec(ua);
  return !!m && Number(m[1]) < 26 && !("gpu" in navigator);
}

export function configureTransformers(model: string) {
  // "//host"・"/\host"・タブや改行を挟んだ "/\t/host" は、ブラウザが他のホストとして解釈するので、同じサイトとは認めない
  const local = isSameSitePath(model);
  env.allowLocalModels = local;
  env.allowRemoteModels = !local;
  if (local) env.localModelPath = "/";

  const wasm = env.backends.onnx?.wasm;
  if (!wasm) return;
  wasm.wasmPaths = oldSafariWithoutWebGpu()
    ? {
        mjs: new URL("../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs", import.meta.url).href,
        wasm: new URL("../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", import.meta.url).href,
      }
    : {
        mjs: new URL("../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs", import.meta.url).href,
        wasm: new URL("../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm", import.meta.url).href,
      };
}
