// 設定画面の「このブラウザに保存したモデル」の欄(Laya)。保存・取り込み・削除の操作と、保存の状態の表示。
// 保存先はこのブラウザの中(OPFS)だけ。フォルダから取り込むときは、サーバーにも他のサイトにも何も送らない。
import { t } from "../i18n";
import { totalBytes } from "../core/laya-files";
import { resolveModelBase } from "../core/policy";
import { deleteStored, saveFromFolder, saveFromUrl, storedModel, storeSupported, type SaveProgress } from "../brew/laya-store";
import { h } from "./dom";

const mb = (n: number) => `${Math.round(n / 1e6).toLocaleString()}MB`;

/** urlInput は「モデルの URL」の入力欄(URL から保存するときに使う)。 */
export function layaStorePanel(urlInput: HTMLInputElement): HTMLElement {
  const status = h("div", { class: "muted" }, t("確認中…", "Checking…"));
  const progress = h("div", { class: "muted" });
  progress.hidden = true;
  let abort: AbortController | null = null;

  const folderInput = h("input", { type: "file", multiple: true, webkitdirectory: true });
  folderInput.hidden = true;
  const btnFolder = h("button", { type: "button", class: "btn small", onclick: () => folderInput.click() }, t("フォルダから取り込む", "Import from a folder"));
  const btnUrl = h("button", { type: "button", class: "btn small", onclick: () => void fromUrl() }, t("上の URL から保存", "Save from the URL above"));
  const btnDelete = h("button", { type: "button", class: "btn small danger", onclick: () => void remove() }, t("保存したモデルを削除", "Delete the saved model"));
  const btnCancel = h("button", { type: "button", class: "btn small", onclick: () => abort?.abort() }, t("中止", "Cancel"));
  btnCancel.hidden = true;

  const setBusy = (busy: boolean) => {
    for (const b of [btnFolder, btnUrl, btnDelete]) b.disabled = busy;
    btnCancel.hidden = !busy;
    progress.hidden = !busy;
  };

  async function refresh() {
    if (!storeSupported()) {
      status.textContent = t("このブラウザは、モデルの保存に対応していません(新しい Chrome / Edge / Firefox / Safari で使えます)。",
        "This browser can't save the model (works in recent Chrome / Edge / Firefox / Safari).");
      for (const b of [btnFolder, btnUrl, btnDelete]) b.disabled = true;
      return;
    }
    const m = await storedModel();
    btnDelete.disabled = !m;
    if (!m) {
      status.textContent = t("まだ保存されていません。変換したモデルのフォルダを取り込むか、URL から保存してください。",
        "Nothing saved yet. Import the converted model folder, or save it from a URL.");
      return;
    }
    const from = m.meta.from.type === "folder" ? t(`フォルダ「${m.meta.from.name}」`, `folder "${m.meta.from.name}"`) : m.meta.from.url;
    status.textContent = t(
      `保存済み: ${from} から(${mb(totalBytes(m.meta.sizes))}、${new Date(m.meta.savedAt).toLocaleString()})`,
      `Saved: from ${from} (${mb(totalBytes(m.meta.sizes))}, ${new Date(m.meta.savedAt).toLocaleString()})`);
  }

  const onProgress = (p: SaveProgress) => {
    progress.textContent = p.allBytes
      ? t(`保存中 ${p.file} … ${mb(p.doneBytes)} / ${mb(p.allBytes)}`, `Saving ${p.file} … ${mb(p.doneBytes)} / ${mb(p.allBytes)}`)
      : t(`保存中 ${p.file} … ${mb(p.doneBytes)}`, `Saving ${p.file} … ${mb(p.doneBytes)}`);
  };

  async function run(task: (signal: AbortSignal) => Promise<unknown>) {
    // 保存は前のモデルを消してから始める(容量を空けるため)。失敗・中止すると前のモデルも戻らないので、先に知らせる
    if (await storedModel() && !confirm(t(
      "今このブラウザに保存しているモデルは、先に削除してから保存し直します。途中で失敗・中止すると、前のモデルも残りません。続けますか?",
      "The model currently saved in this browser will be deleted first. If saving fails or is cancelled, the previous model won't be kept either. Continue?"))) return;
    abort = new AbortController();
    setBusy(true);
    progress.textContent = t("準備中…", "Preparing…");
    try {
      await task(abort.signal);
      alert(t("保存しました。次からは通信せずに Laya を使えます。", "Saved. Laya will now load without network access."));
    } catch (err) {
      alert(abort.signal.aborted ? t("中止しました。途中まで保存したものは消しました。", "Cancelled. The partial copy was deleted.")
        : t(`保存できませんでした: ${String(err)}`, `Could not save: ${String(err)}`));
    } finally {
      abort = null;
      setBusy(false);
      await refresh();
    }
  }

  folderInput.addEventListener("change", () => {
    const files = [...(folderInput.files ?? [])];
    folderInput.value = ""; // 同じフォルダをもう一度選べるように
    if (files.length) void run((signal) => saveFromFolder(files, onProgress, signal));
  });

  async function fromUrl() {
    const r = resolveModelBase(urlInput.value, { origin: location.origin, local: false });
    if (!r.ok) return alert(t("上の「モデルの URL」に、https:// で始まる URL を書いてください。", "Enter a URL starting with https:// in \"Model URL\" above."));
    if (!confirm(t(
      `次の場所から約 934MB をダウンロードして、このブラウザに保存します。\n${r.base}\n\n保存したモデルはこのブラウザの中にだけ置かれます。`,
      `Download about 934MB from the location below and save it in this browser?\n${r.base}\n\nThe saved model stays only in this browser.`))) return;
    await run((signal) => saveFromUrl(r.base, onProgress, signal));
  }

  async function remove() {
    if (!confirm(t("このブラウザに保存した Laya のモデルを削除しますか?(約 934MB を空けます)", "Delete the Laya model saved in this browser? (frees about 934MB)"))) return;
    await deleteStored();
    await refresh();
  }

  void refresh();
  return h("div", { class: "field" },
    status,
    h("div", { class: "row" }, btnFolder, btnUrl, btnDelete, btnCancel),
    progress,
    folderInput,
    h("small", { class: "muted" }, t(
      "「フォルダから取り込む」では、変換したモデルのフォルダ(config.json のあるフォルダ。親のフォルダでも可)を選びます。ファイルはこのブラウザの中にコピーされるだけで、どこにも送られません。",
      "For \"Import from a folder\", pick the converted model folder (the one with config.json, or its parent). The files are only copied into this browser and are not sent anywhere.")));
}
