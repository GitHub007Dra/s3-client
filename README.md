# S3client

<p align="center">
  <img src="public/icon.png" alt="S3client icon" width="128" />
</p>

<p align="center">
  一个桌面端 S3 兼容对象存储客户端，用来管理连接、浏览存储桶、上传下载文件，并集中查看传输进度。
</p>

<p align="center">
  <strong>Electron</strong> · <strong>React</strong> · <strong>TypeScript</strong> · <strong>AWS SDK v3</strong>
</p>

## 功能特性

- 多连接管理：支持自定义连接名称、Endpoint、Access Key、Secret Key、可选 Region 和 Session Token。
- S3 兼容服务：适用于 AWS S3、MinIO、Cloudflare R2、阿里云 OSS、腾讯云 COS 等兼容 S3 API 的服务。
- 存储桶浏览：连接后加载 bucket 列表，并在侧边栏中快速切换。
- 文件管理支持目录式浏览、创建文件夹和上传文件或文件夹。可以混选文件和文件夹，批量下载、移动或删除。
- 分享链接：为对象生成预签名下载链接。
- 传输中心：集中展示上传/下载任务、进度、速度、暂停、继续、取消和清理已完成任务。
- 本地持久化：连接配置通过操作系统密钥服务加密，可恢复的传输任务元数据保存在本地。
- 跨平台打包：当前配置支持 macOS、Windows、Linux 构建。

## 界面与流程

```mermaid
flowchart LR
  A["添加连接"] --> B["测试并保存"]
  B --> C["加载存储桶"]
  C --> D["浏览对象"]
  D --> E["上传 / 下载 / 移动 / 删除 / 分享"]
  E --> F["传输中心跟踪进度"]
```

## 架构概览

```mermaid
flowchart TB
  UI["React UI<br/>Sidebar / FileBrowser / TransferProgress"]
  Store["Redux Store<br/>connections / files / transfers / theme"]
  Services["Renderer Services<br/>Buckets / Objects / Uploads / Downloads"]
  Manager["S3ClientManager<br/>AWS SDK v3 client pool"]
  S3["S3-compatible storage"]
  Storage["任务元数据<br/>localStorage"]
  Vault["连接配置<br/>safeStorage"]
  Electron["Electron 主进程"]
  Bridge["沙箱 preload<br/>限定 IPC 方法"]

  UI --> Store
  UI --> Services
  Services --> Store
  Services --> Bridge
  Bridge --> Electron
  Electron --> Manager
  Electron --> Vault
  Manager --> S3
  Store <--> Storage
  Store --> Bridge
```

## 技术栈

- 桌面容器：Electron 40
- 前端：React 19、TypeScript、Vite
- 状态管理：Redux Toolkit、React Redux
- S3 操作：`@aws-sdk/client-s3`、`@aws-sdk/s3-request-presigner`
- 图标：lucide-react
- 打包：electron-builder

## 开发环境

要求：

- Node.js 20.19+ 或 22.12+
- npm
- macOS / Windows / Linux

安装依赖：

```bash
npm install
```

启动开发模式：

```bash
npm run dev
```

该命令先编译主进程和 preload，再启动 Vite 和 Electron。开发模式固定使用 `http://localhost:5173`，端口已占用时会退出。修改主进程或 preload 后请重新启动。浏览器预览仅用于检查界面，S3 操作需要 Electron。

## 验证

```bash
npm run check
npm run test:electron
```

第一条命令运行 ESLint、前端、主进程和测试的类型检查以及离线回归测试。第二条命令构建应用并用独立的临时 Electron 配置和本机模拟 S3 服务做集成测试，需要图形环境。测试会模拟系统密钥服务不可用，验证警示条和会话模式。

## 打包

标准打包：

```bash
npm run build
```

按平台打包：

```bash
npm run build:mac
npm run build:win
npm run build:linux
```

当前 macOS 机器只打 Apple Silicon DMG，可使用：

```bash
npm run build:app
npx electron-builder --mac dmg --arm64 --config electron-builder.json \
  -c.electronDist="$PWD/node_modules/electron/dist" \
  -c.mac.target=dmg
```

