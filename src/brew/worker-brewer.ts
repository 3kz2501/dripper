// Web Worker の中でモデルを動かす Brewer の共通部分(読み込み進捗・結果の受け渡し)。
//
// Worker とのやりとり:
//   → { type: "init", ...cfg }
//   ← { type: "progress", info } / { type: "ready", device, dtype } / { type: "error", id: null, error }
//   → { type: "brew", id, text, questions, probe }
//   ← { type: "result", id, scores: Record<key, number>, ms } / { type: "error", id, error }
import type { Brewer, BrewerStatus, BrewRequest, BrewResult, ExportedModel, Question } from "./types";
import { getLang, t } from "../i18n";

type ProgressInfo = { status?: string; file?: string; progress?: number; device?: string; error?: string };
type WorkerMsg =
  | { type: "progress"; info: ProgressInfo }
  | { type: "ready"; device: string; dtype: string }
  | { type: "result"; id: number; scores: Record<string, number>; ms: number }
  | { type: "exported"; id: number; model: ExportedModel | null }
  | { type: "error"; id: number | null; error: string };

export abstract class WorkerBrewer<Cfg extends { model: string }> implements Brewer {
  abstract readonly id: string;
  abstract readonly label: string;
  private worker: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (r: BrewResult) => void; reject: (e: Error) => void }>();
  private pendingExport = new Map<number, { resolve: (m: ExportedModel | null) => void; reject: (e: Error) => void }>();

  constructor(protected cfg: Cfg) {}

  protected abstract createWorker(): Worker;

  /** 読み込み中・準備完了の表示に使うモデル名。 */
  protected get modelLabel(): string {
    return this.cfg.model;
  }

  init(onStatus: (s: BrewerStatus) => void): Promise<void> {
    this.worker = this.createWorker();
    onStatus({ phase: "loading", detail: t(`${this.modelLabel} を読み込み中`, `Loading ${this.modelLabel}`) });
    return new Promise((resolve, reject) => {
      const fileProgress = new Map<string, number>();
      const fallbacks: string[] = []; // 失敗して次を試した device とその理由(後で表示する)
      this.worker!.onmessage = (e: MessageEvent<WorkerMsg>) => {
        const m = e.data;
        switch (m.type) {
          case "progress": {
            const { status, file, progress, device, error } = m.info ?? {};
            if (status === "fallback") {
              fallbacks.push(`${device}: ${error}`);
              console.warn(`[dripper] ${device}`, error);
              onStatus({ phase: "loading", detail: `${device}: ${error}` });
            } else if (status === "progress" && file && typeof progress === "number") {
              fileProgress.set(file, progress / 100);
              const vals = [...fileProgress.values()];
              const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
              onStatus(
                avg >= 1
                  ? { phase: "loading", detail: t("取得完了。モデルを初期化中(wasm だと数十秒かかることがあります)", "Downloaded. Initializing the model (may take tens of seconds on wasm)") }
                  : { phase: "loading", detail: t(`ダウンロード中 ${file}`, `Downloading ${file}`), progress: avg },
              );
            }
            break;
          }
          case "ready":
            onStatus({
              phase: "ready",
              detail: `${this.modelLabel} (${m.device}/${m.dtype})` + (fallbacks.length ? ` ※${fallbacks.join(" / ")}` : ""),
            });
            resolve();
            break;
          case "result": {
            const p = this.pending.get(m.id);
            if (!p) break;
            this.pending.delete(m.id);
            const answers: BrewResult["answers"] = {};
            for (const [k, v] of Object.entries(m.scores)) answers[k] = { type: "noul", noul: v };
            p.resolve({ answers, ms: m.ms });
            break;
          }
          case "exported": {
            const p = this.pendingExport.get(m.id);
            this.pendingExport.delete(m.id);
            p?.resolve(m.model);
            break;
          }
          case "error": {
            if (m.id === null) {
              onStatus({ phase: "error", detail: m.error });
              reject(new Error(m.error));
            } else {
              const p = this.pending.get(m.id) ?? this.pendingExport.get(m.id);
              this.pending.delete(m.id);
              this.pendingExport.delete(m.id);
              p?.reject(new Error(m.error));
            }
            break;
          }
        }
      };
      // Worker の中のエラー文も画面と同じ言語にするため、言語を渡す
      this.worker!.postMessage({ type: "init", ...this.cfg, lang: getLang() });
    });
  }

  brew(req: BrewRequest): Promise<BrewResult> {
    if (!this.worker) return Promise.reject(new Error("not initialized"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ type: "brew", id, text: req.state, questions: req.questions, probe: !!req.probe });
    });
  }

  /** 学習済みモデルの書き出しを Worker に頼む。対応していない Worker を使う判定器では呼ばない。 */
  protected requestExport(key: string, q: Question): Promise<ExportedModel | null> {
    if (!this.worker) return Promise.reject(new Error("not initialized"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pendingExport.set(id, { resolve, reject });
      this.worker!.postMessage({ type: "export", id, key, question: q });
    });
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    for (const p of [...this.pending.values(), ...this.pendingExport.values()]) p.reject(new Error("disposed"));
    this.pending.clear();
    this.pendingExport.clear();
  }
}
