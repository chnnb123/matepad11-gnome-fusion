# MatePad 11 · 鸣潮双系统菜单 V9

**个人自用 · DBY-W09 · 2026-12-23 结项**

在一台华为 MatePad 11 上完成冷启动实测。鸣潮双卡菜单横屏显示，用音量键选卡、短按电源键确认，分别成功进入 **Ubuntu** 和 **HarmonyOS** 桌面。

| 功能 | 本机结果 |
| --- | --- |
| [V9 双卡菜单](uboot/v9/README.md) | 基于 Snowpath 0.8.8，两个系统入口均通过。公开绘图源码和离线校验脚本。 |
| [Ubuntu 与 GNOME 46](scripts/README.md) | Ubuntu 能启动。开机偶发花屏、触控初始化失败或转回竖屏，仍未解决。 |
| [充电保护](extensions/matepad-charge-limit/)与[多任务](extensions/matepad-recents/) | 收录扩展源码、测试和还原脚本。 |

仓库不分发 V9 安装包、可刷固件、原厂分区备份或鸣潮壁纸。已有 V9 设备请保留 TF 卡上的 `wuwa-ui.bin`。

## 历史方案

- [GNOME Fusion 旧镜像](GNOME-Fusion.md) · Releases 中的 12 月 19 日和 20 日构建采用另一套引导方式，均不含 V9，缺少对应镜像的实机测试记录。
- [B1 横屏实验](uboot/README.md) · 本机停在华为标志，已回退。请勿刷入。
