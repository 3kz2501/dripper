import type { ExportedModel, Question } from "./types";
import { WorkerBrewer } from "./worker-brewer";

export interface EmbedConfig {
  model: string;
  device: "auto" | "webgpu" | "wasm";
  dtype: string;
  prefix: string; // e5 系は "query: " を付ける
}

export class EmbedBrowserBrewer extends WorkerBrewer<EmbedConfig> {
  readonly id = "embed-browser";
  readonly label = "埋め込み+例から学習(ブラウザ内)";
  protected createWorker(): Worker {
    return new Worker(new URL("./embed.worker.ts", import.meta.url), { type: "module" });
  }
  exportModel(key: string, q: Question): Promise<ExportedModel | null> {
    return this.requestExport(key, q);
  }
}
