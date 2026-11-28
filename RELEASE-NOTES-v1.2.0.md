# Yuuko's Chat Interface Overhaul v1.2.0

2026-11-28

## 繁體中文

- **聊天與訊息編輯共用富文字編輯器。** 撰寫時就能看到粗體、斜體、刪除線、字級、文字顏色與行內表符。選色面板會記住最近使用的十種顏色。
- **貼上時預設使用純文字。** 要保留格式，可用右鍵選單；要直接修改 HTML，可切換至原始碼模式。轉換可能遺失格式時，編輯器會先詢問，轉換後也能取回原稿。
- **編輯過的訊息更容易辨認。** 時間旁會顯示編輯標記，第二次起顯示編輯次數。如果最後修改的人與原作者不同，標記也會註明。
- **改善即時聊天提示。** 停止輸入兩秒後，「打字中」提示會自動消失。符合音效設定的新訊息即使在背景分頁也能提醒。往上閱讀時，若有人在目前分頁發言，「跳到底部」按鈕會亮起。

**Foundry VTT 相容性**　已在 13.351 與 14.370 的 Simple World-Building 0.8.2 測試世界，以 GM／玩家雙用戶端驗證送出、接收、編輯與同步。已核對 14.371 的官方變更，未發現會阻擋上述功能的已知改動。14.371 仍待實機驗證。[Foundry 14.371 更新紀錄](https://foundryvtt.com/releases/14.371)

## English

- **Write and edit messages in the same rich text editor.** Preview bold, italic, strikethrough, font sizes, text colors and inline emotes as you type. The color picker remembers your ten most recently used colors.
- **Paste as plain text by default.** Use the context menu to keep formatting, or switch to HTML source for direct edits. The editor asks before a conversion that could lose formatting and lets you recover the original HTML afterward.
- **See when a message has been edited.** An edit marker appears beside the timestamp. From the second edit onward, it shows the edit count. It also indicates when someone other than the author made the latest edit.
- **Follow new activity while reading.** Typing indicators clear after two seconds of inactivity. Eligible messages can play a notification sound even in a background tab. If someone posts in the current tab while you are reading earlier messages, the jump-to-bottom button lights up.

**Foundry VTT compatibility** — Sending, receiving, editing and syncing messages were tested with separate GM and player clients in Simple World-Building 0.8.2 worlds on 13.351 and 14.370. A review of the published 14.371 changes found no known blocker for those workflows. In-world testing on 14.371 is still pending. [Foundry 14.371 release notes](https://foundryvtt.com/releases/14.371)
