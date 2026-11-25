import { uiText } from "./anima_node_i18n.js";
import { normalizeLoraName } from "./shared/lora_syntax.js";

export const LORA_WEIGHT_MIN = -10;
export const LORA_WEIGHT_MAX = 10;
const STEP = 0.05;
const DRAG_TYPE = "application/x-tk-lora-row";
const active = entry => !entry.disabled && (entry.weight !== 0 || (entry.clipWeight ?? entry.weight) !== 0);
const splitName = name => String(name).replace(/\\/g, "/").split("/");

export function installLoraStackStyles() {
  if (document.getElementById("tk-lora-stack-style")) return;
  const link = document.createElement("link");
  link.id = "tk-lora-stack-style";
  link.rel = "stylesheet";
  link.href = new URL("../css/anima_lora_stack.css", import.meta.url).href;
  document.head.append(link);
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function button(className, label, icon, showLabel = false) {
  const el = element("button", className);
  el.type = "button";
  el.title = label;
  el.setAttribute("aria-label", label);
  if (icon) el.innerHTML = icon;
  if (showLabel) el.append(document.createTextNode(label));
  return el;
}

function paintPreview(host, urls) {
  const [url, ...fallbacks] = [...new Set(urls.filter(Boolean))];
  const img = host.querySelector("img");
  if (url && img?.getAttribute("src") === url) return;
  img?.remove();
  if (!url) return;
  const next = element("img", "tk-lora-image");
  next.decoding = "async";
  next.alt = "";
  next.referrerPolicy = "no-referrer";
  next.draggable = false;
  next.onerror = () => { if (next.parentNode === host) paintPreview(host, fallbacks); };
  next.src = url;
  host.append(next);
}

/** Both surfaces use the same control, including keyboard steps and commit-on-release scrubbing. */
function weightControl(label, read, write, icon) {
  const group = element("div", "weight-group");
  const input = element("input", "weight-val");
  input.type = "text";
  input.inputMode = "decimal";
  input.setAttribute("aria-label", label);
  input.title = `${label} (${LORA_WEIGHT_MIN} … ${LORA_WEIGHT_MAX})`;
  let scrub = null;
  let editing = false;
  let initialWeight = 0;
  const sync = () => {
    if (scrub && !Object.is(read(), scrub.original)) scrub = null;
    if (!scrub && !editing) {
      const value = read().toFixed(2);
      if (input.value !== value) input.value = value;
    }
  };
  const apply = (value, clamp = false) => {
    editing = false;
    if (Number.isFinite(value) && (clamp || value >= LORA_WEIGHT_MIN && value <= LORA_WEIGHT_MAX)) {
      write(Number(Math.min(LORA_WEIGHT_MAX, Math.max(LORA_WEIGHT_MIN, value)).toFixed(2)));
    }
    sync();
  };
  input.onfocus = () => { editing = false; input.select(); };
  input.oninput = () => { if (!editing) initialWeight = read(); editing = true; };
  input.onblur = () => { editing = false; sync(); };
  input.onchange = () => {
    const raw = input.value.trim();
    // Ignore an older in-progress edit if the workflow changed from elsewhere.
    apply(!raw || editing && !Object.is(read(), initialWeight) ? NaN : Number(raw.replace(",", ".")));
  };
  input.onkeydown = event => {
    if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); input.blur(); }
    if (event.key === "Escape" && editing) {
      event.preventDefault(); event.stopPropagation(); editing = false; sync(); input.blur();
    }
    if (["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      apply(read() + (event.key === "ArrowUp" ? STEP : -STEP), true);
    }
  };
  const makeStep = direction => {
    const label = direction > 0 ? uiText("提高权重", "Increase strength") : uiText("降低权重", "Decrease strength");
    const control = button("weight-step", label, icon(direction > 0 ? "plus" : "minus", 12));
    control.title = label + uiText(" · 单击 0.05，横拖连续调整", " · Click for 0.05, drag horizontally to scrub");
    control.onpointerdown = event => {
      if (event.button !== 0 || scrub || !event.isPrimary) return;
      event.preventDefault();
      event.stopPropagation();
      control.focus({ preventScroll: true }); // commits a pending edit before the new adjustment
      const original = read();
      control.setPointerCapture(event.pointerId);
      scrub = { id: event.pointerId, x: event.clientX, original, moved: false, value: original };
    };
    control.onpointermove = event => {
      if (scrub?.id !== event.pointerId) return;
      const delta = event.clientX - scrub.x;
      scrub.moved ||= Math.abs(delta) >= 3;
      if (!scrub.moved) return;
      scrub.value = Math.min(LORA_WEIGHT_MAX, Math.max(LORA_WEIGHT_MIN, scrub.original + Math.round(delta / 4) * STEP));
      input.value = scrub.value.toFixed(2);
    };
    control.onpointerup = event => {
      if (scrub?.id !== event.pointerId) return;
      const { moved, value, original } = scrub;
      scrub = null;
      if (Object.is(original, read())) apply(moved ? value : original + direction * STEP, true);
      else sync();
    };
    const cancel = event => {
      if (scrub?.id !== event.pointerId) return;
      scrub = null; sync();
    };
    control.onpointercancel = control.onlostpointercapture = cancel;
    control.onclick = event => {
      event.stopPropagation();
      if (event.detail === 0) apply(read() + direction * STEP, true); // keyboard or assistive technology
    };
    return control;
  };
  group.append(makeStep(-1), input, makeStep(+1));
  return { el: group, sync, reset() { scrub = null; editing = false; sync(); } };
}

