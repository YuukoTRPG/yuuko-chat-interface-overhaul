/**
 * Yuuko's Chat Interface Overhaul - 懸浮聊天視窗主邏輯
 * 包含：視窗渲染、聊天記錄管理、輸入處理、暫態打字狀態同步、右鍵選單
 */

import {
    UNAVAILABLE_SPEAKER_VALUE,
    prepareSpeakerList,
    getChatContextOptions,
    hasOpenChatEditor,
    recordChatEditorEligibility,
    enrichMessageHTML,
    resolveCurrentAvatar,
    getAvatarUrl,
    getSpeakerFromSelection,
    triggerRenderHooks,
    applyWindowStyles,
    shouldPlayNotification,
    getMessageRouteId,
    getWhisperRecipientsWithoutRoute,
    getVisibleChatScenes,
    isSceneVisibleToUser,
    isMessageVisibleInTab,
    isOocBubbleEligible,
    isSafeOocBubbleTextAttribute,
    normalizeOocBubbleText,
    applyMessageTimestampDisplay,
    generateTypingStatusHTML,
    parseInlineAvatars,
    generateAvatarTooltip
} from "./chat-helpers.js";

import { ChatComposer } from "./chat-composer.js";
import { ChatTyping } from "./chat-typing.js";

import { createPlainOOCMessage } from "./chat-send.js";

import { FLAG_SCOPE, MODULE_ID } from "./config.js";
import {
    analyzeSceneChatTabUpdate,
    isSceneChatTabCollapsed,
    partitionSceneChatTabs,
    setSceneChatTabCollapsedState
} from "./chat-tab-collapse.js";
import { AvatarSelector } from "./avatar-selector.js"; // 頭像選擇器
import { openChatExportDialog } from "./chat-exporter.js"; // 聊天記錄匯出
import { AboutDialog } from "./about-dialog.js"; // 關於本模組對話框

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
const MESSAGE_TIMESTAMP_REFRESH_INTERVAL_MS = 15_000;
const OOC_BUBBLE_ANIMATION_MS = 200;
const OOC_BUBBLE_MAX_TEXT_LENGTH = 240;
const OOC_BUBBLE_SAFE_TEXT_TAGS = new Set([
    "a", "abbr", "b", "bdi", "bdo", "blockquote", "br", "caption", "cite", "code", "del", "div",
    "em", "h1", "h2", "h3", "h4", "h5", "h6", "i", "ins", "kbd", "li", "mark", "ol", "p", "pre",
    "q", "s", "samp", "span", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead",
    "time", "tr", "u", "ul", "var", "wbr"
]);
const OOC_BUBBLE_BLOCK_TEXT_TAGS = new Set([
    "blockquote", "caption", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "ol", "p", "pre",
    "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul"
]);

export class FloatingChat extends HandlebarsApplicationMixin(ApplicationV2) {
    constructor(options = {}) {
        super(options);

        // --- 設定視窗標題 (i18n，優先使用設定中的標題) ---
        const customTitle = game.settings.get(MODULE_ID, "windowTitle");
        this.options.window.title = customTitle || game.i18n.localize("YCIO.WindowTitle");

        // --- 標題列右側選單按鈕 ---
        // 確保 controls 陣列存在 (防禦性程式碼)
        this.options.window.controls = this.options.window.controls || [];

        // 在右上選單放入 GM 專用按鈕，聊天紀錄導出
        if (game.user?.isGM) {
            this.options.window.controls.unshift(
                {
                    icon: "fas fa-file-export",
                    label: game.i18n.localize("YCIO.Menu.ExportLog"),
                    action: "exportLog"
                },
                {
                    icon: "fas fa-trash",
                    label: game.i18n.localize("YCIO.Menu.ClearLog"),
                    action: "flushLog"
                }
            );
        }

        // --- 讀取並還原視窗位置 ---
        const savedPos = game.settings.get(MODULE_ID, "floatingChatPosition");
        if (savedPos && !foundry.utils.isEmpty(savedPos)) {
            // 使用安全的方式賦值，防止壞掉的資料導致視窗崩潰
            if (Number.isFinite(savedPos.left)) this.position.left = Math.max(1, savedPos.left);
            if (Number.isFinite(savedPos.top)) this.position.top = Math.max(1, savedPos.top);
            if (Number.isFinite(savedPos.width)) this.position.width = savedPos.width;
            if (Number.isFinite(savedPos.height)) this.position.height = savedPos.height;
        }

        // --- 防抖動的視窗座標與大小存檔函式 (延遲 500ms) ---
        // 只有當動作停止 500ms 後才會真正寫入資料庫
        this._savePositionDebounced = foundry.utils.debounce((pos) => {
            void game.settings.set(MODULE_ID, "floatingChatPosition", pos)
                .catch(error => console.error("YCIO | 儲存視窗位置失敗:", error));
        }, 500);

        // 預設分頁：ooc
        this.activeTab = "ooc";
        this._speakerSelectionByTab = new Map([["ooc", "ooc"]]);

        // 初始化 HTML 快取容器
        this._messageCache = new Map();
        this._contentGeneration = 0;
        this._historyExhausted = new Set();
        this._contentMutationQueue = Promise.resolve();

        // --- 未讀分頁狀態追蹤 (Unread Tabs Tracking) ---
        // 記錄當下有哪些分頁 (ooc 或 SceneID) 包含未讀訊息
        this._unreadTabs = new Set();
        this._jumpUnreadTab = null; // 置底提示只屬於目前分頁，不沿用其他分頁的未讀狀態。
        this._collapsedTabsOpen = false;
        this._tabContextMenu = null;
        this._collapsedTabsClickOutside = null;
        this._collapsedTabsKeydown = null;
        this._collapsedTabsEventDocument = null;

        // --- 狀態追蹤變數 ---
        this._isLoadingOlder = false;       // 防止重複觸發載入歷史訊息
        this._programmaticScroll = false;   // 用於區分「程式捲動」與「手動捲動」
        this._lastSpeakerValue = null;      // 記錄上一次的發言身分，預設為 null
        this._lastFlashTime = 0;            // 記錄上一次觸發閃爍的時間
        this._scrollCheckInterval = null;   // 捲動檢查計時器
        this._timestampRefreshInterval = null; // 訊息時間戳記更新計時器

        // --- OOC 聊天氣泡（純客戶端暫態） ---
        this._oocBubbleElement = null;
        this._oocBubbleCurrent = null;
        this._oocBubblePending = null;
        this._oocBubblePhase = "hidden";
        this._oocBubbleDeadline = 0;
        this._oocBubbleHideTimeout = null;
        this._oocBubbleTransitionTimeout = null;
        this._oocBubblePositionFrame = null;
        this._oocBubbleGeneration = 0;

        // --- 打字狀態變數 ---
        this._typing = new ChatTyping(() => this._updateTypingDisplay());
        this._isSending = false;
        this._composerRevision = 0;
        this._composerDraft = "";
        this._speakerValidationFailed = false;
        this._pendingSpeakerSelection = null;

        // --- 馬賽克發言者 (暫態，重整即恢復) ---
        this._isMosaicActive = false;

        // --- Hook 管理 ---
        this._hooks = [];               // 陣列以便管理多個 Hooks
        this._mainHooksRegistered = false; // 用來標記主要 Hooks 是否已註冊

    }

    /**
     * ============================================
     * 1. 視窗設定 (Configuration)
     * ============================================
     */

    static DEFAULT_OPTIONS = {
        id: "YCIO-floating-chat-window",
        classes: ["YCIO-floating-chat-window"],
        tag: "aside",
        window: {
            title: "YCIO.WindowTitle",
            resizable: true,
            icon: "fas fa-comments",
            // 放入靜態按鈕（所有玩家可見）
            controls: [
                {
                    icon: "fas fa-clock",
                    label: "YCIO.Menu.ToggleTimestampMode",
                    action: "toggleTimestampMode"
                },
                {
                    icon: "fas fa-eye-slash",
                    label: "YCIO.Menu.MosaicSpeaker",
                    action: "toggleMosaicSpeaker"
                },
                {
                    icon: "fas fa-gear",
                    label: "YCIO.Menu.Settings",
                    action: "openSettings"
                },
                {
                    icon: "fas fa-circle-info",
                    label: "YCIO.Menu.About",
                    action: "openAbout"
                }
            ]
        },

        position: { width: 800, height: 600 },

        // 定義 HTML 中的 data-action 對應的處理函式
        actions: {
            expandRoll: FloatingChat.onExpandRoll,       // 展開/折疊擲骰結果
            deleteMessage: FloatingChat.onDeleteMessage, // 刪除訊息
            jumpToBottom: FloatingChat.onJumpToBottom,   // 跳至底部
            switchTab: FloatingChat.onSwitchTab,         // 切換分頁
            toggleCollapsedTabs: FloatingChat.onToggleCollapsedTabs,
            toggleMinimize: FloatingChat.onToggleMinimize, // 最小化/還原
            toggleWait: FloatingChat.onToggleWait,       // 切換稍等一下
            toggleQuickRoll: FloatingChat.onToggleQuickRoll, // 快速擲骰

            // 右上按鈕 Action
            exportLog: FloatingChat.onExportLog,
            flushLog: FloatingChat.onFlushLog,
            toggleTimestampMode: FloatingChat.onToggleTimestampMode,
            toggleMosaicSpeaker: FloatingChat.onToggleMosaicSpeaker,
            openSettings: FloatingChat.onOpenSettings,
            openAbout: FloatingChat.onOpenAbout
        }
    };

    static PARTS = {
        tabs: { template: "modules/yuuko-chat-interface-overhaul/templates/chat-tabs.hbs" },
        content: { template: "modules/yuuko-chat-interface-overhaul/templates/chat-window.hbs" },
        input: { template: "modules/yuuko-chat-interface-overhaul/templates/chat-input.hbs" }
    };

    /**
     * ============================================
     * 2. 靜態動作 (Static Actions)
     * ============================================
     */

    /**
     * Action: 展開/折疊擲骰結果
     * 透過切換 CSS class 來控制顯示，參考 chat.mjs 原生邏輯
     */
    static onExpandRoll(event, target) {
        event.preventDefault();
        target.classList.toggle("expanded");
    }

    /**
     * Action: 刪除訊息
     * 找到對應的 messageId 並呼叫 Document.delete()
     */
    static async onDeleteMessage(event, target) {
        event.preventDefault();
        const messageElement = target.closest("[data-message-id]");
        const messageId = messageElement?.dataset.messageId;
        const message = game.messages.get(messageId);

        if (message?.canUserModify(game.user, "delete")) await message.delete();
    }

    /**
     * Action: 跳至底部按鈕點擊
     */
    static onJumpToBottom(event, target) {
        const log = this.element?.querySelector("#custom-chat-log");
        const scrollContainer = log?.closest(".chat-scroll");
        if (scrollContainer) {
            scrollContainer.scrollTo({ top: scrollContainer.scrollHeight, behavior: "smooth" });
        } else if (log) {
            log.scrollTo({ top: log.scrollHeight, behavior: "smooth" });
        }
    }

    /**
     * Action: 切換「稍等一下」狀態
     */
    static async onToggleWait(event, target) {
        event.preventDefault();
        // 取得目前狀態
        const current = game.user.getFlag(FLAG_SCOPE, "isWaiting");
        // 切換狀態 (Toggle)
        const newState = !current;

        // 寫入 Flag (這會觸發 updateUser Hook，進而更新 UI)
        if (newState) {
            await game.user.setFlag(FLAG_SCOPE, "isWaiting", true);
        } else {
            await game.user.unsetFlag(FLAG_SCOPE, "isWaiting");
        }

        // 按鈕的樣式更新會由 _updateWaitButtonState 處理，或者等待 Hook 回調
        // 暫時先手動切換 class 等等可以註解掉
        target.classList.toggle("YCIO-active", newState);
        target.setAttribute("aria-pressed", String(newState));
    }

    /**
     * Action: 切換快速擲骰面板的顯示/隱藏
     */
    static onToggleQuickRoll(event, target) {
        event.preventDefault();
        const wrapper = target.closest(".YCIO-quick-roll-wrapper");
        const panel = wrapper?.querySelector("#YCIO-quick-roll-panel");
        if (!panel) return;

        const isVisible = panel.style.display !== "none";
        panel.style.display = isVisible ? "none" : "";
        target.setAttribute("aria-expanded", String(!isVisible));
    }

