// Worker 内で使う: どの device / dtype で読み込むかを決める。
import { t } from "../i18n";

export type Device = "webgpu" | "wasm";

/** WebGPU が使えて、fp16(shader-f16)にも対応しているか。 */
export async function webgpuCaps(): Promise<{ webgpu: boolean; f16: boolean }> {
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<{ features: Set<string> } | null> } }).gpu;
  if (!gpu) return { webgpu: false, f16: false };
  try {
    const adapter = await gpu.requestAdapter();
    return { webgpu: !!adapter, f16: !!adapter?.features.has("shader-f16") };
  } catch {
    return { webgpu: false, f16: false };
  }
}

/**
 * 試す device の順番。auto では、WebGPU は fp16 に対応しているときだけ使う
 * (非対応だと fp32 が必要でダウンロードが倍になるので、黙って大きく落とさないよう wasm にする)。
 */
export async function deviceOrder(device: "auto" | Device, dtype: string, notice: (msg: string) => void): Promise<Device[]> {
  if (device !== "auto") return [device];
  const cap = await webgpuCaps();
  const f16Needed = dtype === "auto" || dtype === "fp16" || dtype === "q4f16";
  if (cap.webgpu && !cap.f16 && f16Needed)
    notice(t("fp16 非対応のため wasm を使用(WebGPU で動かすには device=webgpu, dtype=fp32 を指定)",
      "No fp16 support, using wasm (to run on WebGPU, set device=webgpu, dtype=fp32)"));
  return cap.webgpu && (cap.f16 || !f16Needed) ? ["webgpu", "wasm"] : ["wasm"];
}

export const resolveDtype = (dtype: string, device: Device) =>
  dtype === "auto" ? (device === "webgpu" ? "fp16" : "q8") : dtype;
