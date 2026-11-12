# 开发环境：模拟器优先，Pixel 到货后切换真机

> 适用机器：本机（Ubuntu 26.04.1 LTS，i7-10700 8 核，**5.9 GB 内存 + 4 GB swap**，剩余磁盘 91 GB，Node v22.22.1）。
> 2026-10-22 检查结果：CPU 支持 KVM，但**当前用户没有 `/dev/kvm` 的写权限**；还没有安装 JDK 和 Android SDK。

结论：**可以用模拟器开发。** 有两件事要注意：① 需要 sudo 把自己加入 kvm 组；② 内存比较紧张，模拟器分配 2 GB 内存并且无界面运行。

---

## 1. 一次性安装（需要 sudo，请自己执行）

```bash
# 1) KVM 权限：执行后需要注销再重新登录（或者重启）才会生效
sudo usermod -aG kvm "$USER"

# 2) JDK（sdkmanager 需要 17 以上）、scrcpy（看模拟器或真机画面）、adb 的 udev 规则（真机 USB 需要）
sudo apt install -y openjdk-21-jdk-headless scrcpy android-sdk-platform-tools-common unzip
```

重新登录后验证：

```bash
[ -w /dev/kvm ] && echo "KVM OK" || echo "KVM 仍不可写"
java -version
```

## 2. Android SDK（不需要 sudo）

从 <https://developer.android.com/studio#command-line-tools-only> 下载 Linux 版的 "Command line tools only"（文件名形如 `commandlinetools-linux-<版本号>_latest.zip`）。

```bash
mkdir -p ~/Android/Sdk/cmdline-tools
unzip ~/Downloads/commandlinetools-linux-*_latest.zip -d /tmp/cltools
mv /tmp/cltools/cmdline-tools ~/Android/Sdk/cmdline-tools/latest

cat >> ~/.bashrc <<'EOF'
export ANDROID_HOME=$HOME/Android/Sdk
export PATH=$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH
EOF
source ~/.bashrc

yes | sdkmanager --licenses
# 先看看有哪些系统镜像可用，选 google_apis 的 x86_64 镜像（API 35 或 36）
sdkmanager --list | grep -E "system-images;android-3[5-7];google_apis;x86_64"
sdkmanager "platform-tools" "emulator" "system-images;android-35;google_apis;x86_64"
```

**为什么选 `google_apis`，而不是 `google_apis_playstore`？**
- 内存占用更小；
- 支持 `adb root`，方便评测时读取系统数据库、重置环境；
- 应用可以直接用 `adb install` 侧载，不需要 Play 商店。

## 3. 创建并启动模拟器

```bash
avdmanager create avd -n pagent -k "system-images;android-35;google_apis;x86_64" -d pixel_6

# 按低内存配置调整 AVD 参数
cat >> ~/.android/avd/pagent.avd/config.ini <<'EOF'
hw.ramSize=2048
disk.dataPartition.size=8G
hw.keyboard=yes
EOF

# 带窗口启动（调试用）
emulator -avd pagent -memory 2048 -cores 4 -no-audio -no-boot-anim -gpu auto &

# 无界面启动（省内存，推荐日常使用），需要看画面时用 scrcpy
emulator -avd pagent -memory 2048 -cores 4 -no-audio -no-boot-anim -gpu swiftshader_indirect -no-window &
adb wait-for-device && adb shell 'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 1; done'
scrcpy -s emulator-5554 &
```

> 如果 `-gpu auto` 出现黑屏或崩溃，改用 `-gpu swiftshader_indirect`（纯软件渲染，慢一点但最稳）。
> 内存紧张时：先关掉浏览器里不用的标签页；用 `free -h` 观察内存；尽量无界面运行。

## 4. 让模拟器适合跑 Agent（每次新建 AVD 后执行一次）

```bash
# 关闭系统动画：uiautomator dump 遇到动画会失败，关掉后 agent 也会快很多
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
# 保持屏幕常亮，延长屏幕超时
adb shell svc power stayon true
adb shell settings put system screen_off_timeout 1800000

# 安装 ADBKeyboard（用来输入中文）。APK 从 https://github.com/senzhk/ADBKeyBoard 的 Releases 下载
adb install ADBKeyboard.apk
adb shell ime enable com.android.adbkeyboard/.AdbIME
adb shell ime set com.android.adbkeyboard/.AdbIME
# 测试：先在任意输入框里点一下，再执行
adb shell am broadcast -a ADB_INPUT_B64 --es msg "$(printf '你好，世界' | base64)"
```

