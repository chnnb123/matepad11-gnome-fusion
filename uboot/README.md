# MatePad 11 (DBY-W09) U-Boot 图形引导（个人自用）

> **个人自用 · B1 实机启动失败，已回退，请勿刷入。**
>
> 实机成功的鸣潮双卡版本见 [V9 绘图模块](v9/README.md)。本页以下内容记录早期 B1 的设计和原测试计划。主分支的 18 个补丁及手动工作流只构建 B1。后续试验版 B1-v3 同样未能进入菜单，未合入主分支。
>
> 本文档及 `uboot/` 目录仅用于 **个人自用（Huawei MatePad 11 2021 / DBY-W09，骁龙 865 / SM8250）**。
> 仓库内容为 **100% 纯开源代码**，基于上游 [U-Boot v2026.10](https://source.denx.de/u-boot/u-boot) 与公开的 [youzjuzi/dby-w09-uboot](https://github.com/youzjuzi/dby-w09-uboot) 补丁基线二次适配：
> - **绝不包含**任何华为原厂闭源分区镜像段（`recovery.img`、`boot.img`、`dtbo.img`、`misc.img`、`ramdisk`、原厂 `dtb`）；
> - **绝不包含**任何第三方版权图片或游戏壁纸文件（`.bmp` / `.bmp.gz` / `.png` / `.jpg`）。
>
> 刷写 `recovery` 分区与操作 `misc` BCB 均有变砖风险。动手前请完整核对下方的**刷机前备份核对清单**，并确保手头具备可用的回退/救砖条件。

## 两阶段演进路线（B1 → B2）

### 阶段一：B1（历史实验 · 已停用）

B1 的目标是在不牺牲安全性和可维护性的前提下，完成横屏图形引导、背光、存储/FIT 校验、BCB 回鸿蒙、Fastboot 救砖与 TF 卡免重刷换图：

- **90° 纯横屏显示（2560×1600）**：在原生 `1600×2560` `simple-framebuffer` 上完成 90° 软件旋转输出（逻辑坐标 `(x, y)` 映射至物理 `(1599 - y, x)`，物理行长 `6400`，逻辑行长 `10240`，不启用 TrueType 位图旋转），32bpp `X8R8G8B8` 像素格式，避免竖屏歪头看菜单。
- **RT8555 背光驱动**：经 SM8250 GENI I2C11（DM I2C，地址 `0x31`）初始化板载 RT8555 背光芯片，亮度 `982`（寄存器 `0x04` 写 `0xd6`、`0x05` 仅更新低两位为 `3`，出错记录后继续），目标是保持背光点亮。
- **受控存储与引导链路（ext4 / FIT / BCB / Fastboot）**：
  - microSD（`mmc 0:1`，ext4 **只读**，`CONFIG_MMC_WRITE` / `CONFIG_CMD_EXT4_WRITE` / `CONFIG_FAT_WRITE` 均关闭）加载 Linux FIT 镜像（`dbyfit` 带 48 MiB 长度上限与 FDT/FIT 头边界校验）；
  - UFS 写操作受板级写门禁（0014）严格限制：独立 4 KiB 对齐缓冲，在 HarmonyOS 路径按需探测 UFS 并扫描 SCSI，仅允许设备 0 / target 0 / LUN 0 / `misc` 分区起始块 `9480` / 长度 `512` 块 / 块长 `4096` B / 单块 FUA 写；仅允许清除已有 `boot-recovery` 或空命令，要求后 `4064` 字节一致并写完回读，保留单次清理门禁；
  - USB DWC3 peripheral Fastboot Gadget（`dbyfast`）用于 PC 端连接识别与救砖诊断；Flash / erase / UUU / OEM 命令全部关闭（注意：USB RAM 启动可执行另一套系统，写门禁仅约束本 U-Boot 内部写路径，请仅连接可信主机与载荷）；
  - 禁用逃逸至 U-Boot 交互命令行的路径，启动失败或退出 Fastboot 后自动回到暂停倒计时的固定图形菜单。
- **TF 卡动态换图（`/uboot-bg.bmp` & `/uboot-bg.bmp.gz`）**：
  - 每次开机从 TF 卡第一分区（ext4）根目录读取 `/uboot-bg.bmp`（优先）；若不存在则自动尝试 `/uboot-bg.bmp.gz`（建议 `gzip -n`，压缩输入 `≤ 16 MiB`，解压后校验头字段、解压长度与 CRC32）；
  - 未放壁纸或文件校验不通过时，自动降级为雾灰纯色背景，绘制失败回退原生菜单（仅原生菜单允许清屏），不影响引导菜单正常显示与启动；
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

### 内存布局（左闭右开 `[start, end)`）

固定读入区均在 `board_late_init()` 中通过 LMB 显式申请校验，若 ABL 提供的内存映射与下列区间冲突或申请失败，对应读取入口会被直接拒绝（几何定义不代替实机内存核验）：

| 区域用途 | 地址区间 | 说明 |
|---|---|---|
| FIT 输入缓冲 | `0x98000000–0x9b000000` | 上限 48 MiB；超过上限或校验失败即拒绝加载（FIT 内核/DTB/initrd 解压目标仍需结合实机文件逐项核验） |
| BMP 解压目标 | `0x9b000000–0x9c000000` | 16 MiB，供 `/uboot-bg.bmp` 直读或 `/uboot-bg.bmp.gz` 解压输出 |
| 物理扫描帧缓冲 | `0x9c000000–0x9cfa0000` | 原生 `1600×2560` 扫描输出，物理行长 `6400` 字节 |
| 逻辑帧缓冲 | `0x9d200000–0x9e1a0000` | 90° 横屏 `2560×1600` 绘制区，逻辑行长 `10240` 字节 |
| 帧缓冲总保留窗口 | `0x9c000000–0x9e300000` | `cont-splash` 保留区 |
| Fastboot 缓冲 | 动态 LMB 分配 | 2 MiB 对齐、大小 `112 MiB`（`0x7000000`）；若与 `0x98000000–0x9e300000` 相交则禁用 Fastboot 入口 |
| gzip 临时输入 | `malloc` 16 MiB | 读取 `/uboot-bg.bmp.gz` 时动态申请，解压完成后立即释放 |

### 阶段二：B2（原设计，已停止）

B2 聚焦视觉与交互升级，同时严格复用 B1 计划中的底层驱动、安全门禁与 TF 卡壁纸机制：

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
      ──► 本地打包脚本替换 kernel 载荷 ──► 输出：work/recovery.img（历史实验，禁止刷入）

[3. TF 卡（免重刷换图）]
    TF 卡第一分区（ext4）根目录放入 /uboot-bg.bmp（或 /uboot-bg.bmp.gz）
      ──► U-Boot 启动时动态加载渲染
```

### 1. 云端构建与静态校验（GitHub Actions）

工作流位于 [`.github/workflows/build-uboot.yml`](../.github/workflows/build-uboot.yml)（仅手动 `workflow_dispatch` 触发，`permissions: contents: read`），调用 [`uboot/build-uboot.sh`](build-uboot.sh) 在全新不存在的工作目录中完成确定性构建（`SOURCE_DATE_EPOCH=1791417600`）：

```sh
bash ./uboot/build-uboot.sh <u-boot-v2026.10.tar.gz> <new-work-dir>
```

构建脚本执行以下强校验（任一项失败即终止）：
- **上游归档校验**：核对 U-Boot `v2026.10` 官方标签归档 SHA-256（`f943a88389c8fd70a6b0d061a88267465e143c7ca6ea2b75837ab20f5b60c739`）；
- **逐项零模糊补丁应用**：严格按 `0001`–`0018` 顺序使用 GNU `patch -p1 --batch --forward --fuzz=0` 打入（0001–0013 沿用 `youzjuzi/dby-w09-uboot` 公开基线，0004 恢复 `run` 注册，0014–0018 为 BCB 写门禁 / USB+I2C11 / RT8555 / 90° 旋转 / B1 图形菜单；不可用 `git apply` 代替）；
- **配置白名单与黑名单校验**：复制 `board/{sd,ufs,framebuffer}-private.dtsi`、`board/partition-private.h`、`board/dby-w09.env`（`CONFIG_SYS_BOARD=""` 时位于上游 `board/`）与 `configs/dby-w09.config`，执行 `olddefconfig` 后断言所有必备 `CONFIG_*=y` 开启且危险开关（`DBY_TWRP`、`CONSOLE_ROTATION`、`FASTBOOT_FLASH*`、`FASTBOOT_UUU_SUPPORT`、`FASTBOOT_OEM_*`、`MMC_WRITE`、`CMD_EXT4_WRITE`、`CMD_SAVEENV`、`CMD_ERASEENV`）全部关闭；
- **产物符号与二进制标记校验**：`aarch64-linux-gnu-nm` 核验关键符号（`dby_b1_pick`、`dby_rt8555_backlight_init`、`misc_bcb_arm`、`misc_block_gate`、`misc_scsi_gate`、`misc_transport_gate`、`video_sync`、`do_run`、`do_bootmenu`），校验 `u-boot.bin` 的 ARM64 `ARM\x64` 头与 `≤ 16 MiB` 体积、Snowpath 版本/日期正则与 `/dby-w09-kubuntu.itb` 标记、6 项菜单及 3 项物理按键环境变量；
- **纯开源上传白名单**：仅上传 `u-boot.bin`、`.config`、`sha256sums.txt`、`build.log`，云端全程不接触原厂镜像与壁纸文件。

### 2. 本地 PC 合成 `recovery.img`

仅在本地使用 [`uboot/pack-local-recovery.py`](pack-local-recovery.py)（无签名、无设备 I/O），配合公开上游打包脚本 `pack-recovery.py`（固定校验 SHA-256 `2ea38d2f099eb681d9d74f1fcafc567f3a94f7b3cf57eb54504a72af28bdd850`，可用 `--tool` 指定路径）：

```sh
python3 uboot/pack-local-recovery.py \
  --base <本地96MiB原厂recovery.img> \
  --expect-base-sha256 <机主独立核对的原厂SHA256> \
  --kernel <云端下载并校验后的u-boot.bin> \
  --tool <pack-recovery.py路径> \
  --out work/recovery-matepad11-b1.img
```

- 省略 `--out` 时仅在内存执行全量复验；指定 `--out` 时仅允许输出到仓库相邻 `work/` 目录下尚不存在的 `.img` 文件；
- 脚本自动校验：原厂 96 MiB（`100,663,296` 字节）基线回环、`u-boot.bin` gzip-9 压缩回环、三段原厂闭源载荷（`ramdisk` / `dtbo` / `dtb`）SHA-256 逐字节不变、Android Boot v2 Header SHA-1 ID 复算一致、AVB 覆盖边界与尾区逐字节保留、Snowpath 版本/日期与 FIT 标记命中；
- **注意**：保留原厂 AVB 尾区**不会**使新内核获得安全启动认证，且离线校验不能替代实机兼容性验证。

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

## 历史测试计划（已停用）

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
