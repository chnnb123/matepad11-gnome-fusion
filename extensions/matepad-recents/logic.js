/**
 * Pure logic helpers for MatePad Minimal Recents.
 * Free of GNOME Shell runtime imports so all rules can be unit-tested directly under gjs -m.
 */

export const SWIPE_CLOSE_THRESHOLD_PX = 80;
export const DRAG_DEADZONE_PX = 10;
export const FLICK_CLOSE_MIN_DY_PX = 44;
export const FLICK_CLOSE_MAX_MS = 220;

// Exact lowercased identifiers for desktop icons (DING) and on-screen keyboards / shell UI.
// Never use loose substring matching (e.g. "ding") so apps like "Coding" are never excluded.
export const EXACT_EXCLUDED_IDS = new Set([
    'com.rastersoft.ding',
    'com.rastersoft.dingextension',
    'ding',
    'gjs-ding',
    'dby-osk',
    'dby-osk@dby.w09',
    'onboard',
    'maliit-keyboard',
    'ibus-ui-gtk3',
    'ibus-extension-gtk3',
    'gnome-shell',
]);

export function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

/**
 * Compute stable app-level lock key so locking a card protects all windows of that app.
 */
export function getAppLockKey(win, app = null) {
    try {
        const shellAppId = app && typeof app.get_id === 'function' ? app.get_id() : '';
        if (shellAppId)
            return `app:${shellAppId.trim().toLowerCase()}`;

        const gtkAppId = win && typeof win.get_gtk_application_id === 'function'
            ? (win.get_gtk_application_id() || '').trim()
            : '';
        if (gtkAppId)
            return `gtk:${gtkAppId.toLowerCase()}`;

        const wmClass = win && typeof win.get_wm_class === 'function'
            ? (win.get_wm_class() || '').trim()
            : '';
        if (wmClass)
            return `wm:${wmClass.toLowerCase()}`;

        const winId = win && typeof win.get_id === 'function' ? win.get_id() : 'unknown';
        return `win:${winId}`;
    } catch {
        return 'win:unknown';
    }
}

/**
 * Determine whether a Meta.Window-like object should appear as a recents card.
 * Strictly allows NORMAL windows that are not skip-taskbar and not exact DING/OSK windows.
 */
export function isEligibleWindow(win, normalWindowType = 0) {
    if (!win)
        return false;

    try {
        if (typeof win.get_window_type === 'function' &&
            win.get_window_type() !== normalWindowType)
            return false;

        if (typeof win.is_skip_taskbar === 'function' && win.is_skip_taskbar())
            return false;

        if (typeof win.is_override_redirect === 'function' && win.is_override_redirect())
            return false;

        if (win.customJS_ding && win.customJS_ding.hideFromWindowList)
            return false;

        const candidates = [
            typeof win.get_gtk_application_id === 'function' ? win.get_gtk_application_id() : '',
            typeof win.get_wm_class === 'function' ? win.get_wm_class() : '',
            typeof win.get_wm_class_instance === 'function' ? win.get_wm_class_instance() : '',
        ];
        for (const raw of candidates) {
            const val = (raw || '').trim().toLowerCase();
            if (val && EXACT_EXCLUDED_IDS.has(val))
                return false;
        }

        if (typeof win.get_compositor_private === 'function' && !win.get_compositor_private())
            return false;

        return true;
    } catch {
        return false;
    }
}

/**
 * Check whether a window currently has an attached/modal transient dialog (e.g., save prompt).
 */
export function hasBlockingModalDialog(win, modalDialogType = 4) {
    if (!win || typeof win.foreach_transient !== 'function')
        return false;

    let blocked = false;
    try {
        win.foreach_transient(transient => {
            if (!transient)
                return true;
            const isModalType = typeof transient.get_window_type === 'function' &&
                transient.get_window_type() === modalDialogType;
            const isAttached = typeof transient.is_attached_dialog === 'function' &&
                transient.is_attached_dialog();
            const isModalProp = Boolean(transient.modal);
            if (isModalType || isAttached || isModalProp) {
                blocked = true;
                return false;
            }
            return true;
        });
    } catch {
        return false;
    }
    return blocked;
}

/**
 * Unified close eligibility check shared by ALL close entries:
 * swipe-up release, hover × button, middle-click, keyboard Delete, and batch clean.
 * Returns {allowed: boolean, reason: string}.
 */
export function evaluateCloseGate({
    isOpen,
    hasGrab,
    inCardList,
    pendingClose,
    win,
    appKey,
    lockedAppKeys,
    normalWindowType = 0,
    modalDialogType = 4,
}) {
    if (!isOpen || !hasGrab)
        return {allowed: false, reason: 'not-open'};
    if (!inCardList || pendingClose)
        return {allowed: false, reason: 'not-live'};
    if (lockedAppKeys && lockedAppKeys.has(appKey))
        return {allowed: false, reason: 'locked'};
    if (!isEligibleWindow(win, normalWindowType))
        return {allowed: false, reason: 'ineligible'};
    if (hasBlockingModalDialog(win, modalDialogType))
        return {allowed: false, reason: 'modal-dialog'};
    try {
        if (typeof win.can_close === 'function' && !win.can_close())
            return {allowed: false, reason: 'cannot-close'};
    } catch {
        return {allowed: false, reason: 'cannot-close'};
    }
    return {allowed: true, reason: 'ok'};
}

