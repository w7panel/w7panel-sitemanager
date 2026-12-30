# Nginx 最新模板提示

ZPK 安装/升级 Hook 在更新模板文件之前，先比较当前 `/www/server/nginx/conf.d/<Release名称>.conf` 与上次保存的模板。内容一致时自动更新生效配置，有实际修改或缺少上次模板时保留当前配置；当前文件不存在时直接生成。随后将本次渲染的完整模板保存到 `/www/server/nginx/template-configs/<Release名称>.conf`。候选文件在 nginx 默认加载目录外，通过临时文件写入后替换，保留最近一次 Hook 的内容；卸载对应传统应用时一并删除。

`/nginx` 页面使用已有面板 exec 接口，从同一 nginx 容器读取当前配置和候选模板，不增加后端接口或修改面板。最新模板与已加载的生效配置不同（统一 CRLF/LF，忽略引号外的空白行，保留其他空格、缩进、注释以及引号内的多行内容）时展示提示；“查看最新模板”打开只读内容，可选择复制到当前编辑器。只读查看不会替换编辑内容，也不会触发校验、reload 或部署。应用后仍沿用原有 nginx 语法校验及重启流程，不自动合并用户修改。

提示依据生效配置，而不是编辑器内尚未应用的草稿。自定义配置与应用模板可以长期不同，提示不代表配置错误，也不代表应用升级失败。模板记录的是最近一次 Hook 内容，不能用它判断整个应用升级是否成功。

旧 Chart 没有候选文件时正常编辑当前配置，不显示模板入口。候选读取失败时单独提示，保留当前配置的编辑和应用能力；不会将失败当作没有差异。

验证：

```sh
node --test scripts/nginx-config.test.cjs
npm run build -- --dest /private/tmp/tradition-tool-nginx-template-dist
```

部署顺序可独立：新版 UI 兼容没有候选文件的旧 Chart；旧 UI 忽略新版 Chart 生成的候选文件。已有应用需使用新版生成器生成的 Chart 执行安装/升级后，才会产生模板文件。

比较只对临时内容进行规范化，不直接整理用户文件；只有判定与上次模板相同的配置才随升级更新。空文件不会被当作缺失文件。老应用没有上次模板时无法推断是否修改，先保留当前配置并保存本次模板，后续仍按相同规则比较。

配置读写优先选择 Ready 且运行中的 Nginx 容器；没有 Ready 容器时，允许通过仍在运行但探针未就绪的容器读取、校验和保存配置。待启动、已终止及正在删除的容器不参与选择；没有运行中的容器时会重试并明确提示暂时无法读写，需要先恢复容器运行。此调整不提供容器完全启动失败时的离线修复能力。


## 网关开关

nginx 页面上方显示网关转发状态。关闭时显示“配置并开启网关”，点击后先按工具 Chart 的配置运行准备容器（仅用于读取、校验文件，不启动 nginx），从共享存储读取实际站点配置；文件缺失时只在编辑器展示工具生成的常用草稿，不写入文件、不创建 Service、不切换 Ingress。已有空文件按实际空内容展示。读取失败时提示重试，不能进入保存步骤。

用户确认或补充配置后点击“保存配置并开启”，明确确认后才准备 Service、保存文件、执行 `nginx -t`；通过后启动正式 nginx、等待就绪，再切换应用访问入口。有 Service 端口时，默认识别 PHP 镜像并提供 PHP-FPM 配置，其他应用提供 HTTP 反向代理；无端口时提供静态站点配置，用户可按实际应用补充。关闭时先切回主应用 Service，再停止 nginx，保留配置目录。

校验失败时恢复保存前文件状态（原文件存在则恢复，首次新建则删除），不启动正式 nginx、不切换 Ingress。页面提示“Nginx 配置校验失败，请修改后重试”，保留编辑草稿，用户可继续修改并再次保存。校验通过后的启动或转发失败显示实际错误；已经启动 nginx 时退出配置阶段，重试转发不重复覆盖文件。刷新页面后需重新读取并确认配置，不增加持久化状态或 Kubernetes 资源。准备阶段不改变应用当前访问入口；退出页面不会主动停止准备容器。