    /**
     * Action: 開啟聊天紀錄導出視窗 (僅 GM)
     */
    static onExportLog(event, target) {
        if (!game.user.isGM) return;
        openChatExportDialog();
    }

    /**
     * Action: 切換目前使用者的訊息時間顯示模式。
     */
    static async onToggleTimestampMode(event, target) {
        event.preventDefault();
        const currentMode = game.settings.get(MODULE_ID, "messageTimestampMode");
        const nextMode = currentMode === "relative" ? "absolute" : "relative";
        await game.settings.set(MODULE_ID, "messageTimestampMode", nextMode);
        this._refreshMessageTimestamps();
    }

    /**
     * Action: 開啟模組設定頁面
     * 使用 SettingsConfig 的 initialCategory 直接跳轉到本模組的設定分頁
     */
    static onOpenSettings(event, target) {
        const settingsApp = new foundry.applications.settings.SettingsConfig({
            initialCategory: MODULE_ID
        });
        settingsApp.render(true);
    }

    /**
     * Action: 開啟「關於本模組」對話框
     */
    static onOpenAbout(event, target) {
        new AboutDialog().render(true);
    }

    /**
     * Action: 切換馬賽克發言者（截圖用）
     * 模糊化/還原所有訊息的 .message-sender 文字
     */
    static onToggleMosaicSpeaker(event, target) {
        // 在 static action 中，this 指向 App 實例 (ApplicationV2 的設計)
        this._isMosaicActive = !this._isMosaicActive;

        // Toggle 視窗容器的 class
        const appEl = this.element;
        if (appEl) {
            appEl.classList.toggle("YCIO-mosaic-speaker", this._isMosaicActive);
        }

        // 更新按鈕的選項文字與 icon
        const btn = target.closest("button") || target;
        const newLabel = this._isMosaicActive
            ? game.i18n.localize("YCIO.Menu.MosaicSpeakerOff")
            : game.i18n.localize("YCIO.Menu.MosaicSpeaker");

        // 更新選項本身的文字 (.control-label)
        const labelEl = btn.querySelector(".control-label");
        if (labelEl) labelEl.textContent = newLabel;

        // 切換圖示
        const icon = btn.querySelector("i") || btn;
        if (icon) {
            if (this._isMosaicActive) {
                icon.classList.remove("fa-eye-slash");
                icon.classList.add("fa-eye");
            } else {
                icon.classList.remove("fa-eye");
                icon.classList.add("fa-eye-slash");
            }
        }
    }

