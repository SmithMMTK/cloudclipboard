import DOMPurify from "dompurify";
import { marked } from "marked";

declare const __API_BASE_URL__: string;

interface ClipResult {
  id: string;
  title: string;
  format: "txt" | "html" | "md";
  content: string;
  expiresAt: number;
  directExpiresAt: number;
  rawUrl: string;
  downloadUrl: string;
  pin?: string;
  deleteToken?: string;
}

interface SavedClip {
  id: string;
  title: string;
  format: string;
  expiresAt: number;
  deleteToken: string;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element: ${id}`);
  return element as T;
};
const input = (id: string) => $<HTMLInputElement>(id);
const MAX_BYTES = 256 * 1024;
const STORAGE_KEY = "cloudclipboard:created:v1";
const PIN_KEY_PREFIX = "cloudclipboard:pin:";
const sessionPins = new Map<string, { pin: string; expiresAt: number }>();
const contentInput = $<HTMLTextAreaElement>("clip-content");
const createForm = $<HTMLFormElement>("create-form");
const unlockForm = $<HTMLFormElement>("unlock-form");
const pinDialog = $<HTMLDialogElement>("pin-dialog");
let pinOwner: SavedClip | undefined;
let created: ClipResult | undefined;
let current: ClipResult | undefined;
let previewVisible = false;
let noticeTimer: ReturnType<typeof setTimeout>;

const apiBase = (__API_BASE_URL__ || window.location.origin).replace(/\/$/, "");
const date = (timestamp: number) =>
  new Intl.DateTimeFormat("th-TH", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(timestamp * 1000);

function notify(message: string, error = false) {
  clearTimeout(noticeTimer);
  const notice = $("notice");
  notice.textContent = message;
  notice.classList.toggle("error", error);
  notice.hidden = false;
  notice.setAttribute("role", error ? "alert" : "status");
  if (!error) noticeTimer = setTimeout(() => (notice.hidden = true), 6000);
}

function clearNotice() {
  clearTimeout(noticeTimer);
  $("notice").hidden = true;
}

async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${apiBase}${path}`, {
      ...options,
      headers: { "Content-Type": "application/json", ...options.headers },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new Error("เชื่อมต่อไม่สำเร็จ ตรวจสอบอินเทอร์เน็ตแล้วลองอีกครั้ง");
  }
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => ({}));
    const message =
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof body.error === "string"
        ? body.error
        : "";
    const translations: Record<string, string> = {
      "Incorrect PIN.": "PIN ไม่ถูกต้อง กรุณาลองอีกครั้ง",
      "Clip not found. It may have expired or been deleted.":
        "ไม่พบคลิปนี้ คลิปอาจหมดอายุหรือถูกลบแล้ว",
      "Clips must not exceed 256 KiB.": "เนื้อหาต้องมีขนาดไม่เกิน 256 KiB",
      "Only the creator can delete this clip.": "ไม่มีสิทธิ์ลบคลิปนี้",
      "Only the creator can reset this PIN.":
        "เฉพาะผู้สร้างคลิปในเบราว์เซอร์เดิมเท่านั้นที่ออก PIN ใหม่ได้",
      "PIN changed. Please try again.":
        "คลิปอาจมีการเปลี่ยน PIN หรือหมดอายุ กรุณาลองอีกครั้ง",
      "Service is not configured.": "ระบบยังตั้งค่าไม่สมบูรณ์",
      "Service unavailable. Please try again.": "ระบบไม่พร้อมใช้งาน กรุณาลองอีกครั้ง",
    };
    if (response.status === 429) {
      const minutes = Math.max(
        1,
        Math.ceil(Number(response.headers.get("Retry-After") || 60) / 60),
      );
      throw new Error(`ใช้งานถี่เกินไป กรุณารอประมาณ ${minutes} นาทีแล้วลองใหม่`);
    }
    throw new Error(
      translations[message] || message || "เกิดข้อผิดพลาด กรุณาลองอีกครั้ง",
    );
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

function showView(view: "create" | "open") {
  clearNotice();
  $("create-panel").hidden = view !== "create";
  $("open-panel").hidden = view !== "open";
  for (const name of ["create", "open"]) {
    $(`tab-${name}`).classList.toggle("active", name === view);
    $(`tab-${name}`).setAttribute("aria-pressed", String(name === view));
  }
  updateOwnerTools();
}

function shareUrl(id: string) {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("clip", id);
  return url.href;
}

