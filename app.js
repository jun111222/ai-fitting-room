"use strict";

const modes = [
  { id: "top", name: "只换上衣", detail: "保留下装和鞋子",
    instruction: "只用 Image 2 的上衣替换 Image 1 的上衣，保留原下装、鞋子及范围外的穿搭。" },
  { id: "bottom", name: "只换下装", detail: "保留上衣和鞋子",
    instruction: "只用 Image 2 的下装替换 Image 1 的下装，保留原上衣、鞋子及范围外的穿搭。" },
  { id: "dress", name: "连衣裙替换", detail: "以连衣裙替换上下装",
    instruction: "用 Image 2 的连衣裙替换 Image 1 的上衣和下装，保留原鞋子。" },
  { id: "layer", name: "外套加穿", detail: "在现有穿搭外加一层",
    instruction: "在 Image 1 现有穿搭的外层加穿 Image 2 的外套，尽量保留原内搭及其可见细节，保留原下装和鞋子。" },
  { id: "replace-coat", name: "替换现有外套", detail: "适用于原图已穿外套",
    instruction: "只用 Image 2 的外套替换 Image 1 已有的外套，尽量保留原内搭，保留原下装和鞋子。如果 Image 1 没有穿外套，说明目标照片与所选操作不匹配，停止编辑，不得改成加穿或其他方案。" },
  { id: "outfit", name: "整套替换", detail: "还原参考穿搭，保留原鞋",
    instruction: "替换 Image 1 的整套服装，尽量完整还原 Image 2 中的服装组合和叠穿关系。保留 Image 1 原鞋，即使参考图展示了其他鞋子也不替换。" },
  { id: "custom", name: "自定义换装", detail: "用一句话指定要改的部分" },
];

function buildPrompt(mode, customText) {
  const instruction = mode.id === "custom"
    ? `优先遵守以下自定义换装要求。仅改动明确指定的部分，保留其余内容。\n${customText}`
    : mode.instruction;

  return [
    "请编辑这条消息附带的两张图片，并生成一张换装照片。",
    "Image 1（第 1 张）是人物原始照片，也是唯一编辑目标。以它为底图，忽略先前的换装结果。\nImage 2（第 2 张）是服装参考图，只用于提取本次所需的服装或服装细节。",
    `换装功能：${mode.name}\n${instruction}\n严格遵守所选功能的编辑范围。若参考服装与该功能不匹配或无法判断应采用哪件服装，请指出问题并请求确认，不得自行切换功能、扩大范围或改用其他服装。`,
    "在所选范围内识别并尽量还原服装类型、颜色、版型、领口、袖型、袖口、长度、材质、图案、装饰和叠穿关系。让面料、褶皱、光影和遮挡自然贴合原人物。禁止复制 Image 2 的模特、姿势和背景。",
    "保持 Image 1 的人物身份、脸、发型、肤色、身材比例、姿势、构图和背景。自定义模式下，换装范围以用户明确指定的要求为准。",
    "直接输出一张自然、写实的换装照片，沿用 Image 1 的取景与画幅，不添加拼图、文字、水印或边框。",
  ].join("\n\n");
}

const byId = (id) => document.getElementById(id);
const formatInfo = {
  jpg: { label: "JPG", type: "image/jpeg" },
  png: { label: "PNG", type: "image/png" },
  webp: { label: "WebP", type: "image/webp" },
};
const maxChatImageBytes = 20_000_000;
const storeName = "photos";
const personKey = "original-person";
let database;
let personStored = false;
let mode = modes[0];
let sharing = false;
let sharePayload;

function imageSlot(name, title, fileStem) {
  return {
    title, fileStem,
    input: byId(`${name}-input`),
    picker: byId(`${name}-pick`),
    placeholder: byId(`${name}-placeholder`),
    preview: byId(`${name}-preview`),
    actions: byId(`${name}-actions`),
    replace: byId(`${name}-replace`),
    meta: byId(`${name}-meta`),
    notice: byId(`${name}-notice`),
  };
}

const person = imageSlot("person", "人物照片", "01_人物原始照片");
const garment = imageSlot("garment", "服装图片", "02_服装参考图片");
const exportPerson = byId("person-export");
const deletePerson = byId("person-delete");
const customRequest = byId("custom-request");
const promptField = byId("prompt");
const shareButton = byId("share");
const copyButton = byId("copy");
const manual = byId("manual");
const handoffStatus = byId("handoff-status");

