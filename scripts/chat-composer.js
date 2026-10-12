import { MODULE_ID } from "./config.js";
import { InlineAvatarPicker } from "./avatar-selector.js";
import { Schema, DOMParser as PMParser, DOMSerializer, EditorState, EditorView, TextSelection,
    history, undo, redo, closeHistory, keymap, baseKeymap } from "./vendor/prosemirror.js";

const t = key => game.i18n.localize(`YCIO.Composer.${key}`);
const sizes = ["0.85em", "", "1.2em", "1.5em", "2em"];
const inert = html => { const el = document.createElement("template"); el.innerHTML = html; return el; };
export function safeComposerURL(value, image = false) {
    if (!value || value === "__NO_AVATAR__") return false;
    try {
        const protocol = new URL(value, document.baseURI).protocol;
        return ["https:", "http:"].includes(protocol)
            || (!image && protocol === "mailto:")
            || (image && /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(value));
    } catch { return false; }
}
function color(value) {
    if (typeof value !== "string") return null;
    if (/^#[\da-f]{6}$/i.test(value)) return value.toLowerCase();
    const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(value);
    return rgb && rgb.slice(1).every(n => +n <= 255)
        ? `#${rgb.slice(1).map(n => (+n).toString(16).padStart(2, "0")).join("")}` : null;
}
function recentColors() {
    const saved = game.settings.get(MODULE_ID, "recentTextColors");
    return Array.isArray(saved) ? [...new Set(saved.map(color).filter(Boolean))].slice(0, 10) : [];
}
export const composerSchema = new Schema({
    nodes: {
        doc: { content: "paragraph+" },
        paragraph: { content: "inline*", group: "block", parseDOM: [{ tag: "p" }], toDOM: () => ["p", 0] },
        text: { group: "inline" },
        hard_break: { inline: true, group: "inline", selectable: false,
            parseDOM: [{ tag: "br" }], toDOM: () => ["br"] },
        emote: { inline: true, group: "inline", atom: true, marks: "", draggable: true,
            attrs: { src: {}, alt: { default: "" } },
            parseDOM: [{ tag: "img.YCIO-inline-emote", getAttrs: el => safeComposerURL(el.getAttribute("src"), true)
                ? { src: el.getAttribute("src"), alt: el.getAttribute("alt") ?? "" } : false }],
            toDOM: node => ["img", { class: "YCIO-inline-emote", src: node.attrs.src, alt: node.attrs.alt }] }
    },
    marks: {
        strong: { parseDOM: [{ tag: "b" }, { tag: "strong" }, { style: "font-weight=bold" }], toDOM: () => ["strong", 0] },
        em: { parseDOM: [{ tag: "i" }, { tag: "em" }, { style: "font-style=italic" }], toDOM: () => ["em", 0] },
        strike: { parseDOM: [{ tag: "s" }, { tag: "del" }, { style: "text-decoration=line-through" }], toDOM: () => ["s", 0] },
        color: { attrs: { value: {} }, inclusive: false,
            parseDOM: [{ style: "color", getAttrs: value => color(value) ? { value: color(value) } : false }],
            toDOM: mark => ["span", { style: `color:${mark.attrs.value}` }, 0] },
        size: { attrs: { value: {} }, parseDOM: [{ style: "font-size", getAttrs: value => sizes.includes(value) && value ? { value } : false }],
            toDOM: mark => ["span", { style: `font-size:${mark.attrs.value}` }, 0] },
        link: { attrs: { href: {} }, inclusive: false,
            parseDOM: [{ tag: "a[href]", getAttrs: el => safeComposerURL(el.getAttribute("href")) ? { href: el.getAttribute("href") } : false }],
            toDOM: mark => ["a", { href: mark.attrs.href }, 0] }
    }
});
export function serializeComposer(doc) {
    const el = document.createElement("div");
    el.append(DOMSerializer.fromSchema(composerSchema).serializeFragment(doc.content));
    // Core's chat path converts literal newlines to br; encode text newlines instead.
    return el.innerHTML.replace(/\n/g, "&#10;");
}
function parse(html) { return PMParser.fromSchema(composerSchema).parse(inert(html).content, { preserveWhitespace: "full" }); }
function canonical(html) {
    const root = inert(html).content;
    function node(n) {
        if (n.nodeType === 3) return ["text", n.data];
        if (n.nodeType !== 1) return [n.nodeType, n.textContent];
        const tag = ({ b: "strong", i: "em", del: "s" })[n.localName] ?? n.localName;
        const attrs = [...n.attributes].map(a => {
            if (a.name !== "style") return [a.name, a.value];
            const declarations = [...n.style].map(key => [key, key === "color" ? color(n.style[key]) ?? n.style[key] : n.style[key], n.style.getPropertyPriority(key)]);
            // Invalid/unknown CSS must not disappear through browser CSS normalization.
            if (a.value.split(";").filter(v => v.trim()).length !== declarations.length) return ["style", a.value];
            return ["style", declarations.sort()];
        }).sort(([a], [b]) => a.localeCompare(b));
        return [tag, attrs, [...n.childNodes].map(node)];
    }
    return JSON.stringify([...root.childNodes].map(node));
}
function lossless(html, doc) {
    if (html === "") return true;
    const serialized = serializeComposer(doc);
    if (canonical(html) === canonical(serialized)) return true;
    // One implicit paragraph around inline-only content is the sole structural equivalence.
    const nodes = [...inert(html).content.childNodes];
    if (nodes.every(n => n.nodeType === 3 || ["b", "strong", "i", "em", "s", "del", "span", "br", "a", "img"].includes(n.localName))) {
        return canonical(`<p>${html}</p>`) === canonical(serialized);
    }
    return false;
}
export function composerHasContent(html) {
    const root = inert(html).content;
    root.querySelectorAll("script,style,template").forEach(el => el.remove());
    return !!root.textContent.trim() || [...root.querySelectorAll("img.YCIO-inline-emote")]
        .some(el => safeComposerURL(el.getAttribute("src"), true));
}

/** A module-owned PM instance. Never shares schema/plugins with Foundry's editors. */
export class ChatComposer {
    constructor({ content = "", onChange, onSubmit, onDrop, targetDocument, commands = false } = {}) {
        this.onChange = onChange; this.onSubmit = onSubmit; this.onDrop = onDrop;
        this.targetDocument = targetDocument; this.commands = commands;
        this.revision = 0; this.original = content; this.raw = content; this.changed = false;
        const doc = parse(content);
        this.baselineDoc = doc;
        this.mode = lossless(content, doc) ? "visual" : "html";
        this.state = this.createState(doc);
        this.composing = false; this.locked = false;
    }
    createState(doc) {
        return EditorState.create({ schema: composerSchema, doc, plugins: [history(),
            keymap({ "Mod-z": undo, "Shift-Mod-z": redo, "Mod-y": redo,
                "Mod-b": () => { this.toggleMark("strong"); return true; },
                "Mod-i": () => { this.toggleMark("em"); return true; },
                Enter: () => this.lineBreak(), "Shift-Enter": () => this.lineBreak() }), keymap(baseKeymap)] });
    }
    get content() { return this.mode === "html" ? this.raw
        : this.baselineDoc?.eq(this.state.doc) ? this.original : serializeComposer(this.state.doc); }
    get dirty() { return this.content !== this.original; }
    get isComposing() { return this.composing || !!this.view?.composing; }
    notify() { this.revision++; this.onChange?.(this); this.updateControls(); }
    dispatch(tr) {
        if (this.locked) return;
        const result = this.state.applyTransaction(tr);
        this.state = result.state; this.view?.updateState(this.state);
        if (result.transactions.some(transaction => transaction.docChanged || transaction.storedMarksSet)) {
            if (result.transactions.some(transaction => transaction.docChanged)) this.changed = true;
            this.notify();
        } else this.updateControls();
    }
    mount(host, toolbarHost = host) {
        if (this.host === host && this.toolbarHost === toolbarHost && this.view) return;
        const sourceElement = this.source;
        const sourceSelection = sourceElement && { start: sourceElement.selectionStart, end: sourceElement.selectionEnd,
            direction: sourceElement.selectionDirection, scroll: sourceElement.scrollTop };
        this.destroy(); this.host = host; this.toolbarHost = toolbarHost; this.generation = (this.generation ?? 0) + 1;
        this.submitButtons = new WeakSet();
        this.abort = new AbortController(); const signal = this.abort.signal;
        host.replaceChildren(); host.classList.add("YCIO-composer");
        if (toolbarHost !== host) toolbarHost.replaceChildren();
        const toolbar = document.createElement("div"); toolbar.className = "YCIO-composer-toolbar";
        this.toolbar = toolbar;
        toolbar.setAttribute("role", "toolbar"); toolbar.setAttribute("aria-label", t("Formatting"));
        let toolbarComposing = false;
        toolbar.addEventListener("pointerdown", () => { toolbarComposing = this.isComposing; }, { capture: true, signal });
        toolbar.addEventListener("click", event => {
            if (toolbarComposing) { event.preventDefault(); event.stopImmediatePropagation(); toolbarComposing = false; }
        }, { capture: true, signal });
        const button = (key, text, action, visual = true) => {
            const b = document.createElement("button"); b.type = "button"; b.textContent = text;
            b.title = t(key); b.setAttribute("aria-label", t(key)); b.dataset.composerControl = key;
            if (visual) b.dataset.visual = "true";
            b.addEventListener("mousedown", event => event.preventDefault(), { signal });
            b.addEventListener("click", () => { if (!this.locked && !this.isComposing) void action(); }, { signal });
            toolbar.append(b); return b;
        };
        const iconButton = (key, icon, action, visual = true) => {
            const b = button(key, "", action, visual), i = document.createElement("i");
            i.className = `fas fa-${icon}`; i.setAttribute("aria-hidden", "true"); b.append(i); return b;
        };
        this.markButtons = {};
        for (const [name, label, icon] of [["strong", "Bold", "bold"], ["em", "Italic", "italic"], ["strike", "Strike", "strikethrough"]]) {
            this.markButtons[name] = iconButton(label, icon, () => this.toggleMark(name));
        }
        this.colorButton = iconButton("Color", "palette", () => this.toggleColorPanel());
        this.colorButton.setAttribute("aria-haspopup", "dialog");
        this.colorButton.setAttribute("aria-expanded", "false");
        this.sizeSelect = document.createElement("select"); this.sizeSelect.setAttribute("aria-label", t("Size")); this.sizeSelect.dataset.visual = "true";
        for (const [i, size] of sizes.entries()) this.sizeSelect.add(new Option(t(`Size${i}`), size));
        this.sizeSelect.add(new Option(t("Mixed"), "mixed")); this.sizeSelect.lastElementChild.disabled = true;
        this.sizeSelect.addEventListener("change", () => this.setMark("size", this.sizeSelect.value ? { value: this.sizeSelect.value } : null), { signal });
        toolbar.append(this.sizeSelect);
        button("Clear", "Tx", () => this.clearMarks());
        button("Emote", "☺", () => this.pickEmote());
        this.modeButton = iconButton("Mode", "code", () => this.switchMode(), false);
        this.restoreButton = button("Restore", "↺", () => this.restoreRaw(), false);
        this.visual = document.createElement("div"); this.visual.className = "YCIO-composer-visual";
        // Retain the native source control through remounts, including its selection and undo buffer.
        this.source = sourceElement ?? document.createElement("textarea"); this.source.className = "YCIO-composer-source";
        this.source.setAttribute("aria-label", t("HTML")); this.source.spellcheck = false;
        if (this.source.value !== this.raw) this.source.value = this.raw;
        if (sourceSelection) {
            this.source.setSelectionRange(sourceSelection.start, sourceSelection.end, sourceSelection.direction);
            this.source.scrollTop = sourceSelection.scroll;
        }
        this.source.addEventListener("input", () => { this.raw = this.source.value; this.notify(); }, { signal });
        toolbarHost.append(toolbar);
        host.append(this.visual, this.source);
        host.addEventListener("compositionstart", () => { this.composing = true; }, { signal });
        host.addEventListener("compositionend", () => { this.composing = false; }, { signal });
        host.addEventListener("keydown", event => this.keydown(event), { capture: true, signal });
        this.view = new EditorView(this.visual, { state: this.state, dispatchTransaction: tr => this.dispatch(tr),
            editable: () => !this.locked, attributes: { role: "textbox", "aria-multiline": "true", "aria-label": t("Content") },
            handleDOMEvents: { click: (_view, event) => {
                if (event.target.closest("a")) event.preventDefault();
                return false;
            }, drop: (_view, event) => {
                if (this.locked) { event.preventDefault(); return true; }
                this.onDrop?.(event);
                if (event.defaultPrevented) return true;
                if (event.dataTransfer?.files.length) { event.preventDefault(); return true; }
                // Let PM move its own nodes. External drops only insert text, never files/HTML.
                if (this.view.dragging) return false;
                event.preventDefault();
                this.insertText(event.dataTransfer?.getData("text/plain") ?? "");
                return true;
            } },
            handlePaste: (_view, event) => this.paste(event) });
        this.pasteMenu = new foundry.applications.ux.ContextMenu(this.visual, ".ProseMirror", [
            { name: t("Copy"), icon: '<i class="fas fa-copy"></i>',
                condition: () => !this.state.selection.empty && !this.isComposing, callback: () => this.copySelection(false) },
            { name: t("Cut"), icon: '<i class="fas fa-scissors"></i>',
                condition: () => !this.state.selection.empty && !this.locked && !this.isComposing, callback: () => this.copySelection(true) },
            { name: t("PastePlain"), icon: '<i class="fas fa-paste"></i>',
                condition: () => !this.locked && !this.isComposing, callback: () => this.pasteFromClipboard(false) },
            { name: t("PasteFormatted"), icon: '<i class="fas fa-file-lines"></i>',
                condition: () => !this.locked && !this.isComposing, callback: () => this.pasteFromClipboard(true) }
        ], { fixed: true, jQuery: false });
        this.source.addEventListener("drop", event => { if (!this.locked) this.onDrop?.(event); }, { signal });
        this.updateControls();
    }
    updateControls() {
        if (!this.host) return;
        const html = this.mode === "html";
        this.visual.hidden = html; this.source.hidden = !html;
        this.source.disabled = this.locked;
        for (const el of this.toolbar.querySelectorAll("button,select")) el.disabled = this.locked || (html && el.dataset.visual);
        this.colorButton.disabled ||= this.state.selection.empty;
        if (this.colorPanel && !this.isColorSelectionCurrent()) this.closeColorPanel(false);
        this.modeButton.setAttribute("aria-pressed", String(html));
        this.restoreButton.hidden = this.backup === undefined;
        for (const [name, el] of Object.entries(this.markButtons)) el.setAttribute("aria-pressed", this.markStatus(name));
        const size = this.markValue("size"); this.sizeSelect.value = size;
        const selectedColor = this.markValue("color");
        this.colorButton.title = `${t("Color")}: ${selectedColor === "mixed" ? t("Mixed") : selectedColor || t("Default")}`;
        this.colorButton.style.color = selectedColor && selectedColor !== "mixed" ? selectedColor : "";
    }
    toggleColorPanel() {
        if (this.colorPanel) { this.closeColorPanel(); return; }
        if (!this.host?.isConnected || !this.view || this.mode !== "visual" || this.locked || this.isComposing
            || this.state.selection.empty) return;
        this.colorSelection = { generation: this.generation, revision: this.revision, selection: this.state.selection };
        const owner = this.host.ownerDocument, win = owner.defaultView;
        const panel = owner.createElement("div"); panel.className = "YCIO-composer-color-panel";
        // The top layer avoids clipping by the horizontally scrollable toolbar without making the page inert.
        panel.popover = "manual"; panel.setAttribute("role", "dialog"); panel.setAttribute("aria-modal", "false");
        panel.setAttribute("aria-label", t("Color")); this.colorPanel = panel;
        const field = owner.createElement("label"); field.className = "YCIO-composer-color-field"; field.textContent = t("Color");
        const input = owner.createElement("input"); input.type = "color";
        input.value = color(game.settings.get(MODULE_ID, "lastUsedTextColor")) || "#444444";
        field.append(input);
        const actions = owner.createElement("div"); actions.className = "YCIO-composer-color-actions";
        this.colorAbort = new AbortController(); const signal = this.colorAbort.signal;
        panel.append(field);
        const saved = recentColors();
        if (saved.length) {
            const recent = owner.createElement("div"); recent.className = "YCIO-composer-color-recents";
            recent.setAttribute("role", "group"); recent.setAttribute("aria-label", t("RecentColors"));
            const label = owner.createElement("span"); label.textContent = t("RecentColors");
            const swatches = owner.createElement("div"); swatches.className = "YCIO-composer-color-swatches";
            for (const value of saved) {
                const b = owner.createElement("button"); b.type = "button"; b.title = value;
                b.setAttribute("aria-label", value); b.style.backgroundColor = value;
                b.addEventListener("click", () => { input.value = value; }, { signal }); swatches.append(b);
            }
            recent.append(label, swatches); panel.append(recent);
        }
        for (const [key, action] of [["ApplyColor", () => this.applyColor(input.value)],
            ["RemoveColor", () => this.applyColor(null)], ["Cancel", () => this.closeColorPanel()]]) {
            const b = owner.createElement("button"); b.type = "button"; b.textContent = t(key);
            b.addEventListener("click", action, { signal }); actions.append(b);
        }
        panel.append(actions);
        panel.addEventListener("keydown", event => event.stopPropagation(), { signal });
        panel.addEventListener("toggle", event => {
            if (event.newState === "closed" && this.colorPanel === panel) this.closeColorPanel(false);
        }, { signal });
        const dismissOutside = event => {
            if (!panel.contains(event.target) && !this.colorButton.contains(event.target)) this.closeColorPanel(false);
        };
        owner.addEventListener("pointerdown", dismissOutside, { capture: true, signal });
        owner.addEventListener("focusin", dismissOutside, { signal });
        owner.addEventListener("keydown", event => {
            if (event.key !== "Escape" || event.isComposing) return;
            event.preventDefault(); event.stopPropagation(); this.closeColorPanel();
        }, { capture: true, signal });
        owner.addEventListener("scroll", event => {
            if (!panel.contains(event.target)) this.closeColorPanel(false);
        }, { capture: true, signal });
        win.addEventListener("resize", () => this.closeColorPanel(false), { signal });
        this.host.append(panel); panel.showPopover(); this.positionColorPanel(); input.focus({ preventScroll: true });
        this.colorButton.setAttribute("aria-expanded", "true");
    }
    positionColorPanel() {
        const panel = this.colorPanel, win = panel.ownerDocument.defaultView;
        const anchor = this.colorButton.getBoundingClientRect(), box = panel.getBoundingClientRect();
        const gap = 6, edge = 8;
        const left = anchor.left + anchor.width / 2 - box.width / 2;
        const above = anchor.top - box.height - gap;
        const top = above >= edge ? above : anchor.bottom + gap;
        panel.style.left = `${Math.max(edge, Math.min(left, win.innerWidth - box.width - edge))}px`;
        panel.style.top = `${Math.max(edge, Math.min(top, win.innerHeight - box.height - edge))}px`;
    }
    isColorSelectionCurrent() {
        const captured = this.colorSelection;
        return !!captured && !!this.host?.isConnected && !!this.view && this.mode === "visual" && !this.locked && !this.isComposing
            && this.generation === captured.generation && this.revision === captured.revision
            && !captured.selection.empty && this.state.selection.eq(captured.selection);
    }
    applyColor(value) {
        if (!this.isColorSelectionCurrent()) { this.closeColorPanel(false); return; }
        if (value !== null && !color(value)) return;
        const { from, to } = this.colorSelection.selection, type = composerSchema.marks.color;
        const tr = this.state.tr.removeMark(from, to, type);
        if (value !== null) tr.addMark(from, to, type.create({ value: color(value) }));
        // Finish at the selection's end without carrying its color into subsequent typing.
        const cursor = TextSelection.near(tr.doc.resolve(to), -1);
        tr.setSelection(cursor).setStoredMarks(type.removeFromSet(cursor.$from.marks()));
        this.closeColorPanel(false); this.dispatch(tr.scrollIntoView()); this.focus();
        if (value !== null) {
            const applied = color(value), recent = [applied, ...recentColors().filter(previous => previous !== applied)].slice(0, 10);
            void game.settings.set(MODULE_ID, "recentTextColors", recent).catch(console.error);
            void game.settings.set(MODULE_ID, "lastUsedTextColor", applied).catch(console.error);
        }
    }
    closeColorPanel(refocus = true) {
        const focus = refocus && this.isColorSelectionCurrent(), panel = this.colorPanel;
        this.colorPanel = null; this.colorSelection = null;
        this.colorAbort?.abort(); this.colorAbort = null;
        if (panel?.matches(":popover-open")) panel.hidePopover();
        panel?.remove(); this.colorButton?.setAttribute("aria-expanded", "false");
        if (focus) this.focus();
    }
    markValues(name) {
        const type = composerSchema.marks[name], values = [];
        const collect = marks => values.push(type.isInSet(marks)?.attrs.value ?? (type.isInSet(marks) ? "on" : ""));
        const { from, to, empty, $from } = this.state.selection;
        if (empty) collect(this.state.storedMarks ?? $from.marks());
        else this.state.doc.nodesBetween(from, to, node => { if (node.isText) collect(node.marks); });
        return values;
    }
    markValue(name) { const values = this.markValues(name); return new Set(values).size > 1 ? "mixed" : values[0] ?? ""; }
    markStatus(name) { const value = this.markValue(name); return value === "mixed" ? "mixed" : String(!!value); }
    toggleMark(name) { this.setMark(name, this.markStatus(name) === "true" ? null : {}); }
    setMark(name, attrs) {
        if (this.mode !== "visual" || this.locked || this.isComposing) return;
        const type = composerSchema.marks[name], { from, to, empty } = this.state.selection;
        let tr = this.state.tr;
        if (empty) tr = attrs ? tr.addStoredMark(type.create(attrs)) : tr.removeStoredMark(type);
        else { tr.removeMark(from, to, type); if (attrs) tr.addMark(from, to, type.create(attrs)); }
        this.dispatch(tr); this.focus();
    }
    clearMarks() {
        if (this.mode !== "visual" || this.locked || this.isComposing) return;
        const { from, to, empty } = this.state.selection;
        let tr = this.state.tr;
        for (const name of ["strong", "em", "strike", "color", "size", "link"]) {
            const type = composerSchema.marks[name];
            tr = empty ? tr.removeStoredMark(type) : tr.removeMark(from, to, type);
        }
        this.dispatch(tr); this.focus();
    }
    lineBreak() { this.dispatch(this.state.tr.replaceSelectionWith(composerSchema.nodes.hard_break.create()).scrollIntoView()); return true; }
    insertText(text, { plain = false } = {}) {
        if (this.locked || this.isComposing || !text) return;
        if (this.mode === "html") {
            this.source.setRangeText(text, this.source.selectionStart, this.source.selectionEnd, "end");
            this.raw = this.source.value; this.notify();
        } else {
            const marks = plain ? [] : this.state.storedMarks ?? this.state.selection.$from.marks();
            const nodes = [];
            for (const [i, line] of text.split(/\r\n?|\n/).entries()) {
                if (i) nodes.push(composerSchema.nodes.hard_break.create());
                if (line) nodes.push(composerSchema.text(line, marks));
            }
            const tr = this.state.tr.replaceWith(this.state.selection.from, this.state.selection.to, nodes);
            tr.setSelection(TextSelection.near(tr.doc.resolve(tr.mapping.map(this.state.selection.to)), -1));
            if (plain) closeHistory(tr).setStoredMarks([]);
            this.dispatch(tr.scrollIntoView());
        }
        this.focus();
    }
    pickEmote() {
        const avatars = this.targetDocument?.()?.getFlag(MODULE_ID, "avatarList") ?? [];
        const valid = avatars.filter(a => a.label?.trim() && safeComposerURL(a.src, true));
        if (!valid.length) return ui.notifications.warn(game.i18n.localize("YCIO.Warning.NoLabeledAvatars"));
        const generation = this.generation, revision = this.revision, selection = this.state.selection;
        new InlineAvatarPicker(valid, avatar => {
            if (!this.view || this.locked || this.mode !== "visual" || this.isComposing) return;
            if (this.generation !== generation || this.revision !== revision || !this.state.selection.eq(selection)) return;
            if (!safeComposerURL(avatar.src, true)) return;
            this.dispatch(this.state.tr.replaceSelectionWith(composerSchema.nodes.emote.create(avatar)).scrollIntoView()); this.focus();
        }).render(true);
    }
    plainText() { return this.state.doc.textBetween(0, this.state.doc.content.size, "\n", "\n"); }
    snapshot(event) {
        if (this.locked || this.isComposing || event?.isComposing || event?.keyCode === 229) return null;
        let content = this.content, kind = "html";
        if (this.commands && this.mode === "visual") {
            const text = this.plainText();
            if (ui.chat.constructor.parse(text.trim())[0] !== "none") {
                let formatted = false;
                this.state.doc.descendants(node => { if (node.marks.length || node.type.name === "emote") formatted = true; });
                if (formatted) { ui.notifications.warn(t("FormattedCommand")); return null; }
                content = text; kind = "command";
            }
        }
        return { content, kind, mode: this.mode, revision: this.revision, composing: false,
            empty: kind === "command" ? !content.trim() : !composerHasContent(content) };
    }
    bindSubmit(button, submit) {
        this.submitButtons ??= new WeakSet();
        if (this.submitButtons.has(button)) return;
        this.submitButtons.add(button);
        const signal = this.abort.signal;
        let beganComposing = false;
        button.addEventListener("pointerdown", () => { beganComposing = this.isComposing; }, { signal });
        button.addEventListener("click", event => {
            const blocked = beganComposing; beganComposing = false;
            if (!blocked && this.snapshot(event)) void submit(event);
        }, { signal });
    }
    keydown(event) {
        if (event.key === "Escape" && this.pendingPaste) {
            this.pendingPaste = null; event.preventDefault(); event.stopPropagation(); return;
        }
        if (event.key !== "Enter" || this.isComposing || event.isComposing || event.keyCode === 229) return;
        if (event.target !== this.source && !this.visual.contains(event.target)) return;
        const modified = event.ctrlKey || event.metaKey;
        const send = !this.commands || this.mode === "html" ? modified
            : game.settings.get(MODULE_ID, "swapEnterShiftEnter") ? event.shiftKey : !event.shiftKey;
        if (send) { event.preventDefault(); event.stopPropagation(); void this.onSubmit?.(event); }
    }
    async switchMode() {
        if (this.isComposing || this.locked) return;
        if (this.mode === "visual") {
            this.raw = this.content; this.visualRaw = this.raw; this.source.value = this.raw; this.mode = "html";
        } else if (this.visualRaw === this.raw) this.mode = "visual";
        else {
            if (this.converting) return;
            const raw = this.raw, revision = this.revision, generation = this.generation;
            const doc = parse(raw);
            this.converting = true;
            try {
                const accepted = await foundry.applications.api.DialogV2.confirm({ window: { title: t("ConvertTitle") },
                    content: `<p>${t(lossless(raw, doc) ? "ResetHistory" : "LossWarning")}</p>`, rejectClose: false });
                if (!accepted || this.locked || this.isComposing || !this.host || this.mode !== "html"
                    || this.raw !== raw || this.revision !== revision || this.generation !== generation) return;
                this.backup = raw;
                this.state = this.createState(doc); this.view.updateState(this.state);
                this.baselineDoc = null;
                this.mode = "visual"; this.changed = true; this.notify();
            } finally { this.converting = false; }
        }
        this.updateControls(); this.focus();
    }
    restoreRaw() {
        if (this.backup === undefined || this.locked) return;
        this.raw = this.backup; this.mode = "html"; this.visualRaw = undefined;
        this.source.value = this.raw; this.notify(); this.focus();
    }
    paste(event) {
        event.preventDefault();
        const pending = this.pendingPaste; this.pendingPaste = null;
        if (this.locked || this.isComposing) return true;
        const text = event.clipboardData?.getData("text/plain") ?? "";
        const html = pending?.formatted && this.isPasteTargetCurrent(pending)
            ? event.clipboardData?.getData("text/html") : "";
        this.pasteContent(text, html);
        return true;
    }
    capturePasteTarget() {
        return { generation: this.generation, revision: this.revision, selection: this.state.selection };
    }
    isPasteTargetCurrent(target) {
        return !!this.host?.isConnected && !!this.view && this.mode === "visual" && !this.locked && !this.isComposing
            && this.generation === target.generation && this.revision === target.revision
            && this.state.selection.eq(target.selection);
    }
    async copySelection(cut) {
        const target = this.capturePasteTarget();
        if (!this.isPasteTargetCurrent(target) || target.selection.empty) return;
        const { dom, text } = this.view.serializeForClipboard(target.selection.content());
        try {
            await this.host.ownerDocument.defaultView.navigator.clipboard.write([new ClipboardItem({
                "text/plain": new Blob([text], { type: "text/plain" }),
                "text/html": new Blob([dom.innerHTML], { type: "text/html" })
            })]);
            if (this.isPasteTargetCurrent(target)) {
                if (cut) this.dispatch(closeHistory(this.state.tr).deleteSelection().scrollIntoView());
                this.focus();
            }
        } catch {
            if (!this.isPasteTargetCurrent(target)) return;
            ui.notifications.info(t(cut ? "CutShortcut" : "CopyShortcut")); this.focus();
        }
    }
    async pasteFromClipboard(formatted) {
        const target = this.capturePasteTarget();
        if (!this.isPasteTargetCurrent(target)) return;
        this.pendingPaste = null;
        const request = this.clipboardRequest = (this.clipboardRequest ?? 0) + 1;
        try {
            const clipboard = this.host.ownerDocument.defaultView.navigator.clipboard;
            let text = "", html = "";
            if (formatted) {
                const items = await clipboard.read();
                const item = items.find(item => item.types.includes("text/html") || item.types.includes("text/plain"));
                if (item?.types.includes("text/plain")) text = await (await item.getType("text/plain")).text();
                if (item?.types.includes("text/html")) html = await (await item.getType("text/html")).text();
            } else text = await clipboard.readText();
            if (request === this.clipboardRequest && this.isPasteTargetCurrent(target)) this.pasteContent(text, html);
        } catch {
            if (request !== this.clipboardRequest || !this.isPasteTargetCurrent(target)) return;
            // Native paste events also work on HTTP and when clipboard-read permission is denied.
            this.pendingPaste = { ...target, formatted };
            ui.notifications.info(t(formatted ? "PasteFormattedShortcut" : "PastePlainShortcut"));
            this.focus();
        }
    }
    pasteContent(text, html = "") {
        if (!html) { this.insertText(text, { plain: true }); return; }
        const root = inert(html).content;
        const hasUnsafe = !!root.querySelector("script,style,iframe,object,embed,svg,math,input,textarea,select,canvas,video,audio");
        const images = [...root.querySelectorAll("img")];
        const losesImage = images.some(img => !img.classList.contains("YCIO-inline-emote") || !safeComposerURL(img.getAttribute("src"), true));
        if (hasUnsafe || losesImage) {
            const target = this.capturePasteTarget();
            void foundry.applications.api.DialogV2.confirm({ window: { title: t("PasteTitle") },
                content: `<p>${t("PasteWarning")}</p>`, rejectClose: false }).then(accepted => {
                if (accepted && this.isPasteTargetCurrent(target)) this.insertText(text, { plain: true });
            });
        } else {
            const slice = PMParser.fromSchema(composerSchema).parseSlice(root, { preserveWhitespace: true });
            this.dispatch(closeHistory(this.state.tr).replaceSelection(slice).scrollIntoView());
            this.focus();
        }
    }
    setLocked(locked) { this.locked = locked; this.view?.setProps({ editable: () => !this.locked }); this.updateControls(); }
    clear(content = "") {
        this.original = content; this.raw = content; this.changed = false; this.backup = undefined; this.visualRaw = undefined;
        const doc = parse(content); this.mode = lossless(content, doc) ? "visual" : "html";
        this.baselineDoc = doc;
        this.state = this.createState(doc); this.view?.updateState(this.state);
        if (this.source) this.source.value = content;
        this.notify();
    }
    focus() { if (this.mode === "html") this.source?.focus(); else this.view?.focus(); }
    async settled() {
        if (!this.isComposing || !this.host) return;
        const host = this.host, signal = this.abort.signal;
        await new Promise(resolve => {
            const done = () => {
                host.removeEventListener("compositionend", done); signal.removeEventListener("abort", done);
                setTimeout(resolve, 0);
            };
            host.addEventListener("compositionend", done, { once: true });
            signal.addEventListener("abort", done, { once: true });
        });
    }
    destroy() {
        if (this.pasteMenu?.element) void this.pasteMenu.close({ animate: false });
        this.pasteMenu = null; this.pendingPaste = null;
        this.closeColorPanel(false); this.toolbar?.remove(); this.toolbar = null; this.toolbarHost = null;
        this.abort?.abort(); this.view?.destroy(); this.view = null; this.host = null; this.composing = false;
    }
}
