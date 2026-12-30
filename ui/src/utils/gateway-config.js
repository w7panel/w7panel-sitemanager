import { checkDomainTemplate, defaultHostname, loadSiteApplication, readSiteService, readSiteTool, resourcePaths, siteResourceMatches } from './site-application'
import { groupLabels, readSelection, runtimeAnnotations } from './runtime-config'
import { ingressBackendPatch } from './ingress-config'
import { requiresFastcgi } from './site-http'
import { defaultGatewayNginxConfig, readGatewayNginxConfigCommand, saveNginxConfigCommand, validateNginxConfigCommand, checkNginxValidation } from './nginx-config'

const PATCH = { headers: { 'Content-Type': 'application/json-patch+json' } }
export const GATEWAY_CONFIG = 'w7.cc/tradition-gateway'
export const GATEWAY_CONTAINERS = 'w7.cc/tradition-gateway-containers'
export const GATEWAY_RUNTIME_FIELDS = ['image', 'imagePullPolicy', 'command', 'args', 'ports', 'env']
const OPERATION = 'w7.cc/gateway-operation'
const clone = value => JSON.parse(JSON.stringify(value))
const delay = () => new Promise(resolve => setTimeout(resolve, 1000))
const testVersion = resource => ({ op: 'test', path: '/metadata/resourceVersion', value: resource.metadata.resourceVersion })

export function gatewayConfig(application, tool, service = null) {
  const raw = tool.metadata?.annotations?.[GATEWAY_CONFIG]
  const containers = tool.metadata?.annotations?.[GATEWAY_CONTAINERS]
  if (!raw || !containers) throw new Error('当前应用尚不支持管理网关开关，请先升级 tradition-tool Chart')
  let config, variants
  try { config = JSON.parse(raw); variants = JSON.parse(containers) } catch { throw new Error('网关运行配置格式不正确，请升级应用后重试') }
  if (config.toolService !== tool.metadata.name
    || !Number.isInteger(config.toolPort) || config.toolPort < 1 || config.toolPort > 65535
    || !variants.enabled?.image || !variants.disabled?.image || variants.enabled.name !== variants.disabled.name) {
    throw new Error('网关运行配置不完整或与当前应用不匹配')
  }
  const container = tool.spec.template.spec.containers.find(item => item.name === variants.enabled.name)
  if (!container) throw new Error('未找到网关容器')
  readSelection(tool, GATEWAY_RUNTIME_FIELDS)
  const applicationPort = (service?.spec?.ports || []).find(port => (port.protocol || 'TCP') === 'TCP')?.port || 0
  return { ...config, applicationService: application.metadata.name, applicationPort, requiresFastcgi: requiresFastcgi(application), variants, enabled: (container.image === variants.enabled.image && JSON.stringify(container.command || []) === JSON.stringify(variants.enabled.command || []) && JSON.stringify(container.args || []) === JSON.stringify(variants.enabled.args || []))
      || ((container.command || []).some(arg => /(?:^|\/)sh$/.test(arg)) && (container.args || []).some(arg => arg.includes("nginx -g 'daemon off;'"))) }
}

function gatewayRuntimePatch(tool, containerName, preserve = true) {
  const selection = readSelection(tool, GATEWAY_RUNTIME_FIELDS)
  selection.containers = { ...selection.containers }
  // 准备 shell 是临时步骤，不应在升级时被保留为正式启动命令。
  if (preserve) selection.containers[containerName] = [...GATEWAY_RUNTIME_FIELDS]
  else delete selection.containers[containerName]
  selection.servicePorts = true
  return [testVersion(tool),
    { op: 'add', path: '/metadata/annotations', value: runtimeAnnotations(tool, selection) }
  ]
}

