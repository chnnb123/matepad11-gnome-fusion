import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as SwipeTracker from 'resource:///org/gnome/shell/ui/swipeTracker.js';

import {
    clamp,
    collectOrderedWindows,
    collectShowDesktopTargets,
    computeCardMetrics,
    computePanelButtonOverlayRect,
    computeWindowCrop,
    evaluateCloseGate,
    formatCleanToast,
    getAppLockKey,
    hasBlockingModalDialog,
    resolveDragAxis,
    shouldAcceptDeleteKey,
    shouldDismissCardOnRelease,
} from './logic.js';

const KEYBINDING_TOGGLE = 'toggle-recents';
const SETTING_SWIPE = 'enable-three-finger-swipe';
const SETTING_LOCKED_APPS = 'locked-app-ids';
const WHEEL_STEP_PX = 260;
const TOAST_DURATION_MS = 1500;
const CLOSE_SETTLE_TIMEOUT_MS = 280;
const CARD_CORNER_RADIUS_PX = 16;

const REPEAT_EVENT_FLAG = Clutter.EventFlags.FLAG_REPEATED ?? Clutter.EventFlags.REPEATED ?? 4;
const DELETE_DISALLOWED_MODS =
    Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.MOD1_MASK |
    Clutter.ModifierType.SHIFT_MASK |
    Clutter.ModifierType.MOD4_MASK |
    Clutter.ModifierType.SUPER_MASK |
    Clutter.ModifierType.META_MASK;

const OverlayState = {
    CLOSED: 0,
    GESTURE_OPENING: 1,
    OPEN: 2,
    CLOSING: 3,
};

const ROUNDED_CLIP_DECLARATIONS = `
uniform vec2 u_size;
uniform float u_radius;
`;

const ROUNDED_CLIP_CODE = `
vec2 _rc_size = max(u_size, vec2(1.0));
float _rc_r = clamp(u_radius, 0.0, min(_rc_size.x, _rc_size.y) * 0.5);
vec2 _rc_p = cogl_tex_coord0_in.xy * _rc_size - _rc_size * 0.5;
vec2 _rc_q = abs(_rc_p) - (_rc_size * 0.5 - vec2(_rc_r));
float _rc_dist = length(max(_rc_q, 0.0)) + min(max(_rc_q.x, _rc_q.y), 0.0) - _rc_r;
float _rc_alpha = 1.0 - smoothstep(-0.75, 0.75, _rc_dist);
cogl_color_out *= _rc_alpha;
`;

const RoundedClipEffect = GObject.registerClass(
    class MatePadRoundedClipEffect extends Shell.GLSLEffect {
        _init(width = 1, height = 1, radius = CARD_CORNER_RADIUS_PX) {
            super._init();
            this._sizeLoc = this.get_uniform_location('u_size');
            this._radiusLoc = this.get_uniform_location('u_radius');
            this.updateClip(width, height, radius);
        }

        vfunc_build_pipeline() {
            this.add_glsl_snippet(
                Cogl.SnippetHook.FRAGMENT,
                ROUNDED_CLIP_DECLARATIONS,
                ROUNDED_CLIP_CODE,
                false
            );
        }

        updateClip(width, height, radius) {
            const w = Math.max(1, width);
            const h = Math.max(1, height);
            const r = Math.max(0, Math.min(radius, Math.min(w, h) * 0.5));
            if (this._sizeLoc >= 0)
                this.set_uniform_float(this._sizeLoc, 2, [w, h]);
            if (this._radiusLoc >= 0)
                this.set_uniform_float(this._radiusLoc, 1, [r]);
            this.queue_repaint();
        }
    }
);

function getTouchSlot(event) {
    try {
        const seq = event.get_event_sequence();
        if (seq && typeof seq.get_slot === 'function')
            return seq.get_slot();
    } catch {
        // Non-touch or unavailable slot
    }
    return null;
}