校验诊断在工具端由 shell 捕获，通过可识别的结果返回，再由 UI 判定失败，避免面板 exec 接口丢弃非零退出命令的 nginx 错误详情；网络、权限和文件读取错误仍按实际失败提示。缺失证书、其他站点错误等仍需按完整诊断修复对应依赖，修改当前文件不保证解决所有错误。

网关不再保存独立布尔开关，也不再记录指向主 Deployment 的关联注解。准备、开启和关闭时只切换工具容器的镜像、拉取策略、命令、参数、端口和环境变量，保留当前资源限制、卷挂载和安全配置。正式切换时在工具 Deployment 的 `addon.w7panel.com/tradition-runtime-config` 中标记保留 image、imagePullPolicy、command、args、ports、env，以及 `servicePorts: true`。工具 Chart 的 `preserveRuntimeConfig` 默认开启，升级时读取同名工具 Deployment 和 Service，只保留被标记的字段及 Service 类型/端口；未标记的资源限制、挂载等继续跟随新版 Chart。已清空的 command、args、ports、env 保持清空，动态创建的 Service 即使发布值关闭也会纳入升级；不复制 nodePort 等集群分配字段。没有运行标记时仍按发布配置生成，`gatewayEnabled` 仅作为发布默认值。页面从实际容器配置判断状态，已保留的旧版 nginx 不会因为新版 Chart 更换默认镜像而被误认为关闭。准备 shell 属于临时步骤，不标记为要保留的容器配置；校验成功后才保存正式 nginx 的运行字段。

Ingress 只有在主应用的 `Values.preserveRuntimeConfig=true` 时才读取现有转发保留标记；未开启时不 lookup Ingress，继续按新版 Chart 正常升级。开启后，还需通用注解 `addon.w7panel.com/ingress-backends` 明确标记，按来源 Service 名称匹配目标 Service 和端口，不依赖传统应用或网关开关。切换时将应用和工具两个来源映射到选定目标，与 Ingress 实际后端在同一次带资源版本校验的 Patch 中保存；无关来源的映射和其他注解保留。通用模板升级时读取该映射，域名、路径和其他配置继续跟随新 Chart，转发记录随 Ingress 卸载删除。

工具 Chart 在自身 Deployment 上通过 `w7.cc/tradition-gateway` 声明工具 Service 名称、实际保留的 HTTP 端口，并通过 `w7.cc/tradition-gateway-containers` 提供新版 Chart 的两份容器配置，供用户下次主动切换时使用。主应用由现有 AppGroup 定位，直连端口读取实际 Service。仅 HTTP 404 视为没有 Service，其他读取失败阻止操作。主应用不输出工具能力注解，也不需要 `traditionGateway` values；主应用的运行配置标记不参与网关状态读写。新版工具 Chart 提供这些注解后才显示按钮，旧版运行中的 nginx 仍可编辑配置；完整升级保留需要更新工具 Chart/UI，并使用已支持通用 Ingress 保留逻辑的应用 Chart。

跨资源操作使用 resourceVersion 校验，失败会显示部分提交信息和重试入口；重试已运行的 nginx 时不会再切换为准备容器。不通过主 Deployment 注解传递 nginx 模板。后期开启先展示共享存储中的实际文件；文件缺失时展示默认草稿。只有用户明确保存后才写入所见内容，空白草稿不允许提交。最新模板始终读取共享存储中的候选文件；没有候选文件就不显示最新模板入口，工具生成的配置不作为应用发布模板展示。

本次分步开启仅调整工具 UI，复用现有 Chart 的网关能力注解；不增加面板接口或 Chart 字段。Ingress 的 networking.k8s.io API 请求通过现有 Kubernetes 代理转发，与 Deployment、Service 的请求方式一致。

网关验证：`node --test scripts/ingress-config.test.cjs scripts/gateway-config.test.cjs scripts/gateway-chart.test.cjs scripts/nginx-config.test.cjs scripts/runtime-config.test.cjs`，以及 `helm lint ../charts`。

## 代码职责

- `src/utils/nginx-config.js`：默认配置生成、配置读取、保存与失败恢复、校验结果解析、最新模板读取命令和配置内容比较。
- `src/utils/gateway-config.js`：网关能力与状态读取、工具 Service 准备、开启前的配置准备、容器切换和 Ingress 切换。
- `src/utils/ingress-config.js`：生成通用 Ingress 后端修改及升级保留标记。
- `src/views/nginx.vue`：页面状态、用户确认、编辑器内容、命令执行和保存后的重启。

