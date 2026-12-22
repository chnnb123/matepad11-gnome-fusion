// Test-only startup extension for the private display.
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const home = GLib.get_home_dir();
const uuid = 'matepad-overview-cards@local';
const check = (ok, msg) => { if (!ok) throw Error(msg); };
const save = (name, value) => GLib.file_set_contents(home + '/' + name, value);
function click(actor) {
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    check(actor.mapped && w > 0 && h > 0, 'unmapped click target');
    save('click', Math.round(x + w / 2) + ' ' + Math.round(y + h / 2));
}

export default class Probe extends Extension {
    enable() {
        // 若隔离条件不满足就中止，防止操作日常桌面上的窗口。
        check(home.includes('/run.') && home.endsWith('/home') &&
            GLib.getenv('DBUS_SYSTEM_BUS_ADDRESS') === GLib.getenv('DBUS_SESSION_BUS_ADDRESS') &&
            GLib.getenv('XAUTHORITY').startsWith(home.slice(0, -4)), 'isolation');
        this.step = 0;
        this.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 950, () => {
            try {
                if (this.run())
                    return GLib.SOURCE_CONTINUE;
                save('result', 'PASS');
            } catch (e) {
                console.error('CARDS TEST', e);
                save('result', String(e));
            }
            this.timer = 0;
            return GLib.SOURCE_REMOVE;
        });
    }
    disable() {
        if (this.timer)
            GLib.Source.remove(this.timer);
    }
    run() {
        const ext = Main.extensionManager.lookup(uuid)?.stateObj;
        const controls = Main.overview._overview.controls;
        const display = controls._workspacesDisplay;
        const view = display._getPrimaryView();
        const manager = global.workspace_manager;
        const active = () => manager.get_active_workspace_index();
        const wins = global.get_window_actors().map(a => a.meta_window)
            .filter(w => w.title?.startsWith('CardsTest-')).sort((a,b) => a.title.localeCompare(b.title));
        console.log('CARDS step', this.step, wins.length, active(), controls._stateAdjustment.value, !!ext?._picker);
        check(ext, 'extension missing');
        switch (this.step) {
        case 0:
            if (wins.length !== 6 || Main.layoutManager._startingUp)
                return true;
            Main.overview.hide();
            break;
        case 1:
            wins[1].change_workspace_by_index(1, false);
            wins[2].change_workspace_by_index(2, false);
            wins[2].minimize();
            wins[3].stick();
            wins[4].change_workspace_by_index(1, false);
            break;
        case 2:
            check(active() === 0 && wins[2].minimized, 'setup');
            Main.overview.show();
            break;
        case 3: {
            const picker = ext._picker;
            check(picker?.mapped && !view.visible, 'picker visibility');
            const previews = picker._windows;
            const titles = previews.map(p => p.metaWindow.title);
            console.log('CARDS grid', picker.width, picker.height, titles.join(','));
            check(previews.length === 5 && new Set(titles).size === 5 &&
                !titles.includes('CardsTest-5'), 'filter and deduplicate');
            check(wins[1].get_workspace().index() === 1 && wins[2].get_workspace().index() === 2 &&
                wins[3].is_on_all_workspaces(), 'migration');
            for (const p of previews) {
                const b = p._closeButton;
                console.log('CARDS preview', p.metaWindow.title, p.x, p.y, p.width, p.height, b.width, b.height);
                check(b.mapped && b.width >= 44 && b.height >= 44 && p.opacity > 0, 'button or opacity');
            }
            click(previews.find(p => p.metaWindow === wins[2]));
            break;
        }
        case 4:
            check(active() === 2 && !wins[2].minimized && global.display.focus_window === wins[2] &&
                !Main.overview.visible, 'cross-workspace activation');
            Main.overview.show();
            break;
        case 5:
            click(ext._picker._windows.find(p => p.metaWindow === wins[1])._closeButton);
            break;
        case 6:
            check(GLib.file_test(home + '/vetoed', GLib.FileTest.EXISTS) &&
                wins.length === 6 && ext._picker?._windows.length === 5, 'GTK veto ignored');
            click(ext._picker._windows.find(p => p.metaWindow === wins[1])._closeButton);
            break;
        case 7:
            check(wins.length === 5 && !wins.some(w => w.title === 'CardsTest-1') &&
                ext._picker?._windows.length === 4 && active() === 2, 'close/removal');
            controls.dash.showAppsButton.checked = true;
            break;
        case 8:
            check(!ext._picker && view.visible && controls._stateAdjustment.value === 2, 'apps');
            controls.dash.showAppsButton.checked = false;
            break;
        case 9:
            check(ext._picker?.mapped, 'return');
            controls.searchEntry.grab_key_focus();
            controls.searchEntry.set_text('cardstest');
            break;
        case 10:
            check(!ext._picker && controls._searchController.searchActive, 'search');
            controls.searchEntry.set_text('');
            break;
        case 11:
            check(ext._picker?.mapped, 'search return');
            manager.get_workspace_by_index(0).activate(global.get_current_time());
            break;
        case 12:
            check(active() === 0 && ext._picker?._windows.length === 4, 'switch workspace');
            save('single', 'yes');
            break;
        case 13:
            check(ext._picker?._windows.length === 1, 'remove all but one');
            break;
        case 14: {
            const p = ext._picker._windows[0];
            console.log('CARDS single', p.width, p.height, ext._picker.width);
            check(p.width <= ext._picker.width / 2, 'single size');
            ext.disable();
            check(!ext._picker && view.visible && ext._connections.length === 0, 'disable');
            ext.enable();
            check(ext._picker?.mapped, 'enable');
            ext._fallback(new Error('intentional fallback test'));
            break;
        }
        case 15:
            check(!ext._picker && view.visible && ext._failed, 'fallback');
            Main.overview.hide();
            return false;
        }
        this.step++;
        return true;
    }
}
