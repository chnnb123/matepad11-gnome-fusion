import {
    canSafelyCleanWindow,
    collectOrderedWindows,
    collectShowDesktopTargets,
    computeCardMetrics,
    computePanelButtonOverlayRect,
    computeWindowCrop,
    evaluateCloseGate,
    formatCleanToast,
    getAppLockKey,
    hasBlockingModalDialog,
    isEligibleWindow,
    resolveDragAxis,
    shouldAcceptDeleteKey,
    shouldDismissCardOnRelease,
} from './logic.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(`ASSERTION FAILED: ${msg}`);
}

function makeWin({
    id,
    type = 0,
    skip = false,
    overrideRedirect = false,
    wmClass = 'firefox',
    wmInstance = 'Navigator',
    appId = 'org.mozilla.firefox',
    actor = {},
    userTime = 100,
    canClose = true,
    canMinimize = true,
    minimized = false,
    customJS_ding = null,
    transients = [],
}) {
    return {
        customJS_ding,
        minimized,
        get_id: () => id,
        get_window_type: () => type,
        is_skip_taskbar: () => skip,
        is_override_redirect: () => overrideRedirect,
        get_wm_class: () => wmClass,
        get_wm_class_instance: () => wmInstance,
        get_gtk_application_id: () => appId,
        get_compositor_private: () => actor,
        get_user_time: () => userTime,
        can_close: () => canClose,
        can_minimize: () => canMinimize,
        minimize: () => {},
        foreach_transient: fn => {
            for (const t of transients) {
                if (fn(t) === false)
                    break;
            }
        },
    };
}

// 1. Exact DING/OSK filtering + negative test for "Coding"
const normalWin = makeWin({id: 1, wmClass: 'org.gnome.Nautilus', appId: 'org.gnome.Nautilus'});
const codingWin = makeWin({id: 101, wmClass: 'Coding', wmInstance: 'coding', appId: 'com.example.coding'});
const weddingWin = makeWin({id: 102, wmClass: 'WeddingPlanner', appId: 'io.github.wedding'});
const dingAppIdWin = makeWin({id: 2, wmClass: 'gjs', appId: 'com.rastersoft.ding'});
const dingCustomFlagWin = makeWin({id: 201, wmClass: 'gjs', appId: '', customJS_ding: {hideFromWindowList: true}});
const oskWin = makeWin({id: 3, wmClass: 'dby-osk', appId: 'dby-osk'});
const skipWin = makeWin({id: 4, skip: true});
const dialogWin = makeWin({id: 5, type: 3});
const noActorWin = makeWin({id: 6, actor: null});

assert(isEligibleWindow(normalWin, 0) === true, 'normal window should be eligible');
assert(isEligibleWindow(codingWin, 0) === true, 'Coding app must NOT be excluded by DING filter');
assert(isEligibleWindow(weddingWin, 0) === true, 'WeddingPlanner app must NOT be excluded by DING filter');
assert(isEligibleWindow(dingAppIdWin, 0) === false, 'exact com.rastersoft.ding must be excluded');
assert(isEligibleWindow(dingCustomFlagWin, 0) === false, 'customJS_ding.hideFromWindowList must be excluded');
assert(isEligibleWindow(oskWin, 0) === false, 'exact dby-osk must be excluded');
assert(isEligibleWindow(skipWin, 0) === false, 'skip_taskbar window must be excluded');
assert(isEligibleWindow(dialogWin, 0) === false, 'non-NORMAL window must be excluded');
assert(isEligibleWindow(noActorWin, 0) === false, 'window without compositor actor must be excluded');

// 2. App-level lock + unified close gate
const ffApp = {get_id: () => 'firefox.desktop'};
const ffWin1 = makeWin({id: 21, wmClass: 'firefox', appId: 'org.mozilla.firefox'});
const ffWin2 = makeWin({id: 22, wmClass: 'firefox', appId: 'org.mozilla.firefox'});
const termWin = makeWin({id: 23, wmClass: 'gnome-terminal', appId: 'org.gnome.Terminal'});

const key1 = getAppLockKey(ffWin1, ffApp);
const key2 = getAppLockKey(ffWin2, ffApp);
const keyTerm = getAppLockKey(termWin, null);
assert(key1 === key2 && key1 === 'app:firefox.desktop', 'multi-window app shares one lock key');
assert(keyTerm !== key1, 'different apps have distinct lock keys');

