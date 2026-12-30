// AppGroup is cluster-scoped. Only runtime items determine the workload namespace.
export function resourcePaths(namespace) {
  const ns = encodeURIComponent(namespace)
  return {
    deployments: `/apis/apps/v1/namespaces/${ns}/deployments`,
    services: `/api/v1/namespaces/${ns}/services`,
    pods: `/api/v1/namespaces/${ns}/pods`,
    jobs: `/apis/batch/v1/namespaces/${ns}/jobs`,
    ingresses: `/apis/networking.k8s.io/v1/namespaces/${ns}/ingresses`
  }
}

// The installer can publish a preferred URL before the first Ingress exists.
// Old annotations can survive a migration and no longer reflect the active site.
export function defaultHostname(appGroup, entries = []) {
  const network = appGroup?.status?.network
  const addresses = [network?.defaultDomain, ...(Array.isArray(network?.domains) ? network.domains : [])]
  for (const address of addresses) {
    if (typeof address !== 'string' || !/^https?:\/\/[^/\s]+/i.test(address)) continue
    try {
      const { hostname } = new URL(address)
      if (!entries.length || entries.some(entry => entry.host === hostname)) return hostname
    } catch { /* Ignore malformed addresses and try the next observed route. */ }
  }
  return (entries.find(entry => !entry.child) || entries[0])?.host || ''
}

export function checkDomainTemplate(appGroup, host) {
  const template = appGroup?.spec?.network?.domainTemplate
  if (!template) return
  const [prefix, suffix, extra] = template.split('*')
  const fragment = suffix == null ? '' : host.slice(prefix.length, host.length - suffix.length)
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  if (extra != null || !label.test(fragment) || host !== prefix + fragment + suffix ||
      host.length > 253 || !host.split('.').every(part => label.test(part))) {
    throw new Error(`域名不符合应用组模板 ${template}，* 只能填写一个域名片段`)
  }
}

export function releaseFor(appGroup, deployment) {
  const meta = appGroup.metadata
  const namespace = meta.labels?.['w7panel.com/namespace']
  const annotations = [meta.annotations, deployment?.metadata?.annotations].filter(Boolean)
  if (annotations.some(a => a['meta.helm.sh/release-namespace'] && a['meta.helm.sh/release-namespace'] !== namespace)) {
    throw new Error('Helm 发布空间与应用归属空间不一致')
  }
  const releases = annotations.map(a => a['meta.helm.sh/release-name']).filter(Boolean)
  if (new Set(releases).size > 1) throw new Error('应用与工作负载的 Helm 发布名不一致')
  const prefix = namespace && namespace !== 'default' ? namespace + '.' : ''
  const release = releases[0] || (prefix && meta.name.startsWith(prefix) ? meta.name.slice(prefix.length) : meta.name)
  if (!release || !release.split('.').every(part => /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(part))) throw new Error('Helm 发布名不合法')
  return release
}

// Old unlabelled routes can still be identified by their backends. Explicit
// ownership, including the UID of a deleted and recreated group, takes priority.
export function siteResourceMatches(context, resource) {
  const meta = resource?.metadata
  if (!meta || meta.deletionTimestamp || (meta.namespace && meta.namespace !== context.namespace)) return false
  const explicit = meta.annotations?.['w7panel.com/group-name']
  const label = meta.labels?.['w7panel.com/group-name']
  // Only a workload's explicit scheduling group overrides its current group label.
  if (resource.kind !== 'Deployment' && explicit && label && explicit !== label) return false
  const group = explicit || (label ?? meta.labels?.['w7.cc/group-name'] ?? meta.annotations?.['w7.cc/group-name'] ?? meta.labels?.group)
  if (group && group !== context.group) return false
  const release = meta.annotations?.['meta.helm.sh/release-name']
  const owner = meta.annotations?.['meta.helm.sh/release-namespace']
  if (release && context.release && release !== context.release) return false
  if (owner && context.ownerNamespace && owner !== context.ownerNamespace) return false
  if (meta.annotations?.['w7.cc/site-domain'] && meta.annotations['w7.cc/site-domain'] !== context.group) return false
  return !(meta.ownerReferences || []).some(ref => ref.kind === 'AppGroup' &&
    (ref.name !== context.group || ref.uid !== context.appGroup?.metadata?.uid))
}

