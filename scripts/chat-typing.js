import { MODULE_ID } from "./config.js";

const CHANNEL = `module.${MODULE_ID}`;
const IDLE_MS = 2000;

/** Ephemeral activity: every receiver expires it even if a sender disconnects. */
export class ChatTyping {
    constructor(onChange) {
        this.onChange = onChange;
        this.sessionId = foundry.utils.randomID();
        this.sessions = new Map();
        this.listener = data => {
            if (data?.sessionId !== this.sessionId) this.receive(data);
        };
    }
    start() {
        if (this.socket) return;
        this.socket = game.socket;
        this.socket.on(CHANNEL, this.listener);
    }
    receive(data) {
        if (data?.type !== "typing" || typeof data.typing !== "boolean"
            || typeof data.sessionId !== "string" || !data.sessionId || data.sessionId.length > 64
            || !game.users.get(data.userId)?.active) return;
        const key = `${data.userId}:${data.sessionId}`;
        const previous = this.sessions.get(key);
        if (previous) clearTimeout(previous.timer);
        this.sessions.delete(key);
        if (data.typing) {
            const timer = setTimeout(() => {
                this.sessions.delete(key); this.onChange();
            }, IDLE_MS);
            this.sessions.set(key, { userId: data.userId, expires: Date.now() + IDLE_MS, timer });
        }
        this.onChange();
    }
    broadcast(typing) {
        const data = { type: "typing", userId: game.user.id, sessionId: this.sessionId, typing };
        this.receive(data);
        // Volatile packets are discarded while offline, rather than replaying old activity on reconnect.
        try { this.socket?.volatile.emit(CHANNEL, data); }
        catch (error) { console.warn("YCIO | Typing activity broadcast failed:", error); }
    }
    input() { this.broadcast(true); }
    stop() { this.broadcast(false); }
    get userIds() {
        const now = Date.now();
        return new Set([...this.sessions.values()].filter(session => session.expires > now).map(session => session.userId));
    }
    removeUser(userId) {
        for (const [key, session] of this.sessions) {
            if (session.userId !== userId) continue;
            clearTimeout(session.timer); this.sessions.delete(key);
        }
        this.onChange();
    }
    destroy() {
        this.stop();
        this.socket?.off(CHANNEL, this.listener); this.socket = null;
        for (const session of this.sessions.values()) clearTimeout(session.timer);
        this.sessions.clear();
    }
}
