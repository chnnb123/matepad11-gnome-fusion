// Isolated Headless GNOME Shell 46.0 regression test for matepad-charge-limit@matepad11.local
//
// Safety guarantees:
// - Runs ONLY inside a fresh disposable dbus-run-session with isolated HOME / XDG_DATA_HOME /
//   XDG_CONFIG_HOME / XDG_CACHE_HOME / XDG_RUNTIME_DIR set BEFORE spawning dbus-run-session.
// - Sets MATEPAD_CHARGE_LIMIT_TEST_BUS=session and starts a local mock org.matepad.ChargeLimit
//   service on the disposable session bus — NEVER talks to the real system bus or modifies
//   /sys/module/dby_chg/parameters/limit_pct or the user's real dconf/gsettings.
// - Uses 1464x915 virtual monitor matching MatePad 11 logical screen resolution.
//
// Run on tablet with: gjs -m test_headless.mjs

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const EXT_UUID = 'matepad-charge-limit@matepad11.local';
const HARNESS_UUID = 'matepad-charge-limit-harness@test.local';

function getScriptDir() {
    const file = Gio.File.new_for_uri(import.meta.url);
    return file.get_parent().get_path();
}

function writeTextFile(path, content) {
    const file = Gio.File.new_for_path(path);
    const parent = file.get_parent();
    if (parent && !parent.query_exists(null))
        parent.make_directory_with_parents(null);
    file.replace_contents(
        new TextEncoder().encode(content),
        null,
        false,
        Gio.FileCreateFlags.REPLACE_DESTINATION,
        null
    );
}

function copyFile(srcPath, dstPath) {
    const src = Gio.File.new_for_path(srcPath);
    const dst = Gio.File.new_for_path(dstPath);
    const parent = dst.get_parent();
    if (parent && !parent.query_exists(null))
        parent.make_directory_with_parents(null);
    src.copy(dst, Gio.FileCopyFlags.OVERWRITE, null, null);
}

function removeTree(path) {
    const file = Gio.File.new_for_path(path);
    if (!file.query_exists(null))
        return;
    const info = file.query_info(
        'standard::type,standard::name',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        null
    );
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        const enumerator = file.enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null
        );
        let child;
        while ((child = enumerator.next_file(null)) !== null)
            removeTree(GLib.build_filenamev([path, child.get_name()]));
        enumerator.close(null);
    }
    file.delete(null);
}

