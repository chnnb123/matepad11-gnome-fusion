# Ubuntu 桌面与启动记录 · 个人自用

设备为 MatePad 11 DBY-W09，桌面使用 GNOME 46 Wayland。以下组件独立归档，克隆仓库不会安装或启用服务。

| 组件 | 用途与限制 |
| --- | --- |
| [充电保护](../extensions/matepad-charge-limit/) | 快捷设置在偏好值与 100% 间切换，依赖设备提供的 `org.matepad.ChargeLimit`。 |
| [多任务](../extensions/matepad-recents/) | 触屏任务卡与顶栏入口，依赖 GNOME Shell 46 的界面接口。 |
| [横屏](matepad-default-landscape/) | 登录后结合方向与旋转锁状态，向 Mutter 请求临时调整内屏。 |
| [启动恢复](boot-recovery/) | 回退后保留的旧版检测与恢复脚本，适用于此设备的触控和面板。 |

## 尚未解决的花屏与触控问题

Ubuntu 偶发启动花屏。部分启动中主触控初始化两次失败，备用 N9Z 到约第 94 秒才接管，超过脚本约 80 秒的观察窗口。熄亮屏有时能恢复画面。上述现象不足以确定硬件故障或唯一根因。

结合面板报警放宽触发条件的试验版已撤回。本目录保留回退版本，公开副本将用户主目录替换为示例路径 `/home/tablet`。服务依赖 UID 1000、特定屏幕工程号、触控守护程序和 D-Bus 会话。恢复流程可能短暂熄屏或重启触控服务。请勿在其他设备直接启用。各组件的还原脚本仅用于匹配的自用安装布局，会修改本地配置。

## 离线检查

从仓库根目录运行以下命令。横屏测试中的 8 项还原用例仅在 Linux 上执行。GNOME 扩展的纯逻辑测试使用 GJS。编译后的 schema 不入库，需要时对相应的 schemas 目录运行 `glib-compile-schemas`。

```sh
python3 -B -m unittest discover -b -s scripts/boot-recovery
python3 -B -m unittest discover -b -s scripts/matepad-default-landscape
gjs -m extensions/matepad-charge-limit/test_logic.mjs
gjs -m extensions/matepad-recents/test_logic.mjs
```