前端和主进程分别输出到 `dist/renderer/` 和 `dist/main/`。构建前端时会清理 `dist/renderer/`，保留已有安装包。`npm run build:clean` 会清空整个 `dist/` 再打包。安装包示例如下。

```text
dist/S3client-0.0.0-mac-arm64.dmg
```

## 目录结构

```text
s3-client/
├── build/                  # 应用图标与打包资源
├── public/                 # Web 图标资源
├── src/
│   ├── main/               # Electron main / preload
│   ├── components/         # 主要 UI 组件
│   ├── renderer/
│   │   ├── services/       # S3 业务服务
│   │   └── store/          # Redux store 和 slices
│   └── shared/             # S3 client manager 和共享类型
├── tests/                  # 离线回归和 Electron 集成测试
├── dev.mjs                 # 开发启动脚本
├── build.js                # main process 编译脚本
├── build-all.js            # 多平台构建脚本
├── electron-builder.json   # electron-builder 配置
└── package.json
```

## 使用说明

1. 点击侧边栏“我的连接”右侧的 `+`。
2. 填写连接名称、Endpoint、Access Key ID 和 Secret Access Key。
3. 如需自定义 Region 或临时凭证，展开“高级选项”。
4. 点击“测试连接”，确认可访问后保存。
5. 选择连接和存储桶，进入文件浏览器。
6. 使用工具栏或文件列表操作上传、下载、删除、创建文件夹和生成分享链接。
7. 在传输中心查看任务进度，必要时暂停、继续、取消或清理完成任务。

### 选择和批量操作

- 未勾选时，点击行末的 **···** 可下载、移动或删除单项，文件还可以另存为和分享。
- 勾选行首的复选框，顶部工具栏会切换为批量操作。文件和文件夹可以混选。按住 Shift 点击另一项可在本页连续选择。点击文件夹名称仍会进入该文件夹。
- 表头复选框或**全选本页**只影响当前页。翻页会保留选择，顶部显示跨页总数。按 Esc、点击**取消选择**或切换目录、存储桶、连接都会清空选择。
- 点击**删除**后，核对所在目录、数量和项目清单，再确认删除。文件夹下的内容会一并删除，应用内无法撤销。
- 移动和删除按项目依次处理。完成后自动刷新目录，仍存在的失败或跳过项会保留勾选，可展开结果查看原因。相关路径正在上传时，请等上传完成并核对内容后再操作。

### 下载到本地文件夹

勾选文件或文件夹，点击顶部的**下载到**，在系统窗口中选择一次本地目录。也可以从行末 **···** 选择**下载到**。单个文件需要改名时，选择**另存为**。

- 下载保留所选文件夹名、子目录和空目录。例如，在桶内的 `images/` 下勾选 `a/` 和 `b.txt`，选择本机的 `Downloads` 后，会得到 `Downloads/a/…` 和 `Downloads/b.txt`。取消选择保存位置会保留原来的勾选。
- 已有文件夹会复用。同名文件默认跳过，也可自动重命名或覆盖。勾选“应用到本次所有冲突”后，同一批次会沿用选择。选择覆盖时，只有新文件完整写入并通过检查后才替换原文件。无法安全保存的路径（如包含 `..` 或经过符号链接）会报错。
- 传输中心显示每个文件的相对路径和进度。最多同时下载两个文件，其余排队。可取消等待任务、暂停和继续下载、重试失败项。进入“保存中”后请等待写入结果。退出应用后，未开始的任务需要重新添加，恢复已暂停的任务时需重新选择保存位置。

### 同桶移动

点击**移动到**，进入目标文件夹，或选择**上一级**、**根目录**。核对来源和目标目录后点击**移至此处**。完成后可点击**打开目标目录**查看结果。

移动会保留原名称、目录层级和空目录标记。不能移到原目录、选中的文件夹或其子目录。目标目录已有同名文件或文件夹时跳过该项，不覆盖也不合并。

