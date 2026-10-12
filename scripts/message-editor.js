import { MODULE_ID } from "./config.js";
import { ChatComposer } from "./chat-composer.js";
import { canEditChatMessage, parseInlineAvatars } from "./chat-helpers.js";
const { ApplicationV2, HandlebarsApplicationMixin, DialogV2 } = foundry.applications.api;
const label = key => game.i18n.localize(`YCIO.Composer.${key}`);

export class MessageEditor extends HandlebarsApplicationMixin(ApplicationV2) {
    static instances = new Set();
    constructor(message, { waitForMessageSync } = {}) {
        super({ id: `YCIO-message-editor-${message.id}-${foundry.utils.randomID()}`,
            window: { title: game.i18n.localize("YCIO.Editor.WindowTitle") } });
        this.message = message;
        this._originalContent = message.content;
        this._saving = false;
        this._waitForMessageSync = waitForMessageSync;
        this._composer = new ChatComposer({ content: message.content,
            onSubmit: event => this._save(event), targetDocument: () => this._getTargetDoc() });
        const saved = game.settings.get(MODULE_ID, "messageEditorPosition");
        if (saved) for (const key of ["left", "top", "width", "height"]) {
            if (Number.isFinite(saved[key])) this.position[key] = Math.max(1, saved[key]);
        }
        this._savePositionDebounced = foundry.utils.debounce(pos => {
            void game.settings.set(MODULE_ID, "messageEditorPosition", pos).catch(console.error);
        }, 500);
    }
    static DEFAULT_OPTIONS = {
        classes: ["YCIO-message-editor"], tag: "form",
        window: { icon: "fas fa-edit", resizable: true }, position: { width: 520, height: "auto" },
        actions: {
            cancel: MessageEditor.onCancel,
            reloadMessage: MessageEditor.onReload
        }
    };
    static PARTS = { form: { template: "modules/yuuko-chat-interface-overhaul/templates/chat-editor.hbs" } };
    setPosition(position = {}) {
        const result = super.setPosition(position);
        if (this._savePositionDebounced && this.position) {
            const { left, top, width, height } = this.position;
            this._savePositionDebounced({ left, top, width, height });
        }
        return result;
    }
    _eligible(message) {
        return canEditChatMessage(message);
    }
    async render(options, extra) {
        if (!this.rendered && !this._eligible(game.messages.get(this.message.id))) {
            ui.notifications.warn(label("Unavailable")); return this;
        }
        const closeGeneration = this._closeGeneration ?? 0;
        await this._composer.settled();
        if ((this._closeGeneration ?? 0) !== closeGeneration) return this;
        return super.render(options, extra);
    }
    async _prepareContext() { return {}; }
    _onRender(context, options) {
        super._onRender(context, options);
        this._composer.mount(this.element.querySelector("[data-composer-host]"));
        MessageEditor.instances.add(this);
        this._composer.bindSubmit(this.element.querySelector("[data-editor-save]"), event => this._save(event));
        this.element.addEventListener("submit", event => event.preventDefault(), { signal: this._composer.abort.signal });
    }
    _getTargetDoc() {
        const message = this.message;
        let targetDoc = null;

        // 1. 優先找訊息指定的 Actor
        if (message.speaker.actor) targetDoc = game.actors.get(message.speaker.actor);

        // 2. 其次找訊息指定 Token 的 Actor
        if (!targetDoc && message.speaker.token) {
            const scene = game.scenes.get(message.speaker.scene);
            targetDoc = scene?.tokens.get(message.speaker.token)?.actor
                ?? canvas.tokens?.get(message.speaker.token)?.actor;
        }

        // 3. 最後找訊息的作者 (User)
        if (!targetDoc) targetDoc = message.author ?? message.user;

        return targetDoc;
    }


    async _save(event) {
        if (this._saving) return false;
        const snapshot = this._composer.snapshot(event);
        if (!snapshot) return false;
        this._saving = true; this._composer.setLocked(true);
        try {
            // Let the normal renderer refresh eligibility after concurrent updates,
            // including while this editor's message is on a background tab.
            await this._waitForMessageSync?.();
            const current = game.messages.get(this.message.id);
            if (!current || !this._eligible(current)) { ui.notifications.warn(label("Unavailable")); return false; }
            const dirty = this._composer.dirty;
            if (dirty && snapshot.empty) { ui.notifications.warn(label("EmptyUpdate")); return false; }
            this.message = current;
            const content = dirty ? parseInlineAvatars(snapshot.content, this._getTargetDoc()) : current.content;
            // Core may normalize HTML, and later writers may already have updated the live
            // document when this promise resolves. A successful update is authoritative.
            if (content !== current.content) {
                const changes = { content, [`flags.${MODULE_ID}.edited`]: true,
                    [`flags.${MODULE_ID}.edits.${foundry.utils.randomID()}`]: true,
                    [`flags.${MODULE_ID}.lastEditorId`]: game.user.id };
                const edits = current.getFlag?.(MODULE_ID, "edits");
                const hasRecordedEdits = edits && typeof edits === "object" && !Array.isArray(edits)
                    && Object.values(edits).some(value => value === true);
                if (current.getFlag?.(MODULE_ID, "edited") === true && !hasRecordedEdits) {
                    changes[`flags.${MODULE_ID}.edits.legacy`] = true;
                }
                // Keep every operation's editor ID, even if it matches this client's old value.
                // Merge only the new edit key so simultaneous writers do not lose a count.
                if (!await current.update(changes, { diff: false, recursive: true })) {
                    ui.notifications.warn(label("UpdateCancelled")); return false;
                }
            }
            this._saving = false;
            await this.close({ saved: true }); return true;
        } catch (error) {
            console.error("YCIO | Message update failed", error);
            ui.notifications.error(game.i18n.localize("YCIO.Editor.ErrorUpdate")); return false;
        } finally { this._saving = false; this._composer.setLocked(false); }
    }
    static onCancel() { return this.close(); }
    static async onReload() {
        if (this._saving) return;
        const accepted = await DialogV2.confirm({ window: { title: label("Reload") },
            content: `<p>${label("ReloadWarning")}</p>`, rejectClose: false });
        if (!accepted || this._saving) return;
        const current = game.messages.get(this.message.id);
        if (!this._eligible(current)) { ui.notifications.warn(label("Unavailable")); return; }
        this._originalContent = current.content; this.message = current;
        this._composer.clear(current.content);
    }
    async close(options = {}) {
        if (this._saving) { ui.notifications.warn(label("Saving")); return this; }
        if (!options.saved && this._composer.dirty) {
            const accepted = await DialogV2.confirm({ window: { title: label("Discard") },
                content: `<p>${label("DiscardWarning")}</p>`, rejectClose: false });
            if (!accepted || this._saving) return this;
        }
        return super.close(options);
    }
    _onClose(options) {
        MessageEditor.instances.delete(this);
        this._closeGeneration = (this._closeGeneration ?? 0) + 1;
        this._composer.destroy(); this._savePositionDebounced?.cancel?.();
        return super._onClose(options);
    }
}