export class LoraStackView {
  constructor(root, { icon, actions, browser = false, onSelect = null }) {
    this.root = root;
    this.icon = icon;
    this.actions = actions;
    this.browser = browser;
    this.onSelect = onSelect;
    this.rows = new Map();
    this.empty = element("div", "empty-msg tk-lora-empty", uiText("从本地 LoRA 库添加图片对应的模型", "Add a model from the local LoRA library"));
    this.root.classList.add("tk-lora-stack-list");
    this.root.append(this.empty);
    this.previews = new IntersectionObserver(items => {
      for (const item of items) {
        if (!item.isIntersecting) continue;
        const row = this.rows.get(item.target.dataset.rowKey);
        if (!row) continue;
        this.previews.unobserve(item.target);
        const generation = ++row.previewGeneration;
        this.actions.preview(row.entry.name).then(urls => {
          if (this.rows.get(row.key) === row && row.previewGeneration === generation) paintPreview(row.thumb, urls);
        }).catch(() => {});
      }
    }, { root: this.root, rootMargin: "70px" });
  }

  update(entries, selected) {
    const counts = new Map();
    const next = new Map(entries.map((entry, i) => {
      const name = normalizeLoraName(entry.name);
      const occurrence = counts.get(name) || 0;
      counts.set(name, occurrence + 1);
      const key = JSON.stringify([name, occurrence]);
      const state = this.rows.get(key) || this.makeRow(key, entry);
      state.entry = entry; state.index = i;
      this.syncRow(state, entries.length, selected);
      return [key, state];
    }));
    for (const [key, state] of this.rows) {
      if (next.has(key)) continue;
      this.previews.unobserve(state.el);
      state.el.remove();
      if (this.drag === state) this.drag = null;
      if (this.drop === state) this.drop = null;
    }
    // Move only rows whose order changed. Focus and decoded thumbnails survive scalar edits.
    let cursor = this.empty.nextElementSibling;
    const previous = this.rows;
    this.rows = next;
    for (const [key, state] of next) {
      if (state.el !== cursor) this.root.insertBefore(state.el, cursor);
      if (!previous.has(key)) this.previews.observe(state.el);
      cursor = state.el.nextElementSibling;
    }
    this.empty.hidden = next.size > 0;
  }

  refreshPreviews() { for (const state of this.rows.values()) this.previews.observe(state.el); }