移动使用服务端复制，无需下载到本机。超过 5 GiB 的单个对象会用分片复制，需要相应的分片和对象标签读写权限。服务需要支持列举、读取、复制、条件写入和条件删除。对象访问权限、保留策略和历史版本遵循存储服务及目标桶的规则。

S3 没有跨对象的原子移动操作。对每个选中的项目，应用会先复制并校验该项的全部对象，再依次核对副本并删除源对象。复制中断时该项源对象会保留，目标可能已有部分副本。清理中断时请核对两处内容，避免直接删除整个目录。已完成的项目不会回滚。移动期间请勿关闭应用或通过其他客户端同时修改相关对象。原路径的分享链接不会自动更新。

## 连接和传输行为

- 上传和下载的进度每 500 毫秒刷新一次。速度按最近 5 秒新增的字节数计算，开始或继续传输不足 5 秒时按实际用时计算。剩余时间按剩余字节数除以速度估算，速度为零时暂不显示。上传进度根据交给 HTTP 层的数据量估算，待服务端确认后才显示完成。
- 下载完成后，在传输中心单击文件名或图标，使用系统默认应用打开本地文件。点击文件夹图标可定位文件。普通文件不会自动打开，程序和脚本等可能需要再次确认。
- 下载记录显示实际保存的文件名。移除记录、清除已完成任务或退出应用都不会删除已下载文件。已完成记录只保留在当前会话中。
- Region 默认使用 `us-east-1`，多数 S3 兼容服务可以不手动填写。
- 连接配置由主进程使用 Electron `safeStorage` 加密，保存到应用用户数据目录中的 `connections.enc`。开发模式使用独立的 `connections.dev.enc`。渲染进程在运行时仍需持有配置以供编辑。
- 首次启动会迁移旧版明文配置。加密写入并回读一致后，才会删除对应的旧数据。遇到密钥服务不可用、Linux 仅提供明文后端、文件无法读取等情况，应用会显示提示，当前更改仅在本次会话有效。迁移失败或两份数据冲突时，旧版明文可能仍留在本机。
- 浏览目录会读取所有服务端分页，列表每页显示 200 项。递归删除会先列出全部对象键，再每批最多删除 1000 个。服务明确不支持批量删除时逐个处理。删除不具备事务性，部分失败时请刷新核对剩余对象。
- 选择或拖入多个文件夹时，应用会边扫描边上传，同时最多上传两个文件。传输中心的总数包含等待中的文件，可按目录路径核对并单独取消。等待列表每次展示 50 项，点击“显示更多等待任务”可继续查看。排队项仅保存在内存中，退出应用后需要重新添加。
- 大于 5 MiB 的文件使用分片上传，单文件最多并行 4 片。上传重试从头开始，重启后需重新选择原文件。若取消时网络中断，远端可能残留未完成的分片。
- 下载使用 1 MiB 分块。大于 1 MiB 的对象需要有效的 ETag、HTTP 206 和 Content-Range。只有同一会话、写入流仍然可用且远端对象版本一致时才从断点继续。重新选择文件、重启应用或远端版本变化后，从头下载。取消或下载失败时丢弃临时写入。
- 任务名称、桶名、对象键、进度等元数据保存在本机 localStorage。启动时仅恢复任务记录，由用户手动继续。
- macOS 未配置 Developer ID 签名和 notarization 时，首次运行可能需要在系统设置中允许打开。

## 常用脚本

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动开发模式 |
| `npm run build` | 构建前端、主进程并打包 |
| `npm run build:mac` | 构建 macOS 安装包 |
| `npm run build:win` | 构建 Windows 安装包 |
| `npm run build:linux` | 构建 Linux 安装包 |
| `npm run lint` | 运行 ESLint |
| `npm run typecheck` | 检查 TypeScript 类型 |
| `npm test` | 运行离线测试 |
| `npm run check` | 运行全部静态检查和离线测试 |
| `npm run build:app` | 编译应用，不生成安装包 |
| `npm run test:electron` | 构建并运行 Electron 集成测试 |

## 项目状态

这个项目仍在快速迭代中。当前重点是提升桌面端体验、传输中心稳定性、连接管理体验和跨平台打包质量。
