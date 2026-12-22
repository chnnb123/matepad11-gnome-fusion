# MatePad Overview Cards（已停用）

个人自用实验，归档仅供复查。依赖 GNOME Shell 私有接口，不建议在日常会话启用。

仅供 GNOME Shell 46 用户会话。安装目录为 `~/.local/share/gnome-shell/extensions/matepad-overview-cards@local`，运行文件只有 metadata.json、extension.js 和 grid.js。首次安装若 Shell 尚未识别，等待自然重新登录。不要把 tests/probe.js 放入个人扩展目录。

## 关闭与回退

在扩展管理器关闭 MatePad Overview Cards，或运行 `gnome-extensions disable matepad-overview-cards@local`。当前会话尚未识别新扩展时，在本文件所在的带时间戳备份目录执行 `python3 rollback.py`，也可在识别后使用。只从当前启用列表移除本扩展，保留后来其他改动。原设置在同目录 before.json，文件摘要在 manifest.json。若要卸载，先关闭，随后将上述扩展目录移出 extensions 目录。

## 工作方式和边界

原生第一段手势停在窗口概览时，临时在主屏 WorkspacesDisplay 内放置 GNOME 的 Workspace(null, …)，沿用监视器筛选和 skip_taskbar 规则。每个窗口演员对应一张卡，不按工作区重复枚举。主屏汇总本屏所有工作区，外接屏沿用原行为。系统负责附属对话框、最小化、拖放、点选激活和关闭请求。可关闭时常显原生按钮，应用仍能否决关闭。聚合过程没有移动、关闭或激活真实窗口的操作。

仅对临时实例调整位置及关闭按钮，无全局原型覆盖。横屏按数量排 3 或 4 列，竖屏 2 或 3 列，末行居中。窗口特别多时会缩小，无分页。离开第一段、搜索、锁定或禁用时销毁视图，恢复系统工作区和预览代理。切换瞬间可能看到原生布局转为卡片布局。锁屏不加载，预览不保存到磁盘。使用 GNOME 私有接口，更新系统后需复测。

## 验证与部署

在 Linux 上从包含本文件的私有临时项目目录执行以下命令。先检查每次退出码与日志。隔离环境使用独立 HOME、XDG、Xvfb、私有 D-Bus 和 keyfile 设置。测试启动时才加载检查扩展，只操作专用 GTK 测试窗。无系统服务时 CalendarServer 等服务警告可见。最后有一次刻意触发的 intentional fallback test，随后必须恢复原生视图。

```sh
gjs -m tests/grid.js
sh tests/isolated.sh
SIZE=800x1280 ANIMATIONS=true sh tests/isolated.sh
```

安装脚本仅供审阅。它要求已有指定面板扩展、未安装过本扩展，且隔离测试中的三个运行文件与源码摘要一致。运行会修改当前用户的启用列表。隔离测试会启动图形会话并模拟输入，请勿单独运行探针或测试窗口。Wayland 手势、旋转、锁屏、拖放及其他扩展组合未在本次归档中验证。