function parseId(value: string) {
  const trimmed = value.trim();
  if (/^[A-Za-z0-9_-]{22}$/.test(trimmed)) return trimmed;
  try {
    const id = new URL(trimmed).searchParams.get("clip");
    if (id && /^[A-Za-z0-9_-]{22}$/.test(id)) return id;
  } catch {
    // The form also accepts a Clip ID without a URL.
  }
  throw new Error("ลิงก์หรือ Clip ID ไม่ถูกต้อง");
}

function loadSaved(): SavedClip[] {
  try {
    const items: unknown = JSON.parse(
      localStorage.getItem(STORAGE_KEY) || "[]",
    );
    if (!Array.isArray(items)) return [];
    return items
      .filter(
        (clip): clip is SavedClip =>
          clip &&
          /^[A-Za-z0-9_-]{22}$/.test(clip.id) &&
          typeof clip.title === "string" &&
          clip.title.length <= 120 &&
          ["txt", "html", "md"].includes(clip.format) &&
          Number.isFinite(clip.expiresAt) &&
          clip.expiresAt > Date.now() / 1000 &&
          /^[A-Za-z0-9_-]{43}$/.test(clip.deleteToken),
      )
      .slice(0, 50);
  } catch {
    return [];
  }
}

function saveList(clips: SavedClip[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clips));
    return true;
  } catch {
    return false;
  }
}

function rememberPin(id: string, pin: string, expiresAt: number) {
  const value = { pin, expiresAt };
  sessionPins.set(id, value);
  try {
    sessionStorage.setItem(`${PIN_KEY_PREFIX}${id}`, JSON.stringify(value));
  } catch {
    // Keep the PIN available in this page when session storage is disabled.
  }
}

function forgetPin(id: string) {
  sessionPins.delete(id);
  try {
    sessionStorage.removeItem(`${PIN_KEY_PREFIX}${id}`);
  } catch {
    // Storage may be disabled by the browser.
  }
}

function rememberedPin(id: string): string | undefined {
  let value = sessionPins.get(id);
  if (!value) {
    try {
      value = JSON.parse(
        sessionStorage.getItem(`${PIN_KEY_PREFIX}${id}`) || "null",
      );
    } catch {
      return;
    }
  }
  if (
    value &&
    typeof value.pin === "string" &&
    /^\d{8}$/.test(value.pin) &&
    Number.isFinite(value.expiresAt) &&
    value.expiresAt > Date.now() / 1000
  ) {
    return value.pin;
  }
  forgetPin(id);
}

function ownerForOpenClip() {
  try {
    const id = parseId(input("open-id").value);
    return loadSaved().find((clip) => clip.id === id);
  } catch {
    return;
  }
}

function updateOwnerTools() {
  $("owner-tools").hidden = !ownerForOpenClip();
}

function updatePinDialog() {
  if (!pinOwner) return;
  const pin = rememberedPin(pinOwner.id);
  $("pin-dialog-title").textContent = pinOwner.title;
  $("pin-known").hidden = !pin;
  $("pin-missing").hidden = Boolean(pin);
  input("owner-pin-value").value = pin || "";
}

function showPinDialog(clip: SavedClip) {
  pinOwner = clip;
  $("pin-dialog-status").textContent = "";
  updatePinDialog();
  if (!pinDialog.open) pinDialog.showModal();
}

function renderRecent() {
  const container = $("recent-clips");
  container.replaceChildren();
  const saved = loadSaved();
  updateOwnerTools();
  if (!saved.length) {
    const empty = document.createElement("p");
    empty.className = "recent-empty";
    empty.textContent = "ยังไม่มีคลิป เริ่มจากข้อความแรกของคุณได้เลย";
    container.append(empty);
    return;
  }
  for (const clip of saved) {
    const row = document.createElement("div");
    row.className = "recent-item";
    const link = document.createElement("a");
    link.href = shareUrl(clip.id);
    link.textContent = clip.title;
    const details = document.createElement("small");
    details.textContent = `${clip.format.toUpperCase()} · หมดอายุ ${date(clip.expiresAt)}`;
    link.append(details);
    const actions = document.createElement("div");
    actions.className = "recent-actions";
    const pinButton = document.createElement("button");
    pinButton.type = "button";
    pinButton.className = "pin-action";
    pinButton.textContent = rememberedPin(clip.id) ? "ดู PIN" : "กู้ PIN";
    pinButton.setAttribute("aria-label", `ดูหรือกู้ PIN ของคลิป ${clip.title}`);
    pinButton.addEventListener("click", () => showPinDialog(clip));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "ลบคลิป";
    remove.setAttribute("aria-label", `ลบคลิป ${clip.title}`);
    remove.addEventListener("click", async () => {
      if (!confirm(`ลบ “${clip.title}” หรือไม่? ลิงก์ทั้งหมดจะใช้งานไม่ได้ทันที`)) return;
      remove.disabled = true;
      try {
        await api(`/api/clips/${clip.id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${clip.deleteToken}` },
        });
        forgetPin(clip.id);
        saveList(loadSaved().filter((item) => item.id !== clip.id));
        if (created?.id === clip.id) {
          created = undefined;
          $("created-panel").hidden = true;
          createForm.hidden = false;
        }
        if (current?.id === clip.id) {
          current = undefined;
          $("reader-panel").hidden = true;
          unlockForm.hidden = false;
        }
        renderRecent();
        notify("ลบคลิปแล้ว ลิงก์แชร์และ Direct URI ใช้งานไม่ได้แล้ว");
      } catch (error) {
        notify((error as Error).message, true);
        remove.disabled = false;
      }
    });
    actions.append(pinButton, remove);
    row.append(link, actions);
    container.append(row);
  }
}