    /**
     * Action: 刪除所有訊息紀錄 (僅 GM)
     */
    static async onFlushLog(event, target) {
        if (!game.user.isGM) return;

        // 使用 V13 原生的 DialogV2 建立現代化確認視窗
        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: { title: "YCIO.Clearer.Title", icon: "fas fa-exclamation-triangle" },
            content: game.i18n.localize("YCIO.Clearer.Description"),
            rejectClose: false
        });

        if (confirmed) {
            // 呼叫 FVTT 核心的刪除方法
            await game.messages.flush();
            ui.notifications.info(game.i18n.localize("YCIO.Clearer.Notification"));
        }
    }

    /**
     * Action: 自定義最小化/還原動作，替換視窗關閉動作
     */
    static onToggleMinimize(event, target) {
        event.preventDefault();
        return this.minimized ? this.maximize() : this.minimize();
    }

    /**
     * ============================================
     * 3. 生命週期 (Lifecycle & Rendering)
     * ============================================
     */

    /**
     * 準備渲染訊息資料
     * @returns {Object} 提供給 Handlebars 的資料
     */
    async _prepareContext(_options = {}) {
        // 1. 先依既有 Scene 權限取得可見列表，再套用純 UI 的收合分類。
        const availableScenes = getVisibleChatScenes();
        const {
            primaryScenes,
            collapsedScenes,
            collapsedHasUnread
        } = partitionSceneChatTabs(availableScenes, this.activeTab, this._unreadTabs, MODULE_ID);
        if (collapsedScenes.length === 0) this._collapsedTabsOpen = false;

        // tabs/input 的局部 render 不需要重新渲染 50 則訊息。
        const requestedParts = _options.parts || Object.keys(FloatingChat.PARTS);
        const messageElements = [];
        if (requestedParts.includes("content")) {
            const generation = this._contentGeneration;
            const tabId = this.activeTab;
            const filteredMessages = this._latestMessagesForTab(tabId);

            for (const message of filteredMessages) {
                const messageElement = await this._getMessageElement(message);
                if (generation !== this._contentGeneration || tabId !== this.activeTab) break;
                messageElements.push(messageElement);
            }
        }

        // 準備目前分頁可用的發話身分，並同步合法的回退值。
        const speakers = this._prepareSpeakerOptions();
        const speakerSelectDisabled = speakers.every(speaker => speaker.disabled);

        // --- 狀態暫存機制 ---
        // 嘗試讀取當前 DOM 中的輸入框內容 (如果視窗已經存在)
        // 為了防止局部渲染 "input" 區塊時，使用者打到一半的字被清空
        const draftContent = this._composer?.content ?? this._composerDraft ?? "";
        this._composerDraft = draftContent;

        return {
            scenes: primaryScenes,
            collapsedScenes,
            collapsedHasUnread,
            collapsedTabsOpen: this._collapsedTabsOpen,
            activeTab: this.activeTab,
            oocHasUnread: this._unreadTabs.has("ooc"), // 傳遞 OOC 分頁的未讀狀態
            speakers: speakers,
            speakerSelectDisabled,
            draftContent: draftContent,
            isGM: game.user.isGM,
            messageElements
        };
    }

    /**
     * 覆寫 render 方法
     */
    async render(options, _options) {
        const closeGeneration = this._closeGeneration ?? 0;
        await this._composer?.settled();
        if ((this._closeGeneration ?? 0) !== closeGeneration) return this;
        // 目的：在 DOM 被銷毀重繪之前，先快照當前的發言身分
        // 這能確保捕捉到使用者最後一眼看到的狀態
        // 如果視窗已經存在 DOM 中，嘗試抓取當前的選單值
        const select = this.element?.querySelector("#chat-speaker-select");
        if (select) {
            this._lastSpeakerValue = select.value;
        }

        // 執行原本的渲染邏輯 (這會銷毀舊 DOM 並建立新 DOM)
        return super.render(options, _options);
    }

    /**
     * 渲染後的邏輯 (DOM Listeners & Hooks)
     */
    _onRender(context, options) {
        super._onRender(context, options);

        // 鏡像原生 CSS 變數與主題
        this._syncTheme();
        this._bridgeCSSVariables();

        // --- 將右上角的「關閉(X)」按鈕偽裝成「最小化」按鈕 ---
        const appWindow = document.getElementById(this.id);
        if (appWindow) {
            // 尋找 header 中的關閉按鈕
            const closeBtn = appWindow.querySelector('.window-header [data-action="close"]');
            if (closeBtn) {
                // 移除原本的叉叉圖示改用減號
                closeBtn.classList.remove("fa-xmark", "fa-times");
                closeBtn.classList.add("fa-minus");

                // 設定提示文字
                const tooltipText = game.i18n.localize("YCIO.MinimizeIcon");
                closeBtn.dataset.tooltip = tooltipText;
                closeBtn.setAttribute("aria-label", tooltipText);

                // 替換按鈕的動作
                closeBtn.dataset.action = "toggleMinimize";
            }
        }

        // --- 每次渲染時套用最新的背景設定 ---
        this._applyCustomStyles();

        // 判斷這次渲染了哪些部分 (如果是初次渲染，parts 會是 undefined，代表全部)
        const parts = options.parts || ["tabs", "content", "input"];
        this._syncOocBubbleAfterRender();

        // --- A. 分頁區 (Tabs) 事件綁定 ---
        if (parts.includes("tabs")) {
            const tabsShell = this.element.querySelector(".YCIO-chat-tabs-shell");
            this._initializeCollapsedTabsUI(tabsShell);
            this._initializeTabContextMenu(tabsShell);
        }

        // --- B. 內容區 (Content) 事件綁定 ---
        if (parts.includes("content")) {
            this._jumpUnreadTab = null;
            const log = this.element.querySelector("#custom-chat-log");
            if (log) {
                if (!log.dataset.hooksBound) {
                    // 將本次 render context 準備好的 DOM 元素注入容器。
                    if (context.messageElements?.length > 0) {
                        const fragment = document.createDocumentFragment();
                        context.messageElements.forEach(el => fragment.appendChild(el));
                        log.appendChild(fragment);
                    }

                    // 取得設定：決定隔離模式與參數型別
                    const cloneMode = game.settings.get(MODULE_ID, "hookCompatibilityMode") === "clone";
                    const argType = game.settings.get(MODULE_ID, "hookArgumentType");

                    // 準備基底元素 (決定要不要 Clone)
                    let baseElement = cloneMode ? log.cloneNode(true) : log;

                    // 準備最終傳遞的參數型別 (決定是 jQuery 還是原生 DOM)
                    let finalHookArgument = argType === "jquery" ? $(baseElement) : baseElement;

                    // 全域觸發一次 renderChatLog
                    Hooks.callAll("renderChatLog", this, finalHookArgument, {});

                    // 標記為已綁定
                    log.dataset.hooksBound = "true";
                }

                // Scroll 監聽 (改為監聽真正的滾動包裝容器 .chat-scroll)
                const scrollContainer = this.element.querySelector(".chat-scroll");
                if (scrollContainer) {
                    scrollContainer.addEventListener("scroll", this._onChatScroll.bind(this));
                } else {
                    log.addEventListener("scroll", this._onChatScroll.bind(this));
                }

                // 接管系統的選單按鈕
                // 監聽整個 log 區域的點擊事件
                log.addEventListener("click", (ev) => {
                    // 檢查被點擊的元素是否為 [data-context-menu] 或其子元素 (例如 icon)
                    const btn = ev.target.closest("[data-context-menu]");

                    if (btn) {
                        ev.preventDefault();
                        ev.stopPropagation();

                        // 找到這顆按鈕所屬的訊息元素
                        const messageEl = btn.closest(".message");

                        if (messageEl) {
                            // 手動派發一個 "contextmenu" (右鍵) 事件
                            // 這會觸發在 _initializeContextMenu 中設定好的選單
                            const contextEvent = new MouseEvent("contextmenu", {
                                bubbles: true,
                                cancelable: true,
                                view: window,
                                clientX: ev.clientX, // 讓選單出現在滑鼠點擊的位置
                                clientY: ev.clientY
                            });
                            messageEl.dispatchEvent(contextEvent);
                        }
                    }
                }, { capture: true });

                this._programmaticScroll = true;
                setTimeout(() => {
                    if (!this.rendered || !log.isConnected) {
                        this._programmaticScroll = false;
                        return;
                    }
                    const scrollContainer = this.element?.querySelector(".chat-scroll");
                    if (scrollContainer) {
                        scrollContainer.scrollTop = scrollContainer.scrollHeight;
                    } else {
                        log.scrollTop = log.scrollHeight;
                    }
                    this._initializeContextMenu(log);
                    setTimeout(() => { this._programmaticScroll = false; }, 50);
                }, 0);
            }
        }

        // --- C. 輸入區 (Input) 事件綁定 ---
        // 包含：發話身分選單、頭像按鈕、顏色選擇器、輸入框、發送按鈕
        if (parts.includes("input")) {
            this._removeQuickRollListener();

            // 1. 發話身分選單
            const speakerSelect = this.element.querySelector("#chat-speaker-select");
            if (speakerSelect) {
                this._syncSpeakerSelectionState(speakerSelect);

                speakerSelect.addEventListener("change", async (ev) => {
                    // 手動變更時，立即更新時間戳並觸發閃爍
                    this._lastFlashTime = Date.now();

                    // 立即觸發視覺回饋 (不用等下一次 Render)
                    speakerSelect.classList.remove("YCIO-pulse-animation");
                    void speakerSelect.offsetWidth;
                    speakerSelect.classList.add("YCIO-pulse-animation");

                    // 更新紀錄，防止下一次 Render 誤判為變化
                    this._lastSpeakerValue = ev.target.value;

                    const value = ev.target.value;
                    const selection = getSpeakerFromSelection(value, this.activeTab);
                    if (!selection.valid) {
                        this._refreshSpeakerSelect();
                        return;
                    }
                    this._speakerSelectionByTab.set(this.activeTab, value);

                    if (selection.kind === "user") {
                        if (canvas.tokens) canvas.tokens.releaseAll();
                        void this.changeTab("ooc", false);
                        return;
                    }
                    if (selection.kind === "actor") {
                        return;
                    }

                    const { scene: sceneId, token: tokenId } = selection.speaker;
                    if (canvas.scene?.id !== sceneId) {
                        const scene = game.scenes.get(sceneId);
                        try {
                            await scene.view();
                        } catch (error) {
                            console.error("YCIO | 切換發言身分場景失敗:", error);
                        }
                    }
                    if (canvas.scene?.id === sceneId) {
                        const token = canvas.tokens.placeables.find(t => t.id === tokenId);
                        if (token) {
                            token.control({ releaseOthers: true });
                        }
                    }
                });

                // 監聽變化以更新 Tooltip
                speakerSelect.addEventListener("change", () => this._updateAvatarBtnTooltip());
            }

            // 2. 頭像設定按鈕
            const avatarBtn = this.element.querySelector("#chat-avatar-btn");
            if (avatarBtn) {
                avatarBtn.addEventListener("click", (ev) => {
                    // 頭像按鈕邏輯
                    if (avatarBtn.classList.contains("YCIO-disabled")) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        return;
                    }

                    const speakerSelect = this.element.querySelector("#chat-speaker-select");
                    const value = speakerSelect ? speakerSelect.value : "ooc";
                    const selection = getSpeakerFromSelection(value, this.activeTab);
                    const targetDoc = selection.valid ? (selection.actorDoc || selection.user) : null;

                    if (targetDoc) new AvatarSelector(targetDoc).render(true);
                });
            }

            // 重新計算 Tooltip 狀態
            this._updateAvatarBtnTooltip();

            // One persistent state; remounting never restores an older render context.
            const host = this.element.querySelector("[data-composer-host]");
            if (host) {
                this._composer ??= new ChatComposer({ content: this._composerDraft, commands: true,
                    onChange: composer => this._onComposerInput(composer),
                    onSubmit: event => this._sendComposer(event),
                    onDrop: event => this._onChatDrop(event),
                    targetDocument: () => {
                        const value = this.element.querySelector("#chat-speaker-select")?.value ?? "ooc";
                        const selection = getSpeakerFromSelection(value, this.activeTab);
                        return selection.valid ? selection.actorDoc || selection.user : null;
                    } });
                this._composer.mount(host, this.element.querySelector("[data-composer-toolbar-host]") ?? host);
                const send = this.element.querySelector("#chat-send-btn");
                if (send) this._composer.bindSubmit(send, event => this._sendComposer(event));
            }

            // 5. 同步「請等一下」按鈕狀態
            const waitBtn = this.element.querySelector("#chat-wait-btn");
            if (waitBtn) {
                const isWaiting = game.user.getFlag(FLAG_SCOPE, "isWaiting");
                // 如果 flag 為 true，加上 active class
                waitBtn.classList.toggle("YCIO-active", !!isWaiting);
                waitBtn.setAttribute("aria-pressed", String(!!isWaiting));
            }

            // 6. 快速擲骰面板事件綁定
            const quickRollPanel = this.element.querySelector("#YCIO-quick-roll-panel");
            if (quickRollPanel) {
                // 骰子計數器狀態 (暫存於面板 DOM)
                const diceCounts = {};

                // 更新骰子按鈕的 badge 顯示
                const updateBadges = () => {
                    quickRollPanel.querySelectorAll(".YCIO-dice-btn").forEach(btn => {
                        const d = btn.dataset.dice;
                        const badge = btn.querySelector(".YCIO-dice-badge");
                        const count = diceCounts[d] || 0;
                        badge.textContent = count > 0 ? count : "";
                        badge.classList.toggle("visible", count > 0);
                        btn.setAttribute("aria-label", count > 0 ? "d" + d + " × " + count : "d" + d);
                    });
                };

                // 重置所有骰子計數
                const resetDice = () => {
                    Object.keys(diceCounts).forEach(k => delete diceCounts[k]);
                    updateBadges();
                };

                // 關閉面板
                const closePanel = () => {
                    quickRollPanel.style.display = "none";
                    this.element.querySelector("#YCIO-quick-roll-btn")
                        ?.setAttribute("aria-expanded", "false");
                    resetDice();
                };

                // 骰子按鈕：左鍵增加，右鍵減少
                quickRollPanel.querySelectorAll(".YCIO-dice-btn").forEach(btn => {
                    btn.addEventListener("click", (ev) => {
                        ev.preventDefault();
                        const d = btn.dataset.dice;
                        diceCounts[d] = (diceCounts[d] || 0) + 1;
                        updateBadges();
                    });
                    btn.addEventListener("contextmenu", (ev) => {
                        ev.preventDefault();
                        const d = btn.dataset.dice;
                        if (diceCounts[d] && diceCounts[d] > 0) {
                            diceCounts[d]--;
                            if (diceCounts[d] === 0) delete diceCounts[d];
                            updateBadges();
                        }
                    });
                });

                // 「擲骰！」按鈕
                const submitBtn = quickRollPanel.querySelector(".YCIO-roll-submit");
                if (submitBtn) {
                    submitBtn.addEventListener("click", async () => {
                        // 組合骰子字串
                        const parts = [];
                        for (const [d, count] of Object.entries(diceCounts)) {
                            if (count > 0) parts.push(`${count}d${d}`);
                        }
                        if (parts.length === 0) {
                            ui.notifications.warn(game.i18n.localize("YCIO.Input.QuickRollNoSelection"));
                            return;
                        }
                        const formula = `/r ${parts.join("+")}`;
                        if (await this._processMessage(formula)) closePanel();
                    });
                }

                // 「取消」按鈕
                const cancelBtn = quickRollPanel.querySelector(".YCIO-roll-cancel");
                if (cancelBtn) {
                    cancelBtn.addEventListener("click", () => closePanel());
                }

                // 點擊面板外區域自動關閉
                // 使用 setTimeout 確保本次點擊事件不會立即觸發關閉
                this._quickRollClickOutside = (ev) => {
                    const wrapper = this.element?.querySelector(".YCIO-quick-roll-wrapper");
                    if (wrapper && !wrapper.contains(ev.target) && quickRollPanel.style.display !== "none") closePanel();
                };
                this._bindQuickRollListener();
            }

            // 7. 更新打字狀態顯示 (因為 DOM 重建了，要重新抓元素)
            this._updateTypingDisplay();
        }

        this._observeChatSize();
        this._typing.start();

        // 啟動或重置捲動檢查計時器 (每 1000ms 檢查一次)
        if (this._scrollCheckInterval) clearInterval(this._scrollCheckInterval);
        this._scrollCheckInterval = setInterval(() => this._toggleJumpToBottomButton(), 1000);

        // 與 Foundry 原生聊天一致，每 15 秒更新一次訊息時間戳記。
        if (!this._timestampRefreshInterval) {
            this._timestampRefreshInterval = setInterval(
                () => this._refreshMessageTimestamps(),
                MESSAGE_TIMESTAMP_REFRESH_INTERVAL_MS
            );
        }

        // --- D. Hooks 註冊 (只需註冊一次) ---
        if (!this._mainHooksRegistered) {
            this._mainHooksRegistered = true; // 鎖定，防止重複註冊

            // 1. 輔助函式：註冊並儲存
            const register = (hook, fn) => {
                const id = Hooks.on(hook, fn);
                this._hooks.push({ hook, id });
            };
            const queueSceneRefresh = () => this.queueContentMutation(() => this._refreshSceneUI());
            const queueTabsRefresh = () => this.queueContentMutation(() => this.render({ parts: ["tabs"] }));
            register("YCIO_UpdateStyle", () => this._applyCustomStyles());

            // 2. 打字狀態同步
            register("updateUser", (user, changes) => {
                if (changes.flags?.[FLAG_SCOPE]) this._updateTypingDisplay();
                if (user.id === game.user.id && ("role" in changes || "name" in changes)) {
                    queueSceneRefresh();
                }
            });
            register("userConnected", (user, connected) => {
                if (!connected) this._typing.removeUser(user.id);
                this._updateTypingDisplay();
            });
            register("YCIO_AvatarChanged", () => this._updateAvatarBtnTooltip());

            // 3. 場景切換監聽 (自動切換分頁)
            register("canvasDraw", (canvas) => {
                const newSceneId = canvas.scene?.id;
                // 如果新場景存在，且當前分頁不是該場景 -> 切換
                // 這會讓分頁始終跟隨 GM 或玩家切換的場景
                if (newSceneId && this.activeTab !== newSceneId) {
                    void this.changeTab(newSceneId, false);
                }
            });


            // 5. 場景與發言身分更新監聽
            register("controlToken", (token, controlled) => {
                if (controlled) {
                    const tokenDoc = token?.document ?? token;
                    const sceneId = tokenDoc?.parent?.id ?? canvas.scene?.id;
                    const value = sceneId && tokenDoc?.id ? `${sceneId}.${tokenDoc.id}` : null;
                    const selection = getSpeakerFromSelection(value, this.activeTab);
                    if (selection.valid && selection.kind === "token") {
                        this._speakerSelectionByTab.set(this.activeTab, value);
                    }
                }
                this._refreshSpeakerSelect();
            });
            register("createToken", queueSceneRefresh);
            register("deleteToken", queueSceneRefresh);
            register("updateToken", (token, changes) => {
                const keys = Object.keys(changes);
                const speakerChanged = keys.some(k => k.includes("actorId") || k.includes("name") || k.includes("hidden"));

                if (speakerChanged) {
                    queueSceneRefresh();
                }
            });
            register("updateActor", (actor, changes) => {
                const keys = Object.keys(changes);
                const ownershipChanged = keys.some(k => k.includes("ownership"));
                const nameChanged = keys.includes("name");

                if (ownershipChanged || nameChanged) {
                    queueSceneRefresh();
                }
            });
            register("createActor", queueSceneRefresh);
            register("deleteActor", queueSceneRefresh);
            register("createScene", queueSceneRefresh);
            register("deleteScene", (scene) => {
                this._speakerSelectionByTab.delete(scene.id);
                queueSceneRefresh();
            });
            register("updateScene", (scene, changes) => {
                const impact = analyzeSceneChatTabUpdate(changes, MODULE_ID);

                // 權限、名稱或既有可見性欄位仍需完整同步內容與發言者。
                if (impact.requiresFullRefresh) queueSceneRefresh();
                // 單純收合 flag 只替換 tabs part，保留 composer host 與 IME composition。
                else if (impact.collapseChanged) queueTabsRefresh();
            });
        }
    }

    /**
     * 套用 CSS 變數：呼叫 helper 取得並套用設定
     */
    _applyCustomStyles() {
        applyWindowStyles(this.element, game.user);
    }

    /**
     * 產生目前分頁的發言身分選項，並把失效記憶同步成安全回退值。
     * @param {string} tabId - 分頁 ID
     * @returns {Array<Object>}
     */
    _prepareSpeakerOptions(tabId = this.activeTab) {
        const speakers = prepareSpeakerList(tabId, this._speakerSelectionByTab.get(tabId));
        const selectedValue = speakers.find(speaker => speaker.selected)?.value;
        if (selectedValue) this._speakerSelectionByTab.set(tabId, selectedValue);
        return speakers;
    }

    /**
     * 在切換 activeTab 前保存舊分頁目前可見且合法的選擇。
     * @param {string} tabId - 尚未切換前的分頁 ID
     */
    _rememberSpeakerForTab(tabId = this.activeTab) {
        const speakerSelect = this.element?.querySelector("#chat-speaker-select");
        if (!speakerSelect) return;

        const value = speakerSelect.value;
        const selection = getSpeakerFromSelection(value, tabId);
        if (selection.valid || value === UNAVAILABLE_SPEAKER_VALUE) {
            this._speakerSelectionByTab.set(tabId, value);
        }
    }

    /**
     * 同步發話身分的狀態與切換動畫。
     * @param {HTMLSelectElement} speakerSelect
     */
    _syncSpeakerSelectionState(speakerSelect) {
        const currentValue = speakerSelect.value;
        const now = Date.now();
        const ANIMATION_DURATION = 1200; // 動畫持續時間 (毫秒)，配合 CSS

        // 如果這是第一次渲染 (null) 不閃爍
        if (this._lastSpeakerValue !== null && this._lastSpeakerValue !== currentValue) {
            this._lastFlashTime = now;
        }

        this._lastSpeakerValue = currentValue;

        if (now - this._lastFlashTime < ANIMATION_DURATION) {
            speakerSelect.classList.remove("YCIO-pulse-animation");
            void speakerSelect.offsetWidth; // 強制 Reflow
            speakerSelect.classList.add("YCIO-pulse-animation");
        }
    }

    /**
     * 原地更新發話身分選單，避免背景事件重繪 input part 並替換 composer host。
     */
    _refreshSpeakerSelect() {
        const speakerSelect = this.element?.querySelector("#chat-speaker-select");
        if (!speakerSelect) return;

        const speakers = this._prepareSpeakerOptions();
        const selectedValue = speakers.find(speaker => speaker.selected)?.value
            ?? speakers[0]?.value
            ?? "ooc";
        const options = document.createDocumentFragment();

        for (const speaker of speakers) {
            const option = document.createElement("option");
            option.value = speaker.value;
            option.textContent = speaker.label;
            option.selected = speaker.value === selectedValue;
            option.disabled = !!speaker.disabled;
            options.appendChild(option);
        }

        speakerSelect.replaceChildren(options);
        const disabled = speakers.every(speaker => speaker.disabled);
        speakerSelect.disabled = disabled;
        speakerSelect.setAttribute("aria-disabled", String(disabled));
        this._syncSpeakerSelectionState(speakerSelect);
        this._updateAvatarBtnTooltip();
    }

    _setCollapsedTabsOpen(open, { restoreFocus = false } = {}) {
        const toggle = this.element?.querySelector(".YCIO-collapsed-tabs-toggle");
        const panel = this.element?.querySelector("#YCIO-collapsed-chat-tabs");
        const nextOpen = !!open && !!toggle && !!panel;
        this._collapsedTabsOpen = nextOpen;

        toggle?.setAttribute("aria-expanded", String(nextOpen));
        if (panel) panel.hidden = !nextOpen;
        if (!nextOpen && restoreFocus) toggle?.focus();
    }

    _removeCollapsedTabsListeners() {
        const eventDocument = this._collapsedTabsEventDocument;
        if (eventDocument && this._collapsedTabsClickOutside) {
            eventDocument.removeEventListener("click", this._collapsedTabsClickOutside);
        }
        if (eventDocument && this._collapsedTabsKeydown) {
            eventDocument.removeEventListener("keydown", this._collapsedTabsKeydown);
        }
        this._collapsedTabsClickOutside = null;
        this._collapsedTabsKeydown = null;
        this._collapsedTabsEventDocument = null;
    }

    _initializeCollapsedTabsUI(tabsShell) {
        this._removeCollapsedTabsListeners();
        const toggle = tabsShell?.querySelector(".YCIO-collapsed-tabs-toggle");
        const panel = tabsShell?.querySelector("#YCIO-collapsed-chat-tabs");
        if (!toggle || !panel) {
            this._collapsedTabsOpen = false;
            return;
        }

        this._setCollapsedTabsOpen(this._collapsedTabsOpen);
        const eventDocument = tabsShell.ownerDocument;
        this._collapsedTabsEventDocument = eventDocument;
        this._collapsedTabsClickOutside = event => {
            if (!this._collapsedTabsOpen) return;
            const currentToggle = this.element?.querySelector(".YCIO-collapsed-tabs-toggle");
            const currentPanel = this.element?.querySelector("#YCIO-collapsed-chat-tabs");
            if (currentToggle?.contains(event.target) || currentPanel?.contains(event.target)) return;
            this._setCollapsedTabsOpen(false);
        };
        this._collapsedTabsKeydown = event => {
            if (event.key !== "Escape" || !this._collapsedTabsOpen) return;
            event.preventDefault();
            event.stopPropagation();
            this._setCollapsedTabsOpen(false, { restoreFocus: true });
        };
        eventDocument.addEventListener("click", this._collapsedTabsClickOutside);
        eventDocument.addEventListener("keydown", this._collapsedTabsKeydown);
    }

    _removeQuickRollListener({ preserveCallback = false } = {}) {
        if (this._quickRollClickOutsideTimeout != null) clearTimeout(this._quickRollClickOutsideTimeout);
        this._quickRollClickOutsideTimeout = null;
        if (this._quickRollClickOutside) {
            this._quickRollEventDocument?.removeEventListener("click", this._quickRollClickOutside);
        }
        this._quickRollEventDocument = null;
        if (!preserveCallback) this._quickRollClickOutside = null;
    }

    _bindQuickRollListener() {
        this._removeQuickRollListener({ preserveCallback: true });
        if (!this._quickRollClickOutside) return;
        const owner = this.element?.ownerDocument;
        this._quickRollClickOutsideTimeout = setTimeout(() => {
            this._quickRollClickOutsideTimeout = null;
            if (!owner || this.element?.ownerDocument !== owner || !this._quickRollClickOutside) return;
            owner.addEventListener("click", this._quickRollClickOutside);
            this._quickRollEventDocument = owner;
        }, 0);
    }

    _onAttach(from, to) {
        super._onAttach?.(from, to);
        this._bindQuickRollListener();
    }

    _onDetach(from, to) {
        super._onDetach?.(from, to);
        this._bindQuickRollListener();
    }

    async _refreshSceneUI() {
        const activeSceneIsAvailable = this.activeTab === "ooc"
            || getVisibleChatScenes().some(scene => scene.id === this.activeTab);
        if (!activeSceneIsAvailable) return this._changeTab("ooc", false);

        const generation = ++this._contentGeneration;
        const tabId = this.activeTab;
        this._historyExhausted.clear();
        await this.render({ parts: ["tabs"] });
        if (generation !== this._contentGeneration || tabId !== this.activeTab) return;
        this._refreshSpeakerSelect();
        await this._refreshChatLogDOM(generation, tabId);
    }

    async close(options = {}) {
        // Keep the persistent chat available when Core dismisses windows via Esc.
        if (options.closeKey) return this;
        return super.close(options);
    }

    _onClose(options) {
        this._closeGeneration = (this._closeGeneration ?? 0) + 1;
        if (this._composer) {
            this._composerDraft = this._composer.content;
            this._composer.destroy();
        }
        // An in-flight Core create still needs its nonce removed before cancellation.
        if (this._pendingSpeakerSelection) this._pendingSpeakerSelection.cancelled = true;
        this._clearOocBubble({ removeElement: true });
        this._chatResizeObserver?.disconnect();
        this._chatResizeObserver = null; this._chatResizeTarget = null;
        if (this._scrollCheckInterval) clearInterval(this._scrollCheckInterval);
        this._scrollCheckInterval = null;
        if (this._timestampRefreshInterval) clearInterval(this._timestampRefreshInterval);
        this._timestampRefreshInterval = null;
        this._typing?.destroy();
        this._removeQuickRollListener();
        this._programmaticScroll = false;
        this._isLoadingOlder = false;

        this._savePositionDebounced?.cancel?.();
        this._removeCollapsedTabsListeners();
        this._collapsedTabsOpen = false;
        this._closeRenderedContextMenu(this._tabContextMenu);
        this._tabContextMenu = null;
        this._closeRenderedContextMenu(this._contextMenu);
        this._contextMenu = null;
        this._hooks.forEach(({ hook, id }) => Hooks.off(hook, id));
        this._hooks = [];
        this._mainHooksRegistered = false;
        this._messageCache.clear();
        this._historyExhausted.clear();
        this._contentGeneration++;

        return super._onClose(options);
    }

    /**
     * 最小化期間不顯示或累積 OOC 氣泡；還原後也不補播歷史訊息。
     */
    async minimize() {
        this._clearOocBubble({ removeElement: false });
        return super.minimize();
    }

    /**
     * 覆寫 setPosition 以便在移動/縮放時自動存檔
     */
    setPosition(position = {}) {
        const result = super.setPosition(position);
        this._scheduleOocBubblePosition();
        this._savePositionDebounced?.({
            left: this.position.left,
            top: this.position.top,
            width: this.position.width,
            height: this.position.height
        });
        return result;
    }

    /**
     * 序列化所有會替換或增刪聊天內容 DOM 的工作。
     * ponytail: a single queue is sufficient for normal chat volume.
     */
    queueContentMutation(task) {
        const operation = this._contentMutationQueue.then(() => {
            if (!this.rendered) return;
            return task();
        });
        this._contentMutationQueue = operation.catch(error => {
            console.error("YCIO | 聊天內容更新失敗:", error);
        });
        return this._contentMutationQueue;
    }

    reconcileMessages() {
        return this.queueContentMutation(async () => {
            const generation = ++this._contentGeneration;
            const tabId = this.activeTab;
            this._historyExhausted.clear();
            await this._refreshChatLogDOM(generation, tabId);
        });
    }

    _latestMessagesForTab(tabId, limit = 50) {
        const messages = [];
        const allMessages = game.messages.contents;
        for (let index = allMessages.length - 1; index >= 0; index--) {
            const message = allMessages[index];
            if (!isMessageVisibleInTab(message, tabId)) continue;
            messages.unshift(message);
            if (messages.length >= limit) break;
        }
        return messages;
    }

    _cacheMessage(messageId, element) {
        this._messageCache.delete(messageId);
        this._messageCache.set(messageId, element);

        // ponytail: FIFO 200 is sufficient for the visible window plus history;
        // replace with measured LRU behavior only if real sessions need it.
        while (this._messageCache.size > 200) {
            this._messageCache.delete(this._messageCache.keys().next().value);
        }
    }

    async _getMessageElement(message, { fresh = false } = {}) {
        if (!fresh) {
            const cached = this._messageCache.get(message.id);
            if (cached) {
                applyMessageTimestampDisplay(message, cached, {
                    mode: game.settings.get(MODULE_ID, "messageTimestampMode")
                });
                return cached;
            }
        }

        const roots = new Set();
        const observer = game.settings.get(MODULE_ID, "hookArgumentType") === "jquery"
            ? Hooks.on("renderChatMessage", (renderedMessage, html) => {
                if (renderedMessage === message) roots.add(html?.jquery ? html[0] : html);
            }) : null;
        let element;
        const eligibilityContent = message.content, eligibilityFlags = JSON.stringify(message.flags);
        try {
            const rendered = await message.renderHTML();
            element = rendered instanceof jQuery ? rendered[0] : rendered;
        } finally {
            if (observer != null) Hooks.off("renderChatMessage", observer);
        }
        enrichMessageHTML(message, element);
        if (!roots.has(element)) triggerRenderHooks(this, message, element);
        recordChatEditorEligibility(message, element, eligibilityContent, eligibilityFlags);
        applyMessageTimestampDisplay(message, element, {
            mode: game.settings.get(MODULE_ID, "messageTimestampMode")
        });
        this._cacheMessage(message.id, element);
        return element;
    }

    /**
     * 更新目前浮動聊天視窗中所有可見訊息的時間顯示。
     */
    _refreshMessageTimestamps() {
        const log = this.element?.querySelector("#custom-chat-log");
        if (!log) return;

        const mode = game.settings.get(MODULE_ID, "messageTimestampMode");
        for (const element of log.querySelectorAll(".chat-message[data-message-id]")) {
            const message = game.messages.get(element.dataset.messageId);
            if (message) applyMessageTimestampDisplay(message, element, { mode });
        }
    }

    /**
     * 設定頁切換 OOC 氣泡時同步目前視窗；重新開啟不補播歷史訊息。
     */
    handleOocBubbleSettingChange() {
        if (!game.settings.get(MODULE_ID, "oocChatBubbleEnabled")) {
            this._clearOocBubble({ removeElement: false });
        }
    }

    handleOocBubbleMessageCreated(message) {
        this._showOocBubbleForMessage(message);
    }

    handleOocBubbleMessageDeleted(messageId) {
        this._removeOocBubbleMessage(messageId);
    }

    handleOocBubbleMessageUpdate(message) {
        const id = String(message.id);
        const tracksMessage = this._oocBubbleCurrent?.messageId === id
            || this._oocBubblePending?.messageId === id;
        if (!tracksMessage) return;

        const enabled = game.settings.get(MODULE_ID, "oocChatBubbleEnabled");
        if (!isOocBubbleEligible(message, this.activeTab, enabled)) {
            this._removeOocBubbleMessage(id);
        }
    }

    _getOocBubbleAnimationMs() {
        return globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
            ? 0
            : OOC_BUBBLE_ANIMATION_MS;
    }

    _getOocBubbleDurationMs() {
        const value = Number(game.settings.get(MODULE_ID, "oocChatBubbleDuration"));
        const seconds = Number.isFinite(value) ? Math.min(30, Math.max(1, Math.round(value))) : 5;
        return seconds * 1000;
    }

    _ensureOocBubbleElement() {
        const root = this.element;
        if (!root) return null;
        if (this._oocBubbleElement?.parentElement === root) return this._oocBubbleElement;

        this._oocBubbleElement?.remove();
        const documentRef = root.ownerDocument;
        const layer = documentRef.createElement("div");
        layer.className = "YCIO-ooc-bubble-layer";
        layer.dataset.state = "hidden";
        layer.hidden = true;

        const bubble = documentRef.createElement("div");
        bubble.className = "YCIO-ooc-bubble";
        bubble.setAttribute("role", "status");
        bubble.setAttribute("aria-live", "polite");
        bubble.setAttribute("aria-atomic", "true");

        const avatar = documentRef.createElement("img");
        avatar.className = "YCIO-ooc-bubble-avatar";
        avatar.alt = "";
        avatar.addEventListener("error", () => {
            avatar.hidden = true;
        });

        const body = documentRef.createElement("span");
        body.className = "YCIO-ooc-bubble-body";
        const sender = documentRef.createElement("span");
        sender.className = "YCIO-ooc-bubble-sender";
        const text = documentRef.createElement("span");
        text.className = "YCIO-ooc-bubble-text";
        body.append(sender, text);
        bubble.append(avatar, body);
        layer.appendChild(bubble);
        root.appendChild(layer);
        this._oocBubbleElement = layer;
        return layer;
    }

    _writeOocBubblePreview(preview) {
        const layer = this._ensureOocBubbleElement();
        if (!layer || !preview) return false;

        const avatar = layer.querySelector(".YCIO-ooc-bubble-avatar");
        const sender = layer.querySelector(".YCIO-ooc-bubble-sender");
        const text = layer.querySelector(".YCIO-ooc-bubble-text");
        const avatarUrl = String(preview.avatarUrl || "");
        const showAvatar = avatarUrl && avatarUrl !== "__NO_AVATAR__";
        if (avatar) {
            avatar.hidden = !showAvatar;
            if (showAvatar) avatar.src = avatarUrl;
            else avatar.removeAttribute("src");
        }
        if (sender) sender.textContent = preview.speaker;
        if (text) text.textContent = preview.text;
        layer.dataset.messageId = preview.messageId;
        return true;
    }

    _hideOocBubbleElement() {
        const layer = this._oocBubbleElement;
        if (!layer) return;
        layer.hidden = true;
        layer.dataset.state = "hidden";
        layer.parentElement?.classList.remove("YCIO-ooc-bubble-active");
        delete layer.dataset.messageId;
        const avatar = layer.querySelector(".YCIO-ooc-bubble-avatar");
        if (avatar) {
            avatar.hidden = true;
            avatar.removeAttribute("src");
        }
        const sender = layer.querySelector(".YCIO-ooc-bubble-sender");
        const text = layer.querySelector(".YCIO-ooc-bubble-text");
        if (sender) sender.textContent = "";
        if (text) text.textContent = "";
    }

    _syncOocBubbleAfterRender() {
        const layer = this._ensureOocBubbleElement();
        if (!layer) return;
        if (!this._oocBubbleCurrent) {
            this._hideOocBubbleElement();
            return;
        }
        if (this.minimized
            || this.activeTab === "ooc"
            || !game.settings.get(MODULE_ID, "oocChatBubbleEnabled")) {
            this._clearOocBubble({ removeElement: false });
            return;
        }
        if (this._oocBubblePhase === "visible"
            && this._oocBubbleDeadline > 0
            && Date.now() >= this._oocBubbleDeadline) {
            this._beginOocBubbleLeaving();
            return;
        }

        this._writeOocBubblePreview(this._oocBubbleCurrent);
        layer.hidden = false;
        layer.parentElement?.classList.add("YCIO-ooc-bubble-active");
        layer.dataset.state = this._oocBubblePhase === "leaving" ? "leaving" : "visible";
        this._scheduleOocBubblePosition();
    }

    _scheduleOocBubblePosition() {
        const layer = this._oocBubbleElement;
        if (!layer || layer.hidden || !this._oocBubbleCurrent) return;
        if (this._oocBubblePositionFrame !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(this._oocBubblePositionFrame);
        }
        if (typeof requestAnimationFrame !== "function") {
            this._positionOocBubble();
            return;
        }
        this._oocBubblePositionFrame = requestAnimationFrame(() => {
            this._oocBubblePositionFrame = null;
            this._positionOocBubble();
        });
    }

    _positionOocBubble() {
        const root = this.element;
        const layer = this._oocBubbleElement;
        const oocTab = root?.querySelector('[data-action="switchTab"][data-tab="ooc"]');
        if (!root || !layer || layer.hidden || !oocTab) return;

        const rootRect = root.getBoundingClientRect();
        const tabRect = oocTab.getBoundingClientRect();
        const viewportWidth = globalThis.innerWidth || root.ownerDocument.documentElement.clientWidth;
        const relativeLeft = tabRect.left - rootRect.left;
        const availableWidth = Math.max(120, Math.min(
            340,
            rootRect.width - Math.max(0, relativeLeft) - 8,
            viewportWidth - tabRect.left - 8
        ));

        let left = relativeLeft;
        let top = tabRect.top - rootRect.top - 6;
        layer.style.maxWidth = `${availableWidth}px`;
        layer.style.left = `${left}px`;
        layer.style.top = `${top}px`;

        const positionedRect = layer.getBoundingClientRect();
        if (positionedRect.left < 4) left += 4 - positionedRect.left;
        if (positionedRect.right > viewportWidth - 4) left -= positionedRect.right - (viewportWidth - 4);
        if (positionedRect.top < 4) top += 4 - positionedRect.top;
        layer.style.left = `${left}px`;
        layer.style.top = `${top}px`;
    }

    _extractOocBubbleText(content) {
        const documentRef = this.element?.ownerDocument || globalThis.document;
        const template = documentRef?.createElement?.("template");
        if (!template?.content) return "";

        try {
            template.innerHTML = String(content ?? "");
        } catch (error) {
            console.warn("YCIO | 解析 OOC 聊天氣泡摘要失敗:", error);
            return "";
        }

        const fragments = [];
        const collectVisibleText = node => {
            if (node.nodeType === 3) {
                fragments.push(node.nodeValue || "");
                return;
            }
            if (node.nodeType === 11) {
                for (const child of node.childNodes) collectVisibleText(child);
                return;
            }
            if (node.nodeType !== 1) return;

            const tagName = node.tagName.toLowerCase();
            if (!OOC_BUBBLE_SAFE_TEXT_TAGS.has(tagName)) return;
            for (const attribute of node.attributes) {
                const attributeName = attribute.name.toLowerCase();
                if (!isSafeOocBubbleTextAttribute(tagName, attributeName, attribute.value)) return;
            }
            if (tagName === "br" || tagName === "wbr") {
                fragments.push(" ");
                return;
            }

            const isBlock = OOC_BUBBLE_BLOCK_TEXT_TAGS.has(tagName);
            if (isBlock) fragments.push(" ");
            for (const child of node.childNodes) collectVisibleText(child);
            if (isBlock) fragments.push(" ");
        };

        collectVisibleText(template.content);
        return normalizeOocBubbleText(fragments.join(""), OOC_BUBBLE_MAX_TEXT_LENGTH);
    }

    _buildOocBubblePreview(message) {
        // 不呼叫 renderHTML：它會再次派送第三方 render hook，且可能把 CSS 隱藏內容升格到摘要。
        const summary = this._extractOocBubbleText(message.content);

        const speaker = normalizeOocBubbleText(
            message.alias || message.speaker?.alias || message.author?.name || message.user?.name,
            80
        ) || game.i18n.localize("YCIO.Tabs.OOC");
        let avatarUrl = "__NO_AVATAR__";
        try {
            avatarUrl = getAvatarUrl(message);
        } catch (error) {
            console.warn("YCIO | 取得 OOC 聊天氣泡頭像失敗:", error);
        }

        return {
            messageId: String(message.id),
            speaker,
            avatarUrl,
            text: summary || game.i18n.localize("YCIO.OOCBubble.Fallback")
        };
    }

    _showOocBubbleForMessage(message) {
        if (!this.rendered || this.minimized) return;
        const enabled = game.settings.get(MODULE_ID, "oocChatBubbleEnabled");
        if (!isOocBubbleEligible(message, this.activeTab, enabled)) return;
        const preview = this._buildOocBubblePreview(message);
        if (game.messages.get(message.id) !== message) return;
        this._queueOocBubblePreview(preview);
    }

    _queueOocBubblePreview(preview) {
        if (!this._oocBubbleCurrent) {
            this._startOocBubble(preview);
            return;
        }
        if (this._oocBubbleCurrent.messageId === preview.messageId) {
            this._oocBubbleCurrent = preview;
            this._writeOocBubblePreview(preview);
            this._scheduleOocBubblePosition();
            return;
        }

        this._oocBubblePending = preview;
        if (this._oocBubblePhase !== "leaving") this._beginOocBubbleLeaving();
    }

    _startOocBubble(preview) {
        this._cancelOocBubbleTimers();
        const generation = ++this._oocBubbleGeneration;
        this._oocBubbleCurrent = preview;
        this._oocBubblePending = null;
        this._oocBubblePhase = "entering";
        this._oocBubbleDeadline = 0;

        const layer = this._ensureOocBubbleElement();
        if (!layer || !this._writeOocBubblePreview(preview)) {
            this._clearOocBubble({ removeElement: false });
            return;
        }
        layer.hidden = false;
        layer.parentElement?.classList.add("YCIO-ooc-bubble-active");
        layer.dataset.state = "preparing";
        this._positionOocBubble();
        void layer.offsetWidth;
        layer.dataset.state = "visible";

        this._oocBubbleTransitionTimeout = setTimeout(() => {
            this._oocBubbleTransitionTimeout = null;
            if (generation !== this._oocBubbleGeneration || !this._oocBubbleCurrent) return;
            this._oocBubblePhase = "visible";
            const durationMs = this._getOocBubbleDurationMs();
            this._oocBubbleDeadline = Date.now() + durationMs;
            this._oocBubbleHideTimeout = setTimeout(() => {
                this._oocBubbleHideTimeout = null;
                if (generation === this._oocBubbleGeneration) this._beginOocBubbleLeaving();
            }, durationMs);
        }, this._getOocBubbleAnimationMs());
    }

    _beginOocBubbleLeaving() {
        if (!this._oocBubbleCurrent) return;
        this._cancelOocBubbleTimers();
        const generation = ++this._oocBubbleGeneration;
        this._oocBubblePhase = "leaving";
        this._oocBubbleDeadline = 0;
        const layer = this._ensureOocBubbleElement();
        if (layer) {
            layer.hidden = false;
            layer.parentElement?.classList.add("YCIO-ooc-bubble-active");
            layer.dataset.state = "leaving";
        }
        this._oocBubbleTransitionTimeout = setTimeout(() => {
            this._oocBubbleTransitionTimeout = null;
            this._finishOocBubbleLeaving(generation);
        }, this._getOocBubbleAnimationMs());
    }

    _finishOocBubbleLeaving(generation) {
        if (generation !== this._oocBubbleGeneration) return;
        const next = this._oocBubblePending;
        this._oocBubbleCurrent = null;
        this._oocBubblePending = null;
        this._oocBubblePhase = "hidden";
        this._oocBubbleDeadline = 0;
        this._hideOocBubbleElement();
        if (next) this._startOocBubble(next);
    }

    _cancelOocBubbleTimers() {
        if (this._oocBubbleHideTimeout) clearTimeout(this._oocBubbleHideTimeout);
        if (this._oocBubbleTransitionTimeout) clearTimeout(this._oocBubbleTransitionTimeout);
        this._oocBubbleHideTimeout = null;
        this._oocBubbleTransitionTimeout = null;
    }

    _clearOocBubble({ removeElement = false } = {}) {
        this._cancelOocBubbleTimers();
        if (this._oocBubblePositionFrame !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(this._oocBubblePositionFrame);
        }
        this._oocBubblePositionFrame = null;
        this._oocBubbleGeneration++;
        this._oocBubbleCurrent = null;
        this._oocBubblePending = null;
        this._oocBubblePhase = "hidden";
        this._oocBubbleDeadline = 0;
        this._hideOocBubbleElement();
        if (removeElement) {
            this._oocBubbleElement?.remove();
            this._oocBubbleElement = null;
        }
    }

    _removeOocBubbleMessage(messageId) {
        const id = String(messageId);
        if (this._oocBubblePending?.messageId === id) this._oocBubblePending = null;
        if (this._oocBubbleCurrent?.messageId !== id) return;
        const next = this._oocBubblePending;
        this._clearOocBubble({ removeElement: false });
        if (next) this._startOocBubble(next);
    }

    _updateOocBubbleMessage(message) {
        const id = String(message.id);
        const tracksCurrent = this._oocBubbleCurrent?.messageId === id;
        const tracksPending = this._oocBubblePending?.messageId === id;
        if (!tracksCurrent && !tracksPending) return;

        const enabled = game.settings.get(MODULE_ID, "oocChatBubbleEnabled");
        if (!isOocBubbleEligible(message, this.activeTab, enabled)) {
            this._removeOocBubbleMessage(id);
            return;
        }

        const preview = this._buildOocBubblePreview(message);
        if (this._oocBubbleCurrent?.messageId === id) {
            this._oocBubbleCurrent = preview;
            this._writeOocBubblePreview(preview);
            this._scheduleOocBubblePosition();
        }
        if (this._oocBubblePending?.messageId === id) this._oocBubblePending = preview;
    }

    /**
     * ============================================
     * 4. 處理場景分頁
     * ============================================
     */

    /**
     * Action: 靜態動作，對應 HTML 的 data-action="switchTab" 
     */
    static onSwitchTab(event, target) {
        event.preventDefault();
        this._setCollapsedTabsOpen(false);
        // 呼叫實例方法 changeTab
        this.changeTab(target.dataset.tab);
    }

    /**
     * Action: 顯示或關閉已收合的 Scene 分頁面板。
     */
    static onToggleCollapsedTabs(event) {
        event.preventDefault();
        event.stopPropagation();
        this._setCollapsedTabsOpen(!this._collapsedTabsOpen);
    }

    /**
     * 切換目標分頁邏輯
     * @param {string} tabId - 切換的目標分頁 ID
     * @param {boolean} triggerSceneView - 是否連動視角切換至目標點
     */
    async changeTab(tabId, triggerSceneView = true) {
        // OOC 切換即使正在等待舊訊息載入，也要先同步移除提示。
        if (tabId === "ooc") this._clearOocBubble({ removeElement: false });
        return this.queueContentMutation(() => this._changeTab(tabId, triggerSceneView));
    }

    async _changeTab(tabId, triggerSceneView = true) {
        let scene = tabId === "ooc" ? null : game.scenes.get(tabId);
        if (tabId !== "ooc" && !isSceneVisibleToUser(scene)) {
            tabId = "ooc";
            scene = null;
        }
        if (this.activeTab === tabId) return;

        this._rememberSpeakerForTab(this.activeTab);

        // 場景檢視失敗時不要提前提交分頁狀態，避免畫布、狀態與舊 DOM 分離。
        if (triggerSceneView && scene) await scene.view();

        // --- 清除該分頁的未讀狀態 ---
        // 當使用者切換到該分頁時，移除未讀狀態並在後續的 render 消除紅點
        if (this._unreadTabs.has(tabId)) {
            this._unreadTabs.delete(tabId);
        }

        this.activeTab = tabId;
        this._toggleJumpToBottomButton();
        if (tabId === "ooc") this._clearOocBubble({ removeElement: false });
        const generation = ++this._contentGeneration;

        // 1. 重新渲染並等待渲染完成
        await this.render({ parts: ["tabs"] });
        if (generation !== this._contentGeneration || tabId !== this.activeTab) return;
        this._refreshSpeakerSelect();

        // 2. 呼叫自定義的 DOM 抽換方法
        await this._refreshChatLogDOM(generation, tabId);
    }

    /**
     * 手動換皮：抽換聊天容器內的訊息，避免摧毀容器本身
     */
    async _refreshChatLogDOM(generation = this._contentGeneration, tabId = this.activeTab) {
        const log = this.element.querySelector("#custom-chat-log");
        if (!log) return;
        const scrollContainer = this.element.querySelector(".chat-scroll");
        const elements = [];
        for (const message of this._latestMessagesForTab(tabId)) {
            elements.push(await this._getMessageElement(message));
            if (generation !== this._contentGeneration || tabId !== this.activeTab) return;
        }

        if (log !== this.element.querySelector("#custom-chat-log")) return;
        const fragment = document.createDocumentFragment();
        elements.forEach(element => fragment.appendChild(element));
        log.replaceChildren(fragment);
        if (scrollContainer) {
            scrollContainer.scrollTop = scrollContainer.scrollHeight;
        } else {
            log.scrollTop = log.scrollHeight;
        }
        this._jumpUnreadTab = null;
        this._toggleJumpToBottomButton();
    }

    /**
     * ============================================
     * 5. 聊天記錄管理 (Chat Log Logic)
     * ============================================
     */

    /** Keep a bottom-pinned log pinned when the composer or window changes height. */
    _observeChatSize() {
        const log = this.element?.querySelector(".chat-scroll");
        if (this._chatResizeTarget === log) return;
        this._chatResizeObserver?.disconnect();
        this._chatResizeTarget = log;
        if (!log) return;
        let previousHeight = log.clientHeight;
        this._chatResizeObserver = new ResizeObserver(() => {
            if (!log.isConnected || this._chatResizeTarget !== log) return;
            const height = log.clientHeight;
            if (height === previousHeight) return;
            // Test against the OLD viewport height: after shrinking, the new geometry
            // would incorrectly report that a reader at the bottom had scrolled away.
            const wasAtBottom = log.scrollHeight - log.scrollTop - previousHeight < 50;
            previousHeight = height;
            if (wasAtBottom) log.scrollTop = log.scrollHeight;
            this._toggleJumpToBottomButton();
        });
        this._chatResizeObserver.observe(log);
    }

    /**
     * 處理捲動事件
     * 1. 控制「跳至底部」按鈕的顯示/隱藏
     * 2. 觸發「載入舊訊息」
     */
    async _onChatScroll(event) {
        if (this._programmaticScroll) return;
        const log = event.target;

        // 呼叫共用邏輯來控制按鈕
        this._toggleJumpToBottomButton();

        // 載入舊訊息的邏輯
        if (log.scrollTop < 50 && !this._isLoadingOlder && !this._historyExhausted.has(this.activeTab)) {
            this._isLoadingOlder = true;
            try {
                await this.queueContentMutation(() => this._loadOlderMessages(log));
            } finally {
                this._isLoadingOlder = false;
            }
        }
    }

    /**
     * 共用的置底按鈕狀態檢查邏輯
     * 供 Scroll 事件與 setInterval 呼叫
     */
    _toggleJumpToBottomButton() {
        if (this._jumpUnreadTab !== this.activeTab) this._jumpUnreadTab = null;
        const log = this.element?.querySelector(".chat-scroll") || this.element?.querySelector("#custom-chat-log");
        const jumpBtn = this.element?.querySelector(".jump-to-bottom");

        // 防呆：如果視窗已關閉或 DOM 不存在則不執行
        if (!log || !jumpBtn) return;

        const distanceToBottom = log.scrollHeight - log.scrollTop - log.clientHeight;
        const THRESHOLD_SHOW = 100; // 距離底部超過 100px 顯示
        const THRESHOLD_HIDE = 50;  // 距離底部小於 50px 隱藏

        if (distanceToBottom > THRESHOLD_SHOW) {
            // 只有當按鈕還沒顯示時才加 class (微幅效能優化)
            if (!jumpBtn.classList.contains("visible")) {
                jumpBtn.classList.add("visible");
            }
        } else if (distanceToBottom < THRESHOLD_HIDE) {
            // 在底部：隱藏按鈕，並清除目前分頁的未讀提示。
            this._jumpUnreadTab = null;
            jumpBtn.classList.remove("visible");
        }
        jumpBtn.classList.toggle("unread",
            jumpBtn.classList.contains("visible") && this._jumpUnreadTab === this.activeTab);
    }

    /**
     * 往上載入歷史訊息 (無限捲動機制)
     * @param {HTMLElement} logElement - 滾動區域元素
     */
    async _loadOlderMessages(logElement) {
        const generation = this._contentGeneration;
        const tabId = this.activeTab;

        try {
            const logContainer = logElement.matches?.("#custom-chat-log")
                ? logElement
                : logElement.querySelector("#custom-chat-log");
            const firstMessageEl = logContainer?.querySelector(".message");
            if (!logContainer || !firstMessageEl) return;

            const allMessages = game.messages.contents;
            const anchorMsg = game.messages.get(firstMessageEl.dataset.messageId);
            if (!anchorMsg) return;

            const currentIndex = allMessages.indexOf(anchorMsg);
            if (currentIndex <= 0) {
                this._historyExhausted.add(tabId);
                return;
            }

            const olderMessages = [];
            let searchIndex = currentIndex - 1;
            while (olderMessages.length < 20 && searchIndex >= 0) {
                const message = allMessages[searchIndex--];
                if (isMessageVisibleInTab(message, tabId)) olderMessages.push(message);
            }
            olderMessages.reverse();

            if (olderMessages.length === 0) {
                this._historyExhausted.add(tabId);
                return;
            }

            const previousScrollHeight = logElement.scrollHeight;
            const previousScrollTop = logElement.scrollTop;
            const elements = [];
            for (const message of olderMessages) {
                elements.push(await this._getMessageElement(message));
                if (generation !== this._contentGeneration || tabId !== this.activeTab) return;
            }

            if (logContainer !== this.element.querySelector("#custom-chat-log")) return;
            const fragment = document.createDocumentFragment();
            elements.forEach(element => fragment.appendChild(element));
            logContainer.insertBefore(fragment, logContainer.firstChild);
            logElement.scrollTop = logElement.scrollHeight - previousScrollHeight + previousScrollTop;
            if (searchIndex < 0) this._historyExhausted.add(tabId);
        } catch (error) {
            console.error("YCIO | 載入歷史訊息失敗:", error);
        }
    }

    /**
     * 播放新訊息通知音效
     * @param {ChatMessage} message - 觸發通知的訊息
     */
    async playNotification(message) {
        if (shouldPlayNotification(message)) {
            const soundPath = game.settings.get(MODULE_ID, "notificationSoundPath");
            try {
                await foundry.audio.AudioHelper.play({
                    src: soundPath,
                    volume: game.settings.get("core", "globalInterfaceVolume"),
                    autoplay: true,
                    loop: false
                }, false);
            } catch (error) {
                console.warn("YCIO | 播放通知音效失敗:", error);
            }
        }
    }

    /**
     * 插入新訊息 (由 main.js 的 createChatMessage Hook 呼叫)
     * @param {ChatMessage} message - 新建立的訊息
     */
    async appendMessage(message) {
        const targetTab = getMessageRouteId(message);
        if (!isMessageVisibleInTab(message, targetTab)) return;

        if (message.isAuthor && this.activeTab !== targetTab) {
            await this._changeTab(targetTab, false);
        }

        if (!isMessageVisibleInTab(message, this.activeTab)) {
            this._unreadTabs.add(targetTab);
            void this.render({ parts: ["tabs"] });
            return;
        }

        const generation = this._contentGeneration;
        const tabId = this.activeTab;
        const log = this.element.querySelector("#custom-chat-log");
        if (!log) return;
        const scrollContainer = this.element.querySelector(".chat-scroll");

        const scrollElement = scrollContainer || log;

        const htmlElement = await this._getMessageElement(message, { fresh: true });
        if (generation !== this._contentGeneration || tabId !== this.activeTab) return;
        if (log !== this.element.querySelector("#custom-chat-log")) return;
        if (game.messages.get(message.id) !== message || !isMessageVisibleInTab(message, tabId)) return;

        // 渲染期間使用者仍可捲動；插入前才判斷是否正在閱讀較早的訊息。
        const distanceToBottom = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight;
        const isAtBottom = distanceToBottom < 50;
        const existing = log.querySelector(`[data-message-id="${message.id}"]`);
        if (existing) existing.replaceWith(htmlElement);
        else log.appendChild(htmlElement);

        const jumpBtn = this.element.querySelector(".jump-to-bottom");

        if (message.isAuthor || isAtBottom) {
            this._jumpUnreadTab = null;
            // 同步跟隨，避免連續訊息把尚未完成的自動捲動誤判成閱讀歷史。
            scrollElement.scrollTo({ top: scrollElement.scrollHeight, behavior: "instant" });
            jumpBtn?.classList.remove("visible", "unread");
        } else {
            // 已由分頁刷新載入的訊息不重複標記為新訊息。
            if (!existing) this._jumpUnreadTab = tabId;
            this._toggleJumpToBottomButton();
        }
    }

    /**
     * 移除 DOM 中的訊息 (由 main.js 的 deleteChatMessage Hook 呼叫)
     * @param {string} messageId - 被刪除的訊息 ID
     */
    deleteMessageFromDOM(messageId) {
        this.invalidateCache(messageId); // 清除快取
        this._removeOocBubbleMessage(messageId);

        const log = this.element.querySelector("#custom-chat-log");
        const el = log?.querySelector(`[data-message-id="${messageId}"]`);
        el?.remove();
    }

    /**
     * 更新 DOM 中的訊息 (通用同步邏輯)
     * 無論是內容更新、權限變更、公開/隱藏，都統一由此方法處理
     * @param {ChatMessage} message - 更新後的訊息
     */
    async updateMessageInDOM(message) {
        this.invalidateCache(message.id); // 訊息更新清除快取
        this._updateOocBubbleMessage(message);
        this._historyExhausted.delete(getMessageRouteId(message));
        const log = this.element.querySelector("#custom-chat-log");
        if (!log) return;

        // 取得目前 DOM 裡的元素
        const el = log.querySelector(`[data-message-id="${message.id}"]`);

        const isVisible = isMessageVisibleInTab(message, this.activeTab);

        // 狀況 A: 我沒權限看 (例如被改為私訊)，但它卻在畫面上 -> 移除
        if (!isVisible) {
            if (el) this.deleteMessageFromDOM(message.id);
            if (hasOpenChatEditor(message) && message.visible && message.isContentVisible && getMessageRouteId(message) !== null) {
                await this._getMessageElement(message, { fresh: true });
            }
            return;
        }

        // 狀況 B: 我有權限看，且它已經在畫面上 -> 更新內容
        if (el) {
            const generation = this._contentGeneration;
            const tabId = this.activeTab;
            const htmlElement = await this._getMessageElement(message, { fresh: true });
            if (generation !== this._contentGeneration || tabId !== this.activeTab) return;
            if (game.messages.get(message.id) !== message || !isMessageVisibleInTab(message, tabId)) return;
            const current = this.element.querySelector(`#custom-chat-log [data-message-id="${message.id}"]`);
            current?.replaceWith(htmlElement);
            return;
        }

        // 狀況 C: 我有權限看，但它不在畫面上 (例如 GM 剛剛重新公開) -> 插入到正確位置
        // 這時候不能只用 append，因為這可能是一條舊訊息
        await this._insertMessageSmartly(message, log);
    }

    /**
     * 清除特定訊息的快取，強迫下次重繪
     * @param {string|null} messageId - 指定 ID 則清除單筆，null 則清除全部
     */
    invalidateCache(messageId = null) {
        if (messageId) {
            this._messageCache.delete(messageId);
        } else {
            this._messageCache.clear();
        }
    }

    /**
     * ============================================
     * 6. 輸入框邏輯 (Input Handling)
     * ============================================
     */

    /**
     * 處理 Enter 鍵發送
     * @param {Event} event - 鍵盤事件
     */
    _onComposerInput(composer) {
        const content = composer.content;
        const changed = content !== this._composerDraft;
        this._composerDraft = content;
        this._composerRevision = composer.revision;
        if (changed) this._onTypingInput();
    }

    async _sendComposer(event) {
        const snapshot = this._composer?.snapshot(event);
        if (!snapshot || snapshot.empty || this._isSending) return false;
        this._composerDraft = this._composer.content;
        this._stopTypingBroadcast();
        const success = await this._processMessage(snapshot.content);
        if (success && this._composer.revision === snapshot.revision) {
            this._composer.clear();
            this._stopTypingBroadcast();
            this._composer.focus();
        }
        return success;
    }

    async _processMessage(content) {
        if (this._isSending) return false;
        const value = this.element.querySelector("#chat-speaker-select")?.value ?? "ooc";
        const selection = getSpeakerFromSelection(value, this.activeTab);
        const isExplicitOOC = ui.chat.constructor.parse(content.trim())[0] === "ooc";
        if (!isExplicitOOC && !selection.valid) {
            ui.notifications.warn(game.i18n.localize("YCIO.Warning.NoAvailableSpeaker"));
            return false;
        }
        const processSpeaker = isExplicitOOC
            ? { scene: null, token: null, actor: null, alias: game.user.name }
            : foundry.utils.deepClone(selection.speaker);
        const normalizedContent = parseInlineAvatars(content,
            isExplicitOOC ? game.user : selection.actorDoc || selection.user).trim();
        const command = ui.chat.constructor.parse(normalizedContent)[0];
        const generation = game.release.generation;
        const configuredMode = generation === 14 ? game.settings.get("core", "messageMode") : null;
        const plainOOC = command === "none" && (selection.kind !== "token"
            || (generation === 14 && configuredMode !== "ic"));
        const pending = { value, tabId: this.activeTab, forceOOC: isExplicitOOC,
            speaker: foundry.utils.deepClone(processSpeaker), nonce: foundry.utils.randomID(), consumed: false };
        const sendButton = this.element.querySelector("#chat-send-btn");
        try {
            this._isSending = true;
            this._speakerValidationFailed = false;
            this._pendingSpeakerSelection = pending;
            this._sendPreCreate = Hooks.on("preCreateChatMessage", (doc, data, options, userId) =>
                this._preparePendingMessage(doc, data, options, userId, pending));
            if (sendButton) sendButton.disabled = true;
            let result;
            if (plainOOC) {
                result = await createPlainOOCMessage(normalizedContent, processSpeaker, pending.nonce,
                    { generation, configuredMode });
            } else {
                this._sendTagger = Hooks.on("chatMessage", (chatLog, raw, chatData) => {
                    if (chatLog !== ui.chat || raw !== normalizedContent || chatData.speaker !== processSpeaker) return;
                    if (pending.cancelled) return false;
                    if (pending.tagged) pending.ambiguous = true;
                    pending.tagged = true;
                    foundry.utils.setProperty(chatData, `flags.${MODULE_ID}.pendingSendNonce`, pending.nonce);
                });
                result = await ui.chat.processMessage(normalizedContent, { speaker: processSpeaker });
            }
            if (pending.cancelled || this._speakerValidationFailed || result === false) return false;
            if (result?.id && pending.ambiguous) {
                ui.notifications.warn(game.i18n.localize("YCIO.Warning.SendAssociationAmbiguous"));
            }
            const created = !pending.ambiguous && result && pending.document && result.id && result.id === pending.document.id;
            if (created && ["whisper", "reply", "gm", "players"].includes(command) && !result.isRoll && !result.blind) {
                const recipients = getWhisperRecipientsWithoutRoute(result);
                if (recipients.length) ui.notifications.warn(game.i18n.format("YCIO.Warning.WhisperSceneRouteLimited", {
                    recipients: recipients.map(user => user.name).join(", ")
                }));
            }
            // Macro/void retains the existing non-document command success behavior.
            return !!result || command === "macro";
        } catch (err) {
            console.error("YCIO | 訊息處理錯誤:", err);
            ui.notifications.error(game.i18n.localize("YCIO.Warning.FailedMsg") + "（" + err + "）");
            return false;
        } finally {
            this._clearSendTagger();
            this._speakerValidationFailed = false;
            this._pendingSpeakerSelection = null;
            this._isSending = false;
            const currentButton = this.element?.querySelector("#chat-send-btn");
            if (currentButton) currentButton.disabled = false;
        }
    }

    _preparePendingMessage(messageDoc, initialData, context, userId, pendingSelection = this._pendingSpeakerSelection) {
        if (!pendingSelection || userId !== game.user.id
            || initialData.flags?.[MODULE_ID]?.pendingSendNonce !== pendingSelection.nonce) return;
        messageDoc.updateSource({ [`flags.${MODULE_ID}.-=pendingSendNonce`]: null });
        if (pendingSelection.cancelled) return false;
        if (pendingSelection.ambiguous || pendingSelection.consumed) return;
        pendingSelection.consumed = true;
        pendingSelection.document = messageDoc;
        const resolved = getSpeakerFromSelection(pendingSelection.value, pendingSelection.tabId);
        if (!pendingSelection.forceOOC && !resolved.valid) {
            this._speakerValidationFailed = true;
            ui.notifications.warn(game.i18n.localize("YCIO.Warning.NoAvailableSpeaker"));
            return false;
        }
        messageDoc.updateSource({ speaker: pendingSelection.speaker });

        // 計算並寫入頭像快照
        const finalAvatarUrl = resolveCurrentAvatar(messageDoc);
        if (finalAvatarUrl) {
            messageDoc.updateSource({
                [`flags.${MODULE_ID}.avatarUrl`]: finalAvatarUrl
            });
        }
    }

    _clearSendTagger() {
        if (this._sendTagger != null) Hooks.off("chatMessage", this._sendTagger);
        this._sendTagger = null;
        if (this._sendPreCreate != null) Hooks.off("preCreateChatMessage", this._sendPreCreate);
        this._sendPreCreate = null;
    }

    /**
     * 將拖放的 Foundry 文件轉為 @UUID 語法並插入輸入框。
     * @param {DragEvent} event - 放置事件
     */
    _onChatDrop(event) {
        const reference = this._getDroppedDocumentReference(event);
        if (!reference?.uuid) return;

        event.preventDefault();
        event.stopPropagation();

        const label = String(reference.name || "").replace(/[{}]/g, "").trim();
        const uuidText = label ? `@UUID[${reference.uuid}]{${label}}` : `@UUID[${reference.uuid}]`;
        this._composer?.insertText(uuidText);
    }

    /**
     * 解析 Foundry 拖曳資料，支援 V13 的 TextEditor API 與 JSON 後備。
     * @param {DragEvent} event - 拖放事件
     * @returns {{uuid: string, name: string}|null}
     */
    _getDroppedDocumentReference(event) {
        let data = null;

        try {
            data = foundry.applications.ux.TextEditor.getDragEventData(event);
        } catch (err) {
            data = null;
        }

        if (!data) {
            for (const type of ["application/json", "text/plain"]) {
                const raw = event.dataTransfer?.getData(type);
                if (!raw) continue;
                try {
                    data = JSON.parse(raw);
                    break;
                } catch (err) {
                    // Plain text drops are handled by the composer.
                }
            }
        }

        const uuid = data?.uuid
            || data?.documentUuid
            || data?.documentUUID
            || (data?.pack && data?.id ? `Compendium.${data.pack}.${data.id}` : null)
            || (data?.type && data?.id ? `${data.type}.${data.id}` : null);
        if (!uuid) return null;

        const doc = foundry.utils.fromUuidSync(uuid);
        return {
            uuid,
            name: data?.name || data?.label || doc?.name || ""
        };
    }

    /**
     * ============================================
     * 8. 暫態打字狀態同步 (Typing Status)
     * ============================================
     */

    /**
     * 每次內容變動立即更新，各接收端在停止 2 秒後自行清除。
     */
    _onTypingInput() { this._typing?.input(); }

    /**
     * 強制停止打字狀態 (例如按下發送按鈕時)
     */
    _stopTypingBroadcast() { this._typing?.stop(); }

    /**
     * UI 更新：合併暫態輸入狀態與「稍等一下」User flag。
     */
    _updateTypingDisplay() {
        const indicator = this.element?.querySelector("#typing-indicator");
        if (!indicator) return;

        // 呼叫 Helper 取得 HTML
        const htmlContent = generateTypingStatusHTML(this._typing?.userIds);

        if (htmlContent) {
            indicator.innerHTML = htmlContent;
            indicator.classList.add("active");
        } else {
            indicator.classList.remove("active");
            indicator.textContent = game.i18n.localize("YCIO.Input.TypingNone");
        }
    }

    /**
     * ============================================
     * 9. 右鍵選單 (Context Menu)
     * ============================================
     */

    _getSceneTabTarget(target) {
        const element = target?.jquery ? target[0] : target;
        const sceneId = element?.dataset?.sceneId;
        return {
            sceneId,
            scene: sceneId ? game.scenes.get(sceneId) : null
        };
    }

    _canManageSceneTab(target) {
        if (!game.user?.isGM) return false;
        const { scene } = this._getSceneTabTarget(target);
        return !!scene?.canUserModify?.(game.user, "update");
    }

    _getSceneTabContextOptions() {
        return [
            {
                name: "YCIO.Tabs.Collapse",
                icon: '<i class="fas fa-chevron-down"></i>',
                condition: target => {
                    const { scene } = this._getSceneTabTarget(target);
                    return this._canManageSceneTab(target)
                        && !isSceneChatTabCollapsed(scene, MODULE_ID);
                },
                callback: target => this._setSceneTabCollapsed(target, true)
            },
            {
                name: "YCIO.Tabs.Restore",
                icon: '<i class="fas fa-arrow-up"></i>',
                condition: target => {
                    const { scene } = this._getSceneTabTarget(target);
                    return this._canManageSceneTab(target)
                        && isSceneChatTabCollapsed(scene, MODULE_ID);
                },
                callback: target => this._setSceneTabCollapsed(target, false)
            }
        ];
    }

    _closeRenderedContextMenu(menu) {
        if (!menu?.element) return;
        void menu.close({ animate: false });
    }

    _initializeTabContextMenu(container) {
        this._closeRenderedContextMenu(this._tabContextMenu);
        this._tabContextMenu = null;
        if (!game.user?.isGM || !container) return;

        this._tabContextMenu = this._createContextMenu(
            () => this._getSceneTabContextOptions(),
            ".YCIO-scene-tab[data-scene-id]",
            { container, fixed: true }
        );
    }

    async _setSceneTabCollapsed(target, collapsed) {
        const { sceneId, scene } = this._getSceneTabTarget(target);
        try {
            if (!game.user?.isGM) throw new Error("Only a GM may manage collapsed Scene chat tabs.");
            if (!scene) throw new Error(`Scene ${sceneId || "<missing>"} no longer exists.`);
            if (!scene.canUserModify?.(game.user, "update")) {
                throw new Error(`The current GM cannot update Scene ${scene.id}.`);
            }

            await setSceneChatTabCollapsedState(scene, collapsed, MODULE_ID);
            return true;
        } catch (error) {
            console.error("YCIO | 更新場景對話分頁收合狀態失敗:", {
                sceneId,
                collapsed,
                error
            });
            ui.notifications.error(game.i18n.localize("YCIO.Warning.UpdateCollapsedTabsFailed"));
            return false;
        }
    }

    /**
     * 初始化右鍵選單
     * @param {HTMLElement|jQuery} html - 包含訊息元素的父節點
     */
    _initializeContextMenu(html) {
        const element = html instanceof jQuery ? html[0] : html;
        this._closeRenderedContextMenu(this._contextMenu);
        this._contextMenu = null;
        this._contextMenu = this._createContextMenu(
            () => getChatContextOptions({ waitForMessageSync: async () => {
                let pending;
                do { pending = this._contentMutationQueue; await pending; }
                while (pending !== this._contentMutationQueue);
            } }),
            ".message",
            {
                container: element,
                hookName: "getChatMessageContextOptions"
            }
        );
    }

    /**
     * 智慧插入訊息，主要是右鍵選單讓訊息可見或不可見
     * 根據時間戳記，將訊息插入到 DOM 中正確的排序位置
     * @param {ChatMessage} message - 要插入的訊息
     * @param {HTMLElement} log - 滾動區域元素
     */
    async _insertMessageSmartly(message, log) {
        const generation = this._contentGeneration;
        const tabId = this.activeTab;
        if (!isMessageVisibleInTab(message, tabId)) return false;

        let existingElements = Array.from(log.querySelectorAll(".message"));
        const firstMessage = game.messages.get(existingElements[0]?.dataset.messageId);
        if (firstMessage && message.timestamp < firstMessage.timestamp) {
            // Keep the currently loaded history window contiguous. The message
            // will appear naturally if the user scrolls far enough upward.
            this._historyExhausted.delete(tabId);
            return false;
        }

        const htmlElement = await this._getMessageElement(message, { fresh: true });
        if (generation !== this._contentGeneration || tabId !== this.activeTab) return false;
        if (log !== this.element.querySelector("#custom-chat-log")) return false;
        if (game.messages.get(message.id) !== message || !isMessageVisibleInTab(message, tabId)) return false;

        const duplicate = log.querySelector(`[data-message-id="${message.id}"]`);
        if (duplicate) {
            duplicate.replaceWith(htmlElement);
            return true;
        }

        const targetTime = message.timestamp;
        existingElements = Array.from(log.querySelectorAll(".message"));

        // 2. 找到第一條「時間比我晚」的訊息 (代表我應該排在它前面)
        const nextElement = existingElements.find(el => {
            const msgId = el.dataset.messageId;
            const msg = game.messages.get(msgId);
            // 如果找不到 msg (可能被刪了) 或是 msg 時間比我晚，就停在這裡
            return msg && msg.timestamp > targetTime;
        });

        if (nextElement) {
            // 找到了，插在它前面
            log.insertBefore(htmlElement, nextElement);
        } else {
            // 沒找到 (代表我是最新的，或是目前載入的訊息都比我舊) -> 插在最後面
            log.appendChild(htmlElement)

            // 如果原本就在底部，順便捲動一下
            const scrollElement = this.element.querySelector(".chat-scroll") || log;
            const distanceToBottom = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight;
            if (distanceToBottom < 50) {
                scrollElement.scrollTo({ top: scrollElement.scrollHeight, behavior: "smooth" });
            }
        }
        return true;
    }

    /**
     * ============================================
     * 10. 更新頭像按鈕的 Tooltip (顯示當前圖片預覽)
     * ============================================
     */
    _updateAvatarBtnTooltip() {
        const btn = this.element.querySelector("#chat-avatar-btn");
        if (!btn) return;

        const speakerSelect = this.element.querySelector("#chat-speaker-select");
        const value = speakerSelect ? speakerSelect.value : "ooc";

        // 1. 使用 helper 取得完整資訊
        // 直接解構出需要的資訊：Token 狀態、連結狀態、以及 speaker/user 物件
        const selection = getSpeakerFromSelection(value, this.activeTab);
        const { isToken, isLinked, speaker, user } = selection;

        // 判斷是否為「未連結 Token」(是 Token 且 未連結)
        const isUnlinked = selection.valid && isToken && !isLinked;
        const isDisabled = !selection.valid || isUnlinked;

        // 2. 切換 CSS Class (控制按鈕變灰)
        btn.classList.toggle("YCIO-disabled", isDisabled);
        btn.setAttribute("aria-disabled", String(isDisabled));

        if (!selection.valid) {
            btn.dataset.tooltip = game.i18n.localize("YCIO.Warning.NoAvailableSpeaker");
            btn.dataset.tooltipClass = "YCIO-avatar-tooltip";
            return;
        }

        // 3. 計算當前頭像 URL
        // resolveCurrentAvatar 需要 {speaker, user} 結構，helper 回傳的物件剛好包含這些
        const currentUrl = resolveCurrentAvatar({ speaker, user });

        // 呼叫 Helper
        const tooltipContent = generateAvatarTooltip(isUnlinked, currentUrl);

        btn.dataset.tooltip = tooltipContent;
        btn.dataset.tooltipClass = "YCIO-avatar-tooltip";
    }

    /**
     * ============================================
     * 11. 原生 ChatLog 相容性介面 (Native Compatibility Shim)
     * ============================================
     * 為了讓系統透過 renderChatMessage 綁定的按鈕能正常運作，必須實作 ChatLog 的標準方法，因為系統會呼叫 app.method()
     */

    /**
     * 許多系統的刪除按鈕會呼叫此方法
     * @param {string} messageId 
     * @param {Object} [options]
     */
    async deleteMessage(messageId, { deleteAll = false } = {}) {
        if (deleteAll) {
            if (game.user.isGM) return game.messages.flush();
            return;
        }
        const message = game.messages.get(messageId);
        if (message?.canUserModify(game.user, "delete")) return message.delete();
    }

    /**
     * 許多系統的更新/編輯按鈕會呼叫此方法
     * @param {ChatMessage} message 
     * @param {Object} updateData 
     */
    async updateMessage(message, updateData) {
        if (message?.canUserModify(game.user, "update")) return message.update(updateData);
    }

    /**
     * 捲動到底部 (某些系統發話後會主動呼叫這個)
     */
    scrollBottom() {
        // 呼叫自己的跳轉邏輯
        const log = this.element.querySelector("#custom-chat-log");
        const scrollContainer = this.element.querySelector(".chat-scroll");
        if (scrollContainer) {
            scrollContainer.scrollTo({ top: scrollContainer.scrollHeight, behavior: "smooth" });
        } else if (log) {
            log.scrollTo({ top: log.scrollHeight, behavior: "smooth" });
        }
    }

    /**
     * 從原生 #chat 元素複製所有相關的 CSS 變數到 YCIO 鏡像容器
     */
    _bridgeCSSVariables() {
        const nativeChat = document.getElementById("chat");
        const mirror = this.element?.querySelector("[data-ycio-css-mirror]");
        if (!nativeChat || !mirror) return;

        const nativeStyle = getComputedStyle(nativeChat);

        // 1. 基底預定義變數列表 (防呆且最常見)
        const variablesToBridge = new Set([
            "--font-h1", "--font-h1-size",
            "--font-h2", "--font-h2-size",
            "--font-h3", "--font-h3-size",
            "--font-h4", "--font-h4-size",
            "--font-h5", "--font-h5-size",
            "--font-h6", "--font-h6-size",
            "--font-mono",
            "--font-primary",
            "--chat-message-spacing",
            "--chat-message-background",
            "--chat-message-border-color",
            "--color-bg",
            "--color-border",
            "--color-text",
            "--color-text-light",
            "--color-text-dark"
        ]);

        // 2. 動態掃描樣式表，尋找針對 #chat 定義的自訂變數
        for (const sheet of document.styleSheets) {
            try {
                // 排除無效或跨網域的 CSS 規則限制
                if (!sheet.cssRules) continue;
                for (const rule of sheet.cssRules) {
                    if (rule.selectorText && (rule.selectorText.includes("#chat") || rule.selectorText.includes(".chat-sidebar"))) {
                        for (const prop of rule.style) {
                            if (prop.startsWith("--")) {
                                variablesToBridge.add(prop);
                            }
                        }
                    }
                }
            } catch (e) {
                // 跨網域 (CORS) 樣式表讀取限制，跳過即可
            }
        }

        // 3. 一次性同步所有收集到的變數值
        for (const varName of variablesToBridge) {
            const value = nativeStyle.getPropertyValue(varName).trim();
            if (value) {
                mirror.style.setProperty(varName, value);
            }
        }
    }

    /**
     * 同步原生主題設置與 Class 到鏡像容器
     */
    _syncTheme() {
        const nativeLog = document.querySelector("#chat .chat-log");
        const customLog = this.element?.querySelector("#custom-chat-log");
        if (!customLog) return;

        if (nativeLog) {
            // 直接鏡像原生的 class
            customLog.className = nativeLog.className;
        } else {
            // 後備方案
            const uiConfig = game.settings.get("core", "uiConfig") || {};
            const colorScheme = uiConfig.colorScheme || {};
            const theme = colorScheme.interface || "light";
            customLog.className = `chat-log plain themed theme-${theme}`;
        }
    }
}
