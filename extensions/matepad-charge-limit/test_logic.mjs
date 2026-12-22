// Pure logic unit tests for MatePad 11 Charge Limit Quick Settings extension.
// Run with: gjs -m extensions/matepad-charge-limit/test_logic.mjs

import {
    DEFAULT_ICON_NAME,
    DEFAULT_PREFERRED_LIMIT,
    HYSTERESIS_PCT,
    MAX_PROTECT_LIMIT,
    MIN_LIMIT,
    PRESET_LIMITS,
    PRESET_OPTIONS,
    TOGGLE_TITLE,
    UNLIMITED_LIMIT,
    computeNextToggleLimit,
    computeToggleViewState,
    formatBatteryState,
    formatStatusRow,
    getActivePresetLimit,
    isValidLimit,
    isValidPreferredLimit,
    sanitizeBackendState,
    sanitizeCapacity,
    sanitizePreferredLimit,
    shouldPersistPreferredLimit,
} from './logic.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(`ASSERTION FAILED: ${message}`);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(
            `ASSERTION FAILED: ${message} (expected=${JSON.stringify(expected)}, actual=${JSON.stringify(actual)})`
        );
    }
}

// 1. Constants & presets
assertEqual(MIN_LIMIT, 50, 'MIN_LIMIT should be 50');
assertEqual(MAX_PROTECT_LIMIT, 95, 'MAX_PROTECT_LIMIT should be 95');
assertEqual(UNLIMITED_LIMIT, 100, 'UNLIMITED_LIMIT should be 100');
assertEqual(DEFAULT_PREFERRED_LIMIT, 80, 'DEFAULT_PREFERRED_LIMIT should be 80');
assertEqual(HYSTERESIS_PCT, 3, 'HYSTERESIS_PCT should be 3');
assertEqual(TOGGLE_TITLE, '充电保护', 'TOGGLE_TITLE');
assertEqual(PRESET_LIMITS.join(','), '80,85,90,100', 'PRESET_LIMITS order');
assertEqual(PRESET_OPTIONS.length, 4, '4 preset options');
assertEqual(PRESET_OPTIONS[0].label, '80%（日常插电推荐）', '80% label');
assertEqual(PRESET_OPTIONS[1].label, '85%（均衡护电池）', '85% label');
assertEqual(PRESET_OPTIONS[2].label, '90%（轻度保护）', '90% label');
assertEqual(PRESET_OPTIONS[3].label, '100%（不限制，充满）', '100% label');

// 2. Limit & preferred-limit validation
for (const v of [50, 60, 80, 85, 90, 95, 100])
    assert(isValidLimit(v), `isValidLimit(${v}) should be true`);
for (const v of [49, 101, 0, -5, 80.5, NaN, Infinity, null, undefined, '80', true])
    assert(!isValidLimit(v), `isValidLimit(${String(v)}) should be false`);

for (const v of [50, 75, 80, 85, 90, 95]) {
    assert(isValidPreferredLimit(v), `isValidPreferredLimit(${v}) should be true`);
    assert(shouldPersistPreferredLimit(v), `shouldPersistPreferredLimit(${v}) should be true`);
}
for (const v of [49, 96, 100, 101, -1, 80.2, NaN, null, undefined, '85']) {
    assert(!isValidPreferredLimit(v), `isValidPreferredLimit(${String(v)}) should be false`);
    assert(!shouldPersistPreferredLimit(v), `shouldPersistPreferredLimit(${String(v)}) should be false`);
}

assertEqual(sanitizePreferredLimit(85), 85, 'sanitize valid preferred 85');
assertEqual(sanitizePreferredLimit(100), 80, 'sanitize 100 falls back to 80');
assertEqual(sanitizePreferredLimit(49), 80, 'sanitize 49 falls back to 80');
assertEqual(sanitizePreferredLimit(96), 80, 'sanitize 96 falls back to 80');
assertEqual(sanitizePreferredLimit(NaN, 90), 90, 'sanitize NaN with valid fallback');
assertEqual(sanitizePreferredLimit(null, 100), 80, 'sanitize null with invalid fallback');