export function gatewayDeploymentPatch(tool, container, operation, preserve = true) {
  // The published variant describes the process. Keep live limits, mounts and security settings.
  const containers = tool.spec.template.spec.containers.map(item => {
    if (item.name !== container.name) return item
    const next = { ...item }
    for (const key of GATEWAY_RUNTIME_FIELDS) {
      if (container[key] === undefined) delete next[key]
      else next[key] = clone(container[key])
    }
    return next
  })
  return [...gatewayRuntimePatch(tool, container.name, preserve),
    { op: 'add', path: '/spec/template/metadata/labels', value: { ...tool.spec.template.metadata?.labels, [OPERATION]: operation } },
    { op: 'add', path: '/spec/template/spec/containers', value: containers }
  ]
}

export function gatewayIngressPatches(ingresses, config, enabled, appGroup) {
  const target = enabled ? { name: config.toolService, port: { number: config.toolPort } }
    : { name: config.applicationService, port: { number: config.applicationPort } }
  if (!enabled && config.requiresFastcgi) throw new Error('当前 PHP-FPM 环境需要网关处理 HTTP 请求，暂时无法关闭网关')
  if (!enabled && (!Number.isInteger(config.applicationPort) || config.applicationPort < 1)) throw new Error('应用没有可直接访问的 Service 端口，暂时无法关闭网关')
  const result = []
  for (const ingress of ingresses) {
    const patch = ingressBackendPatch(ingress, [config.applicationService, config.toolService], target)
    for (const rule of ingress.spec?.rules || []) {
      const services = rule.http?.paths?.map(path => path.backend?.service?.name) || []
      if (!services.includes(target.name) && services.includes(enabled ? config.applicationService : config.toolService)) {
        checkDomainTemplate(appGroup, rule.host || '')
      }
    }
    if (patch) result.push({ name: ingress.metadata.name, patch })
  }
  if (!result.length) throw new Error('未找到当前应用的访问入口，请先配置应用域名和 Ingress')
  return result
}