/**
 * Convenience wrapper for batch clean safety invariants.
 */
export function canSafelyCleanWindow(win, appKey, lockedAppKeys, normalWindowType = 0, modalDialogType = 4) {
    return evaluateCloseGate({
        isOpen: true,
        hasGrab: true,
        inCardList: true,
        pendingClose: false,
        win,
        appKey,
        lockedAppKeys,
        normalWindowType,
        modalDialogType,
    }).allowed;
}

/**
 * Guard keyboard Delete actions:
 * - requires explicit object selection (no implicit first-card close)
 * - rejects Clutter.EventFlags.FLAG_REPEATED (even on first event!) and held-key latch
 * - rejects any modifier keys (Ctrl/Alt/Shift/Mod4/Super/Meta)
 * - rejects locked apps
 */
export function shouldAcceptDeleteKey({
    hasSelectedCard,
    isRepeat = false,
    deleteAlreadyDown = false,
    hasModifiers = false,
    isLocked = false,
}) {
    if (!hasSelectedCard)
        return false;
    if (isRepeat || deleteAlreadyDown)
        return false;
    if (hasModifiers)
        return false;
    if (isLocked)
        return false;
    return true;
}

/**
 * Convert a visible top-panel button's stage bounding box into overlay-local
 * coordinates relative to the primary monitor. Returns null if off-screen or degenerate.
 */
export function computePanelButtonOverlayRect({monitor, stageX, stageY, width, height}) {
    if (!monitor || monitor.width <= 0 || monitor.height <= 0)
        return null;
    if (!Number.isFinite(stageX) || !Number.isFinite(stageY) ||
        !Number.isFinite(width) || !Number.isFinite(height) ||
        width <= 0 || height <= 0)
        return null;

    const left = clamp(Math.round(stageX - monitor.x), 0, monitor.width);
    const top = clamp(Math.round(stageY - monitor.y), 0, monitor.height);
    const right = clamp(Math.round(stageX + width - monitor.x), 0, monitor.width);
    const bottom = clamp(Math.round(stageY + height - monitor.y), 0, monitor.height);
    const clippedW = right - left;
    const clippedH = bottom - top;

    if (clippedW < 8 || clippedH < 8)
        return null;

    return {
        x: left,
        y: top,
        width: clippedW,
        height: clippedH,
        stageX: monitor.x + left,
        stageY: monitor.y + top,
    };
}

/**
 * Select unminimized normal application windows on the active workspace
 * that are safe to minimize for "Show Desktop" (strictly excluding DING, OSK,
 * non-NORMAL system windows, skip-taskbar windows, and non-minimizable windows).
 */
export function collectShowDesktopTargets(workspaceWindows, normalWindowType = 0) {
    const seen = new Set();
    const result = [];

    for (const win of workspaceWindows || []) {
        if (!isEligibleWindow(win, normalWindowType))
            continue;
        try {
            if (win.minimized)
                continue;
            if (typeof win.can_minimize === 'function' && !win.can_minimize())
                continue;
            if (typeof win.minimize !== 'function')
                continue;
            const id = typeof win.get_id === 'function' ? win.get_id() : win;
            if (seen.has(id))
                continue;
            seen.add(id);
            result.push(win);
        } catch {
            // Ignore disposed/unreadable window
        }
    }

    return result;
}

/**
 * Merge tab-list MRU windows with any extra eligible window actors (e.g. minimized across workspaces),
 * deduplicating by stable window ID while preserving MRU order first.
 */
export function collectOrderedWindows(tabListWindows, actorWindows, normalWindowType = 0) {
    const seen = new Set();
    const result = [];

    const tryAdd = win => {
        if (!isEligibleWindow(win, normalWindowType))
            return;
        const id = typeof win.get_id === 'function' ? win.get_id() : win;
        if (seen.has(id))
            return;
        seen.add(id);
        result.push(win);
    };

    for (const win of tabListWindows || [])
        tryAdd(win);

    const extras = [];
    for (const win of actorWindows || []) {
        if (!isEligibleWindow(win, normalWindowType))
            continue;
        const id = typeof win.get_id === 'function' ? win.get_id() : win;
        if (!seen.has(id))
            extras.push(win);
    }
    extras.sort((a, b) => {
        const ta = typeof a.get_user_time === 'function' ? a.get_user_time() : 0;
        const tb = typeof b.get_user_time === 'function' ? b.get_user_time() : 0;
        return tb - ta;
    });
    for (const win of extras)
        tryAdd(win);

    return result;
}

/**
 * Compute harmonious card frame dimensions tailored for MatePad 11 (175% 1464x915):
 * - Landscape: width cap 43%, height cap 42%, side padding 4%, spacing 20px (2 full cards + 3rd peek)
 * - Portrait:  width cap 76%, height cap 40%, side padding 4%, spacing 20px
 */