export default class MatePadRecentsExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._lockedAppKeys = new Set(this._settings.get_strv(SETTING_LOCKED_APPS));
        this._cards = [];
        this._selectedCard = null;

        this._state = OverlayState.CLOSED;
        this._sessionSeq = 0;
        this._grab = null;
        this._keybindingActive = false;

        this._dragState = null;
        this._activeTouchSlots = new Set();
        this._scrollTarget = null;
        this._deleteKeyDown = false;

        this._toastTimeoutId = 0;
        this._autoCloseTimeoutId = 0;
        this._pendingCloseTimers = new Set();
        this._cleanBatch = null;
        this._lastCleanSummary = null;

        this._windowCreatedId = 0;
        this._globalSignals = [];
        this._savedOverviewSwipeEnabled = null;

        this._icons = {
            panel: this._loadIcon('matepad-recents-symbolic.svg'),
            locked: this._loadIcon('recents-locked-symbolic.svg'),
            unlocked: this._loadIcon('recents-unlocked-symbolic.svg'),
            clean: this._loadIcon('recents-clean-symbolic.svg'),
        };

        try {
            this._buildPanelButton();
            this._setupKeybinding();
            this._setupGlobalWatchers();
            this._setupSwipeTrackers();
        } catch (error) {
            this.disable();
            throw error;
        }
    }

    disable() {
        try {
            this._clearTimers();
            this._forceCloseImmediate();
        } finally {
            this._teardownSwipeTrackers();
            this._teardownGlobalWatchers();

            if (this._keybindingActive) {
                try {
                    Main.wm.removeKeybinding(KEYBINDING_TOGGLE);
                } catch {
                    // Already removed
                }
                this._keybindingActive = false;
            }

            if (this._panelButton) {
                try {
                    this._panelButton.destroy();
                } catch {
                    // Already destroyed
                }
                this._panelButton = null;
            }

            // Do NOT clear persisted locked-app-ids in GSettings so lock state survives screen lock
            this._cards = [];
            this._selectedCard = null;
            this._activeTouchSlots.clear();
            this._deleteKeyDown = false;
            this._icons = null;
            this._settings = null;
        }
    }

    _loadIcon(filename) {
        const file = this.dir.get_child('icons').get_child(filename);
        if (file.query_exists(null))
            return new Gio.FileIcon({file});
        return null;
    }

    _getScaleFactor() {
        try {
            return St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        } catch {
            return 1;
        }
    }

    _animationsEnabled() {
        try {
            return St.Settings.get().enable_animations !== false;
        } catch {
            return true;
        }
    }

    _setState(nextState) {
        this._state = nextState;
        if (this._closeSwipeTracker)
            this._closeSwipeTracker.enabled = nextState === OverlayState.OPEN;
        this._updateCleanButtonState();
    }

    _buildPanelButton() {
        const button = new PanelMenu.Button(0.0, 'MatePad Minimal Recents', true);
        button.add_style_class_name('matepad-recents-panel-button');
        button.accessible_name = '多任务视图';

        const iconProps = {
            style_class: 'system-status-icon',
            icon_size: 16,
        };
        if (this._icons.panel)
            iconProps.gicon = this._icons.panel;
        else
            iconProps.icon_name = 'view-paged-symbolic';

        button.add_child(new St.Icon(iconProps));
        button.connect('button-press-event', (_actor, event) => {
            if (event.is_pointer_emulated?.() || event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            this.toggle();
            return Clutter.EVENT_STOP;
        });
        button.connect('touch-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.TOUCH_BEGIN) {
                this.toggle();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._panelButton = button;
        Main.panel.addToStatusArea(this.uuid, button, 0, 'right');
        this._positionPanelButtonBesideKeyboard();
    }

    _positionPanelButtonBesideKeyboard() {
        const btnContainer = this._panelButton?.container;
        const rightBox = Main.panel?._rightBox;
        if (!btnContainer || !rightBox || btnContainer.get_parent() !== rightBox)
            return;

        const statusArea = Main.panel?.statusArea;
        const candidates = [
            statusArea?.['keyboard']?.container,
            statusArea?.['quickSettings']?.container,
        ];
        const targetContainer = candidates.find(
            c => c && c !== btnContainer && c.get_parent() === rightBox
        ) ?? null;

        if (targetContainer)
            rightBox.set_child_below_sibling(btnContainer, targetContainer);
    }

    _setupKeybinding() {
        const action = Main.wm.addKeybinding(
            KEYBINDING_TOGGLE,
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.POPUP,
            () => {
                if (Main.actionMode === Shell.ActionMode.POPUP && this._state !== OverlayState.OPEN)
                    return;
                this.toggle();
            }
        );
        this._keybindingActive = action !== Meta.KeyBindingAction.NONE;
        if (!this._keybindingActive)
            console.warn('[matepad-recents] Shortcut binding conflict or unavailable:', KEYBINDING_TOGGLE);
    }

    _setupGlobalWatchers() {
        const watch = (obj, sig, cb) => {
            if (!obj)
                return;
            this._globalSignals.push([obj, obj.connect(sig, cb)]);
        };

        watch(Main.overview, 'showing', () => {
            this._forceCloseImmediate();
            this._syncOverviewSwipeEnabled();
        });
        watch(Main.overview, 'hidden', () => {
            this._syncOverviewSwipeEnabled();
        });
        watch(Main.sessionMode, 'updated', () => {
            if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
                this._forceCloseImmediate();
            this._syncOverviewSwipeEnabled();
        });
        watch(Main.layoutManager, 'monitors-changed', () => {
            this._forceCloseImmediate();
        });
        watch(this._settings, `changed::${SETTING_SWIPE}`, () => {
            this._teardownSwipeTrackers();
            this._setupSwipeTrackers();
        });
        watch(this._settings, `changed::${SETTING_LOCKED_APPS}`, () => {
            if (!this._settings)
                return;
            this._lockedAppKeys = new Set(this._settings.get_strv(SETTING_LOCKED_APPS));
            this._refreshAllCardLockVisuals();
            this._updateCleanButtonState();
        });
    }

    _teardownGlobalWatchers() {
        for (const [obj, id] of this._globalSignals) {
            try {
                obj.disconnect(id);
            } catch {
                // Already disposed
            }
        }
        this._globalSignals = [];
    }

    _syncOverviewSwipeEnabled() {
        const overviewTracker = Main.overview?._swipeTracker;
        if (!overviewTracker)
            return;

        const wantOurSwipe = Boolean(
            this._settings?.get_boolean(SETTING_SWIPE) &&
            this._openSwipeTracker &&
            !Main.overview.visible &&
            !Main.sessionMode.isLocked &&
            !Main.sessionMode.isGreeter
        );

        if (this._savedOverviewSwipeEnabled === null)
            this._savedOverviewSwipeEnabled = overviewTracker.enabled;

        overviewTracker.enabled = wantOurSwipe ? false : this._savedOverviewSwipeEnabled;
    }

    _setupSwipeTrackers() {
        if (!this._settings?.get_boolean(SETTING_SWIPE)) {
            this._syncOverviewSwipeEnabled();
            return;
        }

        // Dedicated NORMAL-only tracker: never claims gestures when foreign POPUP menus are open
        const openTracker = new SwipeTracker.SwipeTracker(
            global.stage,
            Clutter.Orientation.VERTICAL,
            Shell.ActionMode.NORMAL,
            {allowDrag: false, allowScroll: false}
        );
        openTracker.orientation = Clutter.Orientation.VERTICAL;
        openTracker.connect('begin', this._onSwipeBegin.bind(this));
        openTracker.connect('update', this._onSwipeUpdate.bind(this));
        openTracker.connect('end', this._onSwipeEnd.bind(this));
        this._openSwipeTracker = openTracker;

        // Dedicated POPUP-only close tracker: strictly enabled ONLY while our own overlay is OPEN
        const closeTracker = new SwipeTracker.SwipeTracker(
            global.stage,
            Clutter.Orientation.VERTICAL,
            Shell.ActionMode.POPUP,
            {allowDrag: false, allowScroll: false}
        );
        closeTracker.orientation = Clutter.Orientation.VERTICAL;
        closeTracker.enabled = this._state === OverlayState.OPEN;
        closeTracker.connect('begin', this._onSwipeBegin.bind(this));
        closeTracker.connect('update', this._onSwipeUpdate.bind(this));
        closeTracker.connect('end', this._onSwipeEnd.bind(this));
        this._closeSwipeTracker = closeTracker;

        this._syncOverviewSwipeEnabled();
    }

    _teardownSwipeTrackers() {
        for (const prop of ['_openSwipeTracker', '_closeSwipeTracker']) {
            if (this[prop]) {
                try {
                    this[prop].enabled = false;
                    this[prop].destroy();
                } catch {
                    // Ignore teardown error
                }
                this[prop] = null;
            }
        }
        if (this._savedOverviewSwipeEnabled !== null && Main.overview?._swipeTracker) {
            Main.overview._swipeTracker.enabled = this._savedOverviewSwipeEnabled;
            this._savedOverviewSwipeEnabled = null;
        }
    }

    _onSwipeBegin(tracker, _monitor) {
        if (Main.overview.visible || Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return;

        if (Main.actionMode === Shell.ActionMode.POPUP && this._state !== OverlayState.OPEN)
            return;

        if (this._state === OverlayState.CLOSING || this._state === OverlayState.GESTURE_OPENING)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const distance = Math.max(220, Math.round(monitor.height * 0.42));

        if (this._state === OverlayState.CLOSED) {
            try {
                this._sessionSeq += 1;
                this._setState(OverlayState.GESTURE_OPENING);
                this._prepareOverlayUI();
                if (!this._overlay) {
                    this._setState(OverlayState.CLOSED);
                    return;
                }
                this._overlay.opacity = 0;
                this._mainColumn.translation_y = 44;
                this._mainColumn.scale_x = 0.96;
                this._mainColumn.scale_y = 0.96;
                this._overlay.show();
                tracker.confirmSwipe(distance, [0, 1], 0, 0);
            } catch (error) {
                console.error('[matepad-recents] swipe begin failed:', error);
                this._forceCloseImmediate();
            }
        } else if (this._state === OverlayState.OPEN) {
            this._cancelPointerDrag();
            tracker.confirmSwipe(distance, [0, 1], 1, 1);
        }
    }

    _onSwipeUpdate(_tracker, progress) {
        if ((this._state !== OverlayState.GESTURE_OPENING && this._state !== OverlayState.OPEN) || !this._overlay)
            return;

        const p = clamp(progress, 0, 1);
        this._overlay.opacity = Math.round(p * 255);
        this._mainColumn.translation_y = Math.round((1 - p) * 44);
        const s = 0.96 + 0.04 * p;
        this._mainColumn.scale_x = s;
        this._mainColumn.scale_y = s;
    }

    _onSwipeEnd(_tracker, duration, endProgress) {
        if (this._state !== OverlayState.GESTURE_OPENING && this._state !== OverlayState.OPEN)
            return;

        const animDuration = clamp(duration || 180, 120, 260);
        if (endProgress >= 0.5) {
            try {
                if (this._state === OverlayState.GESTURE_OPENING) {
                    if (!this._acquireModal()) {
                        this._forceCloseImmediate();
                        return;
                    }
                    this._setState(OverlayState.OPEN);
                    this._setPanelButtonActive(true);
                }
                if (this._animationsEnabled()) {
                    this._mainColumn.remove_all_transitions();
                    this._overlay.remove_all_transitions();
                    this._mainColumn.ease({
                        translation_y: 0,
                        scale_x: 1,
                        scale_y: 1,
                        duration: animDuration,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                    this._overlay.ease({
                        opacity: 255,
                        duration: animDuration,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    });
                } else {
                    this._mainColumn.translation_y = 0;
                    this._mainColumn.scale_x = 1;
                    this._mainColumn.scale_y = 1;
                    this._overlay.opacity = 255;
                }
                this._overlay.grab_key_focus();
            } catch (error) {
                console.error('[matepad-recents] swipe end failed:', error);
                this._forceCloseImmediate();
            }
        } else if (this._state === OverlayState.GESTURE_OPENING && (!this._overlay || this._overlay.opacity <= 4)) {
            this._forceCloseImmediate();
        } else {
            this.close(animDuration);
        }
    }

    toggle() {
        if (this._state === OverlayState.OPEN)
            this.close();
        else if (this._state === OverlayState.CLOSED)
            this.open();
        else if (this._state === OverlayState.CLOSING)
            this._forceCloseImmediate();
    }

    open() {
        if (this._state === OverlayState.OPEN || this._state === OverlayState.GESTURE_OPENING)
            return;
        if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return;
        if (Main.overview.visible)
            Main.overview.hide();

        if (this._state === OverlayState.CLOSING || this._overlay)
            this._forceCloseImmediate();

        this._sessionSeq += 1;
        this._clearTimers();
        this._deleteKeyDown = false;

        try {
            this._prepareOverlayUI();
            if (!this._overlay)
                return;

            if (!this._acquireModal()) {
                this._forceCloseImmediate();
                return;
            }

            this._setState(OverlayState.OPEN);
            this._setPanelButtonActive(true);

            if (this._animationsEnabled()) {
                this._overlay.opacity = 0;
                this._mainColumn.translation_y = 32;
                this._mainColumn.scale_x = 0.96;
                this._mainColumn.scale_y = 0.96;
                this._overlay.show();
                this._overlay.grab_key_focus();

                this._mainColumn.ease({
                    translation_y: 0,
                    scale_x: 1,
                    scale_y: 1,
                    duration: 210,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
                this._overlay.ease({
                    opacity: 255,
                    duration: 180,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                this._overlay.opacity = 255;
                this._mainColumn.translation_y = 0;
                this._mainColumn.scale_x = 1;
                this._mainColumn.scale_y = 1;
                this._overlay.show();
                this._overlay.grab_key_focus();
            }
        } catch (error) {
            console.error('[matepad-recents] open failed:', error);
            this._forceCloseImmediate();
        }
    }

    _disableOverlayInteractivity() {
        if (this._overlay)
            this._overlay.reactive = false;
        if (this._scrollView)
            this._scrollView.reactive = false;
        if (this._cleanButton)
            this._cleanButton.reactive = false;
        if (this._homeHit)
            this._homeHit.reactive = false;
        if (this._panelCancelBtn)
            this._panelCancelBtn.reactive = false;
        for (const card of this._cards) {
            if (card.actor)
                card.actor.reactive = false;
            if (card.previewFrame)
                card.previewFrame.reactive = false;
            if (card.lockBtn)
                card.lockBtn.reactive = false;
            if (card.closeBtn)
                card.closeBtn.reactive = false;
        }
    }

    close(duration = 160) {
        if (this._state === OverlayState.CLOSED && !this._overlay && !this._grab)
            return;
        if (this._state === OverlayState.CLOSING)
            return;

        // Synchronous teardown when animations are disabled or duration <= 0
        if (!this._overlay || duration <= 0 || !this._animationsEnabled()) {
            this._forceCloseImmediate();
            return;
        }

        const seq = ++this._sessionSeq;
        this._setState(OverlayState.CLOSING);
        this._deleteKeyDown = false;

        try {
            this._disableOverlayInteractivity();
            this._cancelPointerDrag();
            this._clearTimers();
            this._disconnectWindowCreated();
            this._setPanelButtonActive(false);
        } finally {
            this._releaseModal();
        }

        const overlay = this._overlay;
        const mainColumn = this._mainColumn;
        if (!overlay || !mainColumn) {
            this._destroyOverlayActor();
            this._setState(OverlayState.CLOSED);
            return;
        }

        // Start child ease BEFORE parent overlay ease so synchronous onComplete can never touch disposed child
        mainColumn.remove_all_transitions();
        overlay.remove_all_transitions();

        mainColumn.ease({
            translation_y: 24,
            scale_x: 0.97,
            scale_y: 0.97,
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        overlay.ease({
            opacity: 0,
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (seq !== this._sessionSeq)
                    return;
                this._destroyOverlayActor();
                this._setState(OverlayState.CLOSED);
            },
        });
    }

    _forceCloseImmediate() {
        this._sessionSeq += 1;
        this._deleteKeyDown = false;
        this._dragState = null;
        this._activeTouchSlots.clear();

        try {
            this._disableOverlayInteractivity();
            this._clearTimers();
            this._disconnectWindowCreated();
            this._setPanelButtonActive(false);
            // Strictly: 1) clean children & disconnect signals, 2) release modal, 3) destroy parent overlay
            this._clearOverlayChildrenAndSignals();
            this._releaseModal();
            this._destroyOverlayParent();
        } finally {
            this._releaseModal();
            this._destroyOverlayParent();
            this._setState(OverlayState.CLOSED);
        }
    }

    _acquireModal() {
        if (this._grab)
            return true;
        if (!this._overlay)
            return false;

        try {
            const grab = Main.pushModal(this._overlay, {
                actionMode: Shell.ActionMode.POPUP,
            });
            if (!grab)
                return false;

            if (typeof grab.get_seat_state === 'function' &&
                grab.get_seat_state() !== Clutter.GrabState.ALL) {
                try {
                    Main.popModal(grab);
                } catch (popErr) {
                    console.warn('[matepad-recents] partial grab popModal warning:', popErr);
                }
                return false;
            }

            this._grab = grab;
            return true;
        } catch (error) {
            console.error('[matepad-recents] pushModal failed:', error);
            this._grab = null;
            return false;
        }
    }

    _releaseModal() {
        if (!this._grab)
            return;
        const grab = this._grab;
        this._grab = null;
        try {
            Main.popModal(grab);
        } catch (error) {
            console.warn('[matepad-recents] popModal warning:', error);
        }
    }

    _setPanelButtonActive(active) {
        if (!this._panelButton)
            return;
        if (active)
            this._panelButton.add_style_class_name('active');
        else
            this._panelButton.remove_style_class_name('active');
    }

    _clearOverlayChildrenAndSignals() {
        for (const card of this._cards)
            this._disconnectCardSignals(card);

        this._cards = [];
        this._selectedCard = null;
        this._scrollTarget = null;
        this._activeTouchSlots.clear();
        this._dragState = null;
        this._cleanBatch = null;

        if (this._wallpaperClone) {
            const clone = this._wallpaperClone;
            this._wallpaperClone = null;
            try {
                clone.source = null;
            } catch {
                // Already disposed
            }
        }
        this._backdropLayer = null;
        this._backdropScrim = null;
        this._panelCancelBtn = null;
        this._panelCancelRect = null;
        this._panelCancelState = null;

        if (this._strip) {
            const strip = this._strip;
            this._strip = null;
            try {
                strip.destroy_all_children();
            } catch {
                // Already disposed
            }
        }
        this._mainColumn = null;
        this._scrollView = null;
        this._cleanButton = null;
        this._cleanTooltip = null;
        this._homeHit = null;
        this._toastLabel = null;
    }

    _destroyOverlayParent() {
        if (this._overlay) {
            const actor = this._overlay;
            this._overlay = null;
            try {
                actor.remove_all_transitions();
                actor.destroy();
            } catch {
                // Already destroyed
            }
        }
    }

    _destroyOverlayActor() {
        this._clearOverlayChildrenAndSignals();
        this._destroyOverlayParent();
    }

    _clearTimers() {
        if (this._toastTimeoutId) {
            GLib.Source.remove(this._toastTimeoutId);
            this._toastTimeoutId = 0;
        }
        if (this._autoCloseTimeoutId) {
            GLib.Source.remove(this._autoCloseTimeoutId);
            this._autoCloseTimeoutId = 0;
        }
        for (const id of [...this._pendingCloseTimers]) {
            try {
                GLib.Source.remove(id);
            } catch {
                // Already fired
            }
        }
        this._pendingCloseTimers.clear();
        this._cleanBatch = null;
    }

    _disconnectCardSignals(cardEntry) {
        if (!cardEntry)
            return;
        if (cardEntry.unmanagedId && cardEntry.win) {
            const sigId = cardEntry.unmanagedId;
            cardEntry.unmanagedId = 0;
            try {
                cardEntry.win.disconnect(sigId);
            } catch {
                // Window already disposed
            }
        }
    }

    _connectWindowCreated() {
        this._disconnectWindowCreated();
        try {
            this._windowCreatedId = global.display.connect('window-created', (_disp, win) => {
                this._onNewWindowCreated(win);
            });
        } catch {
            this._windowCreatedId = 0;
        }
    }

    _disconnectWindowCreated() {
        if (this._windowCreatedId) {
            const id = this._windowCreatedId;
            this._windowCreatedId = 0;
            try {
                global.display.disconnect(id);
            } catch {
                // Already disconnected
            }
        }
    }

    _onNewWindowCreated(win) {
        if (this._state !== OverlayState.OPEN || !win)
            return;
        const hasPendingClose = Boolean(this._cleanBatch) || this._cards.some(c => c.pendingClose);
        if (!hasPendingClose)
            return;

        // If a dialog / save confirmation window appears while closing, immediately yield overlay
        const wType = typeof win.get_window_type === 'function' ? win.get_window_type() : Meta.WindowType.NORMAL;
        const isDialog = wType === Meta.WindowType.MODAL_DIALOG ||
            wType === Meta.WindowType.DIALOG ||
            (typeof win.is_attached_dialog === 'function' && win.is_attached_dialog());
        if (isDialog) {
            if (this._cleanBatch && !this._cleanBatch.finalized)
                this._finalizeCleanBatch(true);
            else
                this._activateWindow(win);
        }
    }

    _computeVisiblePanelButtonRect(monitor) {
        if (!monitor || monitor.inFullscreen)
            return null;

        const panelBox = Main.layoutManager?.panelBox;
        const panel = Main.panel;
        const button = this._panelButton;
        if (!panelBox || !panel || !button)
            return null;

        if (!panelBox.visible || !panel.visible || !button.visible)
            return null;

        if (panelBox.opacity === 0 || panel.opacity === 0 || button.opacity === 0)
            return null;

        if (typeof button.is_mapped === 'function' && !button.is_mapped())
            return null;

        try {
            const [stageX, stageY] = button.get_transformed_position();
            const [width, height] = button.get_transformed_size();
            return computePanelButtonOverlayRect({
                monitor,
                stageX,
                stageY,
                width,
                height,
            });
        } catch {
            return null;
        }
    }

    _isEventInsidePanelCancel(event) {
        const btn = this._panelCancelBtn;
        const rect = this._panelCancelRect;
        if (!btn || !rect)
            return false;

        try {
            const src = event.get_source?.();
            if (src && (src === btn || btn.contains(src)))
                return true;
        } catch {
            // Fall through to coordinate check
        }

        try {
            const [x, y] = event.get_coords();
            return x >= rect.stageX && x <= rect.stageX + rect.width &&
                y >= rect.stageY && y <= rect.stageY + rect.height;
        } catch {
            return false;
        }
    }

    _prepareOverlayUI() {
        this._destroyOverlayActor();

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        // Capture visible top-panel button geometry BEFORE adding our full-screen overlay.
        // In true fullscreen (monitor.inFullscreen or panel hidden), this returns null so no phantom hotspot is created.
        const panelCancelRect = this._computeVisiblePanelButtonRect(monitor);

        const scaleFactor = this._getScaleFactor();
        const overlay = new St.Widget({
            style_class: 'matepad-recents-overlay',
            reactive: true,
            can_focus: true,
            clip_to_allocation: true,
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            layout_manager: new Clutter.BinLayout(),
        });

        // Opaque blurred wallpaper backdrop covers underlying maximized/fullscreen windows
        // without ever mutating windowActor.visible or global.window_group.
        const backdropLayer = new St.Widget({
            style_class: 'matepad-recents-backdrop',
            reactive: false,
            clip_to_allocation: true,
            x_expand: true,
            y_expand: true,
            width: monitor.width,
            height: monitor.height,
            layout_manager: new Clutter.FixedLayout(),
        });

        let wallpaperClone = null;
        const bgGroup = Main.layoutManager?._backgroundGroup ?? null;
        if (bgGroup) {
            const stageW = Math.round(global.stage?.width || 0);
            const stageH = Math.round(global.stage?.height || 0);
            const bgW = Math.max(monitor.width, Math.round(bgGroup.width || 0), stageW);
            const bgH = Math.max(monitor.height, Math.round(bgGroup.height || 0), stageH);
            wallpaperClone = new Clutter.Clone({
                source: bgGroup,
                reactive: false,
                x: -monitor.x,
                y: -monitor.y,
                width: bgW,
                height: bgH,
            });
            try {
                const blur = new Shell.BlurEffect({
                    name: 'matepad-recents-bg-blur',
                    mode: Shell.BlurMode.ACTOR,
                    radius: Math.round(26 * scaleFactor),
                    brightness: 1.0,
                });
                wallpaperClone.add_effect(blur);
            } catch (error) {
                console.warn('[matepad-recents] BlurEffect unavailable, using wallpaper + tint fallback:', error);
            }
            backdropLayer.add_child(wallpaperClone);
        }

        const backdropScrim = new St.Widget({
            style_class: 'matepad-recents-scrim',
            reactive: false,
            x_expand: true,
            y_expand: true,
        });

        overlay.add_child(backdropLayer);
        overlay.add_child(backdropScrim);

        const topSpacerH = Math.max(40, Math.round(monitor.height * 0.08));
        const sampleMetrics = computeCardMetrics(monitor.width, monitor.height, 1280, 800);

        const mainColumn = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });

        mainColumn.add_child(new St.Widget({height: topSpacerH, x_expand: true}));

        const strip = new St.BoxLayout({
            style_class: 'matepad-recents-strip',
            vertical: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: `padding: 12px ${sampleMetrics.sidePadding}px;`,
        });

        const stripCenterWrapper = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        stripCenterWrapper.add_child(strip);

        const scrollView = new St.ScrollView({
            style_class: 'matepad-recents-scroll',
            x_expand: true,
            y_expand: true,
            reactive: true,
            clip_to_allocation: true,
            enable_mouse_scrolling: false,
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
            child: stripCenterWrapper,
        });
        mainColumn.add_child(scrollView);

        const bottomArea = new St.BoxLayout({
            style_class: 'matepad-recents-bottom-area',
            vertical: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
        });

        const cleanTooltip = new St.Label({
            style_class: 'matepad-recents-tooltip',
            text: '清理后台',
            x_align: Clutter.ActorAlign.CENTER,
            opacity: 0,
        });
        bottomArea.add_child(cleanTooltip);

        const cleanIconProps = {
            icon_size: 20,
        };
        if (this._icons.clean)
            cleanIconProps.gicon = this._icons.clean;
        else
            cleanIconProps.icon_name = 'user-trash-symbolic';

        const cleanButton = new St.Button({
            style_class: 'matepad-recents-clean-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
            accessible_name: '一键清理后台',
            child: new St.Icon(cleanIconProps),
        });
        cleanButton.connect('notify::hover', () => {
            cleanTooltip.remove_all_transitions();
            cleanTooltip.ease({
                opacity: cleanButton.hover ? 255 : 0,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        });
        cleanButton.connect('clicked', () => {
            this._cleanUnlockedWindows();
        });
        bottomArea.add_child(cleanButton);

        const homeHit = new St.Button({
            style_class: 'matepad-recents-home-hit',
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
            accessible_name: '返回桌面',
            child: new St.Widget({
                style_class: 'matepad-recents-home-bar',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        homeHit.connect('clicked', () => this._showDesktop());
        bottomArea.add_child(homeHit);

        mainColumn.add_child(bottomArea);
        overlay.add_child(mainColumn);

        const toastLabel = new St.Label({
            style_class: 'matepad-recents-toast',
            text: '',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            opacity: 0,
            reactive: false,
            style: `margin-top: ${Math.max(24, Math.round(topSpacerH * 0.55))}px;`,
        });
        overlay.add_child(toastLabel);

        let panelCancelBtn = null;
        let panelCancelState = null;
        if (panelCancelRect) {
            panelCancelState = {
                mouseDown: false,
                touchActive: false,
                touchSlot: null,
            };

            const panelCancelIconProps = {
                style_class: 'system-status-icon',
                icon_size: 16,
            };
            if (this._icons.panel)
                panelCancelIconProps.gicon = this._icons.panel;
            else
                panelCancelIconProps.icon_name = 'view-paged-symbolic';

            panelCancelBtn = new St.Button({
                style_class: 'matepad-recents-panel-cancel-btn active',
                reactive: true,
                can_focus: false,
                track_hover: true,
                accessible_name: '关闭多任务视图',
                x: panelCancelRect.x,
                y: panelCancelRect.y,
                width: panelCancelRect.width,
                height: panelCancelRect.height,
                child: new St.Icon(panelCancelIconProps),
            });

            panelCancelBtn.connect('button-press-event', (_actor, event) => {
                if (this._state !== OverlayState.OPEN)
                    return Clutter.EVENT_STOP;
                if (event.is_pointer_emulated?.())
                    return Clutter.EVENT_STOP;
                if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                    return Clutter.EVENT_STOP;
                panelCancelState.mouseDown = true;
                return Clutter.EVENT_STOP;
            });

            panelCancelBtn.connect('button-release-event', (_actor, event) => {
                const wasDown = panelCancelState.mouseDown;
                panelCancelState.mouseDown = false;
                if (event.is_pointer_emulated?.())
                    return Clutter.EVENT_STOP;
                if (wasDown && this._state === OverlayState.OPEN && event.get_button() === Clutter.BUTTON_PRIMARY)
                    this.close();
                return Clutter.EVENT_STOP;
            });

            panelCancelBtn.connect('touch-event', (_actor, event) => {
                const type = event.type();
                if (type === Clutter.EventType.TOUCH_BEGIN) {
                    if (this._state === OverlayState.OPEN && this._activeTouchSlots.size <= 1) {
                        panelCancelState.touchActive = true;
                        panelCancelState.touchSlot = getTouchSlot(event);
                    }
                    return Clutter.EVENT_STOP;
                }
                if (type === Clutter.EventType.TOUCH_UPDATE)
                    return Clutter.EVENT_STOP;
                if (type === Clutter.EventType.TOUCH_CANCEL) {
                    panelCancelState.touchActive = false;
                    panelCancelState.touchSlot = null;
                    return Clutter.EVENT_STOP;
                }
                if (type === Clutter.EventType.TOUCH_END) {
                    const slot = getTouchSlot(event);
                    const matched = panelCancelState.touchActive &&
                        (slot === null || panelCancelState.touchSlot === null || panelCancelState.touchSlot === slot);
                    panelCancelState.touchActive = false;
                    panelCancelState.touchSlot = null;
                    if (matched && this._state === OverlayState.OPEN)
                        this.close();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_STOP;
            });

            panelCancelBtn.connect('clicked', () => {
                if (this._state === OverlayState.OPEN)
                    this.close();
            });

            const panelCancelLayer = new St.Widget({
                reactive: false,
                x_expand: true,
                y_expand: true,
                layout_manager: new Clutter.FixedLayout(),
            });
            panelCancelLayer.add_child(panelCancelBtn);
            overlay.add_child(panelCancelLayer);
        }

        this._overlay = overlay;
        this._backdropLayer = backdropLayer;
        this._wallpaperClone = wallpaperClone;
        this._backdropScrim = backdropScrim;
        this._panelCancelBtn = panelCancelBtn;
        this._panelCancelRect = panelCancelRect;
        this._panelCancelState = panelCancelState;
        this._mainColumn = mainColumn;
        this._scrollView = scrollView;
        this._strip = strip;
        this._cleanButton = cleanButton;
        this._cleanTooltip = cleanTooltip;
        this._homeHit = homeHit;
        this._toastLabel = toastLabel;

        this._connectOverlayEvents();
        this._connectWindowCreated();
        this._populateCards(monitor);

        Main.uiGroup.add_child(overlay);
    }

    _connectOverlayEvents() {
        const overlay = this._overlay;

        overlay.connect('captured-event', (_actor, event) => {
            if (this._state !== OverlayState.OPEN)
                return Clutter.EVENT_PROPAGATE;

            const type = event.type();

            if (type === Clutter.EventType.TOUCH_BEGIN) {
                const slot = getTouchSlot(event);
                if (slot !== null)
                    this._activeTouchSlots.add(slot);
                if (this._activeTouchSlots.size > 1) {
                    if (this._dragState)
                        this._cancelPointerDrag();
                    if (this._panelCancelState) {
                        this._panelCancelState.touchActive = false;
                        this._panelCancelState.touchSlot = null;
                    }
                }
            } else if (type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL) {
                const slot = getTouchSlot(event);
                const cancelled = type === Clutter.EventType.TOUCH_CANCEL;
                if (this._panelCancelState?.touchActive &&
                    (slot === null || this._panelCancelState.touchSlot === null || this._panelCancelState.touchSlot === slot)) {
                    this._panelCancelState.touchActive = false;
                    this._panelCancelState.touchSlot = null;
                    if (slot !== null)
                        this._activeTouchSlots.delete(slot);
                    if (!cancelled && this._isEventInsidePanelCancel(event))
                        this.close();
                    return Clutter.EVENT_STOP;
                }
                const handled = this._handleDragEndEvent(event, true, slot, cancelled);
                if (slot !== null)
                    this._activeTouchSlots.delete(slot);
                if (cancelled && this._dragState?.isTouch)
                    this._cancelPointerDrag();
                if (handled)
                    return Clutter.EVENT_STOP;
                return Clutter.EVENT_PROPAGATE;
            } else if (type === Clutter.EventType.TOUCH_UPDATE) {
                const slot = getTouchSlot(event);
                if (this._dragState?.isTouch && slot !== null && this._dragState.touchSlot === slot)
                    return this._handleDragMoveEvent(event);
            } else if (type === Clutter.EventType.MOTION) {
                if (this._dragState && !this._dragState.isTouch)
                    return this._handleDragMoveEvent(event);
            } else if (type === Clutter.EventType.BUTTON_RELEASE) {
                if (this._panelCancelState?.mouseDown) {
                    this._panelCancelState.mouseDown = false;
                    if (!event.is_pointer_emulated?.() &&
                        event.get_button() === Clutter.BUTTON_PRIMARY &&
                        this._isEventInsidePanelCancel(event)) {
                        this.close();
                    }
                    return Clutter.EVENT_STOP;
                }
                if (this._dragState && !this._dragState.isTouch) {
                    const handled = this._handleDragEndEvent(event, false, null, false);
                    if (handled)
                        return Clutter.EVENT_STOP;
                }
            }

            return Clutter.EVENT_PROPAGATE;
        });

        overlay.connect('scroll-event', (_actor, event) => this._onScrollEvent(event));
        overlay.connect('key-press-event', (_actor, event) => this._onKeyPressEvent(event));
        overlay.connect('key-release-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Delete)
                this._deleteKeyDown = false;
            return Clutter.EVENT_PROPAGATE;
        });

        overlay.connect('button-press-event', (_actor, event) => {
            if (this._state !== OverlayState.OPEN)
                return Clutter.EVENT_STOP;
            if (event.is_pointer_emulated?.())
                return Clutter.EVENT_STOP;
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_STOP;
            const [x, y] = event.get_coords();
            this._beginPointerDrag({
                cardEntry: null,
                x,
                y,
                time: event.get_time(),
                isTouch: false,
                touchSlot: null,
            });
            return Clutter.EVENT_STOP;
        });

        overlay.connect('touch-event', (_actor, event) => {
            if (this._state !== OverlayState.OPEN)
                return Clutter.EVENT_STOP;
            if (event.type() === Clutter.EventType.TOUCH_BEGIN && this._activeTouchSlots.size <= 1) {
                const [x, y] = event.get_coords();
                this._beginPointerDrag({
                    cardEntry: null,
                    x,
                    y,
                    time: event.get_time(),
                    isTouch: true,
                    touchSlot: getTouchSlot(event),
                });
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _populateCards(monitor) {
        for (const card of this._cards)
            this._disconnectCardSignals(card);
        this._strip.destroy_all_children();
        this._cards = [];
        this._selectedCard = null;

        const tabList = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null);
        const actorWins = global.get_window_actors().map(a => a.meta_window).filter(Boolean);
        const windows = collectOrderedWindows(tabList, actorWins, Meta.WindowType.NORMAL);
        const tracker = Shell.WindowTracker.get_default();

        if (windows.length === 0) {
            this._renderEmptyState();
            this._updateCleanButtonState();
            return;
        }

        for (const win of windows) {
            const cardEntry = this._createCard(win, tracker, monitor);
            this._cards.push(cardEntry);
            this._strip.add_child(cardEntry.actor);

            cardEntry.unmanagedId = win.connect('unmanaged', () => {
                this._onWindowUnmanaged(cardEntry);
            });
        }

        this._updateCleanButtonState();
    }

    _renderEmptyState() {
        if (!this._strip)
            return;
        this._strip.destroy_all_children();
        const iconProps = {
            style_class: 'matepad-recents-empty-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        };
        if (this._icons.panel)
            iconProps.gicon = this._icons.panel;
        else
            iconProps.icon_name = 'view-paged-symbolic';

        this._strip.add_child(new St.Icon(iconProps));
    }

    _createCard(win, tracker, monitor) {
        const winId = win.get_id();
        const app = tracker.get_window_app(win);
        const appKey = getAppLockKey(win, app);
        const isLocked = this._lockedAppKeys.has(appKey);
        const appName = (app?.get_name() || win.get_title() || '应用').trim();

        const windowActor = win.get_compositor_private();
        const frameRect = win.get_frame_rect();
        const bufferRect = typeof win.get_buffer_rect === 'function' ? win.get_buffer_rect() : frameRect;
        const rawW = frameRect?.width || windowActor?.width || 1280;
        const rawH = frameRect?.height || windowActor?.height || 800;
        const metrics = computeCardMetrics(monitor.width, monitor.height, rawW, rawH);
        const crop = computeWindowCrop(
            frameRect,
            bufferRect,
            Math.max(1, metrics.previewWidth - 4),
            Math.max(1, metrics.previewHeight - 4)
        );

        const cardActor = new St.BoxLayout({
            style_class: 'matepad-recents-card',
            vertical: true,
            reactive: true,
            track_hover: true,
            width: metrics.previewWidth + 8,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        if (isLocked)
            cardActor.add_style_class_name('locked');

        // Header holds ONLY [icon, title, lockBtn] so lock button stays flush right and never shifts on hover
        const header = new St.BoxLayout({
            style_class: 'matepad-recents-card-header',
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        let appIcon = null;
        if (app) {
            try {
                appIcon = app.create_icon_texture(22);
            } catch {
                appIcon = null;
            }
        }
        if (!appIcon) {
            appIcon = new St.Icon({
                icon_name: 'application-x-executable-symbolic',
                icon_size: 22,
                style_class: 'matepad-recents-card-app-icon',
            });
        }
        appIcon.y_align = Clutter.ActorAlign.CENTER;
        header.add_child(appIcon);

        const titleLabel = new St.Label({
            style_class: 'matepad-recents-card-title',
            text: appName,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(titleLabel);

        const lockIcon = new St.Icon({
            icon_size: 16,
            ...(isLocked
                ? (this._icons.locked ? {gicon: this._icons.locked} : {icon_name: 'changes-prevent-symbolic'})
                : (this._icons.unlocked ? {gicon: this._icons.unlocked} : {icon_name: 'changes-allow-symbolic'})),
        });
        const lockBtn = new St.Button({
            style_class: isLocked
                ? 'matepad-recents-header-btn matepad-recents-lock-btn locked'
                : 'matepad-recents-header-btn matepad-recents-lock-btn',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: isLocked ? '解锁应用' : '锁定应用',
            child: lockIcon,
        });
        header.add_child(lockBtn);
        cardActor.add_child(header);

        // Preview stack layers the floating top-right hover × badge over the preview frame
        // without ever shifting the header lock button.
        const previewStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: metrics.previewWidth,
            height: metrics.previewHeight,
            clip_to_allocation: false,
        });

        const previewFrame = new St.Bin({
            style_class: 'matepad-recents-preview-frame',
            reactive: true,
            width: metrics.previewWidth,
            height: metrics.previewHeight,
            clip_to_allocation: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        if (windowActor && rawW > 0 && rawH > 0) {
            const clipContainer = new St.Widget({
                width: crop.clipWidth,
                height: crop.clipHeight,
                clip_to_allocation: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                layout_manager: new Clutter.FixedLayout(),
            });

            const clone = new Clutter.Clone({
                source: windowActor,
                width: crop.cloneWidth,
                height: crop.cloneHeight,
                x: crop.offsetX,
                y: crop.offsetY,
            });
            clipContainer.add_child(clone);

            try {
                const clipRadius = Math.max(0, CARD_CORNER_RADIUS_PX - 2) * this._getScaleFactor();
                const roundedEffect = new RoundedClipEffect(crop.clipWidth, crop.clipHeight, clipRadius);
                clipContainer.add_effect_with_name('rounded-clip', roundedEffect);
            } catch (error) {
                console.warn('[matepad-recents] RoundedClipEffect fallback:', error);
            }

            previewFrame.set_child(clipContainer);
        } else {
            let fallbackIcon = null;
            if (app) {
                try {
                    fallbackIcon = app.create_icon_texture(64);
                } catch {
                    fallbackIcon = null;
                }
            }
            previewFrame.set_child(fallbackIcon || new St.Icon({
                icon_name: 'application-x-executable-symbolic',
                icon_size: 64,
            }));
        }

        const closeBtn = new St.Button({
            style_class: 'matepad-recents-close-badge',
            reactive: false,
            visible: false,
            track_hover: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            opacity: 0,
            accessible_name: '关闭应用',
            child: new St.Icon({
                icon_name: 'window-close-symbolic',
                icon_size: 16,
            }),
        });

        previewStack.add_child(previewFrame);
        previewStack.add_child(closeBtn);
        cardActor.add_child(previewStack);

        const cardEntry = {
            win,
            winId,
            appKey,
            actor: cardActor,
            previewFrame,
            lockBtn,
            lockIcon,
            closeBtn,
            pendingClose: false,
            unmanagedId: 0,
        };

        const syncCloseVisibility = () => {
            if (this._state !== OverlayState.OPEN) {
                closeBtn.reactive = false;
                closeBtn.visible = false;
                return;
            }
            const showClose = Boolean(cardActor.hover || closeBtn.hover);
            closeBtn.remove_all_transitions();
            if (showClose) {
                closeBtn.visible = true;
                closeBtn.reactive = true;
                closeBtn.ease({
                    opacity: 255,
                    duration: 140,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                closeBtn.reactive = false;
                closeBtn.ease({
                    opacity: 0,
                    duration: 120,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => {
                        if (!cardActor.hover && !closeBtn.hover)
                            closeBtn.visible = false;
                    },
                });
            }
        };
        cardActor.connect('notify::hover', syncCloseVisibility);
        closeBtn.connect('notify::hover', syncCloseVisibility);

        lockBtn.connect('clicked', () => {
            if (this._state !== OverlayState.OPEN)
                return;
            this._toggleAppLock(cardEntry.appKey);
        });
        closeBtn.connect('clicked', () => {
            if (!closeBtn.reactive || !closeBtn.visible)
                return;
            this._requestCloseCard(cardEntry, false);
        });

        const isActionButtonEvent = event => {
            const src = event.get_source();
            if (!src)
                return false;
            return src === lockBtn || src === closeBtn ||
                lockBtn.contains(src) || closeBtn.contains(src);
        };

        const startCardPress = event => {
            if (this._state !== OverlayState.OPEN)
                return Clutter.EVENT_STOP;
            if (event.is_pointer_emulated?.())
                return Clutter.EVENT_STOP;
            if (isActionButtonEvent(event))
                return Clutter.EVENT_PROPAGATE;
            const btn = event.get_button();
            if (btn === Clutter.BUTTON_MIDDLE) {
                this._requestCloseCard(cardEntry, false);
                return Clutter.EVENT_STOP;
            }
            if (btn !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_STOP;

            const [x, y] = event.get_coords();
            this._beginPointerDrag({
                cardEntry,
                x,
                y,
                time: event.get_time(),
                isTouch: false,
                touchSlot: null,
            });
            return Clutter.EVENT_STOP;
        };

        const startCardTouch = event => {
            if (this._state !== OverlayState.OPEN)
                return Clutter.EVENT_STOP;
            if (isActionButtonEvent(event))
                return Clutter.EVENT_PROPAGATE;
            if (event.type() === Clutter.EventType.TOUCH_BEGIN && this._activeTouchSlots.size <= 1) {
                const [x, y] = event.get_coords();
                this._beginPointerDrag({
                    cardEntry,
                    x,
                    y,
                    time: event.get_time(),
                    isTouch: true,
                    touchSlot: getTouchSlot(event),
                });
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        };

        previewFrame.connect('button-press-event', (_a, ev) => startCardPress(ev));
        previewFrame.connect('touch-event', (_a, ev) => startCardTouch(ev));
        cardActor.connect('button-press-event', (_a, ev) => startCardPress(ev));
        cardActor.connect('touch-event', (_a, ev) => startCardTouch(ev));

        return cardEntry;
    }

    _refreshAllCardLockVisuals() {
        for (const entry of this._cards) {
            const isLocked = this._lockedAppKeys.has(entry.appKey);
            if (isLocked) {
                entry.actor.add_style_class_name('locked');
                entry.lockBtn.add_style_class_name('locked');
                entry.lockBtn.accessible_name = '解锁应用';
                if (this._icons.locked)
                    entry.lockIcon.gicon = this._icons.locked;
                else
                    entry.lockIcon.icon_name = 'changes-prevent-symbolic';
            } else {
                entry.actor.remove_style_class_name('locked');
                entry.lockBtn.remove_style_class_name('locked');
                entry.lockBtn.accessible_name = '锁定应用';
                if (this._icons.unlocked)
                    entry.lockIcon.gicon = this._icons.unlocked;
                else
                    entry.lockIcon.icon_name = 'changes-allow-symbolic';
            }
        }
    }

    _toggleAppLock(appKey) {
        if (!appKey || this._state !== OverlayState.OPEN || !this._grab)
            return;

        if (this._lockedAppKeys.has(appKey))
            this._lockedAppKeys.delete(appKey);
        else
            this._lockedAppKeys.add(appKey);

        try {
            this._settings?.set_strv(SETTING_LOCKED_APPS, [...this._lockedAppKeys]);
        } catch (error) {
            console.warn('[matepad-recents] failed to persist locked-app-ids:', error);
        }

        this._refreshAllCardLockVisuals();
        this._updateCleanButtonState();
    }

    _beginPointerDrag({cardEntry, x, y, time, isTouch, touchSlot}) {
        const adj = this._scrollView?.hadjustment;
        if (adj) {
            adj.remove_transition('value');
            this._scrollTarget = null;
        }
        this._dragState = {
            cardEntry,
            startX: x,
            startY: y,
            lastX: x,
            lastTime: time,
            startTime: time,
            velocityX: 0,
            startScroll: adj ? adj.value : 0,
            axis: null,
            isTouch,
            touchSlot,
        };
    }

    _handleDragMoveEvent(event) {
        const state = this._dragState;
        if (!state)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        const time = event.get_time();
        const dx = x - state.startX;
        const dy = y - state.startY;
        const dt = Math.max(1, time - state.lastTime);
        state.velocityX = (x - state.lastX) / dt;
        state.lastX = x;
        state.lastTime = time;

        if (!state.axis) {
            state.axis = resolveDragAxis(dx, dy, Boolean(state.cardEntry), this._getScaleFactor());
            if (!state.axis)
                return Clutter.EVENT_PROPAGATE;
        }

        if (state.axis === 'x') {
            const adj = this._scrollView?.hadjustment;
            if (adj) {
                const maxVal = Math.max(0, adj.upper - adj.page_size);
                adj.value = clamp(state.startScroll - dx, 0, maxVal);
            }
            return Clutter.EVENT_STOP;
        }

        if (state.axis === 'y' && state.cardEntry && !state.cardEntry.pendingClose) {
            const cardActor = state.cardEntry.actor;
            const translateY = dy < 0 ? dy : dy * 0.2;
            cardActor.translation_y = translateY;
            const fade = clamp(1 - Math.abs(Math.min(0, translateY)) / 260, 0.35, 1);
            cardActor.opacity = Math.round(255 * fade);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _handleDragEndEvent(event, isTouch, touchSlot, cancelled) {
        const state = this._dragState;
        if (!state)
            return false;
        if (state.isTouch !== isTouch)
            return false;
        if (isTouch && touchSlot !== null && state.touchSlot !== touchSlot)
            return false;

        this._dragState = null;

        const [_x, y] = event.get_coords();
        const dy = y - state.startY;
        const durationMs = Math.max(1, event.get_time() - state.startTime);

        if (cancelled) {
            if (state.cardEntry && !state.cardEntry.pendingClose && state.cardEntry.actor.get_parent())
                this._springCardBack(state.cardEntry.actor);
            return false;
        }

        if (state.axis === null) {
            if (state.cardEntry) {
                this._activateWindow(state.cardEntry.win);
            } else {
                this._showDesktop();
            }
            return true;
        }

        if (state.axis === 'y' && state.cardEntry && !state.cardEntry.pendingClose) {
            if (shouldDismissCardOnRelease(dy, durationMs, this._getScaleFactor())) {
                this._requestCloseCard(state.cardEntry, true);
            } else if (state.cardEntry.actor.get_parent()) {
                this._springCardBack(state.cardEntry.actor);
            }
            return true;
        }

        if (state.axis === 'x') {
            const adj = this._scrollView?.hadjustment;
            if (adj && Math.abs(state.velocityX) > 0.18) {
                const maxVal = Math.max(0, adj.upper - adj.page_size);
                const glide = -state.velocityX * 220;
                const target = clamp(adj.value + glide, 0, maxVal);
                adj.remove_transition('value');
                adj.ease(target, {
                    duration: 240,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }
            return true;
        }

        return false;
    }

    _cancelPointerDrag() {
        const state = this._dragState;
        this._dragState = null;
        if (state?.cardEntry && !state.cardEntry.pendingClose && state.cardEntry.actor?.get_parent())
            this._springCardBack(state.cardEntry.actor);
    }

    _springCardBack(cardActor) {
        if (!cardActor || !cardActor.get_parent())
            return;
        cardActor.remove_all_transitions();
        cardActor.ease({
            translation_y: 0,
            opacity: 255,
            duration: 210,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
    }

    _onScrollEvent(event) {
        if (this._state !== OverlayState.OPEN)
            return Clutter.EVENT_STOP;

        const adj = this._scrollView?.hadjustment;
        if (!adj)
            return Clutter.EVENT_STOP;

        const maxVal = Math.max(0, adj.upper - adj.page_size);
        if (maxVal <= 0)
            return Clutter.EVENT_STOP;

        const dir = event.get_scroll_direction();
        const step = WHEEL_STEP_PX * this._getScaleFactor();
        let deltaPx = 0;

        if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) {
            deltaPx = -step;
        } else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) {
            deltaPx = step;
        } else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            const dominant = Math.abs(dx) > Math.abs(dy) ? dx : dy;
            if (dominant === 0)
                return Clutter.EVENT_STOP;
            adj.remove_transition('value');
            this._scrollTarget = null;
            adj.value = clamp(adj.value + dominant * 96 * this._getScaleFactor(), 0, maxVal);
            return Clutter.EVENT_STOP;
        } else {
            return Clutter.EVENT_STOP;
        }

        const base = this._scrollTarget !== null ? this._scrollTarget : adj.value;
        const target = clamp(base + deltaPx, 0, maxVal);
        this._scrollTarget = target;

        adj.remove_transition('value');
        adj.ease(target, {
            duration: 170,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (Math.abs(adj.value - target) < 2)
                    this._scrollTarget = null;
            },
        });

        return Clutter.EVENT_STOP;
    }

    _getSelectedIndex() {
        if (!this._selectedCard)
            return -1;
        return this._cards.indexOf(this._selectedCard);
    }

    _setSelectedCard(cardEntry, scrollIntoView) {
        const target = (cardEntry && this._cards.includes(cardEntry)) ? cardEntry : null;
        this._selectedCard = target;

        // Enforce strict invariant: at most ONE card is ever highlighted
        for (const entry of this._cards) {
            if (entry === target)
                entry.actor.add_style_class_name('selected');
            else
                entry.actor.remove_style_class_name('selected');
        }

        if (target && scrollIntoView)
            this._scrollCardIntoView(target.actor);
    }

    _onKeyPressEvent(event) {
        if (this._state !== OverlayState.OPEN || !this._grab)
            return Clutter.EVENT_PROPAGATE;

        const sym = event.get_key_symbol();

        if (sym === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }

        if (this._cards.length === 0)
            return Clutter.EVENT_PROPAGATE;

        if (sym === Clutter.KEY_Left) {
            const idx = this._getSelectedIndex();
            const next = idx <= 0 ? this._cards.length - 1 : idx - 1;
            this._setSelectedCard(this._cards[next], true);
            return Clutter.EVENT_STOP;
        }

        if (sym === Clutter.KEY_Right) {
            const idx = this._getSelectedIndex();
            const next = idx < 0 || idx >= this._cards.length - 1 ? 0 : idx + 1;
            this._setSelectedCard(this._cards[next], true);
            return Clutter.EVENT_STOP;
        }

        if (sym === Clutter.KEY_Home) {
            this._setSelectedCard(this._cards[0], true);
            return Clutter.EVENT_STOP;
        }

        if (sym === Clutter.KEY_End) {
            this._setSelectedCard(this._cards[this._cards.length - 1], true);
            return Clutter.EVENT_STOP;
        }

        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter || sym === Clutter.KEY_space) {
            const selected = this._selectedCard;
            if (selected && this._cards.includes(selected) && !selected.pendingClose)
                this._activateWindow(selected.win);
            return Clutter.EVENT_STOP;
        }

        if (sym === Clutter.KEY_Delete) {
            const flags = typeof event.get_flags === 'function' ? event.get_flags() : 0;
            const isRepeat = Boolean(flags & REPEAT_EVENT_FLAG);
            const mods = event.get_state() & DELETE_DISALLOWED_MODS;
            const selected = (this._selectedCard && this._cards.includes(this._selectedCard))
                ? this._selectedCard : null;
            const isLocked = Boolean(selected && this._lockedAppKeys.has(selected.appKey));

            const accepted = shouldAcceptDeleteKey({
                hasSelectedCard: Boolean(selected),
                isRepeat,
                deleteAlreadyDown: this._deleteKeyDown,
                hasModifiers: mods !== 0,
                isLocked,
            });
            this._deleteKeyDown = true;

            if (!accepted) {
                if (selected && isLocked && mods === 0 && !isRepeat)
                    this._showToast('该应用已锁定，请先解锁');
                return Clutter.EVENT_STOP;
            }

            this._requestCloseCard(selected, false);
            return Clutter.EVENT_STOP;
        }

        if (sym === Clutter.KEY_l || sym === Clutter.KEY_L) {
            const selected = this._selectedCard;
            if (selected && this._cards.includes(selected) && !selected.pendingClose)
                this._toggleAppLock(selected.appKey);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _scrollCardIntoView(cardActor) {
        const adj = this._scrollView?.hadjustment;
        if (!adj || !cardActor)
            return;

        const maxVal = Math.max(0, adj.upper - adj.page_size);
        if (maxVal <= 0)
            return;

        const box = cardActor.get_allocation_box();
        const cardCenter = (box.x1 + box.x2) / 2;
        const target = clamp(cardCenter - adj.page_size / 2, 0, maxVal);

        this._scrollTarget = target;
        adj.remove_transition('value');
        adj.ease(target, {
            duration: 180,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                this._scrollTarget = null;
            },
        });
    }

    _showDesktop(duration = 160) {
        if (this._state !== OverlayState.OPEN || !this._grab)
            return [];

        const activeWorkspace = global.workspace_manager?.get_active_workspace?.() ?? null;
        const workspaceWins = activeWorkspace && typeof activeWorkspace.list_windows === 'function'
            ? activeWorkspace.list_windows()
            : [];
        const targets = collectShowDesktopTargets(workspaceWins, Meta.WindowType.NORMAL);

        // Release modal and start fade-out FIRST while our opaque blurred wallpaper still covers
        // the screen at opacity=255, then minimize eligible windows behind it so the clean desktop
        // and dock emerge with zero flash.
        this.close(duration);

        const minimized = [];
        for (const win of targets) {
            try {
                win.minimize();
                minimized.push(win);
            } catch (error) {
                console.warn('[matepad-recents] showDesktop minimize failed:', error);
            }
        }
        return minimized;
    }

    _activateWindow(win) {
        if (!win) {
            this.close();
            return;
        }

        const timestamp = global.get_current_time();
        this.close(130);

        try {
            if (win.minimized)
                win.unminimize();
            const ws = typeof win.get_workspace === 'function' ? win.get_workspace() : null;
            if (ws)
                ws.activate_with_focus(win, timestamp);
            else
                Main.activateWindow(win, timestamp);
        } catch (error) {
            console.warn('[matepad-recents] activateWindow failed:', error);
        }
    }

    // Unified close gate shared by swipe-up, hover ×, middle-click, and Delete
    _requestCloseCard(cardEntry, fromSwipe) {
        const gate = evaluateCloseGate({
            isOpen: this._state === OverlayState.OPEN,
            hasGrab: this._grab !== null,
            inCardList: Boolean(cardEntry && this._cards.includes(cardEntry)),
            pendingClose: Boolean(cardEntry?.pendingClose),
            win: cardEntry?.win,
            appKey: cardEntry?.appKey,
            lockedAppKeys: this._lockedAppKeys,
            normalWindowType: Meta.WindowType.NORMAL,
            modalDialogType: Meta.WindowType.MODAL_DIALOG,
        });

        if (!gate.allowed) {
            if (gate.reason === 'locked') {
                if (cardEntry?.actor?.get_parent())
                    this._springCardBack(cardEntry.actor);
                this._showToast('该应用已锁定，请先解锁');
            } else if (gate.reason === 'modal-dialog') {
                if (cardEntry?.actor?.get_parent())
                    this._springCardBack(cardEntry.actor);
                this._activateWindow(cardEntry.win);
            } else if (gate.reason === 'cannot-close') {
                if (cardEntry?.actor?.get_parent())
                    this._springCardBack(cardEntry.actor);
            } else if (gate.reason === 'ineligible' && cardEntry) {
                this._onWindowUnmanaged(cardEntry);
            }
            return false;
        }

        cardEntry.pendingClose = true;

        const actor = cardEntry.actor;
        if (actor && actor.get_parent()) {
            actor.remove_all_transitions();
            actor.ease({
                translation_y: fromSwipe ? -96 : -28,
                opacity: 140,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }

        const seq = this._sessionSeq;
        try {
            cardEntry.win.delete(global.get_current_time());
        } catch (error) {
            console.warn('[matepad-recents] window delete failed:', error);
        }

        if (!this._cards.includes(cardEntry))
            return true;

        // If window did not close immediately (may show save confirmation dialog), proactively yield overlay
        const timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_SETTLE_TIMEOUT_MS, () => {
            this._pendingCloseTimers.delete(timerId);
            if (seq !== this._sessionSeq || !this._cards.includes(cardEntry))
                return GLib.SOURCE_REMOVE;

            cardEntry.pendingClose = false;
            if (cardEntry.actor?.get_parent())
                this._springCardBack(cardEntry.actor);
            this._activateWindow(cardEntry.win);
            return GLib.SOURCE_REMOVE;
        });
        this._pendingCloseTimers.add(timerId);
        return true;
    }

    _onWindowUnmanaged(cardEntry) {
        if (this._dragState?.cardEntry === cardEntry)
            this._dragState = null;

        this._disconnectCardSignals(cardEntry);

        const idx = this._cards.indexOf(cardEntry);
        if (idx < 0)
            return;

        this._cards.splice(idx, 1);

        // Object-level selection: if the selected card itself disappeared, clear selection completely
        if (this._selectedCard === cardEntry)
            this._setSelectedCard(null, false);

        let handledByCleanBatch = false;
        if (this._cleanBatch && this._cleanBatch.pending.has(cardEntry)) {
            handledByCleanBatch = true;
            this._cleanBatch.pending.delete(cardEntry);
            this._cleanBatch.closedCount += 1;
            if (this._cleanBatch.pending.size === 0)
                this._finalizeCleanBatch(false);
        }

        if (cardEntry.actor && cardEntry.actor.get_parent()) {
            try {
                cardEntry.actor.remove_all_transitions();
                cardEntry.actor.destroy();
            } catch {
                // Already disposed
            }
        }

        if (!this._overlay || this._state !== OverlayState.OPEN)
            return;

        this._updateCleanButtonState();

        if (this._cards.length === 0) {
            this._selectedCard = null;
            this._renderEmptyState();
            if (!handledByCleanBatch)
                this._scheduleAutoClose(220);
        }
    }

    _cleanUnlockedWindows() {
        // Strictly reject if not OPEN, no grab, or a previous clean batch is still in progress
        if (this._state !== OverlayState.OPEN || !this._grab || this._cleanBatch)
            return;

        const targets = [];
        let lockedCount = 0;
        const blockingModalCards = [];

        for (const entry of [...this._cards]) {
            if (entry.pendingClose)
                continue;
            const gate = evaluateCloseGate({
                isOpen: true,
                hasGrab: true,
                inCardList: true,
                pendingClose: false,
                win: entry.win,
                appKey: entry.appKey,
                lockedAppKeys: this._lockedAppKeys,
                normalWindowType: Meta.WindowType.NORMAL,
                modalDialogType: Meta.WindowType.MODAL_DIALOG,
            });
            if (gate.allowed) {
                targets.push(entry);
            } else if (gate.reason === 'locked') {
                lockedCount += 1;
            } else if (gate.reason === 'modal-dialog') {
                blockingModalCards.push(entry);
            }
        }

        if (targets.length === 0) {
            if (blockingModalCards.length > 0) {
                const msg = formatCleanToast(0, lockedCount, blockingModalCards.length);
                this._lastCleanSummary = {
                    closedCount: 0,
                    lockedCount,
                    pendingCount: blockingModalCards.length,
                    toast: msg,
                };
                this._activateWindow(blockingModalCards[0].win);
                return;
            }
            const msg = formatCleanToast(0, lockedCount, 0);
            this._lastCleanSummary = {closedCount: 0, lockedCount, pendingCount: 0, toast: msg};
            this._showToast(msg);
            this._updateCleanButtonState();
            return;
        }

        const seq = this._sessionSeq;
        const batch = {
            seq,
            pending: new Set(targets),
            blockingModalCards,
            closedCount: 0,
            lockedCount,
            finalized: false,
            timerId: 0,
        };
        this._cleanBatch = batch;
        this._updateCleanButtonState();

        const timestamp = global.get_current_time();
        for (const entry of targets) {
            entry.pendingClose = true;
            if (entry.actor?.get_parent()) {
                entry.actor.remove_all_transitions();
                entry.actor.ease({
                    translation_y: -32,
                    opacity: 145,
                    duration: 150,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
            try {
                entry.win.delete(timestamp);
            } catch (error) {
                console.warn('[matepad-recents] clean delete failed:', error);
            }
        }

        if (batch.finalized)
            return;

        batch.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_SETTLE_TIMEOUT_MS, () => {
            this._pendingCloseTimers.delete(batch.timerId);
            batch.timerId = 0;
            if (seq === this._sessionSeq && this._cleanBatch === batch && !batch.finalized)
                this._finalizeCleanBatch(false);
            return GLib.SOURCE_REMOVE;
        });
        this._pendingCloseTimers.add(batch.timerId);
    }

    _finalizeCleanBatch(forceYield = false) {
        const batch = this._cleanBatch;
        if (!batch || batch.finalized)
            return;
        batch.finalized = true;

        if (batch.timerId) {
            this._pendingCloseTimers.delete(batch.timerId);
            try {
                GLib.Source.remove(batch.timerId);
            } catch {
                // Already removed
            }
            batch.timerId = 0;
        }
        this._cleanBatch = null;

        const survivors = [];
        for (const entry of [...batch.pending]) {
            entry.pendingClose = false;
            if (!this._cards.includes(entry))
                continue;
            survivors.push(entry);
            if (entry.actor?.get_parent())
                this._springCardBack(entry.actor);
        }
        batch.pending.clear();

        // Also account for any pre-existing or newly attached blocking modal-dialog windows
        const liveModalCards = [];
        const modalSeen = new Set();
        for (const entry of [...(batch.blockingModalCards || []), ...this._cards]) {
            if (modalSeen.has(entry) || !this._cards.includes(entry))
                continue;
            if (hasBlockingModalDialog(entry.win, Meta.WindowType.MODAL_DIALOG)) {
                modalSeen.add(entry);
                liveModalCards.push(entry);
            }
        }
        const awaitingSet = new Set([...survivors, ...liveModalCards]);
        const pendingCount = awaitingSet.size;

        const toast = formatCleanToast(batch.closedCount, batch.lockedCount, pendingCount);
        this._lastCleanSummary = {
            closedCount: batch.closedCount,
            lockedCount: batch.lockedCount,
            pendingCount,
            toast,
        };

        this._updateCleanButtonState();

        // Proactively yield overlay whenever any target refused close OR any blocking modal dialog exists
        if (forceYield || pendingCount > 0) {
            const focusTarget = liveModalCards[0] || survivors[0];
            if (focusTarget)
                this._activateWindow(focusTarget.win);
            else
                this.close();
            return;
        }

        if (this._overlay && this._state === OverlayState.OPEN) {
            this._showToast(toast);
            if (this._cards.length === 0)
                this._scheduleAutoClose(520);
        }
    }

    _updateCleanButtonState() {
        if (!this._cleanButton)
            return;
        const canClean = this._state === OverlayState.OPEN &&
            !this._cleanBatch &&
            this._cards.some(c => !c.pendingClose && !this._lockedAppKeys.has(c.appKey));
        this._cleanButton.reactive = canClean;
        this._cleanButton.can_focus = canClean;
        if (canClean)
            this._cleanButton.remove_style_pseudo_class('insensitive');
        else
            this._cleanButton.add_style_pseudo_class('insensitive');
    }

    _showToast(message) {
        if (!this._toastLabel)
            return;

        if (this._toastTimeoutId) {
            GLib.Source.remove(this._toastTimeoutId);
            this._toastTimeoutId = 0;
        }

        this._toastLabel.text = message;
        this._toastLabel.remove_all_transitions();
        this._toastLabel.ease({
            opacity: 255,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        this._toastTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOAST_DURATION_MS, () => {
            this._toastTimeoutId = 0;
            if (this._toastLabel) {
                this._toastLabel.ease({
                    opacity: 0,
                    duration: 220,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleAutoClose(delayMs) {
        if (this._autoCloseTimeoutId) {
            GLib.Source.remove(this._autoCloseTimeoutId);
            this._autoCloseTimeoutId = 0;
        }
        const seq = this._sessionSeq;
        this._autoCloseTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._autoCloseTimeoutId = 0;
            if (seq === this._sessionSeq && this._state === OverlayState.OPEN && this._cards.length === 0)
                this.close();
            return GLib.SOURCE_REMOVE;
        });
    }
}