const lockedSet = new Set([key1]);
assert(canSafelyCleanWindow(ffWin1, key1, lockedSet, 0, 4) === false, 'locked primary window protected');
assert(canSafelyCleanWindow(ffWin2, key2, lockedSet, 0, 4) === false, 'locked secondary window protected');
assert(canSafelyCleanWindow(termWin, keyTerm, lockedSet, 0, 4) === true, 'unlocked window cleanable');

const gClosing = evaluateCloseGate({isOpen: false, hasGrab: false, inCardList: true, pendingClose: false, win: termWin, appKey: keyTerm, lockedAppKeys: new Set()});
assert(gClosing.allowed === false && gClosing.reason === 'not-open', 'closing state blocks close gate');
const gLocked = evaluateCloseGate({isOpen: true, hasGrab: true, inCardList: true, pendingClose: false, win: ffWin1, appKey: key1, lockedAppKeys: lockedSet});
assert(gLocked.allowed === false && gLocked.reason === 'locked', 'locked app blocks unified close gate');

// 3. can_close() & blocking modal dialog protection
const nonCloseableWin = makeWin({id: 30, canClose: false});
assert(canSafelyCleanWindow(nonCloseableWin, 'win:30', new Set(), 0, 4) === false, 'can_close=false blocked');

const modalTransient = {get_window_type: () => 4, is_attached_dialog: () => true, modal: true};
const winWithSaveDialog = makeWin({id: 31, transients: [modalTransient]});
assert(hasBlockingModalDialog(winWithSaveDialog, 4) === true, 'detects attached/modal dialog');
const gModal = evaluateCloseGate({isOpen: true, hasGrab: true, inCardList: true, pendingClose: false, win: winWithSaveDialog, appKey: 'win:31', lockedAppKeys: new Set()});
assert(gModal.allowed === false && gModal.reason === 'modal-dialog', 'modal dialog blocks unified close gate');

// 4. Delete key strict guard: unselected, first-event repeat, held-key, modifiers, locked
assert(shouldAcceptDeleteKey({hasSelectedCard: false}) === false, 'unselected rejects Delete');
assert(shouldAcceptDeleteKey({hasSelectedCard: true, isRepeat: true}) === false, 'first-event REPEATED rejects Delete');
assert(shouldAcceptDeleteKey({hasSelectedCard: true, deleteAlreadyDown: true}) === false, 'held Delete fires once');
assert(shouldAcceptDeleteKey({hasSelectedCard: true, hasModifiers: true}) === false, 'modifiers (incl Super/Mod4) reject Delete');
assert(shouldAcceptDeleteKey({hasSelectedCard: true, isLocked: true}) === false, 'locked app rejects Delete');
assert(shouldAcceptDeleteKey({hasSelectedCard: true}) === true, 'clean single Delete on unlocked selected card succeeds');

// 5. MRU + dedup ordering
const winA = makeWin({id: 10, userTime: 500});
const winB = makeWin({id: 11, userTime: 300});
const winMin = makeWin({id: 12, userTime: 900});
const ordered = collectOrderedWindows([winA, winB, dingAppIdWin], [winB, winMin, oskWin, winA, codingWin], 0);
assert(ordered.length === 4, `expected 4 windows, got ${ordered.length}`);
assert(ordered[0].get_id() === 10 && ordered[1].get_id() === 11, 'MRU order preserved');

// 6. MatePad 11 175% (1464x915 / 915x1464) exact P2 sizing
const landMetrics = computeCardMetrics(1464, 915, 1464, 880);
assert(landMetrics.previewWidth <= Math.round(1464 * 0.43), 'landscape width cap 43%');
assert(landMetrics.previewHeight <= Math.round(915 * 0.42), 'landscape height cap 42%');
assert(landMetrics.sidePadding === Math.round(1464 * 0.04), 'sidePadding 4%');
assert(landMetrics.cardSpacing === 20, 'cardSpacing 20px');
const twoCardsSpan = landMetrics.sidePadding + (landMetrics.previewWidth + 8) * 2 + landMetrics.cardSpacing * 2;
assert(twoCardsSpan < 1464, '2 full cards + gap leave room for 3rd card peek');

const portMetrics = computeCardMetrics(915, 1464, 915, 1400);
assert(portMetrics.previewWidth <= Math.round(915 * 0.76), 'portrait width cap 76%');
assert(portMetrics.previewHeight <= Math.round(1464 * 0.40), 'portrait height cap 40%');