// 3. One-click toggle logic
assertEqual(computeNextToggleLimit(100, 80), 80, '100 -> preferred 80');
assertEqual(computeNextToggleLimit(100, 85), 85, '100 -> preferred 85');
assertEqual(computeNextToggleLimit(100, 90), 90, '100 -> preferred 90');
assertEqual(computeNextToggleLimit(100, 100), 80, '100 with illegal preferred 100 -> fallback 80');
assertEqual(computeNextToggleLimit(100, 12), 80, '100 with out-of-range preferred -> fallback 80');
assertEqual(computeNextToggleLimit(80, 80), 100, '80 -> 100');
assertEqual(computeNextToggleLimit(85, 80), 100, '85 -> 100');
assertEqual(computeNextToggleLimit(50, 85), 100, '50 -> 100');
assertEqual(computeNextToggleLimit(95, 85), 100, '95 -> 100');
assertEqual(computeNextToggleLimit(null, 85), 85, 'invalid current -> preferred 85');
assertEqual(computeNextToggleLimit(999, 85), 85, 'out-of-range current -> preferred 85');

// 4. Capacity & battery state labels
assertEqual(sanitizeCapacity(0), 0, 'capacity 0');
assertEqual(sanitizeCapacity(100), 100, 'capacity 100');
assertEqual(sanitizeCapacity(-1), null, 'capacity -1 invalid');
assertEqual(sanitizeCapacity(101), null, 'capacity 101 invalid');
assertEqual(sanitizeCapacity(55.5), null, 'capacity float invalid');

assertEqual(formatBatteryState('Charging'), '充电中', 'Charging label');
assertEqual(formatBatteryState('Discharging'), '放电中', 'Discharging label');
assertEqual(formatBatteryState('Full'), '已满', 'Full label');
assertEqual(formatBatteryState('Not charging'), '未充电', 'Not charging label');
assertEqual(formatBatteryState('Unknown'), '未知', 'Unknown label');
assertEqual(formatBatteryState(null), '未知', 'null state label');

// 5. Backend state sanitization & illegal value fallback
const offline = sanitizeBackendState({available: false, supported: true, limit: 80, capacity: 90, state: 'Charging'});
assertEqual(offline.available, false, 'offline available=false');
assertEqual(offline.supported, false, 'offline supported=false');
assertEqual(offline.limit, null, 'offline limit=null');

const unsupported = sanitizeBackendState({available: true, supported: false, limit: 80, capacity: 90, state: 'Full'});
assertEqual(unsupported.supported, false, 'unsupported flag preserved');
assertEqual(unsupported.limit, null, 'unsupported limit=null');

const illegalLimit = sanitizeBackendState({available: true, supported: true, limit: 25, capacity: 90, state: 'Charging'});
assertEqual(illegalLimit.available, false, 'illegal backend limit degrades safely');
assertEqual(illegalLimit.supported, false, 'illegal backend limit sets supported=false');

const illegalLimitHigh = sanitizeBackendState({available: true, supported: true, limit: 150, capacity: 90, state: 'Charging'});
assertEqual(illegalLimitHigh.available, false, 'illegal high backend limit degrades safely');

// 6. View state (checked, subtitle, reactive, busy, activePreset)
const v100 = computeToggleViewState({available: true, supported: true, limit: 100, capacity: 100, state: 'Charging'}, false);
assertEqual(v100.reactive, true, '100% reactive');
assertEqual(v100.menuEnabled, true, '100% menuEnabled');
assertEqual(v100.checked, false, '100% checked=false');
assertEqual(v100.subtitle, '不限制', '100% subtitle');
assertEqual(v100.activePreset, 100, '100% activePreset');
assertEqual(v100.iconName, DEFAULT_ICON_NAME, 'default iconName');

const v80 = computeToggleViewState({available: true, supported: true, limit: 80, capacity: 80, state: 'Full'}, false);
assertEqual(v80.reactive, true, '80% reactive');
assertEqual(v80.menuEnabled, true, '80% menuEnabled');
assertEqual(v80.checked, true, '80% checked=true');
assertEqual(v80.subtitle, '上限 80%', '80% subtitle');
assertEqual(v80.activePreset, 80, '80% activePreset');

