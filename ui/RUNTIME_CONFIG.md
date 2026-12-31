# 传统应用运行配置

运行配置页面为 `src/views/runtime-config.vue`，入口为 `/version`，页面分为版本与镜像、启动方式、端口三个区域，固定管理主 Deployment 的第一个应用容器；容器名称只读展示，不提供切换其他容器的入口，统一确认后应用。面板内嵌页面的初始路由和 routeChange 事件统一使用 `/version`，已有版本菜单无需同步更新；不再注册 `/runtime-config` 路由。保留独立 `/nginx` 编辑入口。

## 保存流程

页面沿用面板登录身份及 Kubernetes 代理。运行配置、环境配置和网关共用 `src/utils/site-application.js`。使用完整分组名查询 `/apis/w7panel.com/v1alpha1/appgroups/{group}`，从 `w7panel.com/namespace` 标签读取归属空间。主 Deployment 从 `status.runtime.items` 选择，排除工具后优先匹配指定工作负载或发布名，其余情况要求能通过唯一候选或应用标识定位。找不到或存在歧义时停止操作。

例如 `team.demo` 归属 `team`，主 Deployment 为 `custom-web` 且运行在 `default`。Service 读写、重启、容器命令及清理 Job 均使用 `default`，新 Service 名为 `custom-web`，分组标签为 `team.demo`，Helm 发布名为 `demo`，发布空间为 `team`。运行条目未提供空间时使用分组归属空间。发布名优先读取匹配的 Helm 注解，缺失时仅对非 default 空间移除一次对应前缀。PVC 和系统盘目录使用发布名。

站点读取 `status.network.defaultDomain` 和 `status.network.domains`，已存在路由时核对本站 Ingress。没有默认域名仍能加载基础配置。文件、终端和日志通过 `getSitePanelUrl(view, target)` 传递应用组 UID、主 Deployment 名称、实际空间和 UID。面板重新核对运行条目和资源身份后再打开工具。

工作负载显式的 `w7panel.com/group-name` 注解优先于标签。网关 Deployment 必须存在于当前组的运行列表。重新读取时发现组、主应用或已选网关被替换，应先刷新再操作。

1. 读取当前 Deployment、Service。Service 只有在 HTTP 404 时才视为不存在。必须通过 `w7panel.com/group-name` 标签精确匹配完整组名。只有资源空间和归属空间均为 default 且缺少新标签时，才读取旧 `group` 标签。跨空间 Service 还须有匹配的 Helm 发布名和发布空间。提交端口变更前再次检查归属、存在状态和资源版本。
2. 校验完整启动命令、端口范围/名称/协议、已有保留标记和探针联动。
3. 展示修改范围并确认，检查资源版本，以带 resourceVersion test 的 JSON Patch 更新容器和 Deployment metadata 上的 `addon.w7panel.com/tradition-runtime-config`。
4. 端口修改时更新同名 Service；未配置 Service 时按需创建 ClusterIP Service。页面仅编辑应用监听端口；隐藏名称、协议和 Service 映射，新端口默认 TCP，未映射端口以输入端口作为服务端口，已有服务端口保持不变。新 Service 设置当前 Release 的 Helm metadata、主工作负载 ownerReference 和 Pod selector。保留现有 Service 的 clusterIP、nodePort、其他端口和 metadata。
5. 等待 Deployment 完成滚动更新后报告成功。版本变化时才更新 Sysbox 路径、执行原有旧系统盘目录清理；仅修改命令/端口不会清理目录。

多个资源的操作不是事务。任何失败均显示已提交阶段，不假报成功；不会在 Service 更新失败时清理旧版本目录。刷新后可继续修复有名称的旧 Service 映射；Service 尚未创建时通过保留标记识别创建意图。超时或接口失败后应刷新核对真实状态，避免覆盖并发操作。已切换版本但后续失败时旧系统盘目录可能保留，不会自动补删。

## 保留契约