// 7. Window outer shadow crop
const crop = computeWindowCrop({x: 100, y: 100, width: 1200, height: 800}, {x: 76, y: 80, width: 1248, height: 850}, 600, 400);
assert(crop.clipWidth === 600 && crop.clipHeight === 400 && crop.offsetX === -12 && crop.offsetY === -10, 'CSD shadow crop accurate');

// 8. Drag axis & swipe thresholds
assert(resolveDragAxis(4, -5, true, 1) === null, 'deadzone');
assert(resolveDragAxis(6, -32, true, 1) === 'y', 'upward card drag');
assert(resolveDragAxis(6, -32, false, 1) === 'x', 'backdrop drag never closes card');
assert(shouldDismissCardOnRelease(-82, 400, 1) === true, 'drag > 80px');
assert(shouldDismissCardOnRelease(-60, 400, 1) === false, 'slow drag < 80px');

// 9. Accurate clean toast (including pending/refused windows — never "暂无后台应用" when refused!)
assert(formatCleanToast(3, 0, 0) === '已清理 3 个应用', 'all closed');
assert(formatCleanToast(2, 1, 0) === '已清理 2 个，保留 1 个锁定', 'closed + locked');
assert(formatCleanToast(1, 0, 1) === '已清理 1 个，1 个等待确认', '1 closed + 1 refused/pending');
assert(formatCleanToast(0, 0, 2) === '2 个应用等待确认', 'all refused/pending');
assert(formatCleanToast(0, 2, 0) === '保留 2 个锁定应用', 'all locked');
assert(formatCleanToast(0, 0, 0) === '暂无后台应用', 'empty');

// 10. Show Desktop target filtering: only unminimized eligible minimizable normal apps (never DING/OSK/system)
const sdBrowser = makeWin({id: 501, wmClass: 'firefox', appId: 'org.mozilla.firefox', minimized: false, canMinimize: true});
const sdCoding = makeWin({id: 502, wmClass: 'Coding', appId: 'com.example.coding', minimized: false, canMinimize: true});
const sdAlreadyMin = makeWin({id: 503, wmClass: 'nautilus', appId: 'org.gnome.Nautilus', minimized: true, canMinimize: true});
const sdNoMin = makeWin({id: 504, wmClass: 'pinned', appId: 'org.example.pinned', minimized: false, canMinimize: false});
const sdDing = makeWin({id: 505, wmClass: 'gjs', appId: 'com.rastersoft.ding', minimized: false, canMinimize: true});
const sdDingFlag = makeWin({id: 506, wmClass: 'gjs', appId: '', customJS_ding: {hideFromWindowList: true}});
const sdOsk = makeWin({id: 507, wmClass: 'dby-osk', appId: 'dby-osk@dby.w09'});
const sdDock = makeWin({id: 508, type: 2, wmClass: 'ubuntu-dock', appId: 'gnome-shell'});
const sdSkip = makeWin({id: 509, skip: true, wmClass: 'panel-popup', appId: 'org.example.popup'});
const sdTargets = collectShowDesktopTargets(
    [sdBrowser, sdBrowser, sdCoding, sdAlreadyMin, sdNoMin, sdDing, sdDingFlag, sdOsk, sdDock, sdSkip],
    0
);
assert(sdTargets.length === 2, `expected 2 show-desktop targets, got ${sdTargets.length}`);
assert(sdTargets[0].get_id() === 501 && sdTargets[1].get_id() === 502, 'show-desktop includes only deduplicated unminimized normal minimizable windows');

// 11. Panel button overlay rect conversion & off-screen rejection
const mon = {x: 0, y: 0, width: 1464, height: 915};
const pRect = computePanelButtonOverlayRect({monitor: mon, stageX: 1180.4, stageY: 2.2, width: 38.2, height: 27.6});
assert(pRect !== null && pRect.x === 1180 && pRect.y === 2 && pRect.width === 39 && pRect.height === 28,
    `valid panel rect expected, got ${JSON.stringify(pRect)}`);
const pOffScreen = computePanelButtonOverlayRect({monitor: mon, stageX: 1180, stageY: -36, width: 38, height: 28});
assert(pOffScreen === null, 'off-screen hidden panel button must return null');
const pZero = computePanelButtonOverlayRect({monitor: mon, stageX: 1180, stageY: 0, width: 0, height: 28});
assert(pZero === null, 'zero-width panel button must return null');

print('ALL_LOGIC_TESTS_PASSED');
