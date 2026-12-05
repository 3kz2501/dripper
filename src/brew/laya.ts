import { t } from "../i18n";
import { WorkerBrewer } from "./worker-brewer";

export interface LayaConfig {
  source: "browser" | "url" | "dev"; // 読み込み先(core/types.ts の BackendConfig を参照)
  model: string; // source が url のときのモデルの URL(https://…)
  device: "auto" | "webgpu" | "wasm";
}

export class LayaBrowserBrewer extends WorkerBrewer<LayaConfig> {
  readonly id = "laya-browser";
  readonly label = "Laya(ブラウザ内)";
  protected get modelLabel(): string {
    if (this.cfg.source === "browser") return t("Laya(このブラウザに保存したモデル)", "Laya (model saved in this browser)");
    if (this.cfg.source === "dev") return t("Laya(開発サーバーのモデル)", "Laya (dev server model)");
    return `Laya (${this.cfg.model})`;
  }
  protected createWorker(): Worker {
    return new Worker(new URL("./laya.worker.ts", import.meta.url), { type: "module" });
  }
}