### 评测用的应用

模拟器自带的设置、联系人、浏览器（Chrome 或 WebView）、时钟、文件可以直接用。另外从 F-Droid 侧载几个开源应用（参考项目的验收也用了 Fossify Notes）：

- Fossify Notes：<https://f-droid.org/packages/org.fossify.notes/>
- Fossify Calendar：<https://f-droid.org/packages/org.fossify.calendar/>
- Fossify Contacts：<https://f-droid.org/packages/org.fossify.contacts/>

```bash
adb install org.fossify.notes_*.apk   # 依次安装
```

> 国产应用（微信、飞书、高德等）很多只提供 arm64 包。API 30 以上的 x86_64 镜像带有 ARM 指令转译，有机会能装上，但有些应用会检测模拟器或限制登录。**评测只用开源和系统应用，演示真实应用放到 Pixel 上做。**

### 快照：评测前一键重置环境

```bash
# 应用装好、设置调好之后，保存一个"干净"快照
adb emu avd snapshot save clean
# 每次评测任务开始前加载
adb emu avd snapshot load clean
```

## 5. 冒烟测试：确认 ADB 链路可用

```bash
adb devices                                           # 能看到 emulator-5554 device
adb exec-out uiautomator dump /dev/tty | head -c 400  # 能输出 XML 节点树
adb exec-out screencap -p > /tmp/screen.png           # 能保存截图
adb shell input tap 540 1200                          # 能点击
adb shell cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER | head
```

## 6. Node 工程与模型 Key

```bash
corepack enable pnpm        # 用 Node 自带的 corepack 启用 pnpm
cp .env.example .env        # 工程建好后再执行
```

`.env`（不要提交到 Git）：

```bash
DEEPSEEK_API_KEY=sk-...       # 默认的对话、规划、视觉模型
OPENAI_API_KEY=sk-...         # 可选：gpt-6-luna（对话模型 / Decisions API）
TYPESAFE_API_KEY=...          # 可选：Jev（到 https://console.typesafe.ai/keys 申请，可能需要排队）
ANDROID_SERIAL=emulator-5554  # 切换到真机时改成真机的 serial
```

这几个环境变量名都是 pi-ai 默认读取的名字，不需要额外配置。

## 7. Pixel 到货后的清单

1. 开机后先**把系统更新到最新**，然后到"设置 → 关于手机"，连续点 7 次"版本号"，打开开发者选项；
2. 在开发者选项里打开 **USB 调试**，把**三个动画缩放都设为"关闭"**，打开"不锁定屏幕"（充电时保持屏幕常亮）；
3. 插上 USB，执行 `adb devices` 并在手机上点允许授权。如果显示 `no permissions`，检查第 1 节的 udev 规则包是否已安装，然后重新插拔；
4. 无线调试（可选，免插线）：开发者选项 → 无线调试 → 使用配对码配对设备，然后执行 `adb pair <ip>:<port>` 和 `adb connect <ip>:<port>`；
5. 安装 ADBKeyboard，执行第 4 节的设置命令。**真机上默认不要把 ADBKeyboard 设成系统输入法**，执行任务时临时切换过去，结束后再切回原来的输入法（`ime set` 原输入法）；
6. 把 `.env` 里的 `ANDROID_SERIAL` 改成真机的 serial（用 `adb devices` 查看），然后用评测集跑一遍，和模拟器的数据对比。

**关于 eBay 购买的 Pixel**：
- 我们的方案只需要 ADB 和无障碍服务，**不需要解锁 Bootloader 或 root**，所以运营商版本、Bootloader 能否解锁都不影响开发；
- 只有将来想像参考项目那样刷定制 OS 时，才需要一台非 Verizon 版、能解锁 Bootloader 的设备。

## 8. 常见问题

| 现象 | 处理 |
|---|---|
| `emulator: ERROR: x86_64 emulation currently requires hardware acceleration` | KVM 权限还没生效：确认已经重新登录，`groups` 里有 kvm |
| `uiautomator dump` 报 `could not get idle state` | 页面有动画或在持续刷新：确认三个动画缩放都已关闭；稍等后重试 |
| 中文输入没有反应 | 当前输入法不是 ADBKeyboard，或者输入框没有获得焦点：先点一下输入框 |
| 模拟器很卡，或者把系统拖慢了 | 无界面运行，内存保持 2 GB，关掉其他占内存的程序；必要时改成 `-cores 2` |
| scrcpy 黑屏 | 换一种渲染方式：`emulator -gpu swiftshader_indirect` |