const v75 = computeToggleViewState({available: true, supported: true, limit: 75, capacity: 70, state: 'Charging'}, false);
assertEqual(v75.checked, true, '75% checked=true');
assertEqual(v75.subtitle, '上限 75%', '75% subtitle');
assertEqual(v75.activePreset, null, '75% has no preset dot');
assertEqual(getActivePresetLimit(75), null, 'getActivePresetLimit(75) null');

const vBusyFrom100 = computeToggleViewState({available: true, supported: true, limit: 100, capacity: 100, state: 'Charging'}, true);
assertEqual(vBusyFrom100.reactive, false, 'busy disables reactive');
assertEqual(vBusyFrom100.menuEnabled, false, 'busy disables menu');
assertEqual(vBusyFrom100.checked, false, 'busy from 100 does NOT fake checked=true');
assertEqual(vBusyFrom100.subtitle, '设置中…', 'busy subtitle');

const vBusyFrom80 = computeToggleViewState({available: true, supported: true, limit: 80, capacity: 80, state: 'Full'}, true);
assertEqual(vBusyFrom80.checked, true, 'busy from 80 keeps checked=true until confirmed');
assertEqual(vBusyFrom80.subtitle, '设置中…', 'busy subtitle from 80');

const vUnsupported = computeToggleViewState({available: true, supported: false, limit: 100, capacity: 100, state: 'Full'}, false);
assertEqual(vUnsupported.reactive, false, 'unsupported reactive=false');
assertEqual(vUnsupported.menuEnabled, false, 'unsupported menuEnabled=false');
assertEqual(vUnsupported.checked, false, 'unsupported checked=false');
assertEqual(vUnsupported.subtitle, '不可用', 'unsupported subtitle');

const vOffline = computeToggleViewState({available: false}, false);
assertEqual(vOffline.reactive, false, 'offline reactive=false');
assertEqual(vOffline.menuEnabled, false, 'offline menuEnabled=false');
assertEqual(vOffline.checked, false, 'offline checked=false');
assertEqual(vOffline.subtitle, '不可用', 'offline subtitle');

const vIllegal = computeToggleViewState({available: true, supported: true, limit: 999}, false);
assertEqual(vIllegal.reactive, false, 'illegal limit reactive=false');
assertEqual(vIllegal.subtitle, '不可用', 'illegal limit subtitle');

// 7. Status row formatting
assertEqual(
    formatStatusRow({available: true, supported: true, limit: 80, capacity: 100, state: 'Full'}),
    '当前电量 100% · 已满（到 80% 停充，掉至 77% 复充）',
    'status row protected 80%'
);
assertEqual(
    formatStatusRow({available: true, supported: true, limit: 85, capacity: 72, state: 'Charging'}),
    '当前电量 72% · 充电中（到 85% 停充，掉至 82% 复充）',
    'status row protected 85%'
);
assertEqual(
    formatStatusRow({available: true, supported: true, limit: 100, capacity: 64, state: 'Discharging'}),
    '当前电量 64% · 放电中',
    'status row unlimited 100%'
);
assertEqual(
    formatStatusRow({available: true, supported: true, limit: 100, capacity: 80, state: 'Not charging'}),
    '当前电量 80% · 未充电',
    'status row Not charging'
);
assertEqual(
    formatStatusRow({available: true, supported: true, limit: 100, capacity: null, state: 'Bogus'}),
    '当前电量 --% · 未知',
    'status row fallback capacity & state'
);
assertEqual(
    formatStatusRow({available: false}),
    '充电保护服务不可用',
    'status row unavailable'
);
assertEqual(
    formatStatusRow({available: true, supported: false, limit: 80, capacity: 50, state: 'Charging'}),
    '充电保护服务不可用',
    'status row unsupported'
);

print('ALL_LOGIC_TESTS_PASSED');
