# MatePad 11 (DBY-W09) GNOME Fusion Image

> ⚠️ **未实机验证 / NOT TESTED ON REAL HARDWARE**
>
> 本镜像于 2026-12-19 在云端构建，**尚未在真机刷过**。能否开机进 GNOME、触摸/手写笔/WiFi/音频/休眠是否正常，全部未验证。刷机有风险，请先读完本文的风险与回退部分，并确保你有救砖手段（如 9008 工程线）再尝试。
>
> This image was built in the cloud on 2026-12-19 and has **never been flashed to a real device**. Boot, touch, pen, WiFi, audio and sleep are all unverified. Flash at your own risk.

## 这是什么

华为 MatePad 11 2021（DBY-W09，骁龙 865）的融合 Linux 镜像：

- **底座**：[lreykawn](https://github.com/lreykawn/dby-w09-releases) 的 Ubuntu 24.04 GNOME rootfs（`ubuntu-24.04-gnome-dby-clean-v25`，release 2026-12-05）
- **内核与引导**：[svesnav](https://github.com/svesnav/kubuntu-dby-w09) 的内核 7.0.14-dby-w09 与 boot 切换引导（改写 boot/ramdisk/dtbo 三分区切换系统，**不动 recovery 和 misc**，回鸿蒙写回原厂分区）
- 扔掉了 lreykawn 的 U-Boot + misc 引导，保留其 GNOME 桌面与服务栈

一句话：lreykawn 的新 GNOME 系统 + svesnav 的安全引导方式，用 svesnav 安装器就能刷。

## 下载

镜像本体在 [Releases](https://github.com/chnnb123/matepad11-gnome-fusion/releases) 里：

| 文件 | 说明 |
|---|---|
| `matepad11-gnome-fusion-20261219.img.xz` | 融合镜像（约 1.6 GB），svesnav 安装器可刷的本地镜像格式 |
| `matepad11-gnome-fusion-20261219.img.xz.sha256` | sha256 校验：`432c4e6d28717b224aae7abe627c436b2fd0a9d37bb8b1d8d82d1330bf413eac` |
| `matepad11-gnome-fusion-20261219.img.size` | 未压缩 img 字节数（9566334976，安装器进度用） |

## 刷机方法（boot 切换版）

前提：平板已 root（APatch / Magisk / KernelSU），TF 卡 ≥32 GB（会被整卡擦除），M-Pencil 先在鸿蒙里配对一次。

1. 鸿蒙里装 [svesnav 安装器 APK](https://github.com/svesnav/dby-w09-installer)，给 root 权限。
2. 填账号 / 密码 / 语言 / 时区，swap 建议 4 GB，**autologin 建议关**（见下方已知问题）。
3. Install Linux → 选本地镜像 `matepad11-gnome-fusion-20261219.img.xz` → Erase card and install。
   - 卡插平板时鸿蒙弹窗让格式化 / 设为内部存储：**不要点**，也不要往卡里放文件。
4. Boot Linux → 重启进 GNOME。笔：取下磁吸再贴回，自动配对。
5. 回鸿蒙：GNOME 里运行「Restart to HarmonyOS」；若桌面图标异常或点击无反应，可在终端执行 `sudo /usr/local/sbin/matepad-boot-harmonyos`（或 `sudo matepad-boot-harmonyos`，`sudo` 的 `secure_path` 通常包含 `/usr/local/sbin`）切回鸿蒙。

## 回退

鸿蒙分区与数据全程不动（仅 boot/ramdisk/dtbo 被改写，且可写回原厂）。按当前系统状态分两种场景处理：

### 场景 ①：还能进入 GNOME / Linux

- **图形界面**：点击桌面上的「Restart to HarmonyOS」图标，按提示授权/输入密码，设备重启回鸿蒙。
- **命令行保底**：若图标异常、被误删或点击没反应，打开终端运行
  `sudo /usr/local/sbin/matepad-boot-harmonyos`
  或直接
  `sudo matepad-boot-harmonyos`
  输入登录密码后重启回鸿蒙。该 helper 会把原厂 boot/ramdisk/dtbo 写回，不改 recovery 和 misc。

### 场景 ②：进不了 Linux（或需要刷回官方系统）

- **拔卡救急**：直接拔出 microSD 卡再重启，先绕过卡上的 Linux rootfs 排查（该场景未实机验证）；卡上的 rootfs 不会被破坏，可重新插卡继续排查。
- **刷回官方 Kubuntu 镜像**：用同一 svesnav 安装器刷回官方 Kubuntu 镜像（或你此前备份的原厂 boot/ramdisk/dtbo）即可恢复 Linux 引导。
- **刷机前务必确认备份**：当前版本尚未实机验证，动手前请先确认原厂 boot/ramdisk/dtbo 的备份来源与保存位置（由 svesnav 安装器/备份流程生成，或另存一份可回写的副本）；若引导刷坏且无法进系统，用同一安装器或原厂备份恢复。
- **最坏情况**：用 9008 工程线救砖。

## 已知问题与未验证项

1. **未实机验证**（见顶部警告）。
2. **内核降版**：rootfs 原配 7.2.10 内核，融合版换成与 boot bundle 配对的 7.0.14；依赖新内核接口的服务（原厂 THP 触摸栈、摄像头 rebind、充电限制等）可能部分失效。触摸走 svesnav 的 linux70-touch 路线（binderfs + aptouch_daemon），笔压感走 BLE。
3. **GDM 自动登录**：svesnav 安装器写的 autologin 是 SDDM 配置，GNOME/GDM 不认。预期开机停在 GDM 登录界面手动登录（有屏幕键盘），所以安装时建议关 autologin。
4. **1080p 硬解**：所选内核未含 SM8250 Venus 的 MMCX 电源域补丁，预期 720p 硬解、1080p 软解。
5. **快充**：无 SCP 驱动，PD 5V/3A 约 15W。
6. 镜像内含 rootfs 预置的 docker / containerd / sshd 等服务，按需禁用。
7. 构建环境所有权/xattr 处理：354 个非 root 文件所有权已用 debugfs 修正；capability xattr 未逐一核对，个别工具（如 ping）可能缺权限。

## 构建复现

构建分为两个阶段：**阶段一（rootfs 融合准备）**由仓库内的 [`build-fusion.sh`](build-fusion.sh) 完成，对 `work/gnome/` 就地修改；**阶段二（ext4 打包与发布元数据）**不属于 `build-fusion.sh`，需要在 rootfs 融合完成后另行执行。

### 构建环境与前置准备

在 Linux 上构建（推荐 `git clone` 后直接构建）。**不要直接从 Windows 拷贝脚本**：工作区若带 CRLF 换行，`bash` 会因 `\r` 报错，可用 `.gitattributes` 的 `eol=lf` 或 `dos2unix build-fusion.sh` 确保 LF。

需要的工具：

- 阶段一（`build-fusion.sh`）：`bash`、GNU `tar`、`e2fsprogs`（提供 `debugfs`）、`sha256sum`（coreutils）、`sed`；目标 GNOME rootfs 内需含 `zenity`（回鸿蒙 GUI 启动器依赖）。
- 阶段二（打包）：`e2fsprogs`（`mkfs.ext4`、`debugfs`、`tune2fs` 等）、`xz`、`awk`、`sha256sum`，以及 root 权限（或 `fakeroot` 处理文件所有权）。

脚本通过相对路径读取以下目录结构，运行前需准备好：

```
.
├── build-fusion.sh
├── work/
│   ├── gnome/          # 解压后的 lreykawn GNOME rootfs，脚本会就地修改
│   └── bundle/         # svesnav boot bundle 及 linux-modules.tar.gz
└── dl/
    └── kubuntu.img     # svesnav Kubuntu 镜像，用 debugfs 从中提取 boot-switch 文件
```

其中 `work/bundle/` 需包含 `Image.gz`、`sm8250-huawei-dby-w09.dtb`、`dtbo.img`、`ramdisk-payload.img`、`cmdline.txt`、`release.txt`、`SHA256SUMS`，以及 `linux-modules.tar.gz`。`linux-modules.tar.gz` 来源于上游 svesnav 内核/boot 发布包（与 boot bundle 同批发布），本仓库不内置也不另行发布其哈希，请按 svesnav 上游发布页提供的 sha256 校验后再使用。

### 阶段一：rootfs 融合准备（`build-fusion.sh`）

脚本要点：

1. **换内核模块并安全清理旧模块**：删除 rootfs 的 `usr/lib/modules/7.2.10-dby-w09`，再从 `work/bundle/linux-modules.tar.gz` 解入与 boot bundle 配对的 7.0.14 模块（解包时尽量保留原所有权，失败则回退普通解包）。这是离线目录替换，**不调用 `dpkg`/`apt`，也不改写 rootfs 内的 ARM64 dpkg 状态库**，因此 dpkg 记录中可能仍保留旧内核包的登记信息。
2. **注入 boot bundle**：把 `Image.gz`、`sm8250-huawei-dby-w09.dtb`、`dtbo.img`、`ramdisk-payload.img`、`cmdline.txt`、`release.txt` 复制到 `usr/lib/matepad/linux-boot/`，从 bundle 的 `SHA256SUMS` 中筛出这些文件的校验行写入同目录，并用 `sha256sum -c` 自检。
3. **移植回鸿蒙引导切换**：用 `debugfs` 从 `dl/kubuntu.img` 提取上游 `v2026.11.01-1` 实际安装的 `/usr/local/sbin/matepad-boot-harmonyos`（root helper，位于 `sbin` 而非 `bin`，polkit 策略的 `exec.path` 也指向它）、`/usr/local/bin/matepad-boot-harmonyos-gui`、desktop 启动项、polkit 策略以及 helper 切回鸿蒙时复制到 `/cache/linux70/` 的 `/usr/local/share/matepad/boot-linux.sh` 到 rootfs，并给 helper 与 GUI 启动器加执行权限。GNOME 没有 `kdialog`，GUI 启动器改为调用 `zenity` 并经 `pkexec /usr/local/sbin/matepad-boot-harmonyos` 提权，不再依赖 KDE 组件。
4. **禁用 Snowpath 账号首启（`dby-firstboot.service`）**：通过 systemd 禁用/屏蔽（mask）该服务（当前脚本移除 `multi-user.target.wants` 下的启用软链，等效于不再随多用户目标拉起；如需彻底屏蔽可将其 mask 到 `/dev/null`），并创建 `/etc/dby/account.done` 标记文件，告知首启逻辑账号已由 svesnav 安装器创建、无需再运行首次初始化。账号由 svesnav 安装器创建。
5. **清理 U-Boot 残留并优化挂载**：删除根目录 `dby-w09-kubuntu*.itb`；给 fstab 的 `LABEL=LINUX70ROOT / ext4 defaults` 追加 `,noatime`，已带 `noatime` 时不会重复改写（幂等）。
6. 脚本最后输出 `FUSION_ROOTFS_READY` 表示 rootfs 侧准备完成。

### 阶段二：ext4 打包与发布元数据（不属于 `build-fusion.sh`）

阶段一完成后另行打包发布：

- 用 `mkfs.ext4 -O ^orphan_file,^metadata_csum_seed` 制作 ext4 镜像，卷标 `LINUX70ROOT`（鸿蒙 4.19 内核要能挂载，这两个特性不可省）。
- 离线修正非 root 文件所有权（本次构建用 `debugfs` 修正了 354 个文件），并补齐镜像末尾 2 GiB 预留，供安装器刷机时把设备文件写入。
- 用 `xz` 压缩为 `matepad11-gnome-fusion-20261219.img.xz`，并生成 `.img.size`（未压缩字节数）与 `.img.xz.sha256` 校验文件。

来源包版本与校验：

| 来源 | 版本 | sha256 |
|---|---|---|
| lreykawn GNOME 系统包 | `ubuntu-24.04-gnome-dby-clean-v25.tar.zst`（release 2026-12-05） | `d1e5569dbd733e61a68fc6e3577d8da340ae9c3f30521015defdd2fa3513a05e`（上游未公布，下载后自算） |
| svesnav Kubuntu 镜像 | `v2026.11.01-1` | `62b3d9b0178d15351b82495f55fb6e31cd3c1e98349ce0336c693a2e33b7f8e7`（与上游一致） |
| svesnav boot bundle | `linux-boot-7.0.14-dby-w09.tar` | `00d6916d4303e63f6bfedfddb4b1891b2b40b84eac379aebe5167b4021d8f453`（与上游一致） |

## 致谢与许可证

本项目是两个上游项目的融合打包，功劳归上游作者：

- [svesnav](https://github.com/svesnav)：linux-dby-w09 内核、kubuntu-dby-w09 镜像、dby-w09-installer 安装器
- [lreykawn](https://github.com/lreykawn)：Ubuntu 24.04 GNOME rootfs 与 dby-w09-services 服务栈

镜像内含的软件遵循各自许可证（内核与多数组件为 GPL）。本仓库不含任何华为固件文件——设备文件由安装器在刷机时从平板本机拷贝。

## U-Boot 图形引导实验（个人自用）

本仓库同时维护一份面向 **Huawei MatePad 11（DBY-W09）个人自用** 的 U-Boot v2026.10 开源打包与说明框架，位于 [`uboot/README.md`](uboot/README.md)：

- 纯开源补丁、配置、脚本与文档，**不含**任何华为原厂闭源分区镜像（`recovery.img` / `ramdisk` / `dtbo` / `dtb`）或游戏壁纸图片；
- 云端 GitHub Actions 仅交叉编译 `u-boot.bin` 并做静态校验，最终 `recovery.img` 在本地 PC 结合个人备份的原厂镜像合成，壁纸通过 TF 卡根目录 `/uboot-bg.bmp`（或 `.bmp.gz`）免重刷动态加载。

## 后续计划

- 实机验证后修复：GDM 自动登录、触摸/笔、休眠耗电、WiFi/蓝牙地址注入
- 跟进含 MMCX 补丁的内核，解决 1080p 硬解
- U-Boot 图形启动菜单版（个人自用实验，详见 [`uboot/README.md`](uboot/README.md)，刷机前务必备份 `recovery`/`misc`/`boot`/`dtbo`）
