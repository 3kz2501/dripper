// /v1/systemone 互換 HTTP バックエンド。
// Jev 本家(https://api.typesafe.ai)・laya-serve・ollaya など、同じ形式のサーバーならどれでも使える。
// 注意: ブラウザから直接呼ぶと API キーはこのブラウザの localStorage に保存される。
//       また相手サーバーが CORS を許可していないと失敗する(その場合はローカルのプロキシ経由にする)。
import type { Answer, Brewer, BrewerStatus, BrewRequest, BrewResult } from "./types";
import { t } from "../i18n";
import { isSafeEndpoint, originOf } from "../core/policy";
import { clamp01 } from "../core/learn";

export { isSafeEndpoint, originOf };

export interface SystemOneConfig {
  baseUrl: string; // 例: https://api.typesafe.ai / http://localhost:8000
  apiKey: string;
  /** API キーを入力したときの送り先のオリジン。キーはこのオリジンにだけ送る(Base URL を変えても別のサーバーに漏れないように) */
  keyOrigin?: string;
  model: string; // 例: jev-latest
}
export class SystemOneHttpBrewer implements Brewer {
  readonly id = "systemone-http";
  readonly label = "/v1/systemone(HTTP)";

  constructor(private cfg: SystemOneConfig) {}

  async init(onStatus: (s: BrewerStatus) => void): Promise<void> {
    if (!isSafeEndpoint(this.cfg.baseUrl)) {
      const msg = t(
        "Base URL は https://(ローカルなら http://localhost / 127.0.0.1)にしてください。暗号化されない http では API キーや投稿が盗み見られます",
        "Use https:// for the Base URL (or http://localhost / 127.0.0.1 locally). Over unencrypted http, your API key and posts can be intercepted");
      onStatus({ phase: "error", detail: msg });
      throw new Error(msg);
    }
    if (this.cfg.apiKey && this.cfg.keyOrigin !== originOf(this.cfg.baseUrl)) {
      const msg = t(
        "保存してある API キーは、別のサーバー用に入力されたものです。キーが他のサーバーに漏れないよう送りません。設定でこのサーバー用の API キーを入れ直してください",
        "The saved API key was entered for a different server, so it won't be sent there. Re-enter the API key for this server in Settings");
      onStatus({ phase: "error", detail: msg });
      throw new Error(msg);
    }
    onStatus({ phase: "ready", detail: `${this.cfg.baseUrl} (${this.cfg.model || t("既定モデル", "default model")})` });
  }

  async brew(req: BrewRequest): Promise<BrewResult> {
    const t0 = performance.now();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    // API キーは暗号化される宛先(https・自分の PC)で、しかもキーを入力したときと同じサーバーにだけ送る
    const sameServer = !!this.cfg.keyOrigin && this.cfg.keyOrigin === originOf(this.cfg.baseUrl);
    if (this.cfg.apiKey && sameServer && isSafeEndpoint(this.cfg.baseUrl)) headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    // examples はブラウザ内の学習用なので送らない
    const questions = Object.fromEntries(
      Object.entries(req.questions).map(([k, q]) => [k, { type: q.type, instructions: q.instructions }]),
    );
    const body: Record<string, unknown> = { state: req.state, questions };
    if (this.cfg.model) body.model = this.cfg.model;
    const res = await fetch(`${this.cfg.baseUrl.replace(/\/+$/, "")}/v1/systemone`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = (await res.json()) as { answers?: Record<string, { type?: string; noul?: number }> };
    const answers: Record<string, Answer> = {};
    for (const k of Object.keys(req.questions)) {
      const a = json.answers?.[k];
      answers[k] = { type: "noul", noul: clamp01(a?.noul) };
    }
    return { answers, ms: performance.now() - t0 };
  }

  dispose(): void {}
}