  makeRow(key, entry) {
    const icon = this.icon;
    const el = element("div", "lora-row tk-lora-row");
    el.dataset.rowKey = key;
    const thumb = button("tk-lora-thumb", uiText("查看 LoRA", "View LoRA"), icon("image", 18));
    const grip = button("drag-area", uiText("拖动排序 · Alt+上下键", "Drag to reorder · Alt+Up/Down"), icon("grip", 14));
    grip.draggable = true;
    const identity = element("div", "tk-lora-identity");
    const name = button("lora-name", uiText("复制触发词", "Copy trigger words"));
    const sub = element("div", "tk-lora-sub");
    identity.append(name, sub);
    const toggle = button("lora-toggle", uiText("启用 LoRA", "Enable LoRA"));
    toggle.setAttribute("role", "switch");
    const edit = button("trigger-edit", uiText("编辑触发词", "Edit trigger words"), icon("edit", 13));
    const remove = button("del-btn", uiText("从节点移除", "Remove from node"), icon("x", 14));
    const state = { key, entry, el, thumb, grip, name, sub, toggle, edit, remove, previewGeneration: 0, index: -1 };
    const select = () => this.browser ? this.onSelect(key) : this.actions.open(state.entry.name);
    const adjust = (field, value) => this.actions.adjust(state.index, state.entry, field, value);
    const weight = weightControl(uiText("模型权重", "Model strength"), () => state.entry.weight, value => adjust("weight", value), icon);
    state.weight = weight;
    thumb.onclick = select;
    name.onclick = () => this.browser ? select() : this.actions.copy(state.entry.name);
    name.onmouseenter = () => { if (!this.browser) this.actions.hover(name, state.entry.name); };
    name.onmouseleave = () => { if (!this.browser) this.actions.endHover(); };
    toggle.onclick = () => this.actions.toggle(state.index, state.entry);
    edit.onclick = () => this.actions.edit(edit, state.entry.name);
    remove.onclick = () => this.actions.remove(state.index, state.entry);
    grip.onkeydown = event => {
      if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      this.actions.move(state.index, state.entry, state.index + (event.key === "ArrowUp" ? -1 : 1));
      grip.focus();
    };
    const endDrag = () => {
      this.drag?.el.classList.remove("dragging");
      this.drop?.el.classList.remove("drag-over");
      this.drag = this.drop = null;
    };
    grip.ondragstart = event => {
      this.drag = state;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(DRAG_TYPE, key);
      el.classList.add("dragging");
    };
    grip.ondragend = endDrag;
    el.ondragover = event => {
      if (!this.drag || this.drag === state || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      this.drop?.el.classList.remove("drag-over");
      this.drop = state;
      el.classList.add("drag-over");
    };
    el.ondragleave = event => { if (!el.contains(event.relatedTarget)) el.classList.remove("drag-over"); };
    el.ondrop = event => {
      const drag = this.drag;
      if (!drag || event.dataTransfer.getData(DRAG_TYPE) !== drag.key) return;
      event.preventDefault(); event.stopPropagation();
      endDrag();
      this.actions.move(drag.index, drag.entry, state.index);
    };
    const controls = element("div", "tk-lora-controls");
    controls.append(toggle, weight.el, edit, remove, grip);
    el.append(thumb, identity, controls);
    return state;
  }

  syncRow(state, length, selected) {
    const { entry, el, thumb, grip, name, sub, toggle, edit, index } = state;
    const parts = splitName(entry.name);
    const filename = parts.pop();
    const location = parts.join("/");
    const isSelected = state.key === selected;
    const isZero = !entry.disabled && !active(entry);
    el.classList.toggle("disabled", !!entry.disabled);
    el.classList.toggle("is-current", isSelected);
    el.classList.toggle("is-zero", isZero);
    const description = [entry.disabled ? uiText("已停用", "Off") : isZero ? uiText("零权重", "Zero strength") : "", location || this.actions.category(entry.name)].filter(Boolean).join(" · ");
    if (sub.textContent !== description) sub.textContent = description;
    if (this.browser && state.selected !== isSelected) thumb.setAttribute("aria-pressed", String(isSelected));
    state.selected = isSelected;
    toggle.classList.toggle("on", !entry.disabled);
    const custom = this.actions.custom(entry.name);
    if (state.displayName !== entry.name) {
      el.dataset.loraName = sub.title = edit.dataset.loraName = entry.name;
      thumb.title = (this.browser ? uiText("查看 ", "View ") : uiText("在本地库查看 ", "View in local library: ")) + entry.name;
      thumb.setAttribute("aria-label", thumb.title);
      name.title = this.browser ? entry.name : uiText("复制触发词 · ", "Copy trigger words · ") + entry.name;
      name.setAttribute("aria-label", name.title);
      name.textContent = filename;
    }
    if (state.displayName !== entry.name || state.disabled !== entry.disabled) {
      toggle.setAttribute("aria-checked", String(!entry.disabled));
      toggle.title = (entry.disabled ? uiText("启用 ", "Enable ") : uiText("停用 ", "Disable ")) + filename;
      toggle.setAttribute("aria-label", toggle.title);
      state.disabled = entry.disabled;
    }
    if (state.displayName !== entry.name || state.custom !== custom) {
      edit.classList.toggle("is-custom", custom);
      edit.title = custom ? uiText("编辑自定义触发词", "Edit custom trigger words") : uiText("编辑触发词", "Edit trigger words");
      edit.setAttribute("aria-label", edit.title + " · " + filename);
      state.custom = custom;
    }
    state.displayName = entry.name;
    grip.hidden = length < 2;
    grip.setAttribute("aria-label", uiText("排序 ", "Reorder ") + filename + ` (${index + 1}/${length})`);
    state.weight.sync();
  }

  dispose() {
    this.previews.disconnect();
    this.rows.clear();
    this.drag = this.drop = null;
  }
}

/** The inspector and stack are one view of the workflow's current LoRA list. */
export function mountLoraNodePanel(root, { icon, actions, nodeName, onLibrary }) {
  const header = element("header", "tk-lora-stack-heading");
  const heading = element("div", "tk-lora-stack-labels");
  heading.append(element("strong", "", uiText("当前节点", "Current node")), element("small", "", nodeName));
  const count = element("span", "tk-lora-stack-count");
  header.append(heading, count);
  const list = element("div", "tk-lora-stack-scroll");
  const detail = element("section", "tk-lora-detail");
  const cover = button("tk-lora-cover", uiText("展开预览图", "Expand preview"), icon("image", 22));
  cover.onclick = () => {
    const expanded = cover.classList.toggle("is-expanded");
    cover.setAttribute("aria-expanded", String(expanded));
    cover.title = expanded ? uiText("缩小预览图", "Shrink preview") : uiText("展开预览图", "Expand preview");
    cover.setAttribute("aria-label", cover.title);
  };
  const identity = element("div", "tk-lora-detail-identity");
  const detailName = element("strong", "");
  const detailPath = element("small", "");
  const locate = button("tk-lora-tool", uiText("在库中定位", "Find in library"), icon("search", 13), true);
  identity.append(detailName, detailPath, locate);
  const hero = element("div", "tk-lora-hero");
  hero.append(cover, identity);
  const clipLine = element("div", "tk-lora-detail-line");
  const clipLabel = element("span", "tk-lora-detail-label", uiText("CLIP 权重", "CLIP strength"));
  let current = null, selected = "", entries = [], generation = 0, preferred = null;
  const clip = weightControl(uiText("CLIP 权重", "CLIP strength"), () => current?.entry.clipWeight ?? current?.entry.weight ?? 1,
    value => { if (current) actions.adjust(current.index, current.entry, "clipWeight", value); }, icon);
  const link = button("tk-lora-tool tk-lora-relink", uiText("联动", "Link"), icon("link", 13));
  const linkLabel = document.createTextNode("");
  link.append(linkLabel);
  clipLine.append(clipLabel, clip.el, link);
  const wordsTop = element("div", "tk-lora-detail-line");
  const wordsLabel = element("span", "tk-lora-detail-label", uiText("触发词", "Trigger words"));
  const edit = button("tk-lora-tool", uiText("编辑", "Edit"), icon("edit", 13), true);
  const copy = button("tk-lora-tool", uiText("复制", "Copy"), icon("clipboard", 13), true);
  const words = element("div", "tk-lora-detail-words");
  wordsTop.append(wordsLabel, copy, edit);
  detail.append(hero, clipLine, wordsTop, words);
  root.append(header, list, detail);
  let output = null;
  if (actions.outputWords) {
    const label = element("label", "tk-lora-trigger-output");
    output = element("input", "");
    output.type = "checkbox";
    output.onchange = () => actions.setOutputWords(output.checked);
    label.append(output, element("span", "", uiText("输出触发词", "Output trigger words")));
    root.append(label);
  }
  const stack = new LoraStackView(list, { icon, actions, browser: true, onSelect: key => { selected = key; update(entries); } });

  function updateWords() {
    if (!current) return;
    const name = current.entry.name;
    const effective = actions.words(name);
    const custom = actions.custom(name);
    const label = custom ? uiText("自定义触发词 · 本机同文件共用", "Custom words · shared for this file") : uiText("触发词", "Trigger words");
    wordsLabel.textContent = label;
    words.textContent = effective?.length ? effective.join(", ") : Array.isArray(effective)
      ? uiText("空，可手动填写", "Empty · add your own") : uiText("暂无，可编辑或读取", "Unavailable · edit or load");
    copy.disabled = Array.isArray(effective) && effective.length === 0;
  }

  function update(next, focusName = preferred) {
    entries = next;
    stack.update(entries, selected);
    const prior = current?.key;
    if (focusName) {
      const match = [...stack.rows.values()].find(state => actions.sameFile(state.entry.name, focusName))?.key;
      if (match) { selected = match; preferred = null; }
      else preferred = focusName;
    }
    if (!stack.rows.has(selected)) selected = stack.rows.keys().next().value || "";
    current = stack.rows.get(selected);
    if (current?.key !== prior || focusName) {
      for (const [key, row] of stack.rows) {
        row.el.classList.toggle("is-current", selected === key);
        row.selected = selected === key;
        row.thumb.setAttribute("aria-pressed", String(row.selected));
      }
    }
    const enabled = entries.filter(active).length;
    count.textContent = uiText(`${enabled} / ${entries.length} 启用`, `${enabled} / ${entries.length} active`);
    if (output) output.checked = actions.outputWords();
    detail.hidden = !current;
    if (current?.key !== prior) {
      clip.reset();
      cover.classList.remove("is-expanded");
      cover.setAttribute("aria-expanded", "false");
      cover.title = uiText("展开预览图", "Expand preview");
      cover.setAttribute("aria-label", cover.title);
      paintPreview(cover, []);
      const ticket = ++generation;
      if (current) {
        actions.loadWords(current.entry.name).then(() => { if (ticket === generation) updateWords(); });
        actions.preview(current.entry.name).then(urls => {
          if (ticket === generation) { paintPreview(cover, urls); updateWords(); }
        }).catch(() => {});
      }
    }
    if (!current) return;
    const name = current.entry.name;
    const path = actions.path(name) || name;
    detailName.textContent = splitName(name).at(-1);
    detailPath.title = detailPath.textContent = path;
    locate.disabled = !actions.path(name);
    const split = (current.entry.clipWeight ?? current.entry.weight) !== current.entry.weight;
    link.disabled = !split;
    linkLabel.data = split ? uiText("联动", "Link") : uiText("已联动", "Linked");
    link.title = split ? uiText("联动 CLIP 与模型权重", "Link CLIP to model strength") : uiText("CLIP 已跟随模型权重", "CLIP follows model strength");
    link.setAttribute("aria-label", link.title);
    clip.sync();
    updateWords();
  }
  locate.onclick = () => { if (current) onLibrary(current.entry.name); };
  edit.onclick = () => { if (current) actions.edit(edit, current.entry.name); };
  copy.onclick = () => { if (current) actions.copy(current.entry.name); };
  link.onclick = () => { if (current) actions.adjust(current.index, current.entry, "clipWeight", current.entry.weight); };
  return {
    update,
    refreshPreviews: () => { stack.refreshPreviews(); if (current) {
      const ticket = ++generation;
      actions.preview(current.entry.name).then(urls => {
        if (ticket === generation) { paintPreview(cover, urls); updateWords(); }
      }).catch(() => {});
    } },
    dispose: () => { generation++; stack.dispose(); },
  };
}