function updateSize() {
  const size = new TextEncoder().encode(contentInput.value).byteLength;
  const counter = $("byte-count");
  counter.textContent = `${(size / 1024).toFixed(size ? 1 : 0)} / 256 KiB`;
  counter.style.color =
    size > MAX_BYTES ? "var(--cp-danger)" : "var(--cp-text-muted)";
  return size;
}

async function importFile(file?: File) {
  if (!file) return;
  if (file.size > MAX_BYTES) {
    notify("ไฟล์ต้องมีขนาดไม่เกิน 256 KiB", true);
    return;
  }
  const extension = file.name.split(".").pop()?.toLowerCase();
  const formats: Record<string, string> = {
    txt: "txt",
    text: "txt",
    html: "html",
    htm: "html",
    md: "md",
    markdown: "md",
  };
  const format = formats[extension || ""];
  if (!format) {
    notify("รองรับไฟล์ TXT, HTML และ Markdown ที่เข้ารหัส UTF-8 เท่านั้น", true);
    return;
  }
  try {
    contentInput.value = await file.text();
    input("clip-title").value = file.name.replace(/\.[^.]+$/, "").slice(0, 120);
    const radio = document.querySelector<HTMLInputElement>(
      `input[name="format"][value="${format}"]`,
    );
    if (radio) radio.checked = true;
    updateSize();
    notify(`นำเข้า ${file.name} แล้ว`);
  } catch {
    notify("อ่านไฟล์ไม่สำเร็จ กรุณาลองอีกครั้ง", true);
  }
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    notify("คัดลอกแล้ว พร้อมส่งต่อ");
    return true;
  } catch {
    notify("เบราว์เซอร์ไม่อนุญาตให้คัดลอก กรุณาเลือกข้อความแล้วคัดลอกเอง", true);
    return false;
  }
}

function showCreated(clip: ClipResult) {
  created = clip;
  createForm.hidden = true;
  $("created-panel").hidden = false;
  $("created-pin").textContent = clip.pin || "";
  $("created-expiry").textContent = `หมดอายุ ${date(clip.expiresAt)}`;
  input("share-url").value = shareUrl(clip.id);
  input("direct-url").value = clip.rawUrl;
  $("direct-note").textContent =
    `Direct URI เปิดได้โดยไม่ต้องกรอก PIN ถึง ${date(clip.directExpiresAt)} — ส่งเฉพาะคนที่ไว้ใจ`;
  $<HTMLAnchorElement>("created-download").href = clip.downloadUrl;
}

function renderPreview() {
  if (!current) return;
  const markup =
    current.format === "md"
      ? marked.parse(current.content, { async: false, gfm: true })
      : current.content;
  const sanitized = DOMPurify.sanitize(markup, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      "script",
      "style",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "link",
      "meta",
      "base",
    ],
    FORBID_ATTR: ["srcset", "action", "formaction", "autofocus"],
  });
  const theme = getComputedStyle(document.documentElement);
  const names = [
    "--cp-text",
    "--cp-surface",
    "--cp-border",
    "--cp-accent",
    "--cp-bg-elevated",
    "--cp-text-muted",
  ];
  const variables = names
    .map((name) => `${name}:${theme.getPropertyValue(name)}`)
    .join(";");
  $<HTMLIFrameElement>("reader-preview").srcdoc = `<!doctype html>
    <html lang="th"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
    <style>:root{${variables};color-scheme:${document.documentElement.dataset.theme === "dark" ? "dark" : "light"}}
    *{box-sizing:border-box}body{margin:24px;color:var(--cp-text);background:var(--cp-surface);font:15px/1.8 "Segoe UI",Aptos,Calibri,-apple-system,BlinkMacSystemFont,sans-serif;overflow-wrap:anywhere}
    a{color:var(--cp-accent)}pre,code{font-family:Consolas,"Courier New",Courier,monospace;background:var(--cp-bg-elevated);white-space:pre-wrap}
    pre{padding:16px;border:1px solid var(--cp-border);border-radius:10px}img{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid var(--cp-border);padding:8px}blockquote{margin-left:0;padding-left:16px;border-left:3px solid var(--cp-accent);color:var(--cp-text-muted)}</style></head>
    <body>${sanitized}</body></html>`;
}

