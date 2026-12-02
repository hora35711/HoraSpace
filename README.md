好的，根据你“只关心发布、打包、构建”的需求，我帮你把这份文档精简成一份干净的操作指南，去掉了所有背景介绍、目录结构、许可证等无关内容。

HoraSpace 打包与发布操作指南

一、本地打包（本机系统）

macOS
```
npm run dist:mac
```
输出：dist-electron/releases/HoraSpace-版本-arm64.dmg

Windows
```
npm run dist:win:x64        # x64
npm run dist:win:arm64      # ARM64
```
输出：dist-electron/releases/HoraSpace-版本-x64.exe 或 ...-arm64.exe

注意：macOS 上不要直接跑 Windows 打包命令，反之亦然。跨平台请用 GitHub Actions。

二、跨平台打包（GitHub Actions）

无法在本机打目标平台时使用。

命令行触发
```
gh auth login
npm run dist:github:mac     # 打 macOS 包
npm run dist:github:win     # 打 Windows 包
```

手动触发

进入 GitHub 仓库：
```
Actions → Build macOS / Build Windows → Run workflow
```

CI 产出物：
```
• macOS：hora-macos

• Windows：hora-windows-x64、hora-windows-arm64
```
对应工作流文件：
```
.github/workflows/build-mac.yml
.github/workflows/build-windows.yml
```

三、正式发布流程

1. 发布新版本
```
   npm run release:patch   # 补丁版本
   npm run release:minor   # 小版本
   npm run release:major   # 大版本
```

2. 推送 tag 触发 CI 构建
```
   git push origin main vX.Y.Z
```

3. CI 会自动构建并上传至 GitHub Releases
   • Windows x64

   • Windows ARM64

   • macOS dmg

4. 更新源地址

   https://github.com/hora35711/HoraSpace/releases


5. 应用内更新机制
   • 检查新版 → 显示版本简介 → 跳转 GitHub 下载

   • 暂不支持自动下载和自动安装

四、Windows 常见问题处理

安装包无反应

查看日志：
& "$env:LOCALAPPDATA\Programs\HoraSpace\HoraSpace.exe"
notepad "$env:APPDATA\HoraSpace\logs\hora-main.log"


better-sqlite3 报错
```
npm run setup
```

严重依赖问题
```
Remove-Item -Recurse -Force .\electron\node_modules
npm install --foreground-scripts --loglevel info
npm run setup
```

建议使用 Node.js 20 LTS。

五、开发提醒

• 修改 Electron 主进程代码后，重新运行 npm run electron:dev

• 修改打包配置后，重新执行对应打包命令验证

• 安装包白屏时，检查：Electron 主进程日志、Next standalone 构建产物、原生模块架构、端口占用
