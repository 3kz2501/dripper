import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { defineConfig, type Plugin } from "vite";

// Laya(@r4ai/laya-web)用の静的ファイルを dev サーバーから配信する。
//   /ort/*         … laya-web が使う onnxruntime-web(1.30.0)の wasm / mjs
//   /models/laya/* … 自分で変換した Laya のモデル(既定 ./models/laya、環境変数 LAYA_MODEL_DIR で変更可)
const ORT_DIR = resolve("node_modules/@r4ai/laya-web/node_modules/onnxruntime-web/dist");
const LAYA_DIR = resolve(process.env.LAYA_MODEL_DIR ?? "models/laya");

const TYPES: Record<string, string> = {
  ".wasm": "application/wasm",
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".json": "application/json",
};

type WithMiddlewares = { middlewares: { use: (prefix: string, fn: (req: { url?: string }, res: import("node:http").ServerResponse, next: () => void) => void) => void } };

function serveDir(prefix: string, dir: string): (server: WithMiddlewares) => void {
  return (server) => {
    server.middlewares.use(prefix, (req, res, next) => {
      let rel: string;
      try {
        rel = normalize(decodeURIComponent((req.url ?? "/").split("?")[0])).replace(/^([/\\])+/, "");
      } catch {
        return next(); // 壊れた %xx の URL
      }
      const file = join(dir, rel);
      // ディレクトリの外に出ていないか(区切り文字まで含めて比べる。"/a/laya" と "/a/laya-evil" を区別するため)
      if (!file.startsWith(dir + sep) || !existsSync(file) || !statSync(file).isFile()) return next();
      // シンボリックリンクをたどった先も、ディレクトリの中であること(リンクで外のファイルを配信しないため)
      const real = realpathSync(file);
      if (!real.startsWith(realpathSync(dir) + sep)) return next();
      res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
      res.setHeader("Content-Length", String(statSync(file).size));
      createReadStream(file).pipe(res);
    });
  };
}

// /models/laya は開発サーバー(bun run dev)と手元での本番ビルドの確認(bun run preview)でだけ配信する。
// 公開する静的サイトにはモデル(約 934MB)を置かないので、そこで Laya を使うときは、
// Hugging Face などに置いたモデルの URL を設定に書く。
// /ort(Laya 用の実行エンジン)は、公開サイトでも Laya を動かせるよう、ビルドの成果物(dist/ort)にも含める。
const layaAssets = (): Plugin => {
  let outDir = "dist";
  return {
    name: "dripper-laya-assets",
    configResolved(cfg) {
      outDir = resolve(cfg.root, cfg.build.outDir);
    },
    configureServer(server) {
      serveDir("/ort", ORT_DIR)(server);
      serveDir("/models/laya", LAYA_DIR)(server);
    },
    configurePreviewServer(server) {
      serveDir("/models/laya", LAYA_DIR)(server);
    },
    closeBundle() {
      // どの版を使うかは実行環境で決まるので、ort-wasm-simd-threaded の全部の版(mjs と wasm)をコピーする
      const dest = join(outDir, "ort");
      mkdirSync(dest, { recursive: true });
      for (const f of readdirSync(ORT_DIR))
        if (/^ort-wasm-simd-threaded.*\.(?:mjs|wasm)$/.test(f)) copyFileSync(join(ORT_DIR, f), join(dest, f));
      // 同梱したライブラリの著作権表示(MIT・Apache-2.0 の NOTICE など)を、配信するサイトにも含める
      for (const f of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) copyFileSync(resolve(f), join(outDir, f));
    },
  };
};

// 本番ビルドの index.html に CSP を入れる(開発サーバーはホットリロードにインラインのスクリプトを使うので入れない)。
//   script-src  'self' + 'wasm-unsafe-eval' … 自分のオリジンのスクリプトと、onnxruntime-web の wasm だけ。インラインや eval は不可
//   connect-src wss: https: + ローカル … リレー(wss)、モデルの取得(Hugging Face)、/v1/systemone(Jev 本家・ローカルの laya-serve など)
//   img-src https: data: blob: … 押したときだけ読み込む投稿の画像
// 注意: meta タグの CSP が効くのは画面(文書)だけで、判定器の Web Worker の中には効かない。
//       Worker も含めて守るには、配信するサーバーのレスポンスヘッダで同じ CSP を付ける(frame-ancestors もヘッダでしか効かない)。
//       README の「公開するとき」を参照。
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "connect-src 'self' wss: https: http://localhost:* http://127.0.0.1:* http://[::1]:*",
  "img-src 'self' https: data: blob:",
  "style-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const cspMeta = (): Plugin => ({
  name: "dripper-csp",
  apply: "build",
  transformIndexHtml: (html) =>
    html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />\n    <meta name="referrer" content="no-referrer" />`),
});

export default defineConfig({
  plugins: [layaAssets(), cspMeta()],
  // transformers.js / laya-web は onnxruntime-web の wasm を動的に読むので事前バンドルしない
  optimizeDeps: { exclude: ["@huggingface/transformers", "@r4ai/laya-web"] },
  worker: { format: "es" },
  build: { target: "es2022" },
});
