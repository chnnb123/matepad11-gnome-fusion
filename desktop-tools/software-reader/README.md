# MatePad 11 应用商店中文阅读

个人自用源码归档。对应 Ubuntu 24.04 arm64、GNOME Software 46.0-1ubuntu2 和 Python 3.12。脚本依赖配套的本机备份目录，不能作为通用安装器使用。

## 用法与范围

正常从应用列表启动应用商店。详情介绍为英文时，点「翻译成中文」，可在阅读窗口切换「中文（机译）」和「原文」。英文判断依据为正文拉丁字母和汉字比例，混合语种可能误判。标题和应用来源来自点击时的快照。模型未专门针对软件介绍训练，产品名、术语和复杂句可能不准确。

用户目录为 `~/.local/share/matepad-software-zh`。launch 启用原有简体语言链，并在二进制和模块匹配时仅对商店设置 GIO_EXTRA_MODULES。reader.c 加载后移除该环境变量，绑定 GsShell 及 GsDescriptionBox 的 text 属性，读取完整介绍并通过进程管道送往 reader.py，不写剪贴板。没有改系统包、桌面环境语言或软件源。商店被升级后若哈希不匹配，将启动原商店，需针对新版复测。直接执行系统的 /usr/bin/gnome-software 可能绕过启动器。

engine.py 在独立低优先级进程运行，禁止创建套接字和发起连接，推理线程数 2，同一时间仅运行一次模型。把完整介绍、来源、应用名称和版本等纳入缓存键，译文以明文保存在用户私有目录 `~/.cache/matepad-software-zh`，最多 200 条。原始介绍只经管道传递。完成后引擎退出，阅读窗口可继续显示。模型来自 [Xenova/opus-mt-en-zh](https://huggingface.co/Xenova/opus-mt-en-zh/tree/046f55aec303cdee3e0318604406d4df20f1e8ea)。get.py 中记录了模型 Git 对象、LFS 和两个 PyPI 包的校验值。缺少依赖时应先排查 ABI 和版本，不要跳过校验。

## 复核与恢复

以下命令仅用于已有完整部署。

```sh
cd ~/.local/share/matepad-software-zh
sha256sum -c abi model.sha256
```

构建命令如下，仅用于新的隔离目录。禁止原位覆盖运行中进程映射的库。

```sh
cc -O2 -Wall -fPIC -shared reader.c -o module/libmpreader.so $(pkg-config --cflags --libs gio-2.0 gmodule-2.0) -l:libgtk-4.so.1 -l:libpango-1.0.so.0
```

### 部署依赖与回退

仓库没有模型、依赖包、动态库或机器专用的启动入口。下载工具需要事先指定环境变量 `root` 和 `work`，分别指向隔离的资源根目录和下载目录。准备好 `model/`、`deps/` 后再使用，逐项检查下载结果和上游许可。下载阶段会联网，离线限制仅针对推理。请勿使用 Python 的优化模式跳过断言。

`deploy.py` 依赖可信备份中的 `before` 清单和四个原始入口，`prepare` 另需本机 `abi`、`model.sha256` 校验文件。回退时在原备份目录中使用匹配的 `new/`、`deploy.py` 与 `bash restore.sh`。脚本会核对版本再恢复入口，遇到后续改动会停止。商店或阅读器仍在运行时会保留资源，等应用自然退出后可再次执行以收起资源。没有配套备份时不要运行。