export class GatewayController {
  constructor(api, identity) {
    this.api = api
    this.identity = identity
    this.group = identity.group
    this.toolName = identity.toolName
    this.onPhase = identity.onPhase || (() => {})
  }
  async load() {
    if (!this.group || !this.toolName) throw new Error('缺少应用或网关名称')
    const current = await loadSiteApplication(this.api, this.identity)
    const { appGroup, application, namespace, toolNamespace, release } = current
    if (namespace !== toolNamespace) throw new Error('网关与主应用不在同一命名空间，不能切换 Ingress')
    this.paths = resourcePaths(namespace)
    const [service, tool] = await Promise.all([
      readSiteService(this.api, current),
      readSiteTool(this.api, { ...current, tool: this.identity.tool })
    ])
    const config = gatewayConfig(application, tool, service)
    const host = this.identity.hostname || defaultHostname(appGroup)
    const serverName = host && !host.startsWith('*.') ? host : '_'
    this.state = { ...current, tool, config, initialNginxConfig: defaultGatewayNginxConfig(application, config, serverName), fileName: `${release}.conf` }
    return this.state
  }
  async patchTool(container, operation, preserve = true) {
    const { tool } = this.state
    this.state.tool = (await this.api.patch(`${this.paths.deployments}/${encodeURIComponent(tool.metadata.name)}`,
      gatewayDeploymentPatch(tool, container, operation, preserve), PATCH)).data
  }
  async waitForTool(operation, ready) {
    const { tool, config } = this.state
    if (tool.spec.replicas === 0) throw new Error('网关已停止，请先启动后重试')
    const selector = { ...tool.spec.selector.matchLabels, ...(operation ? { [OPERATION]: operation } : {}) }
    const labelSelector = Object.entries(selector).map(([key, value]) => `${key}=${value}`).join(',')
    const deadline = Date.now() + 5 * 60 * 1000
    while (Date.now() < deadline) {
      const current = (await this.api.get(`${this.paths.deployments}/${encodeURIComponent(tool.metadata.name)}`)).data
      if (current.spec.template.metadata?.labels?.[OPERATION] !== operation) throw new Error('网关已被其他操作更新，请刷新后重试')
      const pods = (await this.api.get(this.paths.pods, { params: { labelSelector } })).data?.items || []
      const pod = pods.find(item => !item.metadata?.deletionTimestamp && item.status?.phase === 'Running'
        && item.status.containerStatuses?.some(status => status.name === config.variants.enabled.name && status.state?.running && (!ready || status.ready)))
      if (pod && (!ready || (current.status?.observedGeneration >= tool.metadata.generation
        && current.status?.updatedReplicas === (current.spec.replicas ?? 1) && current.status?.availableReplicas === (current.spec.replicas ?? 1)))) {
        this.state.tool = current
        return { containerName: config.variants.enabled.name, podName: pod.metadata.name }
      }
      if (current.status?.conditions?.some(item => item.type === 'Progressing' && item.status === 'False' && item.reason === 'ProgressDeadlineExceeded')) throw new Error('网关启动失败，请检查容器状态后重试')
      await delay()
    }
    throw new Error('等待网关启动超时，访问入口未确认切换成功，请刷新检查')
  }
  async ensureService() {
    const { release, ownerNamespace, namespace, tool, config } = this.state
    const service = await readSiteService(this.api, this.state, tool)
    if (service) {
      if (!(service.spec?.ports || []).some(port => port.port === config.toolPort && (port.protocol || 'TCP') === 'TCP' && (port.targetPort === 'http' || port.targetPort === 80))) throw new Error('网关 Service 端口与应用配置不匹配')
      const selector = tool.spec.selector.matchLabels
      if (!service.spec.selector || !Object.entries(selector).every(([key, value]) => service.spec.selector[key] === value)) throw new Error('网关 Service 未指向当前网关容器')
    } else {
      await this.api.post(this.paths.services, { apiVersion: 'v1', kind: 'Service', metadata: {
        name: tool.metadata.name, namespace,
        labels: { 'app.kubernetes.io/managed-by': 'Helm', ...groupLabels(this.group) },
        annotations: { 'meta.helm.sh/release-name': release, 'meta.helm.sh/release-namespace': ownerNamespace },
        ownerReferences: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: tool.metadata.name, uid: tool.metadata.uid }]
      }, spec: { type: 'ClusterIP', selector: tool.spec.selector.matchLabels, ports: [{ name: 'http', port: config.toolPort, targetPort: 'http', protocol: 'TCP' }] } })
      return true
    }
    return false
  }
  async groupIngresses() {
    // A site can contain both pre-upgrade routes and newly created ones.
    const list = async labelSelector => (await this.api.get(this.paths.ingresses, { params: { labelSelector } })).data?.items || []
    const [current, legacy] = await Promise.all([
      list(`w7panel.com/group-name=${this.group}`),
      list(`!w7panel.com/group-name,w7.cc/group-name=${this.group}`)
    ])
    return current.concat(legacy).filter(item => siteResourceMatches(this.state, item))
  }
  async prepare() {
    this.prepared = null
    try {
      await this.load()
      const { config, tool, fileName } = this.state
      if (config.enabled) throw new Error('网关状态已变化，请刷新后重试')
      await readSiteService(this.api, this.state, tool)
      // Check the route before starting a preparation container, without changing it.
      const ingresses = await this.groupIngresses()
      gatewayIngressPatches(ingresses, config, true, this.state.appGroup)
      if (tool.spec.replicas === 0) throw new Error('网关已停止，请先启动后重试')
      const preparation = clone(config.variants.enabled)
      const script = preparation.args?.[0]
      if (!script?.includes("nginx -g 'daemon off;'")) throw new Error('当前网关启动脚本不支持初始化配置，请升级 tradition-tool')
      preparation.args[0] = script.replace("nginx -g 'daemon off;'", 'while :; do sleep 3600; done')
      const operation = `gw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      this.onPhase('准备读取 Nginx 配置，应用访问入口保持不变')
      await this.patchTool(preparation, operation, false)
      const pod = await this.waitForTool(operation, false)
      const response = await this.api.exec(pod.containerName, pod.podName, readGatewayNginxConfigCommand(fileName), this.state.namespace)
      const output = String(response.data ?? '')
      let content, exists
      if (output.startsWith('EXISTING\n')) { content = output.slice('EXISTING\n'.length); exists = true }
      else if (output === 'MISSING\n') { content = this.state.initialNginxConfig; exists = false }
      else throw new Error('Nginx 配置读取结果不正确，请重试')
      this.prepared = { fileName, operation, toolUID: tool.metadata.uid }
      return { ...pod, fileName, content, exists }
    } finally { this.onPhase('') }
  }
  async switch(enabled, content = '', { saveConfig = false } = {}) {
    let changed = false
    let nginxConfigSaved = false
    try {
      await this.load()
      const { config, tool, fileName } = this.state
      if (enabled && !config.enabled) {
        if (!saveConfig || this.prepared?.fileName !== fileName || this.prepared?.toolUID !== tool.metadata.uid
          || this.prepared?.operation !== tool.spec.template.metadata?.labels?.[OPERATION]) {
          throw Object.assign(new Error('请先读取并确认 Nginx 配置后再开启网关'), { nginxPreparationRequired: true })
        }
      } else if (saveConfig) {
        throw Object.assign(new Error('网关状态已变化，请重新读取配置后再操作'), { nginxPreparationRequired: true })
      }
      if (saveConfig && !content.trim()) throw new Error('Nginx配置不能为空')
      if (tool.spec.replicas === 0) throw new Error('网关已停止，请先启动后重试')
      const ingresses = await this.groupIngresses()
      const routes = gatewayIngressPatches(ingresses, config, enabled, this.state.appGroup)
      const operation = `gw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      if (enabled) {
        changed = await this.ensureService()
        let activeOperation = tool.spec.template.metadata?.labels?.[OPERATION]
        const pod = await this.waitForTool(activeOperation, false)
        this.onPhase(saveConfig ? '保存配置并校验 Nginx 语法' : '校验 Nginx 语法')
        const response = await this.api.exec(pod.containerName, pod.podName, saveConfig
          ? saveNginxConfigCommand(content, fileName, { allowCreate: true })
          : validateNginxConfigCommand(), this.state.namespace)
        checkNginxValidation(response.data)
        nginxConfigSaved = saveConfig
        this.onPhase('启动 Nginx 网关')
        if (!config.enabled) {
          await this.patchTool(config.variants.enabled, operation)
          activeOperation = operation
        }
        await this.waitForTool(activeOperation, true)
        if (config.enabled) {
          // 已经运行 nginx 时只补运行保留标记，避免为了重试转发而重启容器。
          const current = this.state.tool
          this.state.tool = (await this.api.patch(`${this.paths.deployments}/${encodeURIComponent(current.metadata.name)}`,
            gatewayRuntimePatch(current, config.variants.enabled.name), PATCH)).data
        }
        changed = true
      }
      this.onPhase('切换应用访问入口')
      for (const route of routes) { await this.api.patch(`${this.paths.ingresses}/${encodeURIComponent(route.name)}`, route.patch, PATCH); changed = true }
      if (!enabled) {
        this.onPhase('关闭 Nginx 网关')
        await this.patchTool(config.variants.disabled, operation)
        await this.waitForTool(operation, true)
      }
      const state = await this.load()
      this.prepared = null
      return state
    } catch (error) {
      const detail = error.response?.data?.error || error.response?.data?.message || error.message
      throw Object.assign(new Error((changed ? '部分配置已提交，请刷新检查后重试。' : '') + detail),
        { nginxValidationFailed: error.nginxValidationFailed, nginxConfigSaved,
          nginxPreparationRequired: error.nginxPreparationRequired })
    } finally { this.onPhase('') }
  }
}
