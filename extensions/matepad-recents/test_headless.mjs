import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(`SELFTEST FAILED: ${msg}`);
}

function sleepMs(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function countSelectedCards(obj) {
    return obj._cards.filter(c => c.actor.has_style_class_name('selected')).length;
}

export default class RecentsSelfTest extends Extension {
    enable() {
        this._tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            this._tid = 0;
            this._run().catch(e => {
                print(`SELFTEST_ERROR: ${e.message}\n${e.stack}`);
            }).finally(() => {
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    global.context.terminate();
                    return GLib.SOURCE_REMOVE;
                });
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    disable() {
        if (this._tid) {
            GLib.Source.remove(this._tid);
            this._tid = 0;
        }
    }

    async _run() {
        const metaExt = Main.extensionManager.lookup('matepad-recents@matepad11.local');
        const obj = Extension.lookupByUUID('matepad-recents@matepad11.local');
        assert(metaExt && obj, `matepad-recents not loaded (state=${metaExt?.state}, err=${metaExt?.error})`);

        // 1. Panel icon position (immediately left of keyboard / quickSettings in rightBox), keybinding, startup Overview coordination
        const rightChildren = Main.panel._rightBox.get_children();
        const btnIdx = rightChildren.indexOf(obj._panelButton.container);
        assert(btnIdx >= 0, 'panelButton container must be in Main.panel._rightBox');
        const expectedAnchor =
            (Main.panel.statusArea['keyboard']?.container?.get_parent() === Main.panel._rightBox
                ? Main.panel.statusArea['keyboard'].container
                : null) ??
            (Main.panel.statusArea['quickSettings']?.container?.get_parent() === Main.panel._rightBox
                ? Main.panel.statusArea['quickSettings'].container
                : null);
        if (expectedAnchor) {
            const anchorIdx = rightChildren.indexOf(expectedAnchor);
            assert(anchorIdx === btnIdx + 1,
                `panelButton must sit directly left of anchor (btnIdx=${btnIdx}, anchorIdx=${anchorIdx})`);
        }
        assert(obj._keybindingActive === true, 'Super+c keybinding must succeed (action !== NONE)');

        if (Main.overview.visible) {
            assert(Main.overview._swipeTracker.enabled === true, 'overview swipeTracker must remain enabled while Overview visible');
            await new Promise(resolve => {
                const hid = Main.overview.connect('hidden', () => {
                    Main.overview.disconnect(hid);
                    resolve();
                });
                Main.overview.hide();
            });
        }
        assert(Main.overview.visible === false, 'Overview hidden before desktop tests');
        assert(Main.overview._swipeTracker.enabled === false, 'overview swipeTracker paused on desktop');
        assert(obj._closeSwipeTracker.enabled === false, 'POPUP closeSwipeTracker disabled while closed');
        assert(Main.modalCount === 0, 'initial modalCount must be 0');
        print('PASS_1_INIT_PANEL_KEY_SWIPE');

        const deletedIds = [];
        const unmanagedCbs = new Map();
        const mkFakeWin = (id, wmClass, appId, opts = {}) => {
            const w = opts.w ?? 1280;
            const h = opts.h ?? 800;
            const modalDialog = Boolean(opts.modalDialog);
            const closeImmediately = Boolean(opts.closeImmediately);
            const actor = new St.Widget({width: w + 24, height: h + 24, visible: true});
            actor.show();
            const winObj = {
                _actor: actor,
                customJS_ding: opts.customJS_ding ?? null,
                minimizeCount: 0,
                get_id: () => id,
                get_window_type: () => opts.windowType ?? Meta.WindowType.NORMAL,
                is_skip_taskbar: () => Boolean(opts.skipTaskbar),
                is_override_redirect: () => Boolean(opts.overrideRedirect),
                get_wm_class: () => wmClass,
                get_wm_class_instance: () => wmClass,
                get_gtk_application_id: () => appId,
                get_title: () => wmClass,
                get_compositor_private: () => actor,
                get_frame_rect: () => ({x: 12, y: 12, width: w, height: h}),
                get_buffer_rect: () => ({x: 0, y: 0, width: w + 24, height: h + 24}),
                get_user_time: () => 1000 + id,
                can_close: () => opts.canClose ?? true,
                can_minimize: () => opts.canMinimize ?? true,
                minimized: Boolean(opts.minimized),
                minimize: () => {
                    winObj.minimizeCount += 1;
                    winObj.minimized = true;
                },
                unminimize: () => {
                    winObj.minimized = false;
                },
                get_workspace: () => ({activate_with_focus: () => {}}),
                foreach_transient: fn => {
                    if (modalDialog) {
                        fn({
                            get_window_type: () => Meta.WindowType.MODAL_DIALOG,
                            is_attached_dialog: () => true,
                            modal: true,
                        });
                    }
                },
                delete: () => {
                    deletedIds.push(id);
                    if (closeImmediately) {
                        const cb = unmanagedCbs.get(id);
                        if (cb)
                            cb();
                    }
                },
                connect: (sig, cb) => {
                    if (sig === 'unmanaged')
                        unmanagedCbs.set(id, cb);
                    return id * 10;
                },
                disconnect: () => {
                    unmanagedCbs.delete(id);
                },
            };
            return winObj;
        };

        let activeWins = [];
        const origTabList = global.display.get_tab_list;
        const origActors = global.get_window_actors;
        const tracker = Shell.WindowTracker.get_default();
        const origGetApp = tracker.get_window_app;
        global.display.get_tab_list = () => activeWins;
        global.get_window_actors = () => [];
        tracker.get_window_app = win => ({
            get_id: () => `${win.get_gtk_application_id()}.desktop`,
            get_name: () => win.get_title(),
            create_icon_texture: size => new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: size}),
        });

        const REPEAT_FLAG = Clutter.EventFlags.FLAG_REPEATED ?? 4;
        const mkKeyEv = (sym, state = 0, flags = 0) => ({
            get_key_symbol: () => sym,
            get_state: () => state,
            get_flags: () => flags,
        });

        try {
            // 2. Open with 4 windows: check BlurEffect, RoundedClipEffect, floating hidden ×, St.Adjustment scroll
            const w1 = mkFakeWin(1, 'Alpha', 'org.example.alpha');
            const w2 = mkFakeWin(2, 'Beta', 'org.example.beta');
            const w3 = mkFakeWin(3, 'Coding', 'com.example.coding');
            const w4 = mkFakeWin(4, 'Delta', 'org.example.delta');
            activeWins = [w1, w2, w3, w4];

            obj.open();
            assert(Main.modalCount === 1, 'modalCount=1 after open');
            assert(obj._closeSwipeTracker.enabled === true, 'POPUP closeSwipeTracker enabled while OPEN');
            assert(obj._cards.length === 4, '4 cards populated (incl Coding)');
            assert(countSelectedCards(obj) === 0 && obj._selectedCard === null, '0 selected on open');
            assert(obj._backdropLayer !== null && obj._wallpaperClone !== null, 'opaque wallpaper backdrop created');
            assert(obj._wallpaperClone.source === Main.layoutManager._backgroundGroup, 'wallpaperClone tracks _backgroundGroup');
            assert(obj._wallpaperClone.get_effect('matepad-recents-bg-blur') !== null, 'BlurEffect attached to wallpaperClone');
            // [Blocker-1] Verify cleanButton is immediately clickable after normal open()
            assert(
                obj._cleanButton.reactive === true &&
                obj._cleanButton.can_focus === true &&
                !obj._cleanButton.has_style_pseudo_class('insensitive'),
                'cleanButton must be active & clickable immediately after open()'
            );

            const c0 = obj._cards[0];
            assert(c0.closeBtn.reactive === false && c0.closeBtn.visible === false, 'floating × badge hidden & non-reactive');
            const clipWidget = c0.previewFrame.get_child();
            const rEff = clipWidget.get_effect('rounded-clip');
            assert(rEff !== null && rEff._sizeLoc >= 0 && rEff._radiusLoc >= 0, 'RoundedClipEffect compiled on Adreno EGL');

            const adj = obj._scrollView.hadjustment;
            adj.set_values(0, 0, 2400, 100, 500, 1464);
            assert(obj._onScrollEvent({get_scroll_direction: () => Clutter.ScrollDirection.DOWN, get_scroll_delta: () => [0, 1]}) === Clutter.EVENT_STOP, 'wheel scroll OK');
            assert(obj._onScrollEvent({get_scroll_direction: () => Clutter.ScrollDirection.SMOOTH, get_scroll_delta: () => [0, 1]}) === Clutter.EVENT_STOP, 'smooth scroll OK');
            print('PASS_2_OPEN_BLUR_GLSL_SCROLL');

            // 3. [P1-1] Object-level selection: 4 windows, select 3rd (Coding), remove 1st (Alpha) => still max 1 highlight, Delete hits 3rd!
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Right)); // idx 0 (Alpha)
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Right)); // idx 1 (Beta)
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Right)); // idx 2 (Coding)
            assert(obj._selectedCard.winId === 3 && countSelectedCards(obj) === 1, 'card 3 (Coding) uniquely selected');

            // Window 1 (Alpha) closes externally while card 3 is selected
            unmanagedCbs.get(1)();
            assert(obj._cards.length === 3, '3 cards remain after Alpha closed');
            assert(countSelectedCards(obj) === 1 && obj._selectedCard.winId === 3, 'Coding remains solely highlighted after Alpha vanished');

            // First-event FLAG_REPEATED must be rejected even before any prior Delete press
            obj._deleteKeyDown = false;
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Delete, 0, REPEAT_FLAG));
            assert(deletedIds.length === 0, 'first-event FLAG_REPEATED Delete rejected');
            obj._deleteKeyDown = false;

            // Super+Delete (both MOD4_MASK=64 and SUPER_MASK) must be rejected
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Delete, Clutter.ModifierType.MOD4_MASK));
            obj._deleteKeyDown = false;
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Delete, Clutter.ModifierType.SUPER_MASK));
            obj._deleteKeyDown = false;
            assert(deletedIds.length === 0, 'Super/Mod4+Delete rejected');

            // BackSpace & unhandled keys propagate
            assert(obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_BackSpace)) === Clutter.EVENT_PROPAGATE, 'BackSpace propagates');
            assert(obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_a)) === Clutter.EVENT_PROPAGATE, 'unhandled key propagates');

            // Clean Delete hits card 3 (Coding) specifically, and held Delete fires strictly once
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Delete));
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Delete));
            assert(deletedIds.length === 1 && deletedIds[0] === 3, 'Delete targeted Coding (id=3) strictly once');
            obj._deleteKeyDown = false;

            // Now card 3 (selected card itself) disappears via unmanaged => selection MUST be cleared completely
            unmanagedCbs.get(3)();
            assert(obj._selectedCard === null && countSelectedCards(obj) === 0, 'selected card unmanaged clears selection');

            // Pressing Delete after selected card disappeared must NOT delete any remaining card
            const beforeUnselectedDel = deletedIds.length;
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Delete));
            obj._deleteKeyDown = false;
            assert(deletedIds.length === beforeUnselectedDel, 'Delete after selection cleared must not close any window');
            obj.close(0);
            print('PASS_3_OBJECT_SELECTION_REPEAT_SUPER_DELETE');

            // 4. [P1-2] Unified close gate blocks locked app across swipe-up / × / middle-click / Delete,
            //    and blocks modal-dialog window across all close entries (no win.delete sent!)
            deletedIds.length = 0;
            const ff1 = mkFakeWin(11, 'Firefox-1', 'org.mozilla.firefox');
            const ff2 = mkFakeWin(12, 'Firefox-2', 'org.mozilla.firefox');
            const modalW = mkFakeWin(13, 'UnsavedDoc', 'org.gnome.TextEditor', {modalDialog: true});
            activeWins = [ff1, ff2, modalW];
            obj.open();

            // Lock Firefox (app-level locks BOTH ff1 and ff2 and persists to GSettings)
            obj._toggleAppLock(obj._cards[0].appKey);
            assert(obj._cards[0].actor.has_style_class_name('locked') && obj._cards[1].actor.has_style_class_name('locked'), 'both Firefox windows locked');
            assert(obj._settings.get_strv('locked-app-ids').includes(obj._cards[0].appKey), 'lock persisted to GSettings');

            // Attempt swipe-up close on locked ff1 => blocked, no win.delete!
            obj._requestCloseCard(obj._cards[0], true);
            // Attempt × / middle-click close on locked ff2 => blocked, no win.delete!
            obj._requestCloseCard(obj._cards[1], false);
            // Attempt Delete on locked ff1 => blocked!
            obj._setSelectedCard(obj._cards[0], false);
            obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Delete));
            obj._deleteKeyDown = false;
            assert(deletedIds.length === 0, 'locked windows blocked on swipe/x/middle/Delete');

            // Attempt close on modal-dialog window => blocked (no win.delete!) and yields overlay!
            obj._requestCloseCard(obj._cards[2], false);
            assert(deletedIds.length === 0, 'modal-dialog window must NOT receive win.delete()');
            assert(Main.modalCount === 0, 'modal-dialog close attempt yields overlay cleanly');
            print('PASS_4_UNIFIED_CLOSE_GATE_LOCK_AND_MODAL');

            // 5. [Blocker-1 & Blocker-2] Clean button via real 'clicked' signal (open + 3-finger swipe + empty/all-locked disabled)
            //    + Mixed clean (1 normal + 1 existing blocking modal-dialog) in BOTH sync and async close modes
            //    + Serialized batch (1 exit + 1 refuse & all refused)

            //    5a. Empty state => cleanButton disabled
            activeWins = [];
            obj.open();
            assert(
                obj._cleanButton.reactive === false &&
                obj._cleanButton.can_focus === false &&
                obj._cleanButton.has_style_pseudo_class('insensitive'),
                'cleanButton must be disabled when 0 windows'
            );
            obj.close(0);

            //    5b. All-locked state => cleanButton disabled
            activeWins = [ff1, ff2];
            obj.open();
            assert(
                obj._cleanButton.reactive === false &&
                obj._cleanButton.can_focus === false &&
                obj._cleanButton.has_style_pseudo_class('insensitive'),
                'cleanButton must be disabled when all windows are locked'
            );
            obj.close(0);

            //    5c. 3-finger swipe open => cleanButton immediately clickable!
            const swipeWin = mkFakeWin(20, 'Notes', 'org.gnome.Notes');
            activeWins = [swipeWin];
            const swipeOpenTracker = {confirmed: false, confirmSwipe() { this.confirmed = true; }};
            obj._onSwipeBegin(swipeOpenTracker, 0);
            assert(swipeOpenTracker.confirmed === true, '3-finger swipe open confirmed');
            obj._onSwipeUpdate(swipeOpenTracker, 0.8);
            obj._onSwipeEnd(swipeOpenTracker, 150, 1);
            assert(Main.modalCount === 1, '3-finger swipe opened modal');
            assert(
                obj._cleanButton.reactive === true &&
                obj._cleanButton.can_focus === true &&
                !obj._cleanButton.has_style_pseudo_class('insensitive'),
                'cleanButton must be immediately clickable after 3-finger swipe open'
            );
            obj.close(0);

            //    5d. [Blocker-2 Sync] 1 normal (sync unmanaged) + 1 existing blocking modal-dialog via real button click
            deletedIds.length = 0;
            const normSync = mkFakeWin(210, 'CalcSync', 'org.gnome.Calculator', {closeImmediately: true});
            const modalExist1 = mkFakeWin(211, 'EditorModal1', 'org.gnome.TextEditor', {modalDialog: true});
            activeWins = [normSync, modalExist1];
            obj.open();
            assert(obj._cleanButton.reactive === true, 'cleanButton active for mixed sync clean');
            obj._cleanButton.emit('clicked', Clutter.BUTTON_PRIMARY);
            assert(deletedIds.length === 1 && deletedIds[0] === 210, 'mixed sync: only normal win deleted, modal win untouched');
            assert(obj._lastCleanSummary.closedCount === 1 && obj._lastCleanSummary.pendingCount === 1,
                `mixed sync summary: ${JSON.stringify(obj._lastCleanSummary)}`);
            assert(Main.modalCount === 0, 'mixed sync: overlay yielded cleanly to existing blocking modal dialog');

            //    5e. [Blocker-2 Async] 1 normal (async unmanaged after 60ms) + 1 existing blocking modal-dialog via real button click
            deletedIds.length = 0;
            const normAsync = mkFakeWin(212, 'CalcAsync', 'org.gnome.Calculator', {closeImmediately: false});
            const modalExist2 = mkFakeWin(213, 'EditorModal2', 'org.gnome.TextEditor', {modalDialog: true});
            activeWins = [normAsync, modalExist2];
            obj.open();
            assert(obj._cleanButton.reactive === true, 'cleanButton active for mixed async clean');
            obj._cleanButton.emit('clicked', Clutter.BUTTON_PRIMARY);
            assert(deletedIds.length === 1 && deletedIds[0] === 212, 'mixed async: only normal win deleted, modal win untouched');
            await sleepMs(60);
            unmanagedCbs.get(212)();
            assert(obj._lastCleanSummary.closedCount === 1 && obj._lastCleanSummary.pendingCount === 1,
                `mixed async summary: ${JSON.stringify(obj._lastCleanSummary)}`);
            assert(Main.modalCount === 0, 'mixed async: overlay yielded cleanly to existing blocking modal dialog');

            //    5f. Serialized batch: 1 window exits immediately + 1 window refuses save via real button click
            deletedIds.length = 0;
            const cExit = mkFakeWin(21, 'Calc', 'org.gnome.Calculator', {closeImmediately: true});
            const cRefuse = mkFakeWin(22, 'Writer', 'org.libreoffice.Writer', {closeImmediately: false});
            activeWins = [cExit, cRefuse];
            obj.open();
            obj._cleanButton.emit('clicked', Clutter.BUTTON_PRIMARY);
            // Reentrant second clean call during batch must be ignored (serialized!)
            obj._cleanUnlockedWindows();
            assert(deletedIds.length === 2, 'serialized clean sent delete once per target (no duplicate batch)');
            await sleepMs(360);
            assert(obj._cleanBatch === null, 'cleanBatch cleared after settle');
            assert(obj._lastCleanSummary.closedCount === 1 && obj._lastCleanSummary.pendingCount === 1,
                `expected 1 closed + 1 pending, got ${JSON.stringify(obj._lastCleanSummary)}`);
            assert(obj._lastCleanSummary.toast === '已清理 1 个，1 个等待确认', `accurate toast: ${obj._lastCleanSummary.toast}`);
            assert(Main.modalCount === 0, 'proactively yielded overlay when 1 window refused immediate close');

            //    5g. ALL targets refuse close => proactive yield, pending=0, never "暂无后台应用"
            deletedIds.length = 0;
            const r1 = mkFakeWin(31, 'DocA', 'org.example.doca', {closeImmediately: false});
            const r2 = mkFakeWin(32, 'DocB', 'org.example.docb', {closeImmediately: false});
            activeWins = [r1, r2];
            obj.open();
            obj._cleanButton.emit('clicked', Clutter.BUTTON_PRIMARY);
            await sleepMs(360);
            assert(obj._cleanBatch === null, 'all-refused cleanBatch cleared');
            assert(obj._lastCleanSummary.closedCount === 0 && obj._lastCleanSummary.pendingCount === 2,
                `expected 0 closed + 2 pending, got ${JSON.stringify(obj._lastCleanSummary)}`);
            assert(obj._lastCleanSummary.toast === '2 个应用等待确认', `never says empty when refused: ${obj._lastCleanSummary.toast}`);
            assert(Main.modalCount === 0, 'all-refused proactively yielded overlay');
            print('PASS_5_CLEANBTN_MIXED_MODAL_AND_SERIAL_BATCH');

            // 6. [P1-3] Real org.gnome.desktop.interface enable-animations=false close (zero disposed-child error!)
            //    and CLOSING state hit-disable check
            const ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            const origAnim = ifaceSettings.get_boolean('enable-animations');
            try {
                ifaceSettings.set_boolean('enable-animations', false);
                assert(St.Settings.get().enable_animations === false, 'St.Settings reflected enable-animations=false');
                activeWins = [mkFakeWin(41, 'Files', 'org.gnome.Nautilus')];
                obj.open();
                assert(Main.modalCount === 1, 'open works with enable-animations=false');
                obj.close(160);
                assert(Main.modalCount === 0 && obj._overlay === null && obj._state === 0, 'close with enable-animations=false destroys cleanly');
            } finally {
                ifaceSettings.set_boolean('enable-animations', origAnim);
            }
            // Verify CLOSING immediately disables overlay/button interactivity and rejects clean
            activeWins = [mkFakeWin(42, 'Settings', 'org.gnome.Settings')];
            obj.open();
            obj.close(160);
            if (obj._overlay) {
                assert(obj._overlay.reactive === false && obj._cleanButton.reactive === false, 'CLOSING disables hit targets immediately');
                const delBefore = deletedIds.length;
                obj._cleanUnlockedWindows();
                assert(deletedIds.length === delBefore, 'clean rejected during CLOSING');
            }
            obj._forceCloseImmediate();
            assert(Main.modalCount === 0, 'modalCount=0 after CLOSING teardown');
            print('PASS_6_DISABLE_ANIMATIONS_AND_CLOSING_GUARD');

            // 7. [P1-3] Partial grab rejection + foreign POPUP swipe isolation
            const origStageGrab = global.stage.grab;
            let partialDismissed = false;
            global.stage.grab = () => ({
                get_seat_state: () => Clutter.GrabState.POINTER,
                dismiss: () => {
                    partialDismissed = true;
                },
            });
            try {
                obj.open();
                assert(partialDismissed === true && Main.modalCount === 0 && obj._overlay === null, 'partial grab rejected cleanly');
            } finally {
                global.stage.grab = origStageGrab;
            }

            const foreignActor = new St.Widget({reactive: true});
            Main.uiGroup.add_child(foreignActor);
            const foreignGrab = Main.pushModal(foreignActor, {actionMode: Shell.ActionMode.POPUP});
            try {
                assert(obj._closeSwipeTracker.enabled === false, 'closeSwipeTracker disabled during foreign POPUP');
                const fakeTracker = {confirmed: false, confirmSwipe() { this.confirmed = true; }};
                obj._onSwipeBegin(fakeTracker, 0);
                assert(fakeTracker.confirmed === false, 'foreign POPUP never hijacked');
            } finally {
                Main.popModal(foreignGrab);
                foreignActor.destroy();
            }
            print('PASS_7_PARTIAL_GRAB_AND_POPUP_ISOLATION');

            // 8. [P1-2] disable() while STILL holding modal grab releases grab AND preserves persisted lock across re-enable!
            activeWins = [ff1];
            obj.open();
            assert(Main.modalCount === 1, 'modal held before disable()');
            const savedLockKey = obj._cards[0].appKey;
            assert(obj._lockedAppKeys.has(savedLockKey), 'Firefox lock active before disable()');

            obj.disable();
            assert(Main.modalCount === 0, 'disable() released held modal grab cleanly');
            assert(Main.overview._swipeTracker.enabled === true, 'overview swipeTracker restored on disable()');
            assert(obj._panelButton === null && obj._overlay === null, 'all actors torn down on disable()');

            // Re-enable (simulating screen unlock!) => lock MUST still be preserved!
            obj.enable();
            assert(obj._lockedAppKeys.has(savedLockKey), 'app lock preserved across screen lock (disable -> enable)');
            print('PASS_8_DISABLE_WITH_GRAB_AND_LOCK_PERSISTENCE');

            // 9. Wallpaper backdrop covers underlying windows WITHOUT hiding any windowActor or window_group
            const bgW1 = mkFakeWin(601, 'BrowserMax', 'org.mozilla.firefox');
            const bgW2 = mkFakeWin(602, 'Terminal', 'org.gnome.Terminal');
            activeWins = [bgW1, bgW2];
            obj.open();
            const overlayChildren = obj._overlay.get_children();
            assert(overlayChildren[0] === obj._backdropLayer, 'backdropLayer must be bottom child of overlay');
            assert(overlayChildren[1] === obj._backdropScrim, 'backdropScrim sits above backdropLayer');
            assert(overlayChildren[2] === obj._mainColumn, 'mainColumn sits above backdrop and scrim');
            assert(obj._backdropLayer.reactive === false && obj._backdropScrim.reactive === false, 'backdrop layers non-reactive');
            assert(obj._wallpaperClone.source === Main.layoutManager._backgroundGroup, 'wallpaperClone clones _backgroundGroup');
            const bgBlur = obj._wallpaperClone.get_effect('matepad-recents-bg-blur');
            assert(bgBlur !== null && bgBlur.mode === Shell.BlurMode.ACTOR, 'ACTOR BlurEffect attached to wallpaperClone');
            assert(global.window_group.visible === true, 'global.window_group must remain visible');
            assert(bgW1._actor.visible === true && bgW2._actor.visible === true, 'windowActors must NEVER be hidden');
            obj.close(0);
            assert(obj._wallpaperClone === null && obj._backdropLayer === null && obj._backdropScrim === null, 'backdrop torn down cleanly');
            assert(Main.layoutManager._backgroundGroup.visible === true, '_backgroundGroup intact after close');
            print('PASS_9_WALLPAPER_BACKDROP_NO_HIDE_ACTOR');

            // 10. Show Desktop on empty backdrop tap & Home bar click: minimizes ONLY eligible unminimized normal windows (never DING/OSK/system)
            const origGetActiveWs = global.workspace_manager.get_active_workspace;
            let mockWsWins = [];
            global.workspace_manager.get_active_workspace = () => ({list_windows: () => mockWsWins});
            try {
                deletedIds.length = 0;
                const sdNorm = mkFakeWin(701, 'Browser', 'org.mozilla.firefox');
                const sdLocked = mkFakeWin(702, 'LockedApp', 'org.example.locked');
                const sdAlreadyMin = mkFakeWin(703, 'MinApp', 'org.example.min', {minimized: true});
                const sdNoMin = mkFakeWin(704, 'NoMinApp', 'org.example.nomin', {canMinimize: false});
                const sdDing1 = mkFakeWin(705, 'gjs', 'com.rastersoft.ding');
                const sdDing2 = mkFakeWin(706, 'gjs', '', {customJS_ding: {hideFromWindowList: true}});
                const sdOsk = mkFakeWin(707, 'dby-osk', 'dby-osk@dby.w09');
                const sdDock = mkFakeWin(708, 'ubuntu-dock', 'gnome-shell', {windowType: Meta.WindowType.DOCK});
                const sdDesktop = mkFakeWin(709, 'desktop', 'org.gnome.Desktop', {windowType: Meta.WindowType.DESKTOP});
                const sdSkip = mkFakeWin(710, 'systray', 'org.example.tray', {skipTaskbar: true});

                activeWins = [sdNorm, sdLocked, sdAlreadyMin, sdNoMin];
                mockWsWins = [sdNorm, sdLocked, sdAlreadyMin, sdNoMin, sdDing1, sdDing2, sdOsk, sdDock, sdDesktop, sdSkip];

                // 10a. Tap empty background => Show Desktop
                obj.open();
                obj._toggleAppLock(obj._cards[1].appKey); // Lock sdLocked — Show Desktop still minimizes it without closing!
                obj._beginPointerDrag({cardEntry: null, x: 40, y: 40, time: 1000, isTouch: true, touchSlot: 1});
                const handledTap = obj._handleDragEndEvent({get_coords: () => [42, 41], get_time: () => 1080}, true, 1, false);
                assert(handledTap === true, 'empty background tap handled');
                assert(Main.modalCount === 0, 'empty background tap closed modal');
                assert(sdNorm.minimized === true && sdNorm.minimizeCount === 1, 'normal window minimized by empty tap');
                assert(sdLocked.minimized === true && sdLocked.minimizeCount === 1, 'locked window minimized (not closed) by empty tap');
                assert(deletedIds.length === 0, 'Show Desktop never calls win.delete()');
                assert(sdAlreadyMin.minimizeCount === 0, 'already-minimized window untouched');
                assert(sdNoMin.minimized === false && sdNoMin.minimizeCount === 0, 'non-minimizable window untouched');
                assert(sdDing1.minimizeCount === 0 && sdDing2.minimizeCount === 0, 'DING desktop icons NEVER touched');
                assert(sdOsk.minimizeCount === 0, 'dby-osk NEVER touched');
                assert(sdDock.minimizeCount === 0 && sdDesktop.minimizeCount === 0 && sdSkip.minimizeCount === 0, 'system/dock/desktop/skip windows NEVER touched');
                obj._forceCloseImmediate();

                // 10b. Click bottom Home bar => Show Desktop
                sdNorm.minimized = false;
                sdNorm.minimizeCount = 0;
                sdLocked.minimized = false;
                sdLocked.minimizeCount = 0;
                obj.open();
                obj._homeHit.emit('clicked', Clutter.BUTTON_PRIMARY);
                assert(Main.modalCount === 0, 'Home bar click closed modal');
                assert(sdNorm.minimized === true && sdNorm.minimizeCount === 1, 'Home bar minimized normal window');
                assert(sdLocked.minimized === true && sdLocked.minimizeCount === 1, 'Home bar minimized locked window');
                assert(sdDing1.minimizeCount === 0 && sdDing2.minimizeCount === 0 && sdOsk.minimizeCount === 0, 'Home bar never touches DING/OSK');
                obj._forceCloseImmediate();
                print('PASS_10_SHOW_DESKTOP_EMPTY_AND_HOME_SAFE');

                // 11. Esc / panel toggle (Win+C) / 3-finger swipe down CANCEL back to active app WITHOUT minimizing!
                sdNorm.minimized = false;
                sdNorm.minimizeCount = 0;
                activeWins = [sdNorm];
                mockWsWins = [sdNorm];

                // 11a. Esc
                obj.open();
                obj._onKeyPressEvent(mkKeyEv(Clutter.KEY_Escape));
                obj._forceCloseImmediate();
                assert(sdNorm.minimized === false && sdNorm.minimizeCount === 0, 'Esc must NOT minimize active window');

                // 11b. toggle() (panel button & Win+C)
                obj.open();
                obj.toggle();
                obj._forceCloseImmediate();
                assert(sdNorm.minimized === false && sdNorm.minimizeCount === 0, 'toggle() must NOT minimize active window');

                // 11c. 3-finger swipe down cancel
                obj.open();
                const closeSwipeMock = {confirmSwipe() {}};
                obj._onSwipeBegin(closeSwipeMock, 0);
                obj._onSwipeUpdate(closeSwipeMock, 0.2);
                obj._onSwipeEnd(closeSwipeMock, 140, 0);
                obj._forceCloseImmediate();
                assert(sdNorm.minimized === false && sdNorm.minimizeCount === 0, '3-finger swipe down must NOT minimize active window');
                print('PASS_11_CANCEL_EXITS_PRESERVE_WINDOWS');
            } finally {
                global.workspace_manager.get_active_workspace = origGetActiveWs;
            }

            // 12. Real GTK4 Wayland fullscreen window (F11) on Mutter 46.2:
            //     verify NORMAL actionMode, SwipeTracker open, wallpaper backdrop without hiding actor,
            //     Show Desktop minimizes fullscreen & restores top bar/desktop, card activate restores fullscreen cleanly!
            global.display.get_tab_list = origTabList;
            global.get_window_actors = origActors;
            tracker.get_window_app = origGetApp;

            const fsScript = GLib.getenv('RECENTS_FS_TEST_SCRIPT');
            assert(Boolean(fsScript), 'RECENTS_FS_TEST_SCRIPT env must point to real fullscreen window helper');
            const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
            launcher.setenv('WAYLAND_DISPLAY', GLib.getenv('WAYLAND_DISPLAY') || 'wayland-0', true);
            launcher.setenv('GDK_BACKEND', 'wayland', true);
            const fsProc = launcher.spawnv(['python3', fsScript]);
            try {
                let fsWin = null;
                for (let i = 0; i < 60; i++) {
                    await sleepMs(100);
                    const wsWins = global.workspace_manager.get_active_workspace().list_windows();
                    fsWin = wsWins.find(w => w.get_title() === 'RecentsFSBrowser' && w.is_fullscreen());
                    if (fsWin)
                        break;
                }
                assert(fsWin !== null, 'real GTK4 fullscreen window mapped in headless Mutter 46.2');
                const mon = Main.layoutManager.primaryMonitor;
                assert(fsWin.is_fullscreen() === true && mon.inFullscreen === true, 'monitor inFullscreen active');
                assert(Main.actionMode === Shell.ActionMode.NORMAL, 'actionMode remains NORMAL under fullscreen app');
                assert(obj._openSwipeTracker.enabled === true, 'openSwipeTracker stays enabled under fullscreen app');
                assert(obj._openSwipeTracker._touchGesture?.enabled === true, 'TouchSwipeGesture enabled under fullscreen app');

                // Open via 3-finger swipe over real fullscreen window
                const fsSwipe = {confirmed: false, confirmSwipe() { this.confirmed = true; }};
                obj._onSwipeBegin(fsSwipe, 0);
                assert(fsSwipe.confirmed === true, '3-finger swipe opens cleanly over fullscreen app');
                obj._onSwipeUpdate(fsSwipe, 1.0);
                obj._onSwipeEnd(fsSwipe, 150, 1);
                assert(Main.modalCount === 1, 'modal acquired over fullscreen app');
                assert(obj._wallpaperClone?.source === Main.layoutManager._backgroundGroup, 'wallpaper backdrop active over fullscreen app');
                assert(obj._panelCancelBtn === null && obj._panelCancelRect === null, 'true fullscreen must NOT create phantom panel cancel hotspot');
                assert(fsWin.get_compositor_private()?.visible === true, 'fullscreen window actor stays visible for Clutter.Clone');
                assert(obj._cards.some(c => c.win === fsWin), 'fullscreen window appears as recents card');

                // Click Home bar => Show Desktop minimizes real fullscreen window & exits monitor fullscreen
                obj._homeHit.emit('clicked', Clutter.BUTTON_PRIMARY);
                await sleepMs(260);
                assert(Main.modalCount === 0 && obj._overlay === null, 'overlay closed cleanly after Show Desktop');
                assert(fsWin.minimized === true, 'real fullscreen window minimized on Show Desktop');
                assert(mon.inFullscreen === false, 'monitor exited inFullscreen (desktop & top panel revealed)');
                assert(fsWin.get_compositor_private()?.visible === false, 'minimized fullscreen window actor hidden cleanly');

                // Re-open recents and click the minimized fullscreen browser card => restores cleanly!
                obj.open();
                const fsCard = obj._cards.find(c => c.win === fsWin);
                assert(fsCard !== undefined, 'minimized fullscreen window still listed in recents');
                obj._activateWindow(fsCard.win);
                await sleepMs(260);
                assert(Main.modalCount === 0 && obj._overlay === null, 'overlay closed after activating fullscreen card');
                assert(fsWin.minimized === false, 'fullscreen window unminimized on card click');
                assert(fsWin.is_fullscreen() === true && mon.inFullscreen === true, 'fullscreen window restored cleanly');
                assert(fsWin.get_compositor_private()?.visible === true, 'restored fullscreen window actor visible');
                print('PASS_12_REAL_FULLSCREEN_SWIPE_MINIMIZE_RESTORE');
            } finally {
                try {
                    fsProc.force_exit();
                } catch {
                    // Already exited
                }
            }

            // 13. Real normal & maximized GTK4 window: open from top panel button via REAL virtual input coordinates,
            //     click EXACT SAME stage coordinates again (real stage hit-test + pointer & touch input path) =>
            //     cancels back to app with 0 minimizes, original app still visible, modalCount=0;
            //     then truly empty backdrop click & Home bar click still trigger Show Desktop!
            const normScript = GLib.getenv('RECENTS_NORMAL_TEST_SCRIPT');
            assert(Boolean(normScript), 'RECENTS_NORMAL_TEST_SCRIPT env must point to normal/maximized window helper');
            const normLauncher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
            normLauncher.setenv('WAYLAND_DISPLAY', GLib.getenv('WAYLAND_DISPLAY') || 'wayland-0', true);
            normLauncher.setenv('GDK_BACKEND', 'wayland', true);
            const normProc = normLauncher.spawnv(['python3', normScript]);
            const seat = Clutter.get_default_backend().get_default_seat();
            const vPointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
            const vTouch = seat.create_virtual_device(Clutter.InputDeviceType.TOUCHSCREEN_DEVICE);
            let minNotifyId = 0;
            let normWin = null;

            const clickAt = async (x, y) => {
                const t1 = GLib.get_monotonic_time();
                vPointer.notify_absolute_motion(t1, x, y);
                await sleepMs(30);
                const t2 = GLib.get_monotonic_time();
                vPointer.notify_button(t2, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
                await sleepMs(50);
                const t3 = GLib.get_monotonic_time();
                vPointer.notify_button(t3, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
                await sleepMs(260);
            };

            const touchTapAt = async (x, y, slot = 0) => {
                const t1 = GLib.get_monotonic_time();
                vTouch.notify_touch_down(t1, slot, x, y);
                await sleepMs(50);
                const t2 = GLib.get_monotonic_time();
                vTouch.notify_touch_up(t2, slot);
                await sleepMs(260);
            };

            try {
                for (let i = 0; i < 60; i++) {
                    await sleepMs(100);
                    const wsWins = global.workspace_manager.get_active_workspace().list_windows();
                    normWin = wsWins.find(w => w.get_title() === 'RecentsNormalMaxBrowser');
                    if (normWin && normWin.get_compositor_private())
                        break;
                }
                assert(normWin !== null, 'real GTK4 normal window mapped in headless Mutter 46.2');
                let minimizeEvents = 0;
                minNotifyId = normWin.connect('notify::minimized', () => {
                    if (normWin.minimized)
                        minimizeEvents += 1;
                });

                const mon = Main.layoutManager.primaryMonitor;
                assert(mon.inFullscreen === false && Main.layoutManager.panelBox.visible === true && obj._panelButton.visible === true,
                    'top panel and recents button must be visible in normal window mode');

                const [btnX, btnY] = obj._panelButton.get_transformed_position();
                const [btnW, btnH] = obj._panelButton.get_transformed_size();
                assert(btnW >= 8 && btnH >= 8, `panelButton transformed size invalid: ${btnW}x${btnH}`);
                const px = btnX + btnW / 2;
                const py = btnY + btnH / 2;

                // 13a. Normal window: real pointer click on top panel button opens recents;
                //      real hit-test at exact same coords hits _panelCancelBtn; second real click cancels without minimizing!
                await clickAt(px, py);
                assert(Main.modalCount === 1 && obj._overlay !== null, 'first real pointer click on panel button opened recents (and survived release)');
                assert(obj._panelCancelBtn !== null, 'panelCancelBtn created over visible top panel button');
                const pickedNormal = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, px, py);
                assert(pickedNormal === obj._panelCancelBtn || obj._panelCancelBtn.contains(pickedNormal),
                    `stage hit-test at (${px}, ${py}) must hit _panelCancelBtn, got ${pickedNormal}`);

                await clickAt(px, py);
                assert(Main.modalCount === 0 && obj._overlay === null, 'second real click at panel button closed recents cleanly');
                assert(minimizeEvents === 0 && normWin.minimized === false, 'normal window must NOT be minimized on panel re-click');
                assert(normWin.get_compositor_private()?.visible === true, 'normal window remains visible after panel cancel');

                // 13b. Maximized window: maximize real GTK4 window, open from top panel, re-click exact same coords (mouse + touch)
                normWin.maximize(Meta.MaximizeFlags.BOTH);
                await sleepMs(200);
                assert(normWin.get_maximized() === Meta.MaximizeFlags.BOTH, 'real window maximized');
                assert(mon.inFullscreen === false && Main.layoutManager.panelBox.visible === true, 'panel remains visible under maximized window');

                // Mouse open -> mouse cancel at exact same coords
                await clickAt(px, py);
                assert(Main.modalCount === 1 && obj._panelCancelBtn !== null, 'maximized: panel click opened recents with cancel hotspot');
                const pickedMax = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, px, py);
                assert(pickedMax === obj._panelCancelBtn || obj._panelCancelBtn.contains(pickedMax),
                    'maximized: real stage hit-test at panel coords picks _panelCancelBtn');

                await clickAt(px, py);
                assert(Main.modalCount === 0 && obj._overlay === null, 'maximized: second real click at panel coords closed recents');
                assert(minimizeEvents === 0 && normWin.minimized === false, 'maximized window must NOT be minimized on panel re-click');
                assert(normWin.get_compositor_private()?.visible === true, 'maximized window stays visible after panel cancel');

                // Touch open -> touch cancel at exact same coords
                await touchTapAt(px, py, 0);
                assert(Main.modalCount === 1 && obj._panelCancelBtn !== null, 'maximized: real touch tap on panel opened recents');
                await touchTapAt(px, py, 1);
                assert(Main.modalCount === 0 && obj._overlay === null, 'maximized: second real touch tap at panel coords cancelled recents');
                assert(minimizeEvents === 0 && normWin.minimized === false, 'maximized window must NOT be minimized on panel touch re-tap');
                assert(normWin.get_compositor_private()?.visible === true, 'maximized window stays visible after panel touch cancel');

                // 13c. Real pointer click on truly empty backdrop area STILL triggers Show Desktop!
                await clickAt(px, py);
                assert(Main.modalCount === 1 && obj._overlay !== null, 're-opened recents for empty backdrop test');
                const emptyX = 28;
                const emptyY = Math.round(mon.height * 0.12);
                const pickedEmpty = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, emptyX, emptyY);
                assert(pickedEmpty !== obj._panelCancelBtn && !obj._panelCancelBtn.contains(pickedEmpty),
                    'empty backdrop coords must not hit panel cancel hotspot');

                await clickAt(emptyX, emptyY);
                assert(Main.modalCount === 0 && obj._overlay === null, 'empty backdrop real click closed recents');
                assert(normWin.minimized === true && minimizeEvents === 1, 'empty backdrop real click triggered Show Desktop');
                assert(normWin.get_compositor_private()?.visible === false, 'maximized window hidden after empty backdrop Show Desktop');

                // 13d. Restore window, re-open, and click Home bar real stage coords => STILL triggers Show Desktop!
                normWin.unminimize();
                normWin.get_workspace().activate_with_focus(normWin, global.get_current_time());
                await sleepMs(200);
                assert(normWin.minimized === false, 'window restored before Home bar test');

                await clickAt(px, py);
                assert(Main.modalCount === 1 && obj._homeHit !== null, 're-opened recents for Home bar real click test');
                const [hx, hy] = obj._homeHit.get_transformed_position();
                const [hw, hh] = obj._homeHit.get_transformed_size();
                await clickAt(hx + hw / 2, hy + hh / 2);
                assert(Main.modalCount === 0 && obj._overlay === null, 'Home bar real click closed recents');
                assert(normWin.minimized === true && minimizeEvents === 2, 'Home bar real click triggered Show Desktop');
                assert(normWin.get_compositor_private()?.visible === false, 'maximized window hidden after Home bar Show Desktop');

                print('PASS_13_PANEL_CANCEL_HOTSPOT_AND_REAL_INPUT');
            } finally {
                if (minNotifyId && normWin) {
                    try {
                        normWin.disconnect(minNotifyId);
                    } catch {
                        // Already disconnected
                    }
                }
                try {
                    normProc.force_exit();
                } catch {
                    // Already exited
                }
            }

            // 14. Panel button sits directly left of keyboard (zero siblings between, skipping hidden indicator containers),
            //     and falls back to quickSettings when keyboard is absent.
            obj.disable();
            const rightBox = Main.panel._rightBox;
            const origKeyboardEntry = Main.panel.statusArea['keyboard'];
            const origQuickEntry = Main.panel.statusArea['quickSettings'];
            const hiddenPlaceholder1 = new St.Bin({style_class: 'panel-button-container', visible: false});
            const hiddenPlaceholder2 = new St.Bin({style_class: 'panel-button-container', visible: false});
            const mockKeyboardContainer = new St.Bin({style_class: 'panel-button-container', visible: true});
            const mockQuickContainer = new St.Bin({style_class: 'panel-button-container', visible: true});
            try {
                // Insert hidden placeholders at start of _rightBox, followed by mock keyboard & quickSettings
                rightBox.insert_child_at_index(hiddenPlaceholder1, 0);
                rightBox.insert_child_at_index(hiddenPlaceholder2, 1);
                rightBox.add_child(mockKeyboardContainer);
                rightBox.add_child(mockQuickContainer);
                Main.panel.statusArea['keyboard'] = {container: mockKeyboardContainer};
                Main.panel.statusArea['quickSettings'] = {container: mockQuickContainer};

                obj.enable();
                const childrenWithKb = rightBox.get_children();
                const recentsIdxKb = childrenWithKb.indexOf(obj._panelButton.container);
                const kbIdx = childrenWithKb.indexOf(mockKeyboardContainer);
                assert(recentsIdxKb >= 0 && kbIdx === recentsIdxKb + 1,
                    `recents must be immediately left of keyboard with 0 siblings between (recentsIdx=${recentsIdxKb}, kbIdx=${kbIdx})`);

                // Verify fallback to quickSettings when keyboard is unavailable
                obj.disable();
                delete Main.panel.statusArea['keyboard'];
                obj.enable();
                const childrenWithQs = rightBox.get_children();
                const recentsIdxQs = childrenWithQs.indexOf(obj._panelButton.container);
                const qsIdx = childrenWithQs.indexOf(mockQuickContainer);
                assert(recentsIdxQs >= 0 && qsIdx === recentsIdxQs + 1,
                    `recents must fall back immediately left of quickSettings (recentsIdx=${recentsIdxQs}, qsIdx=${qsIdx})`);

                print('PASS_14_PANEL_ADJACENT_TO_KEYBOARD_SKIP_HIDDEN');
            } finally {
                obj.disable();
                if (origKeyboardEntry !== undefined)
                    Main.panel.statusArea['keyboard'] = origKeyboardEntry;
                else
                    delete Main.panel.statusArea['keyboard'];
                if (origQuickEntry !== undefined)
                    Main.panel.statusArea['quickSettings'] = origQuickEntry;
                else
                    delete Main.panel.statusArea['quickSettings'];
                for (const actor of [hiddenPlaceholder1, hiddenPlaceholder2, mockKeyboardContainer, mockQuickContainer]) {
                    try {
                        actor.destroy();
                    } catch {
                        // Already destroyed
                    }
                }
            }

            assert(Main.modalCount === 0 && Main.overview._swipeTracker.enabled === true, 'final disable clean');
            print('ISO_SELFTEST_ALL_PASSED');
        } finally {
            global.display.get_tab_list = origTabList;
            global.get_window_actors = origActors;
            tracker.get_window_app = origGetApp;
        }
    }
}
