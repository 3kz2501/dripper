import { WorkerBrewer } from "./worker-brewer";

export interface NliConfig {
  model: string;
  device: "auto" | "webgpu" | "wasm";
  dtype: string; // "auto" | "fp32" | "fp16" | "q8" | "q4f16" ...
  scoring: "3way" | "2way";
}

export class NliBrowserBrewer extends WorkerBrewer<NliConfig> {
  readonly id = "nli-browser";
  readonly label = "NLI(ブラウザ内)";
  protected createWorker(): Worker {
    return new Worker(new URL("./nli.worker.ts", import.meta.url), { type: "module" });
  }
}
