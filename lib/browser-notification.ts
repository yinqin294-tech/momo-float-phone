// lib/browser-notification.ts
// Browser Notification API wrapper for background alerts.

import { loadChatAppSettings } from "./chat-storage";
import { CHAT_OPEN_SESSION_EVENT } from "./chat-notification-events";

let _notifCounter = 0;

export type BrowserNotificationOptions = {
    body?: string;
    icon?: string;
    sessionId?: string;
    ownerUserId?: string | null;
    chatAccountId?: string | null;
    url?: string;
};

function buildNotificationTargetUrl(options?: BrowserNotificationOptions): string {
    if (options?.url) return options.url;
    if (!options?.sessionId) return "/";
    const params = new URLSearchParams();
    params.set("chatSession", options.sessionId);
    if (options.ownerUserId) params.set("ownerUserId", options.ownerUserId);
    if (options.chatAccountId) params.set("chatAccountId", options.chatAccountId);
    return `/?${params.toString()}`;
}

/** Check if notifications are enabled in app settings. */
export function isNotificationEnabled(): boolean {
    if (typeof window === "undefined") return false;
    if (!("Notification" in window)) return false;
    const settings = loadChatAppSettings();
    return settings.browserNotificationsEnabled === true && Notification.permission === "granted";
}

/** Request notification permission from the browser. Returns true if granted. */
export async function requestNotificationPermission(): Promise<boolean> {
    if (typeof window === "undefined" || !("Notification" in window)) return false;
    if (Notification.permission === "granted") return true;
    if (Notification.permission === "denied") return false;

    const result = await new Promise<NotificationPermission>((resolve) => {
        let settled = false;
        const finish = (permission: NotificationPermission) => {
            if (settled) return;
            settled = true;
            resolve(permission);
        };

        try {
            const request = Notification.requestPermission(finish);
            if (request && typeof request.then === "function") {
                request.then(finish).catch(() => finish(Notification.permission));
            }
        } catch {
            finish(Notification.permission);
        }

        window.setTimeout(() => finish(Notification.permission), 3000);
    });

    return result === "granted";
}

function constructNotification(
    title: string,
    payload: NotificationOptions,
    options?: BrowserNotificationOptions,
): void {
    try {
        const notification = new Notification(title, payload);
        notification.onclick = () => {
            window.focus();
            notification.close();
            if (options?.sessionId) {
                window.dispatchEvent(new CustomEvent("open-app", {
                    detail: {
                        appId: "chat",
                        sessionId: options.sessionId,
                        ownerUserId: options.ownerUserId ?? null,
                        chatAccountId: options.chatAccountId ?? null,
                        alignScope: true,
                    },
                }));
                window.dispatchEvent(new CustomEvent(CHAT_OPEN_SESSION_EVENT, {
                    detail: {
                        sessionId: options.sessionId,
                        ownerUserId: options.ownerUserId ?? null,
                        chatAccountId: options.chatAccountId ?? null,
                        alignScope: true,
                    },
                }));
            }
        };
    } catch {
        // Android Chrome/Edge: "Illegal constructor" — handled by the SW path below.
    }
}

/**
 * Send a browser notification if enabled and page is hidden.
 * Does nothing if page is visible, permission denied, or setting is off.
 *
 * Android Chrome/Edge does NOT support the `new Notification()` constructor in
 * pages (throws Illegal constructor) — notifications there must go through the
 * service worker's showNotification(). We prefer the SW path everywhere and fall
 * back to the constructor (desktop / dev where the SW isn't registered).
 */
export function sendBrowserNotification(
    title: string,
    options?: BrowserNotificationOptions,
): void {
    if (!isNotificationEnabled()) return;
    if (!document.hidden) return;

    const targetUrl = buildNotificationTargetUrl(options);
    const payload: NotificationOptions = {
        body: options?.body,
        icon: options?.icon || "/icon-192.png",
        tag: `ai-phone-${Date.now()}-${_notifCounter++}`,
        data: {
            url: targetUrl,
            type: options?.sessionId ? "chat_message" : "",
            sessionId: options?.sessionId || "",
            ownerUserId: options?.ownerUserId || "",
            chatAccountId: options?.chatAccountId || "",
        },
    };

    if ("serviceWorker" in navigator) {
        // `ready` never rejects and may hang forever when no SW is registered
        // (dev mode) — race it with a short timeout, then fall back.
        const timeout = new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 800));
        Promise.race([navigator.serviceWorker.ready, timeout])
            .then((registration) => {
                if (registration && typeof registration.showNotification === "function") {
                    return registration.showNotification(title, payload);
                }
                constructNotification(title, payload, options);
            })
            .catch(() => constructNotification(title, payload, options));
        return;
    }
    constructNotification(title, payload, options);
}
