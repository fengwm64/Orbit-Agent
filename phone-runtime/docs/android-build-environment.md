# Android 真机构建环境

本机命令行构建使用 JDK 17、Android SDK Command-line Tools、Android SDK Platform 36 和 Android SDK Build-Tools 35.0.0。无需安装 Android Studio、模拟器、系统镜像或 NDK。Gradle Wrapper 使用 `bin` 发行包以减少下载体积。

## 首次配置（macOS arm64）

1. 从 Android Developers 官方页面下载与机器架构匹配的 Command-line Tools，并按页面发布的 SHA-256 校验下载文件。
2. 将解压出的 `cmdline-tools` 目录放到 `$HOME/Library/Android/sdk/cmdline-tools/latest/`。
3. 设置当前 shell 的 `ANDROID_HOME=$HOME/Library/Android/sdk`，然后用 `sdkmanager` 安装 `platforms;android-36` 与 `build-tools;35.0.0`。首次使用时按提示阅读并接受 Android SDK 许可。AGP 构建还会按需安装 Platform-Tools。
4. 在本目录下的 `android/local.properties` 设置 `sdk.dir` 为本机 SDK 的绝对路径。该文件由 Git 忽略，不提交。
5. 使用 JDK 17 构建：

   ```sh
   cd phone-runtime/android
   JAVA_HOME=/path/to/jdk-17 ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew assembleDebug
   ```

APK 输出在 `app/build/outputs/apk/debug/app-debug.apk`。USB 调试可复用已有的 ADB。

## 本机配置

本机已经存在 Homebrew OpenJDK 17：`/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home`。安装 SDK 后可运行：

```sh
cd phone-runtime/android
JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew assembleDebug
```

## 本机实测（2026-11-04）

- JDK: Homebrew OpenJDK 17.0.15。
- Gradle: 8.14.5 `bin`，通过项目 Wrapper 下载。
- Gradle Wrapper 发行包的 SHA-256 校验由 `gradle-wrapper.properties` 的 `distributionSha256Sum` 固定；数值来自 [Gradle 官方校验表](https://gradle.org/release-checksums/)。
- SDK Command-line Tools: 22.0，ARM64 官方包 `commandlinetools-mac_arm64-15859902_latest.zip`，SHA-256 `835b62a26162b229b441d1f6d4680383815a270809eb33522c0d480fa5002c4e`。
- 已安装组件：Android SDK Platform 36 rev 2、Build-Tools 35.0.0、Platform-Tools 37.0.1。AGP 在构建时自动安装 Platform-Tools；机器原有 Homebrew ADB 仍可单独使用。未安装模拟器、系统镜像或 NDK。
- 两个 SDK 组件按 Google 官方 `repository2-3.xml` 校验：`platform-36_r02.zip` SHA-1 `2c1a80dd4d9f7d0e6dd336ec603d9b5c55a6f576`；`build-tools_r35_macosx.zip` SHA-1 `93ab8ce91230e067b5add4bfa79919c52b27f072`。安装包校验后已删除，只保留安装目录。
- 本机用 `curl` 从 `https://dl.google.com/android/repository/` 下载上述官方包，并在校验后按 SDK 目录结构解包；Command-line Tools 放在 `cmdline-tools/latest`，Build-Tools 的 `android-15` 归档目录放在 `build-tools/35.0.0`，Platform 归档的 `android-36` 目录放在 `platforms/android-36`。`sdkmanager --list_installed` 已确认三个组件可识别。
- 验证命令：`JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew assembleDebug`（在 `phone-runtime/android` 下运行）。结果：`BUILD SUCCESSFUL`，35 个任务执行；APK 为 `app/build/outputs/apk/debug/app-debug.apk`（约 2.4 MB）。只编译，未安装或启动 App。
- 磁盘记录：配置前 SDK 不存在，Gradle 缓存约 140 MB，可用空间约 17 GiB；完成后 SDK 约 530 MB、`~/.gradle` 约 1.0 GB，可用空间约 16 GiB。临时下载归档已清理；APK 与 Gradle 构建缓存保留。
- 首次构建有两条非阻断警告：Command-line Tools 22.0 提示其 SDK XML 解析上限为 v3、遇到 v4；模块现有 `kotlinOptions.jvmTarget` DSL 已弃用。构建仍成功，这些不属于环境阻塞项。
