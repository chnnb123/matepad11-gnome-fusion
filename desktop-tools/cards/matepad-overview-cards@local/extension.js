import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';
import {Workspace} from 'resource:///org/gnome/shell/ui/workspace.js';

import {slots} from './grid.js';

function pinClose(preview) {
    const button = preview._closeButton;
    button.set_style('min-width: 44px; min-height: 44px; padding: 0;');
    const refresh = () => {
        if (!preview._destroyed && preview.window_container)
            button.visible = preview._windowCanClose();
    };
    // Keep Shell's St.Button, alignment, confirmation-dialog handling and
    // Meta.Window.delete() callback. Only change the end of its hover effect.
    const hide = preview.hideOverlay.bind(preview);
    preview.hideOverlay = () => {
        hide(false);
        button.opacity = 255;
        refresh();
    };
    preview.window_container.layout_manager.connectObject(
        'notify::bounding-box', refresh, preview);
    refresh();
}

export default class MatePadCards extends Extension {
    enable() {
        this._connections = [];
        this._failed = false;
        this._pending = 0;
        const connect = (object, signal, callback) => {
            this._connections.push([object, object.connect(signal, callback)]);
        };
        try {
            this._controls = Main.overview._overview.controls;
            const sync = () => this._sync();
            connect(this._controls._stateAdjustment, 'notify::value', sync);
            connect(this._controls._searchController, 'notify::search-active', sync);
            connect(Main.overview, 'shown', sync);
            connect(Main.overview, 'hiding', () => this._remove());
            connect(Main.overview, 'hidden', () => this._remove());
            connect(Main.sessionMode, 'updated', sync);
            connect(Main.layoutManager, 'monitors-changed', () => this._remove());
            this._sync();
        } catch (error) {
            this.disable();
            throw error;
        }
    }

    _sync() {
        try {
            const controls = this._controls;
            const display = controls._workspacesDisplay;
            const adjustment = controls._stateAdjustment;
            const view = display._getPrimaryView();
            // Leave transitions, search and the app-grid workspace strip to Shell.
            if (this._failed || !Main.overview.visible || Main.overview.closing ||
                Main.sessionMode.isLocked || Main.sessionMode.isGreeter ||
                controls._searchController.searchActive || !view ||
                adjustment.value !== ControlsState.WINDOW_PICKER) {
                this._remove();
                return;
            }
            if (this._view === view)
                return;
            this._remove();
            if (!view.visible || !display._primaryVisible)
                return;

            // GNOME 46 also uses a null workspace for ExtraWorkspaceView.
            // It matches all workspaces on this monitor and activates a
            // selected window using its actual workspace, even when minimized.
            this._view = view;
            this._viewDestroy = view.connect('destroy', () => {
                this._view = null;
                this._remove();
            });
            // 只在主屏窗口选择阶段聚合各工作区。这里的私有接口依赖 Shell 46。
            const picker = new Workspace(null, Main.layoutManager.primaryIndex, adjustment);
            this._picker = picker;
            picker.x_expand = picker.y_expand = true;
            picker._background.hide();
            const layout = picker._container.layout_manager;
            const original = layout._getWindowSlots.bind(layout);
            layout._getWindowSlots = box => {
                try {
                    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
                    return slots(layout._sortedWindows, box, scale);
                } catch (error) {
                    this._fallback(error);
                    return original(box);
                }
            };
            const pinned = new WeakSet();
            const prepare = child => {
                if (child._closeButton && !pinned.has(child)) {
                    pinClose(child);
                    pinned.add(child);
                }
            };
            picker._windows.forEach(prepare);
            picker._container.connect('child-added', (_container, child) => {
                try {
                    prepare(child);
                } catch (error) {
                    this._fallback(error);
                }
            });
            picker.stateAdjustment.value = 1;
            display.add_child(picker);
            view.hide();
        } catch (error) {
            this._failed = true;
            this._remove();
            console.error('MatePad Overview Cards disabled until re-enabled', error);
        }
    }

    _fallback(error) {
        // During allocation or child insertion, defer destruction until idle.
        if (this._failed)
            return;
        this._failed = true;
        console.error('MatePad Overview Cards reverting to Shell', error);
        this._pending = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pending = 0;
            this._remove();
            return GLib.SOURCE_REMOVE;
        });
    }

    _remove() {
        const view = this._view;
        const picker = this._picker;
        this._picker = this._view = null;
        if (view) {
            view.disconnect(this._viewDestroy);
            if (this._controls._workspacesDisplay._primaryVisible)
                view.show();
        }
        if (picker) {
            // Unmap before detaching individual previews. Otherwise a crossing
            // event can re-enter a preview after its window_container is gone.
            // 先隐藏再销毁，避免鼠标事件重新进入已拆除的窗口预览。
            picker.hide();
            for (const preview of picker._windows)
                preview.overlayEnabled = false;
            picker.destroy();
        }
        // WindowPreview clears the Meta.Window delegate on destruction.
        // Reconnect surviving originals, including windows opened in the picker.
        if (view) {
            for (const workspace of view._workspaces) {
                for (const preview of workspace._windows)
                    preview.metaWindow._delegate ??= preview;
            }
        }
    }

    disable() {
        for (const [object, id] of this._connections)
            object.disconnect(id);
        this._connections = [];
        if (this._pending)
            GLib.Source.remove(this._pending);
        this._pending = 0;
        this._remove();
        this._controls = null;
    }
}