export function computeCardMetrics(monitorWidth, monitorHeight, winWidth, winHeight) {
    const isLandscape = monitorWidth >= monitorHeight;
    const maxCardWidth = Math.max(180, Math.round(monitorWidth * (isLandscape ? 0.43 : 0.76)));
    const maxCardHeight = Math.max(180, Math.round(monitorHeight * (isLandscape ? 0.42 : 0.40)));
    const minCardWidth = Math.max(160, Math.round(monitorWidth * (isLandscape ? 0.20 : 0.42)));
    const sidePadding = Math.max(24, Math.round(monitorWidth * 0.04));

    const safeWinW = winWidth > 0 ? winWidth : 1280;
    const safeWinH = winHeight > 0 ? winHeight : 800;
    const aspect = safeWinW / safeWinH;

    const previewHeight = maxCardHeight;
    const previewWidth = Math.round(clamp(previewHeight * aspect, minCardWidth, maxCardWidth));

    const scale = Math.min(previewWidth / safeWinW, previewHeight / safeWinH);
    const cloneWidth = Math.max(1, Math.round(safeWinW * scale));
    const cloneHeight = Math.max(1, Math.round(safeWinH * scale));

    return {
        previewWidth,
        previewHeight,
        cloneWidth,
        cloneHeight,
        sidePadding,
        cardSpacing: 20,
    };
}

/**
 * Compute clone scaling and negative offsets to crop outer CSD window shadows
 * using the delta between frameRect (visible window) and bufferRect (texture + outer shadow).
 */
export function computeWindowCrop(frameRect, bufferRect, previewWidth, previewHeight) {
    const fw = frameRect && frameRect.width > 0 ? frameRect.width : 1280;
    const fh = frameRect && frameRect.height > 0 ? frameRect.height : 800;
    const fx = frameRect ? frameRect.x : 0;
    const fy = frameRect ? frameRect.y : 0;

    const bw = bufferRect && bufferRect.width >= fw ? bufferRect.width : fw;
    const bh = bufferRect && bufferRect.height >= fh ? bufferRect.height : fh;
    const bx = bufferRect && bufferRect.width >= fw ? bufferRect.x : fx;
    const by = bufferRect && bufferRect.height >= fh ? bufferRect.y : fy;

    const shadowLeft = Math.max(0, fx - bx);
    const shadowTop = Math.max(0, fy - by);

    const scale = Math.min(previewWidth / fw, previewHeight / fh);
    const clipWidth = Math.max(1, Math.round(fw * scale));
    const clipHeight = Math.max(1, Math.round(fh * scale));
    const cloneWidth = Math.max(clipWidth, Math.round(bw * scale));
    const cloneHeight = Math.max(clipHeight, Math.round(bh * scale));
    const offsetX = -Math.round(shadowLeft * scale);
    const offsetY = -Math.round(shadowTop * scale);

    return {
        clipWidth,
        clipHeight,
        cloneWidth,
        cloneHeight,
        offsetX,
        offsetY,
    };
}

/**
 * Classify drag axis after exceeding deadzone.
 */
export function resolveDragAxis(dx, dy, hasCard, scaleFactor = 1) {
    const deadzone = DRAG_DEADZONE_PX * Math.max(1, scaleFactor);
    if (Math.hypot(dx, dy) <= deadzone)
        return null;

    if (hasCard && dy < 0 && Math.abs(dy) > Math.abs(dx) * 1.15)
        return 'y';

    return 'x';
}

/**
 * Decide whether releasing a vertical card drag should close the window.
 */
export function shouldDismissCardOnRelease(dy, durationMs, scaleFactor = 1) {
    const scale = Math.max(1, scaleFactor);
    const upwardDist = -dy;
    if (upwardDist >= SWIPE_CLOSE_THRESHOLD_PX * scale)
        return true;
    if (upwardDist >= FLICK_CLOSE_MIN_DY_PX * scale && durationMs > 0 && durationMs <= FLICK_CLOSE_MAX_MS)
        return true;
    return false;
}

/**
 * Format accurate transient toast message strictly reflecting real unmanaged closes
 * and surviving windows awaiting confirmation (never claiming "暂无后台应用" when windows refused close).
 */
export function formatCleanToast(cleanedCount, lockedCount, pendingCount = 0) {
    if (cleanedCount > 0 && pendingCount > 0)
        return `已清理 ${cleanedCount} 个，${pendingCount} 个等待确认`;
    if (cleanedCount > 0 && lockedCount > 0)
        return `已清理 ${cleanedCount} 个，保留 ${lockedCount} 个锁定`;
    if (cleanedCount > 0)
        return `已清理 ${cleanedCount} 个应用`;
    if (pendingCount > 0)
        return `${pendingCount} 个应用等待确认`;
    if (lockedCount > 0)
        return `保留 ${lockedCount} 个锁定应用`;
    return '暂无后台应用';
}