export async function loadSiteApplication(api, identity) {
  const { group, toolName } = identity
  if (!group) throw new Error('未获取到当前应用')
  const appGroup = (await api.get(`/apis/w7panel.com/v1alpha1/appgroups/${encodeURIComponent(group)}`)).data
  const meta = appGroup?.metadata
  const ownerNamespace = meta?.labels?.['w7panel.com/namespace']
  if (meta?.name !== group || meta.deletionTimestamp || !ownerNamespace ||
      (identity.ownerNamespace && identity.ownerNamespace !== ownerNamespace) ||
      (identity.appGroup?.metadata?.uid && identity.appGroup.metadata.uid !== meta.uid)) {
    throw new Error('应用分组名称、归属空间或 UID 已变化，请刷新后重试')
  }
  const release = releaseFor(appGroup)
  const items = (appGroup.status?.runtime?.items || []).filter(item => item.kind === 'Deployment' && item.name)
    .map(item => ({ ...item, namespace: item.namespace || ownerNamespace }))
  const tools = items.filter(item => item.name === toolName)
  if (tools.length > 1) throw new Error('无法唯一定位网关工作负载的命名空间')
  const candidates = items.filter(item => item.name !== toolName)
  const named = candidates.filter(item => item.name === (identity.workload || release))
  const targets = (identity.workload || named.length) ? named : candidates
  if (!targets.length) throw new Error('未找到站点主应用 Deployment')
  const identifie = appGroup.spec?.identifie || meta.labels?.['w7panel.com/identifie']
  if (targets.length > 1 && !identifie) throw new Error('无法唯一定位站点主应用 Deployment')
  const matches = []
  for (const item of targets) {
    const url = `${resourcePaths(item.namespace).deployments}/${encodeURIComponent(item.name)}`
    const deployment = (await api.get(url)).data
    if (deployment?.metadata?.name !== item.name || !siteResourceMatches({ group, appGroup, namespace: item.namespace }, deployment) ||
        (item.creationTimestamp && item.creationTimestamp !== deployment.metadata.creationTimestamp)) {
      throw new Error('工作负载与当前应用分组不匹配')
    }
    const labels = deployment.metadata.labels || {}
    const podLabels = deployment.spec?.template?.metadata?.labels || {}
    if (targets.length === 1 || (labels['w7panel.com/identifie'] || podLabels['w7panel.com/identifie'] || labels['w7.cc/identifie'] || podLabels['w7.cc/identifie']) === identifie) {
      matches.push({ application: deployment, namespace: item.namespace })
    }
  }
  if (matches.length !== 1) throw new Error('无法唯一定位站点主应用 Deployment')
  const { application, namespace } = matches[0]
  const toolNamespace = tools[0]?.namespace || identity.toolNamespace || ownerNamespace
  const actualRelease = releaseFor(appGroup, application)
  if (identity.workloadName && (identity.workloadName !== application.metadata.name || identity.namespace !== namespace ||
      (identity.application?.metadata?.uid && identity.application.metadata.uid !== application.metadata.uid) ||
      identity.release !== actualRelease || identity.toolNamespace !== toolNamespace)) {
    throw new Error('站点工作负载、空间或发布名已变化，请刷新后重试')
  }
  return { group, appGroup, ownerNamespace, release: actualRelease,
    application, workloadName: application.metadata.name, namespace, toolName, toolNamespace, hasTool: !!tools.length }
}

export async function readSiteTool(api, context) {
  const { toolName, toolNamespace, tool } = context
  if (!toolName || !toolNamespace) throw new Error('缺少网关工作负载名称或空间')
  const item = context.appGroup?.status?.runtime?.items?.find(item => item.kind === 'Deployment' &&
    item.name === toolName && (item.namespace || context.ownerNamespace) === toolNamespace)
  if (!item) throw new Error('当前应用组运行列表中未找到网关工作负载，请刷新后重试')
  const url = `${resourcePaths(toolNamespace).deployments}/${encodeURIComponent(toolName)}`
  const deployment = (await api.get(url)).data
  if (deployment?.metadata?.name !== toolName || (tool?.metadata?.uid && tool.metadata.uid !== deployment.metadata.uid) ||
      (item.creationTimestamp && item.creationTimestamp !== deployment.metadata.creationTimestamp) ||
      !siteResourceMatches({ ...context, namespace: toolNamespace }, deployment)) {
    throw new Error('网关工作负载归属不匹配，请刷新后重试')
  }
  return deployment
}

// Match the panel's ServiceGroup. Names alone never establish Service ownership.
// Only a complete Helm reference may place a Service outside the owning namespace.
export async function readSiteService(api, context, workload = context.application) {
  const { namespace, ownerNamespace, group } = context
  const name = workload?.metadata?.name || context.workloadName
  if (!name || !group || !namespace || !ownerNamespace) throw new Error('缺少 Service 归属信息')
  try {
    const url = `${resourcePaths(namespace).services}/${encodeURIComponent(name)}`
    const service = (await api.get(url)).data
    const meta = service?.metadata
    const labels = meta?.labels || {}
    const legacy = namespace === 'default' && ownerNamespace === 'default'
    const boundGroup = labels['w7panel.com/group-name'] ?? (legacy ? labels.group : undefined)
    const annotations = meta?.annotations || {}
    const releaseNamespace = annotations['meta.helm.sh/release-name'] && annotations['meta.helm.sh/release-namespace']
    const staleOwner = meta?.ownerReferences?.some(ref => ref.kind === 'Deployment' &&
      (ref.name !== name || ref.uid !== workload?.metadata?.uid))
    if (boundGroup !== group || meta?.name !== name || meta.namespace !== namespace ||
        (releaseNamespace || namespace) !== ownerNamespace || staleOwner || !siteResourceMatches(context, service)) {
      throw new Error(`Service ${name} 归属不匹配，请检查应用分组`)
    }
    return service
  } catch (error) {
    if (error.response?.status !== 404) throw error
    return null
  }
}
