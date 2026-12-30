import { defaultHostname, loadSiteApplication, readSiteService, readSiteTool, releaseFor, resourcePaths, siteResourceMatches } from './site-application'
import panelAxios from './panel'
import { gatewayConfig, GATEWAY_CONFIG, GATEWAY_CONTAINERS } from './gateway-config'

export function siteIdentity(props = window.$wujie?.props || {}) {
  return { group: props.appgroup || props.groupName || props.group || '', toolName: props.app_name || props.microappName || '', microAppName: props.microappName || '', toolNamespace: props.namespace }
}

export { defaultHostname }

export function resolveSiteDirectory(application, appGroup) {
  const release = releaseFor(appGroup, application)
  const spec = application?.spec?.template?.spec || {}
  const candidates = []
  for (const container of spec.containers || []) {
    for (const mount of container.volumeMounts || []) {
      const volume = (spec.volumes || []).find(item => item.name === mount.name)
      if (!volume?.persistentVolumeClaim?.claimName || mount.subPathExpr || !mount.mountPath?.startsWith('/')) continue
      const subPath = (mount.subPath || '').replace(/^\/+|\/+$/g, '')
      if (subPath.split('/').includes('..')) continue
      if (subPath !== `www/${release}/wwwroot`) continue
      candidates.push({ containerName: container.name, path: mount.mountPath.replace(/\/+$/, '') || '/',
        pvcName: volume.persistentVolumeClaim.claimName, subPath })
    }
  }
  if (candidates.length !== 1) throw new Error(candidates.length ? '站点目录对应多个容器，暂时无法唯一定位' : '未找到当前站点的持久化目录挂载')
  return candidates[0]
}

export async function loadSiteContext() {
  const identity = siteIdentity()
  const context = await loadSiteApplication(panelAxios, identity)
  const { appGroup, application, namespace, toolNamespace } = context
  let directory = null, directoryError = '', tool = null, gatewayError = ''
  try { directory = resolveSiteDirectory(application, appGroup) } catch (error) { directoryError = error.message }
  const service = await readSiteService(panelAxios, context)
  if (context.hasTool) {
    try {
      const candidate = await readSiteTool(panelAxios, context)
      if (toolNamespace !== namespace) throw new Error('网关与主应用位于不同命名空间，不能共用同一 Ingress')
      tool = candidate
    } catch (error) { if (error.response?.status !== 404) gatewayError = error.response?.data?.message || error.message }
  }
  let gateway = null
  const declared = !!(tool?.metadata?.annotations?.[GATEWAY_CONFIG] && tool?.metadata?.annotations?.[GATEWAY_CONTAINERS])
  if (declared) {
    try { gateway = gatewayConfig(application, tool, service) } catch (error) { gatewayError = error.message }
  }
  const legacyEnabled = !!tool && !/(^|\/)pause(?::|@|$)/.test(tool.spec?.template?.spec?.containers?.[0]?.image || '')
  const gatewayEnabled = gateway?.enabled ?? legacyEnabled
  const gatewayService = gatewayEnabled ? await readSiteService(panelAxios, context, tool) : null
  const ingresses = (await panelAxios.get(resourcePaths(namespace).ingresses)).data?.items
  if (!Array.isArray(ingresses)) throw new Error('域名列表读取失败')
  const services = [application.metadata.name, tool?.metadata?.name].filter(Boolean)
  const entries = ingresses.filter(ingress => siteResourceMatches(context, ingress)).flatMap(ingress => (ingress.spec?.rules || [])
    .filter(rule => rule.host && rule.http?.paths?.some(path => services.includes(path.backend?.service?.name)))
    .map(rule => ({ host: rule.host, child: !!ingress.metadata.labels?.['w7.cc/ingress-rootname'] })))
  const hostname = defaultHostname(appGroup, entries)
  return { ...identity, ...context, service, tool, directory, directoryError, gateway, gatewayError,
    hostname, gatewayAvailable: declared || legacyEnabled || !!gatewayError,
    gatewayEnabled, gatewayService }
}