页面按需注册 Element Plus 的 Dialog、Alert 等组件并加载对应样式。“查看最新模板”使用挂到 body 的模态弹框，内容只读；关闭网关使用红色描边按钮，与开启操作区分。

页面以固定高度的应用外壳承载滚动，避免 Wujie 宿主外层滚动把固定定位遮罩带走。模板查看框与开启、关闭确认框打开时，分别沿用 Element Plus 的 Dialog、MessageBox 锁屏类暂停应用外壳滚动，关闭后恢复；不修改面板宿主的样式。模板弹框高度以所在遮罩容器为限，兼容面板内容区小于整个浏览器视口的情况。


## 域名修改与默认站点

工具读取站点代码挂载时使用 `www/<Release名称>/wwwroot`，生效配置和候选模板统一以 `<Release名称>.conf` 命名。修改域名不改变目录或配置文件路径，不兼容旧域名文件名，不自动迁移旧配置。

默认草稿根据 `status.network.defaultDomain`、`status.network.domains` 与本站实际 Ingress 选择域名，忽略旧的默认域名注解。没有可用域名或仅有泛域名时使用 `server_name _`。新生成的默认模板使用 `listen 80 default_server;`。Ingress 决定哪些域名能转入该工具，默认站点接收未在 server_name 中列出的新域名，所以在面板域名管理修改默认站点域名无需改写或 reload NGINX。用户自定义配置不会自动增加 default_server，需主动保存修改并通过语法校验；同一监听地址/端口只能有一个默认站点。

同一个 NGINX 可增加其他命名 server 块，转发到不同后端。具体 server_name 优先匹配，未匹配的流量才进入默认站点。在工具内编辑这类命名域名时，先向原 server 块加入新域名，确认 Ingress 生效后清理旧别名；失败保留既有检查/恢复流程。在面板外部修改此类专用域名后，用户仍需手动同步对应 server_name，工具不监听集群或覆盖自定义路由。

新增域名、改名和切换网关产生新域名绑定时，按 `spec.network.domainTemplate` 校验单个域名片段。跨空间新增或拆分 Ingress 时从主 Deployment 核实并继承 Helm 发布名和发布空间。主域名允许编辑，仍校验所属站点、资源版本、域名范围和 TLS/DNS 授权。工具只更新域名路由，不写入 AppGroup 默认访问地址，该地址由面板维护。域名路由更新结果未知时沿用 pending/verify 流程检查，不重复创建域名。刷新时从真实 Ingress 获取仍有效的站点域名，避免面板改域名后展示旧域名。

开启或重新开启网关时，不再根据 Ingress 自动向 `server_name` 补充域名；已有配置及用户确认的配置原样保存。默认站点接收未匹配域名，自定义命名 server 的域名由用户维护。

域名列表不再因首个或默认域名而禁用删除，同一域名下有路径指向其他服务时，禁止在站点页整条改名或移除。共享 Ingress 只移除选中域名的规则及对应 TLS 主机，派生域名通过父分组条目删除。父入口仍拥有其他派生域名时拒绝整体删除，防止级联丢失其他入口。删除不修改 AppGroup 默认地址或 NGINX 内容；列表仅显示实际 Ingress 域名。制品生成的入口在后续 Helm 升级时可能重新生成。

## 分组与工作负载空间

网关和主应用按完整分组名查询同一个集群级 AppGroup。工具 Deployment、Pod 和执行命令使用工具实际空间。主应用与网关位于不同空间时停止切换，避免 Ingress 引用另一空间的 Service。域名列表排除已删除、归属冲突或引用失效 AppGroup UID 的入口。分组 `team.demo` 对应的发布名为 `demo` 时，读取 `demo.conf` 和 `www/demo/wwwroot`，不随工作负载名称改变。

网关 Service 与主应用 Service 共用分组标签和 Helm 归属校验。未绑定当前组的同名 Service 会阻止开启网关。Ingress 使用 `addon.w7panel.com/ingress-backends` 和 `addon.w7panel.com/ssl-redirect`。编辑时优先采用新版值，兼容 `w7panel.com/` 和 `w7.cc/` 下的旧值。开启自动 HTTPS 时写入 `ssl-redirect` 为 `"false"`，关闭时移除对应的新旧注解。
