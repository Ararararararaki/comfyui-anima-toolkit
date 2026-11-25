import { normalizeLoraName } from "./shared/lora_syntax.js";

export const LORA_PANEL_CACHE_KEY = "anima_local_loras_v2";
const modelExtension = /\.(safetensors|pt|pth|ckpt|bin)$/i;
const stem = name => name.replace(modelExtension, "");
export const loraFilePath = file => file?.relativePath || file?.filename || file?.name || "";

/** Resolve relative files, including old extensionless workflow references. */
export function indexLoraFiles(files) {
  const paths = new Map(), stems = new Map();
  const add = (map, key, file) => map.set(key, map.has(key) ? null : file);
  for (const file of files) {
    const path = normalizeLoraName(loraFilePath(file));
    if (!path) continue;
    add(paths, path, file);
    add(stems, stem(path), file);
  }
  const resolve = name => {
    const key = normalizeLoraName(name);
    if (paths.has(key)) return paths.get(key);
    return modelExtension.test(key) ? null : stems.get(key);
  };
  return {
    resolve,
    ref: file => loraFilePath(resolve(file.name)) === loraFilePath(file) ? file.name : loraFilePath(file),
    key: name => normalizeLoraName(loraFilePath(resolve(name)) || name),
  };
}

export function civitaiLoraImage(url, width = 400) {
  if (typeof url !== "string" || !url.startsWith("https://image.civitai.com/")) return "";
  return "/anima/image?url=" + encodeURIComponent(url.replace(/original=true|width=\d+/g, `width=${width}`));
}

function customImageUrl(value) {
  if (typeof value !== "string") return "";
  if (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(value)) return value;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      return civitaiLoraImage(url.href) || url.href;
    }
  } catch { /* invalid or unavailable preview */ }
  return "";
}

// Read only the requested image from the local manager's origin-scoped preview store.
// Opening a workflow must not decode the entire collection of user-supplied images.
function openPreviewDb() {
  return new Promise(resolve => {
    if (typeof indexedDB === "undefined") { resolve(null); return; }
    try {
      const request = indexedDB.open("anima-local-lora-previews-v1", 1);
      request.onupgradeneeded = () => request.transaction.abort(); // the manager owns the schema
      let blocked = false;
      request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
      request.onerror = () => resolve(null);
      request.onblocked = () => { blocked = true; resolve(null); };
    } catch { resolve(null); }
  });
}

export class LoraPreviewCatalog {
  constructor(request = (...args) => fetch(...args)) {
    this.request = request;
    this.files = indexLoraFiles([]);
    this.inventory = null;
    this.pendingInventory = null;
    this.expires = 0;
    this.scanCache = new Map();
    this.pendingPreviews = new Map();
  }

  load({ refresh = false } = {}) {
    if (this.pendingInventory) return this.pendingInventory;
    if (!refresh && this.inventory && Date.now() < this.expires) return Promise.resolve(this.inventory);
    this.pendingInventory = this.request("/anima/loras", { signal: AbortSignal.timeout(10000) }).then(async response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data?.loras)) throw new Error("Invalid local LoRA response");
      this.inventory = data.loras;
      this.files = indexLoraFiles(this.inventory);
      this.expires = Date.now() + 30000;
      return this.inventory;
    }).finally(() => { this.pendingInventory = null; });
    return this.pendingInventory;
  }

  scanInfo(file) {
    if (!file) return null;
    if (this.scanCacheRaw === undefined) this.refreshScanCache();
    const row = this.scanCache.get(normalizeLoraName(loraFilePath(file)));
    if (!row) return null;
    // A matching path from a previous scan can refer to an overwritten model file.
    if (Number(file.size) > 0 && Number(row.size) > 0 && Number(file.size) !== Number(row.size)) return null;
    if (Number(file.lastModified) > 0 && Number(row.lastModified) > 0 &&
        Math.abs(Number(file.lastModified) * 1000 - Number(row.lastModified)) > 2) return null;
    return row.matchData;
  }

  refreshScanCache() {
    let raw = null;
    try { raw = localStorage.getItem(LORA_PANEL_CACHE_KEY); } catch { /* optional */ }
    if (raw === this.scanCacheRaw) return;
    this.scanCacheRaw = raw;
    this.scanCache = new Map();
    try {
      const cache = JSON.parse(raw || "null");
      const age = Date.now() - Number(cache?.timestamp);
      if (cache?.version !== 1 || !(age >= -60000 && age < 365 * 86400000) || !Array.isArray(cache.data)) return;
      for (const row of cache.data) {
        if (row?.matched !== true || !row.name || !row.matchData) continue;
        const key = normalizeLoraName(row.name);
        this.scanCache.set(key, this.scanCache.has(key) ? null : row);
      }
    } catch { /* old or incomplete cache */ }
  }

  customPreview(file) {
    const path = loraFilePath(file);
    if (!path) return Promise.resolve("");
    const pending = this.pendingPreviews.get(path);
    if (pending) return pending;
    // Share a database connection across simultaneous reads, then release it.
    this.db ||= openPreviewDb();
    const lookup = this.db.then(db => new Promise(resolve => {
      if (!db) { resolve(""); return; }
      try {
        const request = db.transaction("images", "readonly").objectStore("images").get(path);
        request.onsuccess = () => resolve(customImageUrl(request.result?.image));
        request.onerror = () => resolve("");
      } catch { resolve(""); }
    })).finally(() => {
      this.pendingPreviews.delete(path);
      if (!this.pendingPreviews.size) {
        this.db.then(db => db?.close());
        this.db = null;
      }
    });
    this.pendingPreviews.set(path, lookup);
    return lookup;
  }
}
