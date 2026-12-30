# 独立站点管理（online）

这个分支包含站点管理服务、Nginx、站点管理前端和独立的环境配置前端。站点管理入口为“站点管理 → 站点”及“站点管理 → 环境管理”。环境配置从环境行的齿轮按钮进入。面板需要提供集群级 `w7panel.com/v1alpha1` AppGroup，两个前端都需要更新到支持此结构的版本。

## 应用组与空间

- 面板传入完整组名。默认空间的 `demo` 和 `team` 空间的 `team.demo` 分别从 `/k8s-proxy/apis/w7panel.com/v1alpha1/appgroups/{完整组名}` 读取。归属空间取 `metadata.labels["w7panel.com/namespace"]`，工作负载空间从 `status.runtime.items` 确定。Helm 发布名只用于定位发布的资源。
- 站点管理、Nginx 及本地复制的环境必须在同一实际空间内挂载共享卷。Chart 通过 Downward API 注入 `POD_NAMESPACE`，`K8S_APP_GROUP` 使用完整组名。CLI 默认访问当前空间的 `w7-sitemanager-site-manager` 服务。独立环境配置页按运行条目的空间、Deployment 和实际容器执行操作。
- 单个站点的域名由站点记录及对应的 Nginx Ingress 维护。管理应用的 `status.network.defaultDomain` 只代表管理应用自身的入口。设置 `spec.network.domainTemplate` 后，新增域名需符合模板，例如 `site-*.example.org` 可以填写 `site-blog.example.org`。原有域名可继续维护证书。
- 环境副本创建同名内部 Service，选择当前副本和分组，生命周期绑定到 Deployment。需要面板用户在该空间有创建 Service 的权限。组名与环境记录不一致、运行条目不唯一或资源已重建时，先核对组名及空间再操作。升级不会批量改写旧数据库记录。
- 删除时按归属、UID 和资源版本校验关联对象。启用 `webhook.enabled` 时，删除回调只匹配本空间归属的集群级 AppGroup，忽略 dry-run，按完整组名匹配站点。`webhook.removeSiteRootDir` 控制回调是否同时删除站点目录，默认开启。

## 本地验证

需 Go、Node.js 18.20.8 或更高版本及 Helm。先安装前端依赖，然后在仓库根目录执行以下命令。测试使用模拟接口与本地渲染，无需连接集群。

```sh
export LOCAL_MOCK=true KUBECONFIG=/dev/null
(cd ui/site && npm ci)
(cd ui/environment && npm ci)
go test -mod=readonly ./app/... ./common/...
go build -mod=readonly -o /tmp/w7panel-sitemanager .
helm lint charts
node --test ui/appgroup.test.mjs
(cd ui/site && npm run build)
(cd ui/environment && npm run build)
```

回归覆盖同名应用、实际工作负载空间、终端和日志入口、环境复制、域名模板、删除冲突及 Webhook 过滤。发布流程打包 `ui/site`，独立的 `ui/environment` 需随对应环境应用发布。