function buildMockServiceScript() {
    return `#!/usr/bin/env gjs
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const CHARGE_IFACE_XML = \`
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
\`;

const CONTROL_IFACE_XML = \`
<node>
  <interface name="org.matepad.ChargeLimit.MockControl">
    <method name="SetBehavior">
      <arg name="delayMs" type="u" direction="in"/>
      <arg name="failNext" type="b" direction="in"/>
      <arg name="failMessage" type="s" direction="in"/>
    </method>
    <method name="SetNextGetAllDelay">
      <arg name="delayMs" type="u" direction="in"/>
    </method>
    <method name="SetGetAllDelays">
      <arg name="delaysMs" type="au" direction="in"/>
    </method>
    <method name="SetExternalState">
      <arg name="limit" type="u" direction="in"/>
      <arg name="capacity" type="u" direction="in"/>
      <arg name="state" type="s" direction="in"/>
      <arg name="supported" type="b" direction="in"/>
      <arg name="emitSignal" type="b" direction="in"/>
    </method>
    <method name="EmitCapacityOnly">
      <arg name="capacity" type="u" direction="in"/>
    </method>
    <method name="SetOnline">
      <arg name="online" type="b" direction="in"/>
    </method>
    <method name="ReleaseNameKeepObject">
    </method>
    <method name="GetCallHistory">
      <arg name="calls" type="au" direction="out"/>
    </method>
    <method name="ResetCallHistory"/>
  </interface>
</node>
\`;

const CHARGE_NODE_INFO = Gio.DBusNodeInfo.new_for_xml(CHARGE_IFACE_XML);
const PROPS_IFACE_XML = \`
<node>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="property_name" type="s" direction="in"/>
      <arg name="value" type="v" direction="out"/>
    </method>
    <method name="GetAll">
      <arg name="interface_name" type="s" direction="in"/>
      <arg name="props" type="a{sv}" direction="out"/>
    </method>
  </interface>
</node>
\`;
const PROPS_NODE_INFO = Gio.DBusNodeInfo.new_for_xml(PROPS_IFACE_XML);

const state = {
    limit: 100,
    capacity: 100,
    chargeState: 'Charging',
    supported: true,
    delayMs: 0,
    getAllDelayQueue: [],
    failNext: false,
    failMessage: 'mock failure',
    calls: [],
};

let chargeBusOwnerId = 0;
let chargeRegId = 0;
let propsRegId = 0;
let sessionConn = null;

function buildPropsVariant(snap) {
    return new GLib.Variant('(a{sv})', [{
        Limit: new GLib.Variant('u', snap.limit),
        Capacity: new GLib.Variant('u', snap.capacity),
        State: new GLib.Variant('s', snap.chargeState),
        Supported: new GLib.Variant('b', snap.supported),
    }]);
}

function emitPropsChanged(changed) {
    if (!sessionConn || !chargeRegId)
        return;
    sessionConn.emit_signal(
        null,
        '/org/matepad/ChargeLimit',
        'org.freedesktop.DBus.Properties',
        'PropertiesChanged',
        new GLib.Variant('(sa{sv}as)', ['org.matepad.ChargeLimit', changed, []])
    );
}

function registerChargeObject() {
    if (!sessionConn || chargeRegId !== 0)
        return;

    chargeRegId = sessionConn.register_object(
        '/org/matepad/ChargeLimit',
        CHARGE_NODE_INFO.interfaces[0],
        (_conn, _sender, _path, _iface, methodName, parameters, invocation) => {
            if (methodName !== 'SetLimit') {
                invocation.return_dbus_error('org.freedesktop.DBus.Error.UnknownMethod', methodName);
                return;
            }
            const [limit] = parameters.deepUnpack();
            state.calls.push(limit);
            const delay = state.delayMs;
            const shouldFail = state.failNext;
            const failMsg = state.failMessage;
            state.failNext = false;

            const finish = () => {
                if (shouldFail) {
                    invocation.return_dbus_error('org.matepad.ChargeLimit.Failed', failMsg);
                    return GLib.SOURCE_REMOVE;
                }
                if (limit < 50 || limit > 100) {
                    invocation.return_dbus_error(
                        'org.freedesktop.DBus.Error.InvalidArgs',
                        'limit must be 50..100'
                    );
                    return GLib.SOURCE_REMOVE;
                }
                state.limit = limit;
                emitPropsChanged({
                    Limit: new GLib.Variant('u', state.limit),
                    Capacity: new GLib.Variant('u', state.capacity),
                    State: new GLib.Variant('s', state.chargeState),
                });
                invocation.return_value(null);
                return GLib.SOURCE_REMOVE;
            };

            if (delay > 0)
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, finish);
            else
                GLib.idle_add(GLib.PRIORITY_DEFAULT, finish);
        },
        null,
        null
    );

    // Custom org.freedesktop.DBus.Properties handler so GetAll can be delayed
    // with a captured snapshot to test real out-of-order replies and late callbacks!
    propsRegId = sessionConn.register_object(
        '/org/matepad/ChargeLimit',
        PROPS_NODE_INFO.interfaces[0],
        (_conn, _sender, _path, _iface, methodName, parameters, invocation) => {
            if (methodName === 'GetAll') {
                const snap = {
                    limit: state.limit,
                    capacity: state.capacity,
                    chargeState: state.chargeState,
                    supported: state.supported,
                };
                const delay = state.getAllDelayQueue.length > 0
                    ? state.getAllDelayQueue.shift()
                    : 0;

                const replyNow = () => {
                    invocation.return_value(buildPropsVariant(snap));
                    return GLib.SOURCE_REMOVE;
                };
                if (delay > 0)
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, replyNow);
                else
                    replyNow();
                return;
            }
            if (methodName === 'Get') {
                const [, propName] = parameters.deepUnpack();
                const map = {
                    Limit: new GLib.Variant('u', state.limit),
                    Capacity: new GLib.Variant('u', state.capacity),
                    State: new GLib.Variant('s', state.chargeState),
                    Supported: new GLib.Variant('b', state.supported),
                };
                if (map[propName])
                    invocation.return_value(new GLib.Variant('(v)', [map[propName]]));
                else
                    invocation.return_dbus_error('org.freedesktop.DBus.Error.UnknownProperty', propName);
                return;
            }
            invocation.return_dbus_error('org.freedesktop.DBus.Error.UnknownMethod', methodName);
        },
        null,
        null
    );
}

function unregisterChargeObject() {
    if (sessionConn && chargeRegId !== 0) {
        sessionConn.unregister_object(chargeRegId);
        chargeRegId = 0;
    }
    if (sessionConn && propsRegId !== 0) {
        sessionConn.unregister_object(propsRegId);
        propsRegId = 0;
    }
}

function setOnline(online) {
    if (online) {
        registerChargeObject();
        if (chargeBusOwnerId === 0) {
            chargeBusOwnerId = Gio.bus_own_name(
                Gio.BusType.SESSION,
                'org.matepad.ChargeLimit',
                Gio.BusNameOwnerFlags.NONE,
                null,
                null,
                null
            );
        }
    } else {
        if (chargeBusOwnerId !== 0) {
            Gio.bus_unown_name(chargeBusOwnerId);
            chargeBusOwnerId = 0;
        }
        unregisterChargeObject();
    }
}

const controlImpl = {
    SetBehavior(delayMs, failNext, failMessage) {
        state.delayMs = delayMs;
        state.failNext = failNext;
        state.failMessage = failMessage;
    },
    SetNextGetAllDelay(delayMs) {
        state.getAllDelayQueue = delayMs > 0 ? [delayMs] : [];
    },
    SetGetAllDelays(delaysMs) {
        state.getAllDelayQueue = Array.from(delaysMs);
    },
    SetExternalState(limit, capacity, chargeState, supported, emitSignal) {
        state.limit = limit;
        state.capacity = capacity;
        state.chargeState = chargeState;
        state.supported = supported;
        if (emitSignal) {
            emitPropsChanged({
                Limit: new GLib.Variant('u', state.limit),
                Capacity: new GLib.Variant('u', state.capacity),
                State: new GLib.Variant('s', state.chargeState),
                Supported: new GLib.Variant('b', state.supported),
            });
        }
    },
    EmitCapacityOnly(capacity) {
        state.capacity = capacity;
        emitPropsChanged({
            Capacity: new GLib.Variant('u', state.capacity),
        });
    },
    SetOnline(online) {
        setOnline(online);
    },
    ReleaseNameKeepObject() {
        // Release well-known name so clients observe notify::g-name-owner -> null,
        // while keeping in-flight delayed replies alive to test late callback rejection!
        if (chargeBusOwnerId !== 0) {
            Gio.bus_unown_name(chargeBusOwnerId);
            chargeBusOwnerId = 0;
        }
    },
    GetCallHistory() {
        return state.calls.slice();
    },
    ResetCallHistory() {
        state.calls = [];
    },
};

const loop = new GLib.MainLoop(null, false);

Gio.bus_own_name(
    Gio.BusType.SESSION,
    'org.matepad.ChargeLimit.MockControl',
    Gio.BusNameOwnerFlags.NONE,
    (conn) => {
        sessionConn = conn;
        const ctrl = Gio.DBusExportedObject.wrapJSObject(CONTROL_IFACE_XML, controlImpl);
        ctrl.export(conn, '/org/matepad/ChargeLimitMock');
        setOnline(true);
    },
    () => {
        print('MOCK_DBUS_READY');
    },
    () => {
        printerr('MOCK_DBUS_NAME_LOST');
        loop.quit();
    }
);

loop.run();
`;
}

