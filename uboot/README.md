# MatePad 11 (DBY-W09) U-Boot 图形引导（个人自用）

> ⚠️ **个人自用 · 未实机验证 / PERSONAL USE ONLY · NOT TESTED ON REAL HARDWARE**
>
> 本文档及后续合入的 `uboot/` 目录仅用于 **个人自用（Huawei MatePad 11 2021 / DBY-W09，骁龙 865 / SM8250）**。
> 仓库内容为 **100% 纯开源代码**，基于上游 [U-Boot v2026.10](https://source.denx.de/u-boot/u-boot) 与公开的 [youzjuzi/dby-w09-uboot](https://github.com/youzjuzi/dby-w09-uboot) 补丁基线二次适配：
> - **绝不包含**任何华为原厂闭源分区镜像段（`recovery.img`、`boot.img`、`dtbo.img`、`misc.img`、`ramdisk`、原厂 `dtb`）；
> - **绝不包含**任何第三方版权图片或游戏壁纸文件（`.bmp` / `.bmp.gz` / `.png` / `.jpg`）。
>
> 刷写 `recovery` 分区与操作 `misc` BCB 均有变砖风险。动手前请完整核对下方的**刷机前备份核对清单**，并确保手头具备可用的回退/救砖条件。

## 两阶段演进路线（B1 → B2）

### 阶段一：B1（当前主线 · 稳定功能闭环）

B1 的目标是在不牺牲安全性和可维护性的前提下，完成横屏图形引导、背光、存储/FIT 校验、BCB 回鸿蒙、Fastboot 救砖与 TF 卡免重刷换图：

- **90° 纯横屏显示（2560×1600）**：在原生 `1600×2560` `simple-framebuffer` 上完成 90° 软件旋转输出，32bpp `X8R8G8B8` 像素格式，避免竖屏歪头看菜单。
- **RT8555 背光驱动**：经 SM8250 GENI I2C11 初始化板载 RT8555 背光芯片，保证脱离原厂引导后稳定点亮。
- **受控存储与引导链路（ext4 / FIT / BCB / Fastboot）**：
  - microSD（`mmc 0:1`，ext4 **只读**，`CONFIG_MMC_WRITE` / `CONFIG_CMD_EXT4_WRITE` / `CONFIG_FAT_WRITE` 均关闭）加载 Linux FIT 镜像（`dbyfit` 带长度与 FDT/FIT 头边界校验）；
  - UFS 写操作受板级写门禁限制，仅允许通过 `bcb` 清除 `misc` 分区中的 `command` 字段以重启回 HarmonyOS；
  - USB DWC3 Fastboot Gadget（`dbyfast`）用于 PC 端连接识别与救砖诊断；
  - 禁用逃逸至 U-Boot 交互命令行的路径，启动失败或退出 Fastboot 后自动回到固定图形菜单。
- **TF 卡动态换图（`/uboot-bg.bmp` & `/uboot-bg.bmp.gz`）**：
  - 每次开机从 TF 卡第一分区（ext4）根目录读取 `/uboot-bg.bmp`（优先）；若不存在则自动尝试 `/uboot-bg.bmp.gz`（gzip 解压并校验头字段、解压长度与 CRC32）；
  - 未放壁纸或文件校验不通过时，自动降级为纯色背景，不影响引导菜单正常显示与启动；
  - 更换壁纸只需替换 TF 卡根目录文件，**无需重新编译或重刷 `recovery.img`**。
- **左侧 TrueType 图形菜单**：
  - 使用内置 TrueType 矢量字体（Nimbus / DejaVu）在屏幕左侧绘制暗色菜单面板、当前选中高亮条与 10 秒自动启动倒计时（按任意键暂停倒计时）。

#### B1 固定菜单项与物理按键映射

| 菜单项 | 标签 | 执行动作 |
|---|---|---|
| 0（默认） | `Ubuntu / microSD` | `dbyfit /dby-w09-kubuntu.itb \|\| dbyfit /dby-w09-kubuntu-a.itb` |
| 1 | `HarmonyOS / Internal` | `bcb load scsi 0 misc && bcb clear command && bcb store && reset` |
| 2 | `Fastboot / USB` | `dbyfast`（启用 USB 0 Fastboot 模式） |
| 3 | `Restart` | `reset`（设备重启） |
| 4 | `Ubuntu / Kernel A` | `dbyfit /dby-w09-kubuntu-a.itb` |
| 5 | `Ubuntu / Kernel B` | `dbyfit /dby-w09-kubuntu-b.itb` |

- **开机快捷按键**：启动时按住 `Volume Down` 直进 Fastboot；`Volume Up` / `Power` 进入菜单。
- **菜单操作**：`Volume +` / `Volume -` 上下移动焦点，`Power` 确认执行。

### 阶段二：B2（后续计划 · 双系统毛玻璃卡片 GUI）

B2 聚焦视觉与交互升级，同时严格复用 B1 已验证的底层驱动、安全门禁与 TF 卡壁纸机制：

- 接入 B1 已预留的弱符号渲染入口 `dby_bootgui(menu, vc)`；
- 将左侧列表菜单演进为**双系统毛玻璃卡片 GUI**（Ubuntu / HarmonyOS 主视觉卡片 + 底部 Fastboot / A·B 槽 / 重启辅助入口）；
- 保持降级兼容：若 B2 渲染器未启用或返回 `-ENOSYS`，自动无损回退至 B1 左侧菜单。

## 云端编译与本地合成工作流

为了彻底隔离「开源代码」与「华为原厂闭源分区 / 个人壁纸」，构建与刷机严格拆分为三步：

```text
[1. GitHub Actions（纯开源）]
    U-Boot v2026.10 上游源码 + 本仓库补丁/配置
      ──► aarch64 交叉编译 + 静态校验 ──► 产物：u-boot.bin（开源裸镜像）

[2. 本地 PC（离线合成，绝不入库）]
    u-boot.bin + 本地 backup/recovery.img（原厂备份）
      ──► 本地打包脚本替换 kernel 载荷 ──► 输出：work/recovery.img（待刷镜像）

[3. TF 卡（免重刷换图）]
    TF 卡第一分区（ext4）根目录放入 /uboot-bg.bmp（或 /uboot-bg.bmp.gz）
      ──► U-Boot 启动时动态加载渲染
```

### 1. 云端构建（GitHub Actions）

- 拉取指定版本 U-Boot v2026.10 开源压缩包并校验哈希；
- 应用本仓库板级配置、设备树与补丁集，使用 `aarch64-linux-gnu-gcc` 交叉编译生成 `u-boot.bin`；
- 执行静态校验（补丁干净应用、关键配置开关、内存/体积边界、无意外写权限开关）；
- 上传 `u-boot.bin` 及校验元数据，云端全程不接触原厂镜像与壁纸文件。

### 2. 本地 PC 合成 `recovery.img`

- 从 GitHub Actions 下载已校验的 `u-boot.bin`；
- 将个人平板提前备份的原厂 `recovery.img` 放置在本地受 `.gitignore` 保护的 `backup/` 目录（例如 `backup/recovery.img`）；
- 运行本地打包脚本，保留原厂 `recovery.img` 的 Android boot image 头部参数、ramdisk/dtbo 等闭源段，仅替换其中的 kernel 载荷为 `u-boot.bin`，生成本地可刷写的 `recovery.img`；
- 核对输出镜像未超过原厂 `recovery` 分区容量上限（`100,663,296` 字节 / 96 MiB）。

### 3. TF 卡放置动态壁纸（免重刷换图）

将壁纸文件放在 TF 卡 Linux 第一分区（ext4）根目录，命名为 `/uboot-bg.bmp` 或 `/uboot-bg.bmp.gz`：

| 项目 | 要求 |
|---|---|
| 像素尺寸 | `2560 × 1600`（90° 横屏分辨率，正高度 bottom-up DIB） |
| BMP 编码 | Windows 24-bit 无压缩 BMP：`BM` 头、`bfOffBits=54`、`biSize=40`、`biPlanes=1`、`biBitCount=24`、`BI_RGB=0` |
| 未压缩体积 | 精确 `12,288,054` 字节（`54 + 2560 × 1600 × 3`） |
| Gzip 压缩版 | `/uboot-bg.bmp.gz`，标准 deflate gzip（flags 仅允许 `0x00` 或 `0x08` FNAME，无 extra/comment/hcrc），体积须 `< 16 MiB`（`CONFIG_VIDEO_LOGO_MAX_SIZE=0x1000000`），解压后须严格匹配上述 12,288,054 字节与 CRC32 |
| 读取优先级 | 优先读取 `/uboot-bg.bmp`；若不存在才读取 `/uboot-bg.bmp.gz`（测试压缩加载时请勿在同目录同时保留 `/uboot-bg.bmp`） |

## 仓库防误传安全门禁

根目录 `.gitignore` 与 `uboot/.gitignore` 已配置双重防误传规则，默认拦截以下路径与文件类型进入 git 暂存区：

- 原厂备份与工作目录：`backup/`、`work/`、`out/`、`build/`、`dl/`
- 镜像与固件二进制：`*.img`、`*.img.gz`、`*.img.xz`、`*.dtb`、`*.dtbo`、`ramdisk*`
- U-Boot 源码包与编译产物：`u-boot*.tar.gz`、`u-boot*.tar.bz2`、`u-boot*.tar.xz`、`u-boot.bin`、`u-boot-nodtb.bin`、`u-boot-dtb.bin`、`u-boot.dtb`、`u-boot.elf`
- 壁纸与媒体素材：`*.bmp`、`*.bmp.gz`（以及 `uboot/` 下的 `*.png`、`*.jpg`、`*.jpeg`、`*.webp`、`wallpapers-manifest.txt`）

推送前仍请养成执行 `git status` 与 `git diff --cached --stat` 的习惯，确保仅包含纯文本源码与文档。

## 刷机前备份核对清单

在向真机写入任何 `recovery.img` 之前，请逐项确认：

- [ ] **已完整备份原厂关键分区**：已从本机导出 `recovery.img`、`boot.img`、`dtbo.img`、`misc.img` 四份原厂镜像至本地离线目录（切勿仅存放在平板内部存储）。
- [ ] **原厂 `recovery.img` 完整性已校验**：确认文件大小精确为 `100,663,296` 字节（96 MiB），记录并复核其 SHA256，且至少在两处介质留存只读备份。
- [ ] **合成镜像核对完成**：确认云端 `u-boot.bin` 哈希无误，本地合成的新 `recovery.img` 体积 `≤ 100,663,296` 字节，未改坏原厂头参数。
- [ ] **TF 卡启动项就绪**：确认 TF 卡第一分区（ext4）根目录已放入可启动的 FIT 镜像（`/dby-w09-kubuntu.itb`，建议同时准备 `/dby-w09-kubuntu-a.itb` 或 `/dby-w09-kubuntu-b.itb` 作为双槽备份）。
- [ ] **壁纸文件已离线校验（如使用）**：确认 `/uboot-bg.bmp` 为 `2560×1600` 24-bit `BI_RGB=0`（`12,288,054` B），或 `/uboot-bg.bmp.gz` 解压逐字节一致且远小于 `16 MiB`。
- [ ] **供电与救砖条件完备**：平板电量 `≥ 60%`，准备好可靠 USB-C 数据线、PC 端 `adb`/`fastboot` 环境，并确认掌握 9008 工程线或原厂恢复方案。
- [ ] **写入目标分区已二次核对**：确认刷写命令仅针对本机实际 `recovery` 分区节点，绝不误写 `boot`、`xbl`、`abl` 等核心引导分区。

## 实机首测清单

首次刷入 U-Boot `recovery.img` 并触发进入 recovery 引导后，按以下顺序逐项验证并记录结果：

- [ ] **1. 横屏方向与画面渲染**
  - 确认开机显示为 **90° 正常横屏（2560×1600）**，无倒置、竖屏、撕裂或红蓝通道互换；
  - 确认 `/uboot-bg.bmp`（或 `/uboot-bg.bmp.gz`）完整铺满背景，左侧暗色菜单面板与 TrueType 标题/选项文字清晰无裁切；
  - （可选复测）临时移除壁纸文件重启，确认能干净降级到纯色背景而不花屏、不死机。
- [ ] **2. RT8555 背光点亮**
  - 确认进入 U-Boot 后背光稳定亮起、亮度正常，无黑屏（仅靠手电筒可见画面）或闪烁现象。
- [ ] **3. 物理三键与倒计时交互**
  - 确认初始显示 10 秒倒计时（`Starting Ubuntu in N s`）；
  - 按 `Volume +` / `Volume -`：焦点按预期上下循环移动，倒计时立即暂停并显示 `Auto start paused`，无键位反向、粘连或漏触发；
  - 按 `Power`：准确执行当前高亮菜单项。
- [ ] **4. Fastboot 救砖识别**
  - 路径 A：在菜单中选择 `Fastboot / USB`；
  - 路径 B：重启/冷启动时按住 `Volume Down` 直进 Fastboot；
  - 用 USB-C 连接 PC，执行 `fastboot devices` 确认设备稳定在线，执行基础读取命令（如 `fastboot getvar version`）返回正常。
- [ ] **5. Ubuntu 主槽与 A/B 槽引导**
  - 选择 `Ubuntu / microSD`：验证主槽 `/dby-w09-kubuntu.itb` 成功加载并进入 Linux；
  - 分别选择 `Ubuntu / Kernel A` 与 `Ubuntu / Kernel B`：验证对应 `.itb` 可正常拉起内核；
  - 负向测试：选择不存在对应 `.itb` 的槽位，确认报错后安全返回菜单，不死机、不跌入未受限命令行。
- [ ] **6. HarmonyOS BCB 清标记重启**
  - 在菜单中选择 `HarmonyOS / Internal`；
  - 确认 U-Boot 清除 UFS `misc` 分区中的 recovery 启动命令并自动重启，顺利进入原厂 HarmonyOS 桌面，无数据异常、无再次跌回 U-Boot 的重启循环。
- [ ] **7. 原厂回滚步骤验证（Rollback）**
  - **在 HarmonyOS（已 root）或 Linux 中回滚**：先校验离线保存的原厂 `backup/recovery.img` SHA256 与刷机前一致，再用 `dd` 将原厂 `recovery.img` 写回对应 UFS `recovery` 分区，执行 `sync` 并回读分区校验 SHA256；
  - **异常无法进系统时回滚**：通过开机按住 `Volume Down` 进入 Fastboot，或使用华为原厂恢复/9008 工程线恢复原厂 `recovery.img` 与 `misc.img`；
  - 回滚后再次触发进入 recovery，确认恢复为华为原厂 Recovery 界面。

## 致谢与许可证

- 上游引导程序：[Das U-Boot](https://source.denx.de/u-boot/u-boot)（GPL-2.0+）
- DBY-W09 公开补丁基线：[youzjuzi/dby-w09-uboot](https://github.com/youzjuzi/dby-w09-uboot)

本目录仅用于个人自用研究与备份归档，不含任何原厂闭源二进制与受版权保护的图像素材。