function notice(element, message = "", tone = "warning") {
  element.dataset.tone = tone;
  element.textContent = message;
  element.hidden = !message;
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("ai-fitting-room", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function personTransaction(mode, operation) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = operation(transaction.objectStore(storeName));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function inspectFile(file) {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const hasBytes = (offset, signature) => signature.every((byte, i) => bytes[offset + i] === byte);
  let format;
  if (hasBytes(0, [0xff, 0xd8, 0xff])) format = "jpg";
  if (hasBytes(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) format = "png";
  if (hasBytes(0, [0x52, 0x49, 0x46, 0x46]) && hasBytes(8, [0x57, 0x45, 0x42, 0x50])) format = "webp";
  if (!format) throw new Error("请选择可读取的 JPG、JPEG、PNG 或 WebP 图片。HEIC 等格式请先另存为 JPG 或 PNG。");

  const url = imageUrl({ file, format });
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
  } catch {
    throw new Error("无法预览这张图片。请检查文件是否完整，或选择另一张图片。");
  } finally {
    URL.revokeObjectURL(url);
  }
  return { file, format };
}

function imageUrl({ file, format }) {
  return URL.createObjectURL(file.slice(0, file.size, formatInfo[format].type));
}

function showPhoto(slot, record) {
  const previousUrl = slot.url;
  slot.record = record;
  slot.url = record ? imageUrl(record) : undefined;
  if (record) {
    slot.preview.src = slot.url;
    const size = record.file.size >= 1_000_000
      ? `${(record.file.size / 1_000_000).toFixed(1)} MB`
      : `${Math.max(1, Math.round(record.file.size / 1_000))} KB`;
    slot.meta.textContent = `${formatInfo[record.format].label} · ${size} · ${record.file.name}`;
    slot.meta.title = record.file.name;
  } else {
    slot.preview.removeAttribute("src");
    slot.meta.textContent = "";
    slot.meta.removeAttribute("title");
  }
  if (previousUrl) URL.revokeObjectURL(previousUrl);

  slot.preview.hidden = slot.actions.hidden = slot.meta.hidden = !record;
  slot.placeholder.hidden = Boolean(record);
  slot.picker.classList.toggle("has-image", Boolean(record));
  slot.picker.setAttribute("aria-label", `${record ? "更换" : "选择"}${slot.title}`);

  if (slot === person && record) {
    exportPerson.href = slot.url;
    exportPerson.download = `${slot.fileStem}.${record.format}`;
  } else if (slot === person) {
    exportPerson.removeAttribute("href");
  }

  const warnings = [];
  if (record?.file.size > maxChatImageBytes) warnings.push("此图超过 20 MB，ChatGPT 可能拒收。请另准备一张较小的图片。");
  if (record?.format === "webp") warnings.push("ChatGPT 的图像上传说明未列出 WebP。若上传失败，请另存 JPG 或 PNG 后重新选择。");
  notice(slot.notice, warnings.join(" "));
  clearPrompt();
}

function setBusy(slot, busy) {
  slot.busy = busy;
  slot.picker.disabled = busy;
  slot.replace.disabled = busy;
  if (slot === person) deletePerson.disabled = busy;
  updateHandoff();
}

function storageUnavailable() {
  notice(byId("storage-notice"), "当前无法访问浏览器的本地存储。请用普通浏览窗口重试。本次可以临时使用新选的照片，并导出备份。");
}

async function restorePerson() {
  setBusy(person, true);
  try {
    database = await openDatabase();
    database.onversionchange = () => {
      database.close();
      database = undefined;
      storageUnavailable();
    };
    const record = await personTransaction("readonly", (store) => store.get(personKey));
    if (record) {
      personStored = true;
      showPhoto(person, record);
    }
  } catch {
    database?.close();
    database = undefined;
    storageUnavailable();
  } finally {
    setBusy(person, false);
  }
}

async function selectPhoto(slot) {
  const file = slot.input.files[0];
  slot.input.value = "";
  if (!file || slot.busy) return;

  setBusy(slot, true);
  try {
    const record = await inspectFile(file);
    if (slot === person) {
      try {
        if (database) {
          await personTransaction("readwrite", (store) => store.put(record, personKey));
          personStored = true;
          notice(byId("storage-notice"));
        } else if (personStored) {
          throw new Error();
        }
      } catch {
        notice(slot.notice, "保存人物照片失败。请重新打开网页，检查浏览器的存储空间后再试。");
        return;
      }
    }
    showPhoto(slot, record);
  } catch (error) {
    notice(slot.notice, error.message || "无法读取图片，请重新选择。");
  } finally {
    setBusy(slot, false);
  }
}

for (const slot of [person, garment]) {
  slot.picker.addEventListener("click", () => slot.input.click());
  slot.replace.addEventListener("click", () => slot.input.click());
  slot.input.addEventListener("change", () => selectPhoto(slot));
}

deletePerson.addEventListener("click", async () => {
  if (!person.record || person.busy || !window.confirm("删除当前浏览器中的人物原图？")) return;
  setBusy(person, true);
  try {
    if (personStored) await personTransaction("readwrite", (store) => store.delete(personKey));
    personStored = false;
    showPhoto(person);
    notice(person.notice, "已删除人物照片。", "success");
  } catch {
    notice(person.notice, "删除失败。请重新打开网页后重试。");
  } finally {
    setBusy(person, false);
    if (!person.record) person.picker.focus();
  }
});

for (const option of modes) {
  const label = document.createElement("label");
  label.className = "mode-option";
  const radio = document.createElement("input");
  radio.name = "mode";
  radio.type = "radio";
  radio.value = option.id;
  radio.checked = option === mode;
  const text = document.createElement("span");
  const name = document.createElement("span");
  name.className = "option-name";
  name.textContent = option.name;
  const detail = document.createElement("span");
  detail.className = "option-detail";
  detail.textContent = option.detail;
  text.append(name, detail);
  label.append(radio, text);
  byId("mode-options").append(label);

  radio.addEventListener("change", () => {
    mode = option;
    byId("custom-field").hidden = mode.id !== "custom";
    clearPrompt();
  });
}
customRequest.addEventListener("input", clearPrompt);

function missingInputs() {
  if (!person.record && !garment.record) return "请先选择人物原图和服装参考图。";
  if (!person.record) return "请先选择人物原图。";
  if (!garment.record) return "请先选择服装参考图。";
  if (mode.id === "custom" && !customRequest.value.trim()) return "请填写具体换装要求。";
  return "";
}

function canShare(payload) {
  if (!payload || typeof navigator.share !== "function" || typeof navigator.canShare !== "function") return false;
  try {
    return navigator.canShare(payload);
  } catch {
    return false;
  }
}

function updateHandoff() {
  const busy = person.busy || garment.busy;
  const shareAvailable = canShare(sharePayload);
  byId("readiness").textContent = busy ? "正在读取或保存图片…"
    : missingInputs() || (promptField.value ? `已准备好 · ${mode.name}` : `已选两张图 · ${mode.name}`);
  byId("generate").disabled = Boolean(busy);
  copyButton.disabled = Boolean(busy || !promptField.value);
  shareButton.disabled = Boolean(busy || !shareAvailable || sharing);
  byId("share-hint").textContent = !promptField.value ? "生成提示词后，可检查系统分享是否可用。"
    : shareAvailable ? "在系统菜单选 ChatGPT，并检查两张图的顺序和提示词是否齐全。"
    : "当前浏览器无法分享这组内容，请使用手动交接。";
}

function clearPrompt() {
  promptField.value = "";
  sharePayload = undefined;
  byId("prompt-panel").hidden = true;
  notice(handoffStatus);
  updateHandoff();
}

function namedFile({ record, fileStem }) {
  const { file, format } = record;
  return new File([file], `${fileStem}.${format}`, {
    type: formatInfo[format].type,
    lastModified: file.lastModified,
  });
}

byId("generate").addEventListener("click", () => {
  const missing = missingInputs();
  if (missing) {
    notice(handoffStatus, missing);
    return;
  }
  promptField.value = buildPrompt(mode, customRequest.value.trim());
  sharePayload = { files: [namedFile(person), namedFile(garment)], text: promptField.value };
  byId("prompt-panel").hidden = false;
  if (!canShare(sharePayload)) manual.open = true;
  notice(handoffStatus);
  updateHandoff();
});

copyButton.addEventListener("click", async () => {
  const text = promptField.value;
  try {
    await navigator.clipboard.writeText(text);
    if (text === promptField.value) notice(handoffStatus, "已复制完整提示词。", "success");
  } catch {
    if (text !== promptField.value) return;
    promptField.focus();
    promptField.select();
    manual.open = true;
    notice(handoffStatus, "浏览器未能自动复制。请长按提示词，选择全选并复制。");
  }
});

shareButton.addEventListener("click", async () => {
  const payload = sharePayload;
  if (!canShare(payload)) {
    manual.open = true;
    notice(handoffStatus, "系统分享不可用，请使用手动交接。");
    return;
  }
  sharing = true;
  try {
    const result = navigator.share(payload);
    updateHandoff();
    await result;
    if (payload === sharePayload) {
      notice(handoffStatus, "请在 ChatGPT 检查第一张为人物原图、第二张为服装图，并确认完整提示词。若缺少内容，请手动补齐。", "success");
    }
  } catch (error) {
    if (payload === sharePayload) {
      manual.open = true;
      notice(handoffStatus, error.name === "AbortError"
        ? "分享已取消或没有可用目标。你可以再试一次，或使用手动交接。"
        : "系统分享失败，请使用手动交接。");
    }
  } finally {
    sharing = false;
    updateHandoff();
  }
});

restorePerson();