function togglePreview(show: boolean) {
  previewVisible = show;
  $("reader-source").hidden = show;
  $("reader-preview").hidden = !show;
  $("view-source").classList.toggle("active", !show);
  $("view-preview").classList.toggle("active", show);
  $("view-source").setAttribute("aria-pressed", String(!show));
  $("view-preview").setAttribute("aria-pressed", String(show));
  if (show) renderPreview();
}

$("tab-create").addEventListener("click", () => showView("create"));
$("tab-open").addEventListener("click", () => showView("open"));
input("open-id").addEventListener("input", updateOwnerTools);
$("owner-pin").addEventListener("click", () => {
  const owner = ownerForOpenClip();
  if (owner) showPinDialog(owner);
});
$("pin-dialog-close").addEventListener("click", () => pinDialog.close());
$("pin-reset-start").addEventListener("click", () => {
  $("pin-known").hidden = true;
  $("pin-missing").hidden = false;
  $("pin-dialog-status").textContent = "";
});
pinDialog.addEventListener("close", () => {
  pinOwner = undefined;
  input("owner-pin-value").value = "";
});
for (const name of ["owner-copy-pin", "owner-copy-invitation"]) {
  $(name).addEventListener("click", async () => {
    if (!pinOwner) return;
    const pin = rememberedPin(pinOwner.id);
    if (!pin) return;
    const text =
      name === "owner-copy-pin"
        ? pin
        : `${pinOwner.title}\n${shareUrl(pinOwner.id)}\nPIN: ${pin}\nหมดอายุ: ${date(pinOwner.expiresAt)}`;
    const copied = await copy(text);
    if (pinDialog.open) {
      $("pin-dialog-status").textContent = copied
        ? "คัดลอกแล้ว พร้อมส่งต่อ"
        : "กรุณาเลือก PIN แล้วคัดลอกเอง";
    }
  });
}
$("reset-pin").addEventListener("click", async () => {
  if (!pinOwner) return;
  const owner = pinOwner;
  const button = $<HTMLButtonElement>("reset-pin");
  button.disabled = true;
  $("pin-dialog-status").textContent = "กำลังออก PIN ใหม่…";
  try {
    const result = await api<{ id: string; pin: string }>(
      `/api/clips/${owner.id}/pin`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${owner.deleteToken}` },
      },
    );
    rememberPin(owner.id, result.pin, owner.expiresAt);
    if (created?.id === owner.id) {
      created.pin = result.pin;
      $("created-pin").textContent = result.pin;
    }
    renderRecent();
    if (pinDialog.open && pinOwner?.id === owner.id) {
      updatePinDialog();
      $("pin-dialog-status").textContent =
        "ออก PIN ใหม่แล้ว กรุณาส่ง PIN ใหม่นี้ให้ผู้รับ";
    }
  } catch (error) {
    if (pinDialog.open && pinOwner?.id === owner.id) {
      $("pin-dialog-status").textContent = (error as Error).message;
    }
  } finally {
    button.disabled = false;
  }
});
contentInput.addEventListener("input", updateSize);
input("file-input").addEventListener("change", () => {
  void importFile(input("file-input").files?.[0]);
  input("file-input").value = "";
});
const dropZone = $("drop-zone");
dropZone.addEventListener("dragover", (event) => {
  event.preventDefault();
  dropZone.classList.add("dragging");
});
dropZone.addEventListener("dragleave", () =>
  dropZone.classList.remove("dragging"),
);
dropZone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropZone.classList.remove("dragging");
  void importFile(event.dataTransfer?.files[0]);
});

createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearNotice();
  if (!contentInput.value.trim()) {
    notify("กรุณาใส่ข้อความก่อนสร้างคลิป", true);
    return;
  }
  if (updateSize() > MAX_BYTES) {
    notify("เนื้อหาต้องมีขนาดไม่เกิน 256 KiB", true);
    return;
  }
  const button = $<HTMLButtonElement>("create-button");
  button.disabled = true;
  button.textContent = "กำลังสร้างคลิป…";
  try {
    const data = new FormData(createForm);
    const clip = await api<ClipResult>("/api/clips", {
      method: "POST",
      body: JSON.stringify({
        title: data.get("title"),
        content: contentInput.value,
        format: data.get("format"),
        ttlSeconds: Number(data.get("expiry")),
      }),
    });
    rememberPin(clip.id, clip.pin!, clip.expiresAt);
    showCreated(clip);
    const saved = saveList(
      [
        {
          id: clip.id,
          title: clip.title,
          format: clip.format,
          expiresAt: clip.expiresAt,
          deleteToken: clip.deleteToken!,
        },
        ...loadSaved(),
      ].slice(0, 50),
    );
    renderRecent();
    if (!saved) {
      notify(
        "สร้างคลิปแล้ว แต่เบราว์เซอร์ไม่อนุญาตให้เก็บสิทธิ์ลบ คลิปจะถูกลบเมื่อหมดอายุ",
        true,
      );
    }
  } catch (error) {
    notify((error as Error).message, true);
  } finally {
    button.disabled = false;
    button.textContent = "สร้างคลิปและลิงก์ ↗";
  }
});

$("new-clip").addEventListener("click", () => {
  created = undefined;
  $("created-panel").hidden = true;
  createForm.hidden = false;
  contentInput.value = "";
  input("clip-title").value = "";
  updateSize();
  clearNotice();
  contentInput.focus();
});
document
  .querySelectorAll<HTMLButtonElement>("[data-copy]")
  .forEach((button) => {
    button.addEventListener("click", () => {
      if (!created) return;
      const values: Record<string, string> = {
        pin: created.pin!,
        share: shareUrl(created.id),
        raw: created.rawUrl,
      };
      void copy(values[button.dataset.copy!]);
    });
  });
$("copy-invitation").addEventListener("click", () => {
  if (created) {
    void copy(
      `${created.title}\n${shareUrl(created.id)}\nPIN: ${created.pin}\nหมดอายุ: ${date(created.expiresAt)}`,
    );
  }
});

unlockForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearNotice();
  const button = $<HTMLButtonElement>("unlock-button");
  button.disabled = true;
  button.textContent = "กำลังเปิดคลิป…";
  try {
    const id = parseId(input("open-id").value);
    const pin = input("open-pin").value.trim();
    if (!/^\d{8}$/.test(pin)) throw new Error("กรุณาใส่ PIN ให้ครบ 8 หลัก");
    current = await api<ClipResult>(`/api/clips/${id}/unlock`, {
      method: "POST",
      body: JSON.stringify({ pin }),
    });
    input("open-pin").value = "";
    $("reader-title").textContent = current.title;
    $("reader-format").textContent = current.format.toUpperCase();
    $("reader-expiry").textContent = `หมดอายุ ${date(current.expiresAt)}`;
    $("reader-source").textContent = current.content;
    $<HTMLAnchorElement>("reader-download").href = current.downloadUrl;
    $("view-preview").hidden = current.format === "txt";
    togglePreview(false);
    unlockForm.hidden = true;
    $("reader-panel").hidden = false;
    history.replaceState(null, "", shareUrl(id));
  } catch (error) {
    notify((error as Error).message, true);
  } finally {
    button.disabled = false;
    button.textContent = "เปิดคลิป ↗";
  }
});
$("view-source").addEventListener("click", () => togglePreview(false));
$("view-preview").addEventListener("click", () => togglePreview(true));
$("copy-content").addEventListener("click", () => {
  if (current) void copy(current.content);
});
$("reader-copy-raw").addEventListener("click", () => {
  if (current) void copy(current.rawUrl);
});
$("theme-toggle").addEventListener("click", () => {
  document.documentElement.dataset.theme =
    document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  if (previewVisible) renderPreview();
});

renderRecent();
const initialId = new URL(window.location.href).searchParams.get("clip");
if (initialId) {
  showView("open");
  input("open-id").value = initialId;
  updateOwnerTools();
  input("open-pin").focus();
}
void api<{ status: string }>("/health")
  .then((health) => {
    const status = $("service-status");
    const ready = health.status === "ok";
    status.textContent = ready ? "พร้อมใช้งาน" : "รอตั้งค่า API";
    status.classList.add(ready ? "ready" : "unavailable");
  })
  .catch(() => {
    $("service-status").textContent = "เชื่อมต่อ API ไม่สำเร็จ";
    $("service-status").classList.add("unavailable");
  });