- 系统盘优先使用 Pod 模板的 `sysrunc.io/rootfs-rw-layer`，缺失或空白时读取 `sysbox/rootfs-rw-layer`。环境配置页检测到任一注解非空时跳过镜像构建。运行配置页在 Pod 模板缺少两种注解时按相同顺序读取 AppGroup。
- 切换版本沿用选中的注解键，只更新目标容器的路径。新格式每项包含 `name`、`volumeName` 和 `path`，旧格式保留已有的 `persistentSpecialMounts` 等字段。清理旧版本目录时保留任一注解仍引用的路径。
- 镜像信息优先使用工作负载和 AppGroup 的 `w7panel.com/image_*` 注解，兼容 `w7.cc/image_*`。版本列表优先使用工作负载 `addon.w7panel.com/start-params` 中的 `IMAGE_VERSION` 选项。
- 新版 ZPK 将 `platform.tradition` 配置转换为 Chart 和启动参数。缺少镜像模板或环境语言时，按归属空间和 Release 名读取面板 Helm 记录，匹配容器名并读取镜像模板及 `tradition.site.language`。缺少版本选项时，运行配置页通过 `/panel-api/v1/zpk/config` 读取主模块的启动参数，并核对制品标识和已部署版本。补查失败仍可编辑命令和端口。
- 运行配置标记优先读取 `addon.w7panel.com/tradition-runtime-config`，缺少时兼容 `w7panel.com/`、`w7.cc/` 的旧键。保存时统一写入新键。
- 镜像切换同步写 IMAGE_VERSION 环境变量，供 ZPK 保留镜像版本；仅修改所选容器，保留其他环境变量和容器。
- 启动方式发生修改时，将 command、args 作为整体同时写入并标记，即使其中一项未变化或为空。空数组为明确清空，不代表删除保留意图；仅修改版本或端口时不新增启动方式标记。
- 容器端口修改时标记 ports。数字形式的 HTTP/TCP/gRPC 探针端口自动跟随对应容器端口，变化的探针字段一同标记；有名称的探针保持名称。
- Service 端口映射更新或创建时标记 servicePorts: true。Service 已有对外端口和端口名称保持稳定，仅更新 targetPort；因此现有 Ingress 和 nginx 的 Service 访问端口不需要变动。
- 未被标记的字段继续跟随新版制品。ZPK 必须已支持 preserveRuntimeConfig；旧 Chart 不保证升级保留。

## 当前边界

- 启动方式提供“使用镜像默认启动方式”和“自定义启动命令”。用户只填写完整命令，无需 JSON。未修改时原样保留原 command/args；修改后的完整命令由容器内 /bin/sh -c 执行，已识别的原 Shell 及其参数会保留，因此容器需具备相应 Shell。选择默认时明确清空 command/args，不代表恢复制品 manifest 的默认值。仅覆盖 args 的既有配置单独说明并原样保留，编辑时需填写完整命令。
- 已有端口不支持删除、改名、改变协议或修改 Service 端口；避免静默破坏现有路由和探针。新端口支持移除未保存的行。
- 自定义 exec 探针的容器暂不支持修改端口，因为无法可靠改写任意命令。应用监听配置、hostPort、NetworkPolicy 及其他外部依赖不会自动修改。
- 新建 Service 只提供应用内部访问，不自动创建 Ingress，也不改写任意 nginx 配置。ZPK 升级 Hook 保留已有 nginx 配置，并另存最新模板；nginx 页面可查看模板后手动合并，详见 NGINX_CONFIG.md。
- 不提供一键恢复制品默认值：仅删除标记无法保证 Helm 把已运行字段恢复，需同时掌握当前制品默认配置后再实现。
- 与应用升级、回滚并行操作可能发生冲突；资源版本检查保护各次写入，不构成多个资源之间的锁。

## 验证

```sh
LOCAL_MOCK=true node --test ../scripts/*.test.cjs ../scripts/*.test.mjs scripts/*.test.cjs
npm run build -- --dest /private/tmp/tradition-tool-runtime-dist
```

测试覆盖输入与标记校验、端口/探针映射、新 Service metadata、保留其他容器与环境变量、乐观并发、部分失败及刷新修复。构建不覆盖 ui/dist，不操作真实集群。

运行配置计算集中在 `src/utils/runtime-config.js`，页面负责用户交互及 API 提交。启动方式转换直接传递 `command`、`args` 字符串数组，保留原始参数边界；不经过 JSON 文本中转。Service 创建只由实际端口修改或已有保留标记的失败重试触发。

主域名现在支持在域名输入框直接编辑，保存与结果检查沿用别名域名的并发、证书和失败处理。应用默认访问地址由面板维护，工具保存后从实际 Ingress 刷新站点上下文；域名与 NGINX 默认站点职责见 `NGINX_CONFIG.md`。

运行配置保存及版本切换期间显示页面 loading，并显示当前处理阶段。loading 持续到应用就绪、旧版本系统盘清理及配置刷新完成，失败后解除；期间沿用已有表单禁用及离开页面拦截。

传统应用系统盘路径为 `www/<release-name>/server/system/<镜像版本>`。版本切换仅在新版本就绪后删除当前主容器在该 Release 下的旧版本目录，保留当前版本及其他 Release 的数据；不向上删除应用目录，也不清理旧布局路径。

清理 Job 及其 Pod 模板保留完整分组标签，同时写入 `w7panel.com/job-source=appgroup` 和 `app=<主 Deployment 名称>`，供面板在实际工作负载空间筛选脚本。清理沿用 ZPK 生命周期任务策略，在两处都设置 `w7panel.com/skip-appgroup-scheduling: "true"` 注解，避免清理任务因应用组配额排队，在切回旧版本后才执行。