function buildHarnessExtensionCode() {
    return `import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const TARGET_UUID = '${EXT_UUID}';

function sleepMs(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

async function waitFor(predicate, label, timeoutMs = 5000) {
    const start = GLib.get_monotonic_time();
    while ((GLib.get_monotonic_time() - start) / 1000 < timeoutMs) {
        if (predicate())
            return;
        await sleepMs(20);
    }
    throw new Error('TIMEOUT waiting for: ' + label);
}

function assert(cond, msg) {
    if (!cond)
        throw new Error('ASSERT FAILED: ' + msg);
}

function assertEqual(actual, expected, msg) {
    if (actual !== expected)
        throw new Error('ASSERT FAILED: ' + msg + ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual));
}

function callMockControl(method, variant = null) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            'org.matepad.ChargeLimit.MockControl',
            '/org/matepad/ChargeLimitMock',
            'org.matepad.ChargeLimit.MockControl',
            method,
            variant,
            null,
            Gio.DBusCallFlags.NONE,
            5000,
            null,
            (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

async function getCallHistory() {
    const reply = await callMockControl('GetCallHistory');
    const [calls] = reply.deepUnpack();
    return calls;
}

export default class HarnessExtension extends Extension {
    enable() {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._run().catch(e => {
                printerr('HARNESS_FATAL: ' + e.message + '\\n' + (e.stack || ''));
                Meta.exit(Meta.ExitCode.ERROR);
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    disable() {}

    async _run() {
        const extMgr = Main.extensionManager;
        const qs = Main.panel.statusArea.quickSettings;

        // Ensure target extension loaded cleanly
        await waitFor(() => {
            const ext = extMgr.lookup(TARGET_UUID);
            return ext && ext.stateObj && ext.stateObj._indicator && ext.stateObj._indicator._toggle;
        }, 'target extension enabled');

        const extObj = extMgr.lookup(TARGET_UUID).stateObj;
        const indicator = extObj._indicator;
        const toggle = indicator._toggle;
        const settings = extObj._settings;

        // Wait for initial async D-Bus sync (100%, Charging, Supported=true)
        await waitFor(() => toggle.reactive && toggle.subtitle === '不限制', 'initial D-Bus sync');

        // PASS 1: Load into Quick Settings, zero top bar icons, initial state
        assertEqual(indicator.visible, false, 'indicator must remain hidden (zero topbar icon)');
        assertEqual(indicator.get_n_children(), 0, 'indicator must have 0 topbar children');
        assert(qs.menu._grid.contains(toggle), 'toggle must be inside QuickSettings grid');
        assert(qs.menu._overlay.contains(toggle.menu.actor), 'toggle submenu actor must be in QuickSettings overlay');
        assertEqual(toggle.title, '充电保护', 'title');
        assertEqual(toggle.checked, false, 'initial checked=false at 100%');
        assertEqual(toggle.subtitle, '不限制', 'initial subtitle');
        assertEqual(toggle.menuEnabled, true, 'initial menuEnabled=true');
        assertEqual(toggle._statusItem.label.text, '当前电量 100% · 充电中', 'initial status row');
        assertEqual(toggle._presetItems.get(100)._ornament, PopupMenu.Ornament.DOT, '100% dot active');
        assertEqual(toggle._presetItems.get(80)._ornament, PopupMenu.Ornament.NONE, '80% dot inactive');
        print('PASS_1_LOAD_AND_ZERO_TOPBAR');

        // PASS 2: Main pill click 100% -> 80% -> 100% (verify busy state does not fake success)
        await callMockControl('ResetCallHistory');
        await callMockControl('SetBehavior', new GLib.Variant('(ubs)', [120, false, '']));
        toggle.emit('clicked', 1);
        assertEqual(toggle.subtitle, '设置中…', 'busy subtitle shown immediately');
        assertEqual(toggle.reactive, false, 'reactive=false while busy');
        assertEqual(toggle.menuEnabled, false, 'menuEnabled=false while busy');
        assertEqual(toggle.checked, false, 'checked NOT prematurely faked during 100->80');

        await waitFor(() => toggle.reactive && toggle.subtitle === '上限 80%', 'set to 80%');
        assertEqual(toggle.checked, true, 'checked=true at 80%');
        assertEqual(toggle._statusItem.label.text, '当前电量 100% · 充电中（到 80% 停充，掉至 77% 复充）', '80% status row');
        assertEqual(toggle._presetItems.get(80)._ornament, PopupMenu.Ornament.DOT, '80% dot active');
        assertEqual(toggle._presetItems.get(100)._ornament, PopupMenu.Ornament.NONE, '100% dot inactive');

        await callMockControl('SetBehavior', new GLib.Variant('(ubs)', [0, false, '']));
        toggle.emit('clicked', 1);
        await waitFor(() => toggle.reactive && toggle.subtitle === '不限制', 'toggle back to 100%');
        assertEqual(toggle.checked, false, 'checked=false back at 100%');
        assertEqual(toggle._presetItems.get(100)._ornament, PopupMenu.Ornament.DOT, '100% dot restored');
        const hist2 = await getCallHistory();
        assertEqual(hist2.join(','), '80,100', 'call history for 100->80->100');
        print('PASS_2_MAIN_PILL_TOGGLE_100_80_100');

        // PASS 3: Submenu pick 85% persists preferred-limit, then main pill toggles 85 <-> 100
        await callMockControl('ResetCallHistory');
        toggle.menu.open(false);
        assertEqual(toggle.menu.isOpen, true, 'submenu opened');
        toggle._presetItems.get(85).emit('activate', null);
        await waitFor(() => toggle.reactive && toggle.subtitle === '上限 85%', 'submenu pick 85%');
        assertEqual(toggle.checked, true, 'checked=true at 85%');
        assertEqual(settings.get_uint('preferred-limit'), 85, 'preferred-limit persisted as 85');
        assertEqual(toggle._presetItems.get(85)._ornament, PopupMenu.Ornament.DOT, '85% dot active');
        assertEqual(toggle._statusItem.label.text, '当前电量 100% · 充电中（到 85% 停充，掉至 82% 复充）', '85% status row');

        // Click main pill -> 100% (preferred-limit stays 85)
        toggle.emit('clicked', 1);
        await waitFor(() => toggle.reactive && toggle.subtitle === '不限制', '85 -> 100');
        assertEqual(settings.get_uint('preferred-limit'), 85, 'preferred-limit preserved on 100%');

        // Click main pill again -> restores 85%
        toggle.emit('clicked', 1);
        await waitFor(() => toggle.reactive && toggle.subtitle === '上限 85%', '100 -> restored 85');
        assertEqual(toggle.checked, true, 'checked=true restored 85%');
        const hist3 = await getCallHistory();
        assertEqual(hist3.join(','), '85,100,85', 'call history for preset 85 cycle');
        print('PASS_3_SUBMENU_PRESET_85_PERSIST_AND_TOGGLE');

        // PASS 4: External PropertiesChanged signal syncs UI automatically
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [90, 76, 'Full', true, true]));
        await waitFor(() => toggle.subtitle === '上限 90%', 'external PropertiesChanged 90%');
        assertEqual(toggle.checked, true, 'external 90% checked=true');
        assertEqual(toggle._statusItem.label.text, '当前电量 76% · 已满（到 90% 停充，掉至 87% 复充）', 'external status row');
        assertEqual(toggle._presetItems.get(90)._ornament, PopupMenu.Ornament.DOT, '90% dot active');
        print('PASS_4_EXTERNAL_PROPERTIES_CHANGED');

        // PASS 5: Concurrent rapid clicks re-entrancy guard
        await callMockControl('ResetCallHistory');
        await callMockControl('SetBehavior', new GLib.Variant('(ubs)', [200, false, '']));
        toggle.emit('clicked', 1); // 90 -> 100
        assertEqual(toggle.subtitle, '设置中…', 'busy during concurrent test');
        assertEqual(toggle.reactive, false, 'reactive=false during concurrent test');
        toggle.emit('clicked', 1);
        toggle.emit('clicked', 1);
        toggle._presetItems.get(80).emit('activate', null);
        toggle._presetItems.get(85).emit('activate', null);
        await waitFor(() => toggle.reactive && toggle.subtitle === '不限制', 'concurrent single call completed');
        const hist5 = await getCallHistory();
        assertEqual(hist5.length, 1, 'only 1 SetLimit call executed during concurrent spam');
        assertEqual(hist5[0], 100, 'concurrent single call target=100');
        print('PASS_5_CONCURRENT_REENTRANCY_GUARD');

        // PASS 6: Backend failure rolls back UI cleanly without getting stuck
        await callMockControl('ResetCallHistory');
        await callMockControl('SetBehavior', new GLib.Variant('(ubs)', [60, true, 'simulated write failure']));
        toggle.emit('clicked', 1); // attempts 100 -> 85, will fail
        assertEqual(toggle.subtitle, '设置中…', 'busy before failure');
        await waitFor(() => toggle.reactive && toggle.subtitle === '不限制', 'rollback after SetLimit error');
        assertEqual(toggle.checked, false, 'checked rolled back to false');
        assertEqual(toggle.menuEnabled, true, 'menuEnabled restored after error');
        assertEqual(settings.get_uint('preferred-limit'), 85, 'preferred-limit intact after error');
        print('PASS_6_BACKEND_FAILURE_ROLLBACK');

        // PASS 7: Supported=false (without signal) refreshed via GetAll, then Capacity-only signal MUST stay disabled
        await callMockControl('SetBehavior', new GLib.Variant('(ubs)', [0, false, '']));
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [80, 70, 'Charging', false, false]));
        toggle._refreshProperties();
        await waitFor(() => !toggle.reactive && toggle.subtitle === '不可用', 'Supported=false via GetAll');
        assertEqual(toggle.checked, false, 'unsupported checked=false');
        assertEqual(toggle.menuEnabled, false, 'unsupported menuEnabled=false');
        assertEqual(toggle._statusItem.label.text, '充电保护服务不可用', 'unsupported status row');

        // Emit ONLY Capacity signal (proxy cache still holds old Supported=true!) — must NOT re-enable!
        await callMockControl('EmitCapacityOnly', new GLib.Variant('(u)', [63]));
        await sleepMs(120);
        assertEqual(toggle.reactive, false, 'Capacity-only signal must NOT re-enable when Supported=false');
        assertEqual(toggle.menuEnabled, false, 'Capacity-only signal must keep menu disabled');
        assertEqual(toggle.checked, false, 'Capacity-only signal must keep checked=false');
        assertEqual(toggle.subtitle, '不可用', 'Capacity-only signal must keep subtitle=不可用');
        assertEqual(toggle._statusItem.label.text, '充电保护服务不可用', 'Capacity-only signal keeps unavailable status');

        // Clicking while unsupported must be a safe no-op
        await callMockControl('ResetCallHistory');
        toggle.emit('clicked', 1);
        await sleepMs(60);
        assertEqual((await getCallHistory()).length, 0, 'no SetLimit call when unsupported');
        print('PASS_7_SUPPORTED_FALSE_CAPACITY_ONLY_STAYS_DISABLED');

        // PASS 8: Signal-less concurrent GetAll (IN-ORDER arrival: old 100 returns FIRST, newer 90 & Supported=false return SECOND)
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [100, 95, 'Charging', true, true]));
        await waitFor(() => toggle.reactive && toggle.subtitle === '不限制', 'reset to 100% before signalless in-order GetAll test');

        // Subcase 8a: GetAll #1 (100, delay 60ms) returns BEFORE GetAll #2 (90, delay 220ms), with NO PropertiesChanged signal
        await callMockControl('SetGetAllDelays', new GLib.Variant('(au)', [[60, 220]]));
        toggle._refreshProperties(); // GetAll #1 captures Limit=100
        await sleepMs(15);
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [90, 82, 'Not charging', true, false]));
        toggle._refreshProperties(); // GetAll #2 captures Limit=90 (concurrent with #1!)
        await sleepMs(90); // GetAll #1 (100) has returned first
        assertEqual(toggle.subtitle, '不限制', 'GetAll #1 (100) applied cleanly first');
        await waitFor(() => toggle.subtitle === '上限 90%', 'in-order GetAll #2 (90) MUST NOT be discarded after GetAll #1');
        assertEqual(toggle.checked, true, 'in-order GetAll #2 checked=true');
        assertEqual(toggle._statusItem.label.text, '当前电量 82% · 未充电（到 90% 停充，掉至 87% 复充）', 'in-order GetAll #2 status row');

        // Subcase 8b: GetAll #1 (90/Supported=true, delay 60ms) returns BEFORE GetAll #2 (Supported=false, delay 220ms), NO signal
        await callMockControl('SetGetAllDelays', new GLib.Variant('(au)', [[60, 220]]));
        toggle._refreshProperties(); // GetAll #1 captures Supported=true
        await sleepMs(15);
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [90, 82, 'Not charging', false, false]));
        toggle._refreshProperties(); // GetAll #2 captures Supported=false
        await waitFor(() => !toggle.reactive && toggle.subtitle === '不可用', 'in-order GetAll #2 (Supported=false) MUST NOT be discarded');
        assertEqual(toggle.checked, false, 'in-order GetAll #2 Supported=false checked=false');
        print('PASS_8_CONCURRENT_GETALL_SIGNALLESS_IN_ORDER');

        // PASS 9: Signal-less concurrent GetAll (REVERSE-ORDER arrival: newer 90 returns FIRST, old 100 returns SECOND)
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [100, 95, 'Charging', true, true]));
        await waitFor(() => toggle.reactive && toggle.subtitle === '不限制', 'reset to 100% before signalless reverse-order GetAll test');

        await callMockControl('SetGetAllDelays', new GLib.Variant('(au)', [[320, 0]]));
        toggle._refreshProperties(); // GetAll #1 captures Limit=100, delayed 320ms
        await sleepMs(20);
        // Silently change backend to 90 (NO PropertiesChanged signal!) and fire GetAll #2 (0ms delay)
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [90, 81, 'Not charging', true, false]));
        toggle._refreshProperties(); // GetAll #2 returns immediately with Limit=90
        await waitFor(() => toggle.subtitle === '上限 90%', 'reverse-order fast GetAll #2 (90) applied');
        assertEqual(toggle.checked, true, 'reverse-order GetAll #2 checked=true');

        // Wait past 320ms so delayed older GetAll #1 (100) arrives — MUST be discarded by _refreshSeq < _appliedRefreshSeq!
        await sleepMs(400);
        assertEqual(toggle.subtitle, '上限 90%', 'reverse-order stale GetAll #1 (100) must NOT overwrite newer 90%');
        assertEqual(toggle.checked, true, 'checked remains true after reverse-order stale GetAll #1');
        assertEqual(toggle._statusItem.label.text, '当前电量 81% · 未充电（到 90% 停充，掉至 87% 复充）', 'status row remains 90%');
        print('PASS_9_CONCURRENT_GETALL_SIGNALLESS_REVERSE_ORDER');

        // PASS 10: Out-of-order GetAll reply (stale 100 arriving AFTER PropertiesChanged 90) MUST be discarded
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [100, 95, 'Charging', true, true]));
        await waitFor(() => toggle.reactive && toggle.subtitle === '不限制', 'reset to 100% before signal out-of-order test');

        await callMockControl('SetNextGetAllDelay', new GLib.Variant('(u)', [300]));
        toggle._refreshProperties();
        await sleepMs(40);
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [90, 81, 'Not charging', true, true]));
        await waitFor(() => toggle.subtitle === '上限 90%', 'signal 90% applied');
        await sleepMs(380);
        assertEqual(toggle.subtitle, '上限 90%', 'stale GetAll(100) must NOT overwrite signal 90%');
        assertEqual(toggle.checked, true, 'checked remains true after stale GetAll(100) vs signal');
        print('PASS_10_OUT_OF_ORDER_GETALL_OLD_100_AFTER_SIGNAL_90');

        // PASS 11: Real GDBus call timeout (MATEPAD_CHARGE_LIMIT_TEST_TIMEOUT_MS=350, mock delays 900ms)
        await callMockControl('ResetCallHistory');
        await callMockControl('SetBehavior', new GLib.Variant('(ubs)', [900, false, '']));
        toggle.emit('clicked', 1); // attempts 90 -> 100, times out at 350ms
        assertEqual(toggle.subtitle, '设置中…', 'busy during timeout test');
        assertEqual(toggle.reactive, false, 'reactive=false while awaiting timed-out call');
        await waitFor(() => toggle.reactive && toggle.subtitle === '上限 90%', 'real timeout rolled back to 90%', 2000);
        assertEqual(toggle.checked, true, 'checked stayed true on timeout rollback');
        assertEqual(toggle.menuEnabled, true, 'menuEnabled restored after timeout');
        await sleepMs(700);
        await callMockControl('SetBehavior', new GLib.Variant('(ubs)', [0, false, '']));
        print('PASS_11_REAL_DBUS_TIMEOUT_ROLLBACK');

        // PASS 12: Late callback arriving AFTER backend goes offline MUST be discarded
        await callMockControl('SetExternalState', new GLib.Variant('(uusbb)', [85, 70, 'Charging', true, true]));
        await waitFor(() => toggle.reactive && toggle.subtitle === '上限 85%', 'ready at 85% for offline late-callback test');

        await callMockControl('SetNextGetAllDelay', new GLib.Variant('(u)', [300]));
        toggle._refreshProperties();
        await sleepMs(40);
        await callMockControl('ReleaseNameKeepObject');
        await waitFor(() => !toggle.reactive && toggle.subtitle === '不可用', 'immediate offline degrade');
        assertEqual(toggle.checked, false, 'offline checked=false');

        await sleepMs(380);
        assertEqual(toggle.reactive, false, 'late GetAll after offline must NOT re-enable toggle');
        assertEqual(toggle.checked, false, 'late GetAll after offline must NOT set checked=true');
        assertEqual(toggle.subtitle, '不可用', 'late GetAll after offline must keep subtitle=不可用');

        await callMockControl('SetOnline', new GLib.Variant('(b)', [false]));
        await sleepMs(50);
        await callMockControl('SetOnline', new GLib.Variant('(b)', [true]));
        await waitFor(() => toggle.reactive && toggle.subtitle === '上限 85%', 'service restart auto-reconnect');
        assertEqual(toggle.checked, true, 'reconnected checked=true');
        print('PASS_12_OFFLINE_LATE_CALLBACK_AND_RECONNECT');

        // PASS 13: disable() during in-flight SetLimit + retry timer cancels cleanly and removes all actors
        await callMockControl('SetBehavior', new GLib.Variant('(ubs)', [500, false, '']));
        const gridCountBefore = qs.menu._grid.get_n_children();
        const overlayCountBefore = qs.menu._overlay.get_n_children();
        const indCountBefore = qs._indicators.get_n_children();

        toggle.emit('clicked', 1); // starts 500ms SetLimit(100)
        assertEqual(toggle.subtitle, '设置中…', 'in-flight before disable');

        // Also schedule proxy init retry timer and verify disable() cancels it cleanly
        toggle._scheduleProxyInitRetry();
        assert(toggle._proxyRetryTimerId !== 0, 'proxy retry timer scheduled');
        let retryTimerClearedOnDisable = false;
        const origClearRetry = toggle._clearProxyRetryTimer.bind(toggle);
        toggle._clearProxyRetryTimer = () => {
            if (toggle._proxyRetryTimerId !== 0)
                retryTimerClearedOnDisable = true;
            origClearRetry();
        };

        extMgr.disableExtension(TARGET_UUID);
        assertEqual(qs.menu._grid.get_n_children(), gridCountBefore - 1, 'toggle removed from QuickSettings grid');
        assertEqual(qs.menu._overlay.get_n_children(), overlayCountBefore - 1, 'submenu actor removed from QuickSettings overlay');
        assertEqual(qs._indicators.get_n_children(), indCountBefore - 1, 'indicator removed from QuickSettings indicators');
        assertEqual(extMgr.lookup(TARGET_UUID).stateObj._indicator, null, 'extension _indicator cleared on disable');
        assertEqual(extMgr.lookup(TARGET_UUID).stateObj._settings, null, 'extension _settings cleared on disable');
        assertEqual(retryTimerClearedOnDisable, true, 'proxy retry timer cancelled on disable');

        // Wait past the 500ms delayed reply to ensure cancelled callback does not throw or warn
        await sleepMs(700);

        // Verify clean re-enable and disable cycle
        await callMockControl('SetBehavior', new GLib.Variant('(ubs)', [0, false, '']));
        extMgr.enableExtension(TARGET_UUID);
        await waitFor(() => {
            const ext = extMgr.lookup(TARGET_UUID);
            return ext?.stateObj?._indicator?._toggle?.reactive === true;
        }, 're-enabled clean sync');
        const reToggle = extMgr.lookup(TARGET_UUID).stateObj._indicator._toggle;
        assert(qs.menu._grid.contains(reToggle), 're-enabled toggle in grid');
        const gridCountRe = qs.menu._grid.get_n_children();
        const overlayCountRe = qs.menu._overlay.get_n_children();
        const indCountRe = qs._indicators.get_n_children();
        extMgr.disableExtension(TARGET_UUID);
        assertEqual(qs.menu._grid.get_n_children(), gridCountRe - 1, 're-enabled toggle cleaned up from grid');
        assertEqual(qs.menu._overlay.get_n_children(), overlayCountRe - 1, 're-enabled submenu cleaned up from overlay');
        assertEqual(qs._indicators.get_n_children(), indCountRe - 1, 're-enabled indicator cleaned up');
        print('PASS_13_DISABLE_DURING_INFLIGHT_AND_CLEANUP');

        print('ISO_SELFTEST_ALL_PASSED');
        Meta.exit(Meta.ExitCode.SUCCESS);
    }
}
`;
}

