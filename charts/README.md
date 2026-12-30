# 传统应用工具挂载

安装时传入 `PVC_NAME` 和 `DOMAIN_URL`，分别与传统应用所选存储和访问域名一致。

| PVC 子目录（新安装） | 工具容器路径 |
| --- | --- |
| `www/<release-name>/server/nginx` | `/www/server/nginx` |
| `www/<release-name>/wwwroot` | `/www/wwwroot` |

主、子 Chart 使用同一个 `.Release.Name` 隔离存储，域名只用于路由。同一 PVC 上的不同 Release 即使域名相同也不共用代码和配置。NGINX、pause 和网关切换能力中的两份容器配置使用相同挂载。`global.NGINX_WEB_DIR` 可修改工具容器的代码挂载路径。

不兼容原先按域名划分的目录，不查询旧工作负载、不自动迁移数据。已有应用切换到此版本后须自行处理旧目录数据。

必须配套更新 ZPK 的传统应用、Job 和独立插件 Chart，重新打包工具制品，再在传统应用中重新导入新版工具 Chart 并打包。仅更新主应用会使新安装的主、子应用目录不一致。独立插件使用依赖的 `XXX_RELEASE_NAME` 确定目标传统应用的 Release 目录，不能使用插件自身的 Release 名称。

本地验证：`make helm-lint helm-template`，以及 UI 目录运行 `node --test scripts/gateway-chart.test.cjs`。

## AppGroup 归属

工具 Deployment、Pod 模板和 Service 的 `w7panel.com/group-name` 标签在 default 空间使用 Release 名，在其他空间使用 `<namespace>.<release-name>`。保留 `w7.cc/group-name` 兼容标签，升级不修改选择器。Deployment 顶层同时写入 `w7panel.com/group-name` 注解参与分组调度。使用新版面板准入时，安装前应已存在对应空间的 AppGroup。

工具升级从 Deployment 的 `addon.w7panel.com/tradition-runtime-config` 读取运行配置。缺少新键时依次兼容 `w7panel.com/`、`w7.cc/` 旧键。新模板只输出新版运行配置注解，通过 Pod 模板上的 `app.w7panel.com/tradition-tool-restart-revision` 触发滚动更新。

可运行 `helm template demo charts -n team --set PVC_NAME=test-pvc --set DOMAIN_URL=https://example.test --set gatewayEnabled=true`，检查分组为 `team.demo`，挂载目录仍为 `www/demo/`。
