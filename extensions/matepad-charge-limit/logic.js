// Pure business logic for MatePad 11 Charge Limit Quick Settings extension.
// Intentionally free of GI/Shell imports so it can be unit-tested standalone in GJS.

export const MIN_LIMIT = 50;
export const MAX_PROTECT_LIMIT = 95;
export const UNLIMITED_LIMIT = 100;
export const DEFAULT_PREFERRED_LIMIT = 80;
export const HYSTERESIS_PCT = 3;

export const TOGGLE_TITLE = '充电保护';
export const DEFAULT_ICON_NAME = 'battery-level-80-charging-symbolic';

export const PRESET_OPTIONS = Object.freeze([
    Object.freeze({limit: 80, label: '80%（日常插电推荐）'}),
    Object.freeze({limit: 85, label: '85%（均衡护电池）'}),
    Object.freeze({limit: 90, label: '90%（轻度保护）'}),
    Object.freeze({limit: 100, label: '100%（不限制，充满）'}),
]);

export const PRESET_LIMITS = Object.freeze(PRESET_OPTIONS.map(o => o.limit));

const BATTERY_STATE_LABELS = Object.freeze({
    'Charging': '充电中',
    'Discharging': '放电中',
    'Full': '已满',
    'Not charging': '未充电',
});

export function isValidLimit(value) {
    return typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= MIN_LIMIT &&
        value <= UNLIMITED_LIMIT;
}

export function isValidPreferredLimit(value) {
    return typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= MIN_LIMIT &&
        value <= MAX_PROTECT_LIMIT;
}

export function sanitizePreferredLimit(value, fallback = DEFAULT_PREFERRED_LIMIT) {
    if (isValidPreferredLimit(value))
        return value;
    return isValidPreferredLimit(fallback) ? fallback : DEFAULT_PREFERRED_LIMIT;
}

export function shouldPersistPreferredLimit(limit) {
    return isValidPreferredLimit(limit);
}

export function sanitizeCapacity(value) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100)
        return value;
    return null;
}

export function formatBatteryState(state) {
    if (typeof state === 'string' && Object.prototype.hasOwnProperty.call(BATTERY_STATE_LABELS, state))
        return BATTERY_STATE_LABELS[state];
    return '未知';
}

export function sanitizeBackendState(raw) {
    if (!raw || typeof raw !== 'object' || !raw.available) {
        return {
            available: false,
            supported: false,
            limit: null,
            capacity: null,
            state: 'Unknown',
        };
    }

    const supported = raw.supported === true;
    if (!supported) {
        return {
            available: true,
            supported: false,
            limit: null,
            capacity: sanitizeCapacity(raw.capacity),
            state: typeof raw.state === 'string' ? raw.state : 'Unknown',
        };
    }

    const limit = isValidLimit(raw.limit) ? raw.limit : null;
    if (limit === null) {
        return {
            available: false,
            supported: false,
            limit: null,
            capacity: sanitizeCapacity(raw.capacity),
            state: typeof raw.state === 'string' ? raw.state : 'Unknown',
        };
    }

    return {
        available: true,
        supported: true,
        limit,
        capacity: sanitizeCapacity(raw.capacity),
        state: typeof raw.state === 'string' ? raw.state : 'Unknown',
    };
}

export function computeNextToggleLimit(currentLimit, preferredLimit) {
    const preferred = sanitizePreferredLimit(preferredLimit);
    if (isValidLimit(currentLimit) && currentLimit < UNLIMITED_LIMIT)
        return UNLIMITED_LIMIT;
    return preferred;
}

export function getActivePresetLimit(limit) {
    if (!isValidLimit(limit))
        return null;
    return PRESET_LIMITS.includes(limit) ? limit : null;
}

export function computeToggleViewState(backendState, busy = false) {
    const safe = sanitizeBackendState(backendState);
    if (!safe.available || !safe.supported || !isValidLimit(safe.limit)) {
        return {
            reactive: false,
            menuEnabled: false,
            checked: false,
            subtitle: '不可用',
            iconName: DEFAULT_ICON_NAME,
            activePreset: null,
        };
    }

    const isProtected = safe.limit < UNLIMITED_LIMIT;
    if (busy) {
        return {
            reactive: false,
            menuEnabled: false,
            checked: isProtected,
            subtitle: '设置中…',
            iconName: DEFAULT_ICON_NAME,
            activePreset: getActivePresetLimit(safe.limit),
        };
    }

    return {
        reactive: true,
        menuEnabled: true,
        checked: isProtected,
        subtitle: isProtected ? `上限 ${safe.limit}%` : '不限制',
        iconName: DEFAULT_ICON_NAME,
        activePreset: getActivePresetLimit(safe.limit),
    };
}

export function formatStatusRow(backendState) {
    const safe = sanitizeBackendState(backendState);
    if (!safe.available || !safe.supported || !isValidLimit(safe.limit))
        return '充电保护服务不可用';

    const capText = safe.capacity !== null ? `${safe.capacity}%` : '--%';
    const stateText = formatBatteryState(safe.state);

    if (safe.limit < UNLIMITED_LIMIT) {
        const resumePct = safe.limit - HYSTERESIS_PCT;
        return `当前电量 ${capText} · ${stateText}（到 ${safe.limit}% 停充，掉至 ${resumePct}% 复充）`;
    }

    return `当前电量 ${capText} · ${stateText}`;
}