function main() {
    const extSrcDir = getScriptDir();
    const tmpBase = GLib.dir_make_tmp('matepad-charge-limit-iso-XXXXXX');
    try {
        const isoHome = GLib.build_filenamev([tmpBase, 'home']);
        const dataHome = GLib.build_filenamev([tmpBase, 'share']);
        const configHome = GLib.build_filenamev([tmpBase, 'config']);
        const cacheHome = GLib.build_filenamev([tmpBase, 'cache']);
        const runtimeDir = GLib.build_filenamev([tmpBase, 'runtime']);
        const extInstallDir = GLib.build_filenamev([dataHome, 'gnome-shell', 'extensions', EXT_UUID]);
        const harnessDir = GLib.build_filenamev([dataHome, 'gnome-shell', 'extensions', HARNESS_UUID]);

        for (const d of [isoHome, dataHome, configHome, cacheHome, runtimeDir, extInstallDir, harnessDir])
            GLib.mkdir_with_parents(d, 0o700);

        // Copy extension files into isolated XDG_DATA_HOME
        for (const rel of [
            'metadata.json',
            'extension.js',
            'logic.js',
            'schemas/org.gnome.shell.extensions.matepad-charge-limit.gschema.xml',
            'schemas/gschemas.compiled',
        ]) {
            copyFile(
                GLib.build_filenamev([extSrcDir, rel]),
                GLib.build_filenamev([extInstallDir, rel])
            );
        }

        // Write mock D-Bus service
        const mockPath = GLib.build_filenamev([tmpBase, 'mock_dbus.mjs']);
        writeTextFile(mockPath, buildMockServiceScript());

        // Write temporary harness extension in isolated XDG_DATA_HOME
        writeTextFile(
            GLib.build_filenamev([harnessDir, 'metadata.json']),
            JSON.stringify({
                uuid: HARNESS_UUID,
                name: 'Charge Limit Headless Harness',
                description: 'Temporary isolated regression harness',
                'shell-version': ['46'],
            }, null, 2) + '\n'
        );
        writeTextFile(
            GLib.build_filenamev([harnessDir, 'extension.js']),
            buildHarnessExtensionCode()
        );

        // Build runner bash script executed inside disposable dbus-run-session
        const runnerPath = GLib.build_filenamev([tmpBase, 'run_iso.sh']);
        const runnerScript = `#!/usr/bin/env bash
set -euo pipefail

# Sanity guard: refuse to run if dconf/home isolation was not applied before dbus-run-session
if [ "\${HOME}" != "${isoHome}" ] || [ "\${XDG_CONFIG_HOME}" != "${configHome}" ]; then
    echo "ERROR: Isolation env not applied before dbus-run-session" >&2
    exit 1
fi

# Enable only our target extension and temporary harness inside isolated dconf
gsettings set org.gnome.shell disable-user-extensions false
gsettings set org.gnome.shell enabled-extensions "['${EXT_UUID}', '${HARNESS_UUID}']"

# Start mock D-Bus backend on the disposable session bus
gjs -m "${mockPath}" > "${tmpBase}/mock.log" 2>&1 &
MOCK_PID=$!
trap 'kill "\${MOCK_PID}" 2>/dev/null || true' EXIT

for _ in $(seq 1 50); do
    if grep -q 'MOCK_DBUS_READY' "${tmpBase}/mock.log" 2>/dev/null; then
        break
    fi
    sleep 0.05
done
if ! grep -q 'MOCK_DBUS_READY' "${tmpBase}/mock.log" 2>/dev/null; then
    echo "ERROR: mock D-Bus service failed to start:" >&2
    cat "${tmpBase}/mock.log" >&2 || true
    exit 1
fi

timeout 45 gnome-shell --headless --no-x11 --virtual-monitor 1464x915
`;
        writeTextFile(runnerPath, runnerScript);

        // CRITICAL: Set isolated HOME and XDG_* on SubprocessLauncher BEFORE spawning
        // dbus-run-session so dbus-daemon and ca.desrt.dconf inherit ONLY the isolated
        // directories and NEVER touch the user's real ~/.config/dconf/user!
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE,
        });
        launcher.setenv('HOME', isoHome, true);
        launcher.setenv('XDG_DATA_HOME', dataHome, true);
        launcher.setenv('XDG_CONFIG_HOME', configHome, true);
        launcher.setenv('XDG_CACHE_HOME', cacheHome, true);
        launcher.setenv('XDG_RUNTIME_DIR', runtimeDir, true);
        launcher.setenv('MATEPAD_CHARGE_LIMIT_TEST_BUS', 'session', true);
        launcher.setenv('MATEPAD_CHARGE_LIMIT_TEST_TIMEOUT_MS', '350', true);
        launcher.setenv('G_MESSAGES_DEBUG', '', true);
        launcher.unsetenv('DBUS_SESSION_BUS_ADDRESS');
        launcher.unsetenv('DCONF_PROFILE');
        launcher.unsetenv('GSETTINGS_BACKEND');

        const proc = launcher.spawnv(['dbus-run-session', '--', 'bash', runnerPath]);
        const [, stdoutBytes] = proc.communicate(null, null);
        const output = new TextDecoder().decode(stdoutBytes.toArray());
        print(output);

        const ok = proc.get_successful();
        if (!ok)
            throw new Error(`Headless GNOME Shell exited with status ${proc.get_exit_status()}`);

        const requiredPasses = [
            'PASS_1_LOAD_AND_ZERO_TOPBAR',
            'PASS_2_MAIN_PILL_TOGGLE_100_80_100',
            'PASS_3_SUBMENU_PRESET_85_PERSIST_AND_TOGGLE',
            'PASS_4_EXTERNAL_PROPERTIES_CHANGED',
            'PASS_5_CONCURRENT_REENTRANCY_GUARD',
            'PASS_6_BACKEND_FAILURE_ROLLBACK',
            'PASS_7_SUPPORTED_FALSE_CAPACITY_ONLY_STAYS_DISABLED',
            'PASS_8_CONCURRENT_GETALL_SIGNALLESS_IN_ORDER',
            'PASS_9_CONCURRENT_GETALL_SIGNALLESS_REVERSE_ORDER',
            'PASS_10_OUT_OF_ORDER_GETALL_OLD_100_AFTER_SIGNAL_90',
            'PASS_11_REAL_DBUS_TIMEOUT_ROLLBACK',
            'PASS_12_OFFLINE_LATE_CALLBACK_AND_RECONNECT',
            'PASS_13_DISABLE_DURING_INFLIGHT_AND_CLEANUP',
            'ISO_SELFTEST_ALL_PASSED',
        ];
        for (const marker of requiredPasses) {
            if (!output.includes(marker))
                throw new Error(`Missing required pass marker: ${marker}`);
        }

        // Verify zero unexpected extension errors or warnings leaked from our extension or GJS
        const expectedWarnings = [
            '[matepad-charge-limit] SetLimit(85) failed: GDBus.Error:org.matepad.ChargeLimit.Failed: simulated write failure',
            '[matepad-charge-limit] SetLimit(100) failed:',
            'Gio.UnixInputStream has been moved to a separate platform-specific library',
        ];
        const badLines = output.split('\n').filter(line => {
            if (expectedWarnings.some(w => line.includes(w)))
                return false;
            return line.includes('JS ERROR') ||
                line.includes('Gjs-CRITICAL') ||
                line.includes('Gjs-WARNING') ||
                line.includes('[matepad-charge-limit]') ||
                line.includes('matepad-charge-limit@matepad11.local');
        });
        if (badLines.length > 0)
            throw new Error(`Unexpected extension errors/warnings:\n${badLines.join('\n')}`);
    } finally {
        removeTree(tmpBase);
    }
}

main();
