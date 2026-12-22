// MatePad 11 Charge Limit Quick Settings Toggle (GNOME Shell 46 ESM)
// Talks asynchronously to org.matepad.ChargeLimit on the system D-Bus.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {
    DEFAULT_ICON_NAME,
    PRESET_OPTIONS,
    TOGGLE_TITLE,
    computeNextToggleLimit,
    computeToggleViewState,
    formatStatusRow,
    isValidLimit,
    sanitizeBackendState,
    sanitizePreferredLimit,
    shouldPersistPreferredLimit,
} from './logic.js';

const BUS_NAME = 'org.matepad.ChargeLimit';
const OBJECT_PATH = '/org/matepad/ChargeLimit';
const INTERFACE_NAME = 'org.matepad.ChargeLimit';
const PREFERRED_LIMIT_KEY = 'preferred-limit';
const DEFAULT_DBUS_CALL_TIMEOUT_MS = 10000;
const PROXY_INIT_RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000]);

const CHARGE_LIMIT_IFACE_XML = `
<node>
  <interface name="org.matepad.ChargeLimit">
    <method name="SetLimit">
      <arg name="limit" type="u" direction="in"/>
    </method>
    <property name="Limit" type="u" access="read"/>
    <property name="Capacity" type="u" access="read"/>
    <property name="State" type="s" access="read"/>
    <property name="Supported" type="b" access="read"/>
  </interface>
</node>
`;

const CHARGE_LIMIT_IFACE_INFO =
    Gio.DBusNodeInfo.new_for_xml(CHARGE_LIMIT_IFACE_XML).interfaces[0];

function unwrapVariant(val) {
    if (val instanceof GLib.Variant)
        return val.unpack();
    return val;
}

function isTestSessionBus() {
    // Production always uses the system bus. Only isolated headless regression
    // tests explicitly set MATEPAD_CHARGE_LIMIT_TEST_BUS=session inside a
    // disposable dbus-run-session so the tablet's real battery limit is never touched.
    return GLib.getenv('MATEPAD_CHARGE_LIMIT_TEST_BUS') === 'session';
}

function resolveBusType() {
    return isTestSessionBus() ? Gio.BusType.SESSION : Gio.BusType.SYSTEM;
}

function resolveCallTimeoutMs() {
    if (isTestSessionBus()) {
        const raw = GLib.getenv('MATEPAD_CHARGE_LIMIT_TEST_TIMEOUT_MS');
        if (raw) {
            const parsed = Number.parseInt(raw, 10);
            if (Number.isInteger(parsed) && parsed >= 50 && parsed <= 30000)
                return parsed;
        }
    }
    return DEFAULT_DBUS_CALL_TIMEOUT_MS;
}

function emptyRawState() {
    return {
        available: false,
        supported: false,
        limit: null,
        capacity: null,
        state: 'Unknown',
    };
}

const ChargeLimitToggle = GObject.registerClass(
class ChargeLimitToggle extends QuickSettings.QuickMenuToggle {
    _init(settings) {
        super._init({
            title: TOGGLE_TITLE,
            subtitle: '不可用',
            iconName: DEFAULT_ICON_NAME,
            toggleMode: false,
            menuEnabled: false,
        });

        this._settings = settings;
        this._destroyed = false;
        this._busy = false;

        // Monotonic guards against out-of-order replies, owner restarts, and late callbacks:
        // - _opSeq / _pendingSeq: serialize SetLimit operations
        // - _ownerGen / _activeOwner / _ownerCancellable: tie every call to a specific bus name owner
        // - _signalVersion: bumped ONLY by PropertiesChanged and owner changes (never by GetAll),
        //   so an earlier in-order GetAll cannot invalidate a concurrent newer GetAll!
        // - _refreshSeq / _appliedRefreshSeq: ensure reverse-order older GetAll replies are discarded
        //   while in-order newer GetAll replies always apply cleanly.
        this._opSeq = 0;
        this._pendingSeq = 0;
        this._ownerGen = 0;
        this._activeOwner = null;
        this._signalVersion = 0;
        this._refreshSeq = 0;
        this._appliedRefreshSeq = 0;

        this._cancellable = new Gio.Cancellable();
        this._ownerCancellable = null;
        this._proxy = null;
        this._proxySignals = [];
        this._proxyInitAttempt = 0;
        this._proxyRetryTimerId = 0;

        this._qsMenu = Main.panel?.statusArea?.quickSettings?.menu ?? null;
        this._qsMenuSignalId = 0;
        this._subMenuSignalId = 0;
        this._settingsSignalId = 0;
        this._presetItems = new Map();

        this._rawState = emptyRawState();
        this._state = sanitizeBackendState(this._rawState);

        // Build submenu: header + read-only live status row + 4 preset tiers.
        this.menu.setHeader(DEFAULT_ICON_NAME, TOGGLE_TITLE);

        this._statusItem = new PopupMenu.PopupMenuItem('充电保护服务不可用', {
            reactive: false,
            can_focus: false,
        });
        this._statusItem.label.clutter_text.line_wrap = true;
        this._statusItem.label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this.menu.addMenuItem(this._statusItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._presetSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._presetSection);

        for (const option of PRESET_OPTIONS) {
            const item = new PopupMenu.PopupMenuItem(option.label);
            item.connect('activate', () => {
                this._applyLimit(option.limit);
            });
            this._presetItems.set(option.limit, item);
            this._presetSection.addMenuItem(item);
        }

        // Main pill click toggles between preferred protection limit (50..95) and 100%.
        this.connect('clicked', () => {
            if (this._destroyed || this._busy || !this.reactive)
                return;
            if (!this._state.available || !this._state.supported || !isValidLimit(this._state.limit))
                return;

            const preferred = this._readPreferredLimit();
            const target = computeNextToggleLimit(this._state.limit, preferred);
            this._applyLimit(target);
        });

        // Refresh live Capacity/State/Limit whenever Quick Settings or our submenu opens.
        if (this._qsMenu) {
            this._qsMenuSignalId = this._qsMenu.connect('open-state-changed', (_menu, isOpen) => {
                if (isOpen && !this._destroyed && !this._busy)
                    this._refreshProperties();
            });
        }

        this._subMenuSignalId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen && !this._destroyed && !this._busy)
                this._refreshProperties();
        });

        if (this._settings) {
            this._settingsSignalId = this._settings.connect(
                `changed::${PREFERRED_LIMIT_KEY}`,
                () => {
                    if (!this._destroyed)
                        this._syncUi();
                }
            );
        }

        this._syncUi();
        this._initProxyAsync();
    }

    _readPreferredLimit() {
        if (!this._settings)
            return sanitizePreferredLimit(null);
        try {
            return sanitizePreferredLimit(this._settings.get_uint(PREFERRED_LIMIT_KEY));
        } catch (e) {
            console.warn(`[matepad-charge-limit] Failed reading ${PREFERRED_LIMIT_KEY}: ${e.message}`);
            return sanitizePreferredLimit(null);
        }
    }

    _savePreferredLimit(limit) {
        if (!this._settings || !shouldPersistPreferredLimit(limit))
            return;
        try {
            if (this._settings.get_uint(PREFERRED_LIMIT_KEY) !== limit)
                this._settings.set_uint(PREFERRED_LIMIT_KEY, limit);
        } catch (e) {
            console.warn(`[matepad-charge-limit] Failed saving ${PREFERRED_LIMIT_KEY}: ${e.message}`);
        }
    }

    _clearProxyRetryTimer() {
        if (this._proxyRetryTimerId !== 0) {
            GLib.Source.remove(this._proxyRetryTimerId);
            this._proxyRetryTimerId = 0;
        }
    }

    _scheduleProxyInitRetry() {
        if (this._destroyed)
            return;
        this._clearProxyRetryTimer();
        if (this._proxyInitAttempt >= PROXY_INIT_RETRY_DELAYS_MS.length) {
            console.warn('[matepad-charge-limit] D-Bus proxy init retries exhausted; staying unavailable.');
            return;
        }
        const delayMs = PROXY_INIT_RETRY_DELAYS_MS[this._proxyInitAttempt++];
        this._proxyRetryTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._proxyRetryTimerId = 0;
            if (!this._destroyed)
                this._initProxyAsync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _resetOwnerSession(newOwner) {
        if (this._ownerCancellable) {
            this._ownerCancellable.cancel();
            this._ownerCancellable = null;
        }
        this._ownerGen += 1;
        this._signalVersion += 1;
        this._appliedRefreshSeq = this._refreshSeq;
        this._opSeq += 1;
        this._pendingSeq = 0;
        this._busy = false;
        this._activeOwner = newOwner || null;
        if (this._activeOwner)
            this._ownerCancellable = new Gio.Cancellable();
    }

    _isOwnerCurrent(expectedOwnerGen, expectedOwner) {
        return !this._destroyed &&
            this._proxy !== null &&
            expectedOwnerGen === this._ownerGen &&
            expectedOwner !== null &&
            this._activeOwner === expectedOwner &&
            this._proxy.g_name_owner === expectedOwner;
    }

    _initProxyAsync() {
        if (this._destroyed)
            return;
        this._clearProxyRetryTimer();

        const initSeq = ++this._opSeq;
        Gio.DBusProxy.new_for_bus(
            resolveBusType(),
            Gio.DBusProxyFlags.NONE,
            CHARGE_LIMIT_IFACE_INFO,
            BUS_NAME,
            OBJECT_PATH,
            INTERFACE_NAME,
            this._cancellable,
            (_source, res) => {
                let proxy = null;
                try {
                    proxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    console.warn(`[matepad-charge-limit] D-Bus proxy init failed: ${e.message}`);
                    if (!this._destroyed && initSeq === this._opSeq) {
                        this._resetOwnerSession(null);
                        this._rawState = emptyRawState();
                        this._state = sanitizeBackendState(this._rawState);
                        this._syncUi();
                        this._scheduleProxyInitRetry();
                    }
                    return;
                }

                if (this._destroyed)
                    return;

                this._proxyInitAttempt = 0;
                this._proxy = proxy;
                this._proxySignals.push(
                    this._proxy.connect('g-properties-changed', (p, changedVariant, invalidatedProps) => {
                        if (!this._destroyed)
                            this._onPropertiesChanged(p, changedVariant, invalidatedProps);
                    }),
                    this._proxy.connect('notify::g-name-owner', () => {
                        if (!this._destroyed)
                            this._onNameOwnerChanged();
                    })
                );

                this._onNameOwnerChanged();
            }
        );
    }

    _onNameOwnerChanged() {
        if (this._destroyed || !this._proxy)
            return;

        const owner = this._proxy.g_name_owner || null;
        this._resetOwnerSession(owner);

        if (!owner) {
            // Backend service offline or restarting: discard all prior state and in-flight work.
            this._rawState = emptyRawState();
            this._state = sanitizeBackendState(this._rawState);
            this._syncUi();
            return;
        }

        // Seed initial state from fresh proxy cache once per owner, then fetch authoritative GetAll.
        const limitVar = this._proxy.get_cached_property('Limit');
        const capVar = this._proxy.get_cached_property('Capacity');
        const stateVar = this._proxy.get_cached_property('State');
        const supportedVar = this._proxy.get_cached_property('Supported');

        this._rawState = {
            available: true,
            supported: supportedVar !== null ? unwrapVariant(supportedVar) : false,
            limit: limitVar !== null ? unwrapVariant(limitVar) : null,
            capacity: capVar !== null ? unwrapVariant(capVar) : null,
            state: stateVar !== null ? unwrapVariant(stateVar) : 'Unknown',
        };
        this._state = sanitizeBackendState(this._rawState);
        this._syncUi();
        this._refreshProperties();
    }

    _onPropertiesChanged(proxy, changedVariant, invalidatedProps) {
        if (this._destroyed || !this._proxy || proxy !== this._proxy)
            return;

        const owner = this._proxy.g_name_owner || null;
        if (!owner || owner !== this._activeOwner)
            return;

        let changed = null;
        try {
            changed = changedVariant ? changedVariant.deepUnpack() : {};
        } catch (e) {
            console.warn(`[matepad-charge-limit] Failed unpacking PropertiesChanged: ${e.message}`);
            return;
        }

        // Merge ONLY the properties explicitly present in this PropertiesChanged signal.
        // Never overwrite authoritative fields (such as Supported from GetAll) with stale proxy cache.
        let mutated = false;
        if (Object.prototype.hasOwnProperty.call(changed, 'Limit')) {
            this._rawState.limit = unwrapVariant(changed.Limit);
            mutated = true;
        }
        if (Object.prototype.hasOwnProperty.call(changed, 'Capacity')) {
            this._rawState.capacity = unwrapVariant(changed.Capacity);
            mutated = true;
        }
        if (Object.prototype.hasOwnProperty.call(changed, 'State')) {
            this._rawState.state = unwrapVariant(changed.State);
            mutated = true;
        }
        if (Object.prototype.hasOwnProperty.call(changed, 'Supported')) {
            this._rawState.supported = unwrapVariant(changed.Supported);
            mutated = true;
        }

        const hasInvalidated = Array.isArray(invalidatedProps) && invalidatedProps.length > 0;
        if (mutated || hasInvalidated) {
            // Bump _signalVersion so any older in-flight GetAll started before this signal is discarded.
            this._signalVersion += 1;
            this._rawState.available = true;
            this._state = sanitizeBackendState(this._rawState);
            this._syncUi();
        }

        if (hasInvalidated && !this._busy)
            this._refreshProperties();
    }

    _refreshProperties(confirmSeq = 0, persistPreferredTarget = null) {
        if (this._destroyed || !this._proxy || !this._proxy.g_name_owner || !this._activeOwner) {
            if (confirmSeq !== 0 && confirmSeq === this._pendingSeq) {
                this._busy = false;
                this._pendingSeq = 0;
                this._rawState = emptyRawState();
                this._state = sanitizeBackendState(this._rawState);
                this._syncUi();
            }
            return;
        }

        const expectedOwner = this._activeOwner;
        const expectedOwnerGen = this._ownerGen;
        const startSignalVersion = this._signalVersion;
        const myRefreshSeq = ++this._refreshSeq;
        const callCancellable = this._ownerCancellable ?? this._cancellable;

        this._proxy.call(
            'org.freedesktop.DBus.Properties.GetAll',
            new GLib.Variant('(s)', [INTERFACE_NAME]),
            Gio.DBusCallFlags.NONE,
            resolveCallTimeoutMs(),
            callCancellable,
            (proxy, res) => {
                let reply = null;
                try {
                    reply = proxy.call_finish(res);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    if (!this._isOwnerCurrent(expectedOwnerGen, expectedOwner))
                        return;
                    console.warn(`[matepad-charge-limit] GetAll failed: ${e.message}`);
                    if (confirmSeq !== 0 && confirmSeq === this._pendingSeq) {
                        this._busy = false;
                        this._pendingSeq = 0;
                    }
                    this._syncUi();
                    return;
                }

                // Discard late reply if destroyed, offline, owner changed, or service restarted.
                if (!this._isOwnerCurrent(expectedOwnerGen, expectedOwner))
                    return;

                // Discard superseded SetLimit confirmation.
                if (confirmSeq !== 0 && confirmSeq !== this._pendingSeq)
                    return;

                // Discard stale GetAll ONLY if:
                // 1) a PropertiesChanged / owner change happened after this GetAll started, OR
                // 2) a newer GetAll (higher _refreshSeq) already returned and applied earlier, OR
                // 3) a non-confirm background GetAll finished while a SetLimit is in flight.
                // Crucially, applying an earlier GetAll does NOT bump _signalVersion, so a
                // concurrent newer GetAll arriving in order ALWAYS applies cleanly!
                const isStale =
                    startSignalVersion !== this._signalVersion ||
                    myRefreshSeq < this._appliedRefreshSeq ||
                    (confirmSeq === 0 && this._busy);

                if (isStale) {
                    if (confirmSeq !== 0 && confirmSeq === this._pendingSeq) {
                        if (
                            persistPreferredTarget !== null &&
                            this._state.available &&
                            this._state.supported &&
                            this._state.limit === persistPreferredTarget
                        ) {
                            this._savePreferredLimit(persistPreferredTarget);
                        }
                        this._busy = false;
                        this._pendingSeq = 0;
                        this._syncUi();
                    }
                    return;
                }

                try {
                    const [props] = reply.deepUnpack();
                    this._appliedRefreshSeq = Math.max(this._appliedRefreshSeq, myRefreshSeq);
                    this._rawState = {
                        available: true,
                        supported: props?.Supported !== undefined ? unwrapVariant(props.Supported) : false,
                        limit: props?.Limit !== undefined ? unwrapVariant(props.Limit) : null,
                        capacity: props?.Capacity !== undefined ? unwrapVariant(props.Capacity) : null,
                        state: props?.State !== undefined ? unwrapVariant(props.State) : 'Unknown',
                    };
                    this._state = sanitizeBackendState(this._rawState);

                    if (
                        persistPreferredTarget !== null &&
                        this._state.available &&
                        this._state.supported &&
                        this._state.limit === persistPreferredTarget
                    ) {
                        this._savePreferredLimit(persistPreferredTarget);
                    }
                } catch (e) {
                    console.warn(`[matepad-charge-limit] Failed parsing GetAll reply: ${e.message}`);
                    this._rawState = emptyRawState();
                    this._state = sanitizeBackendState(this._rawState);
                } finally {
                    if (confirmSeq !== 0 && confirmSeq === this._pendingSeq) {
                        this._busy = false;
                        this._pendingSeq = 0;
                    }
                    this._syncUi();
                }
            }
        );
    }

    _applyLimit(targetLimit) {
        if (this._destroyed || this._busy)
            return;
        if (!this._proxy || !this._proxy.g_name_owner || !this._activeOwner) {
            this._rawState = emptyRawState();
            this._state = sanitizeBackendState(this._rawState);
            this._syncUi();
            return;
        }
        if (!this._state.available || !this._state.supported)
            return;
        if (!isValidLimit(targetLimit)) {
            console.warn(`[matepad-charge-limit] Refusing invalid target limit: ${targetLimit}`);
            return;
        }

        if (this._state.limit === targetLimit) {
            if (shouldPersistPreferredLimit(targetLimit))
                this._savePreferredLimit(targetLimit);
            return;
        }

        const expectedOwner = this._activeOwner;
        const expectedOwnerGen = this._ownerGen;
        const seq = ++this._opSeq;
        this._pendingSeq = seq;
        this._busy = true;
        this._syncUi();

        const callCancellable = this._ownerCancellable ?? this._cancellable;

        this._proxy.call(
            'SetLimit',
            new GLib.Variant('(u)', [targetLimit]),
            Gio.DBusCallFlags.NONE,
            resolveCallTimeoutMs(),
            callCancellable,
            (proxy, res) => {
                try {
                    proxy.call_finish(res);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    if (!this._isOwnerCurrent(expectedOwnerGen, expectedOwner))
                        return;
                    console.warn(`[matepad-charge-limit] SetLimit(${targetLimit}) failed: ${e.message}`);
                    if (seq !== this._pendingSeq)
                        return;
                    this._busy = false;
                    this._pendingSeq = 0;
                    // Roll back UI immediately to real backend state, then re-verify asynchronously.
                    this._syncUi();
                    this._refreshProperties();
                    return;
                }

                if (!this._isOwnerCurrent(expectedOwnerGen, expectedOwner) || seq !== this._pendingSeq)
                    return;

                // Confirm authoritative D-Bus properties before clearing busy & persisting preference.
                const persistTarget = shouldPersistPreferredLimit(targetLimit) ? targetLimit : null;
                this._refreshProperties(seq, persistTarget);
            }
        );
    }

    _syncUi() {
        if (this._destroyed)
            return;

        const view = computeToggleViewState(this._state, this._busy);

        this.checked = view.checked;
        this.subtitle = view.subtitle;
        this.iconName = view.iconName;
        this.reactive = view.reactive;
        this.menuEnabled = view.menuEnabled;

        // GNOME Shell 46 QuickMenuToggle binds reactive to _menuButton, not the inner QuickToggle.
        const innerToggle = this._box?.get_first_child?.() ?? null;
        if (innerToggle && typeof innerToggle.reactive === 'boolean')
            innerToggle.reactive = view.reactive;

        if (!view.menuEnabled && this.menu?.isOpen)
            this.menu.close(false);

        if (this._statusItem)
            this._statusItem.label.text = formatStatusRow(this._state);

        for (const [presetLimit, item] of this._presetItems) {
            item.setOrnament(
                presetLimit === view.activePreset
                    ? PopupMenu.Ornament.DOT
                    : PopupMenu.Ornament.NONE
            );
            item.setSensitive(view.reactive);
        }
    }

    _cleanup() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._clearProxyRetryTimer();
        this._opSeq += 1;
        this._ownerGen += 1;
        this._signalVersion += 1;
        this._pendingSeq = 0;
        this._activeOwner = null;
        this._busy = false;

        if (this._ownerCancellable) {
            this._ownerCancellable.cancel();
            this._ownerCancellable = null;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._proxy) {
            for (const id of this._proxySignals)
                this._proxy.disconnect(id);
            this._proxySignals = [];
            this._proxy = null;
        }

        if (this._qsMenu && this._qsMenuSignalId) {
            this._qsMenu.disconnect(this._qsMenuSignalId);
            this._qsMenuSignalId = 0;
        }
        this._qsMenu = null;

        if (this.menu && this._subMenuSignalId) {
            this.menu.disconnect(this._subMenuSignalId);
            this._subMenuSignalId = 0;
        }

        if (this._settings && this._settingsSignalId) {
            this._settings.disconnect(this._settingsSignalId);
            this._settingsSignalId = 0;
        }
        this._settings = null;

        this._presetItems.clear();
        this._statusItem = null;
        this._presetSection = null;

        if (this.menu) {
            this.menu.close(false);
            this.menu.destroy();
            this.menu = null;
        }
    }

    destroy() {
        this._cleanup();
        super.destroy();
    }
});

const ChargeLimitIndicator = GObject.registerClass(
class ChargeLimitIndicator extends QuickSettings.SystemIndicator {
    _init(settings) {
        super._init();
        // Intentionally do NOT call this._addIndicator() so zero extra icons appear on the top bar.
        this._toggle = new ChargeLimitToggle(settings);
        this.quickSettingsItems.push(this._toggle);
    }

    destroy() {
        const items = this.quickSettingsItems.splice(0);
        for (const item of items)
            item.destroy();
        this._toggle = null;
        super.destroy();
    }
});

export default class MatepadChargeLimitExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._indicator = new ChargeLimitIndicator(this._settings);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        this._settings = null;
    }
}
