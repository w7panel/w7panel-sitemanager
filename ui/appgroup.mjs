// The cluster key is not the Helm release or a namespaced resource name.
export const GROUP = 'w7panel.com/group-name'
const OWNER = 'w7panel.com/namespace'
const base = '/apis/w7panel.com/v1alpha1/appgroups/'
const id = value => encodeURIComponent(value)
const clusterName = (namespace, release) => namespace && namespace !== 'default' ? namespace + '.' + release : release

export function panelGroup(props = {}) {
  return props.appgroup || props.groupName || props.group || props.frontend_props?.appgroup || (props.releaseName && clusterName(props.namespace, props.releaseName))
}

export function deploymentGroup(deployment) {
  const { annotations = {}, labels = {}, namespace } = deployment?.metadata || {}
  const current = annotations[GROUP] || labels[GROUP]
  if (current) return current
  const release = annotations['meta.helm.sh/release-name']
  if (release) return clusterName(annotations['meta.helm.sh/release-namespace'] || namespace, release)
  return namespace === 'default' ? annotations['w7.cc/group-name'] || labels['w7.cc/group-name'] || labels.group || '' : ''
}

export function environmentMetadata(deployment, group) {
  const sources = [deployment?.spec?.template?.metadata, deployment?.metadata, group?.metadata]
  const result = {}
  for (const key of ['image_language', 'image_template', 'image_version', 'image_version_default', 'image_is_share', 'nginx_vhost_template', 'php_extensions']) {
    const read = prefix => sources.map(item => item?.annotations?.[prefix + key]).find(value => value != null)
    result[key] = read('w7panel.com/') ?? read('w7.cc/')
  }
  return result
}

export async function readGroup(api, name) {
  if (typeof name !== 'string' || name.length > 63 || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(name)) throw new Error('未获取到有效的应用组名称')
  const { data } = await api.get(base + id(name))
  const meta = data?.metadata
  const owner = meta?.labels?.[OWNER]
  if (!owner || meta.namespace || meta.name !== name || !meta.uid || meta.deletionTimestamp) throw new Error('应用组归属不明或正在删除，请刷新后重试')
  const annotations = meta.annotations || {}
  const release = (annotations['meta.helm.sh/release-namespace'] === owner && annotations['meta.helm.sh/release-name']) ||
    (owner !== 'default' && name.startsWith(owner + '.') ? name.slice(owner.length + 1) : name)
  const items = (data.status?.runtime?.items || []).filter(item => item.kind === 'Deployment' && item.name)
    .map(item => ({ ...item, namespace: item.namespace || owner }))
  return { group: name, owner, release, items, resource: data }
}

export function deploymentItem(context, name, namespace) {
  const matches = context.items.filter(item => item.name === name && (!namespace || item.namespace === namespace))
  if (matches.length !== 1) throw new Error('无法在应用组中唯一定位工作负载 ' + name)
  return matches[0]
}

export function resourcePaths(namespace) {
  const ns = id(namespace)
  return {
    deployments: `/apis/apps/v1/namespaces/${ns}/deployments`,
    services: `/api/v1/namespaces/${ns}/services`,
    ingresses: `/apis/networking.k8s.io/v1/namespaces/${ns}/ingresses`,
    pods: `/api/v1/namespaces/${ns}/pods`
  }
}

export async function readDeployment(api, context, item) {
  const { data } = await api.get(resourcePaths(item.namespace).deployments + '/' + id(item.name))
  const meta = data?.metadata
  const binding = deploymentGroup(data)
  if (!meta?.uid || meta.name !== item.name || meta.namespace !== item.namespace || meta.deletionTimestamp ||
      (binding && binding !== context.group) || (!binding && !item.creationTimestamp) || (item.creationTimestamp && meta.creationTimestamp !== item.creationTimestamp)) {
    throw new Error('工作负载归属或实例已变化，请刷新后重试')
  }
  return data
}

export async function loadManager(api, props) {
  const context = await readGroup(api, panelGroup(props))
  const chartName = chart => context.release.includes(chart) ? context.release : (context.release + '-' + chart).slice(0, 63).replace(/-$/, '')
  const resolve = async (chart, title) => {
    const name = chartName(chart)
    if (context.items.some(item => item.name === name)) return deploymentItem(context, name)
    // Chart fullnameOverride can differ from the release. Verify the live binding.
    const matches = context.items.filter(item => item.title === title)
    if (matches.length !== 1) throw new Error('无法在应用组中唯一定位工作负载 ' + name)
    const deployment = await readDeployment(api, context, matches[0])
    if (deploymentGroup(deployment) !== context.group) throw new Error('无法确认站点管理工作负载归属')
    return matches[0]
  }
  const manager = await resolve('site-manager', '站点管理')
  const nginx = await resolve('site-manager-nginx', '站点管理-nginx')
  if (manager.name === nginx.name) throw new Error('站点管理与 Nginx 工作负载名称重复')
  if (manager.namespace !== nginx.namespace) throw new Error('站点管理与 Nginx 需要在同一空间共享存储')
  return { ...context, manager: manager.name, nginx: nginx.name, namespace: manager.namespace, paths: resourcePaths(manager.namespace) }
}

function bindEnvironment(deployment, namespace) {
  const group = deploymentGroup(deployment)
  if (deployment.metadata.deletionTimestamp || !group || deployment.metadata.namespace !== namespace) throw new Error('无法确认环境应用归属')
  const meta = deployment.metadata
  meta.labels = { ...meta.labels, [GROUP]: group }
  meta.annotations = { ...meta.annotations }
  const pod = deployment.spec.template.metadata
  pod.labels = { ...pod.labels, [GROUP]: group }
  if (meta.annotations['meta.helm.sh/release-namespace'] && meta.annotations['meta.helm.sh/release-namespace'] !== namespace) {
    throw new Error('不能跨空间复制共享存储的环境')
  }
  meta.annotations[GROUP] = group
  return group
}

// The panel no longer creates a same-name Service from w7.cc/create-svc.
// Nginx uses the copy's own DNS name. A Deployment owner keeps both lifetimes tied.
export async function createEnvironmentCopy(api, manager, deployment, expectedGroup) {
  const { name, namespace } = deployment.metadata
  const group = bindEnvironment(deployment, manager.namespace)
  if (group === manager.group || group !== expectedGroup) throw new Error('环境应用组已变化，请刷新后重试')
  const { labels, annotations } = deployment.metadata
  const template = deployment.spec.template
  const container = template.spec.containers[0]
  for (const env of container.env || []) {
    if (env.name === 'METADATA_NAME') {
      delete env.valueFrom
      env.value = name
    }
  }
  template.spec.affinity = {
    podAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: [{
        labelSelector: { matchLabels: { [GROUP]: manager.group, 'w7panel.com/identifie': 'w7-sitemanager' } },
        topologyKey: 'kubernetes.io/hostname'
      }]
    }
  }
  const selector = { app: name, [GROUP]: group }
  Object.assign(labels, selector)
  Object.assign(template.metadata.labels, selector)
  deployment.spec.selector = { matchLabels: selector }
  annotations['w7panel.com/title'] = name
  delete annotations['w7.cc/create-svc']
  delete annotations['w7.cc.app/ports']
  delete annotations['meta.helm.sh/release-name']
  delete annotations['meta.helm.sh/release-namespace']
  delete labels['app.kubernetes.io/managed-by']
  for (const key of ['resourceVersion', 'generation', 'creationTimestamp', 'uid', 'managedFields', 'ownerReferences', 'finalizers']) {
    delete deployment.metadata[key]
  }
  delete deployment.status
  const ports = (container.ports || []).map(({ containerPort, protocol = 'TCP' }, i) =>
    ({ name: 'port-' + i, port: containerPort, targetPort: containerPort, protocol }))
  const { data } = await api.post(manager.paths.deployments, deployment)
  const meta = data?.metadata
  if (!meta?.uid || meta.name !== name || meta.namespace !== namespace || deploymentGroup(data) !== group) {
    throw new Error('无法确认新建环境的归属')
  }
  try {
    await api.post(manager.paths.services, {
      apiVersion: 'v1', kind: 'Service',
      metadata: { name, namespace, labels: selector, ownerReferences: [
        { apiVersion: 'apps/v1', kind: 'Deployment', name, uid: meta.uid }
      ] },
      spec: { type: 'ClusterIP', selector, ...(ports.length ? { ports } : { clusterIP: 'None' }) }
    })
  } catch (error) {
    // Only roll back this just-created copy. Never adopt or remove a conflicting Service.
    await api.delete(manager.paths.deployments + '/' + id(name), { data: { preconditions: { uid: meta.uid } } })
    throw error
  }
  return name
}

// Resolve the target before removing the local record. Never delete the manager
// itself or an identically named group belonging to another installation space.
export async function deletionTarget(api, name, manager, environment) {
  if (!name) return null
  if (name === manager.group) throw new Error('不能通过站点删除站点管理应用组')
  let target
  try { target = await readGroup(api, name) } catch (error) {
    if (error.response?.status === 404) return null
    throw error
  }
  const { uid, resourceVersion, labels } = target.resource.metadata
  if (target.owner !== manager.namespace || !resourceVersion || labels['w7panel.com/deny-delete'] === 'true') {
    throw new Error('应用组归属不匹配或已禁止删除')
  }
  if (environment) {
    const item = deploymentItem(target, environment.app_name.replace(/_/g, '-'), manager.namespace)
    if (item.denyDelete || (item.creationTimestamp && item.creationTimestamp !== environment.workloadCreatedAt)) {
      throw new Error('环境工作负载已变化或已禁止删除')
    }
  }
  return { url: base + id(name), uid, resourceVersion }
}

export async function removeTarget(api, target) {
  if (!target) return
  const { url, uid, resourceVersion } = target
  try {
    await api.delete(url, { data: { preconditions: { uid, resourceVersion } } })
  } catch (error) {
    if (error.response?.status !== 404) throw error
  }
}

export function managerIngress(manager, route) {
  const meta = route?.metadata
  if (!meta || meta.deletionTimestamp || meta.namespace !== manager.namespace) return false
  const labels = meta.labels || {}
  const group = labels[GROUP] ?? labels['w7.cc/group-name'] ?? (manager.owner === 'default' ? labels.group : '')
  if (meta.annotations?.[GROUP] && meta.annotations[GROUP] !== manager.group) return false
  if (meta.annotations?.['meta.helm.sh/release-namespace'] && meta.annotations['meta.helm.sh/release-namespace'] !== manager.owner) return false
  if (group !== manager.group || (meta.ownerReferences || []).some(ref => ref.kind === 'AppGroup' && (ref.uid !== manager.resource.metadata.uid || ref.name !== manager.group))) return false
  const rules = route.spec?.rules || []
  return !route.spec?.defaultBackend && rules.length === 1 && rules[0].http?.paths?.length > 0 &&
    rules[0].http.paths.every(path => path.backend?.service?.name === manager.nginx)
}

export function checkDomains(group, hosts, existing = []) {
  const template = group.spec?.network?.domainTemplate
  if (!template) return
  const [prefix, suffix, extra] = template.split('*')
  const label = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
  for (const host of hosts) {
    if (existing.includes(host)) continue
    const fragment = suffix == null ? '' : host.slice(prefix.length, host.length - suffix.length)
    if (extra != null || !label.test(fragment) || host !== prefix + fragment + suffix ||
        host.length > 253 || !host.split('.').every(part => label.test(part))) {
      throw new Error(`域名 ${host} 不符合应用组模板 ${template}，* 只能替换为一个域名片段`)
    }
  }
}

// Check every linked object before deleting the database record. A missing
// object is already clean, other read errors must not trigger a blind delete.
export async function environmentTargets(api, row, manager) {
  const name = row.app_name?.replace(/_/g, '-')
  if (!name || !row.group || !row.workloadUid) throw new Error('无法确认环境应用归属')
  const targets = []
  for (const [kind, resource] of [['deployments', name], ['services', name + '-lb']]) {
    const url = manager.paths[kind] + '/' + id(resource)
    let object
    try { object = (await api.get(url)).data } catch (error) {
      if (error.response?.status === 404) continue
      throw error
    }
    const meta = object?.metadata
    const deployment = kind === 'deployments'
    const group = deployment ? deploymentGroup(object) : meta?.labels?.[GROUP] ??
      (manager.namespace === 'default' && (meta?.labels?.['w7.cc/group-name'] || meta?.labels?.group))
    const linked = !deployment && row.workloadUid && meta?.ownerReferences?.some(ref =>
      ref.kind === 'Deployment' && ref.name === name && ref.uid === row.workloadUid)
    if (!meta?.uid || !meta.resourceVersion || meta.name !== resource || meta.namespace !== manager.namespace ||
        (meta.annotations?.[GROUP] && meta.annotations[GROUP] !== row.group) ||
        (group ? group !== row.group : !linked) || (deployment && (meta.uid !== row.workloadUid ||
          meta.annotations?.['w7panel.com/deny-delete'] === 'true')) ||
        (!deployment && (meta.annotations?.['meta.helm.sh/release-name'] || (meta.ownerReferences?.length && !linked)))) {
      throw new Error('环境资源已变化或归属不明，请刷新后重试')
    }
    targets.push({ url, uid: meta.uid, resourceVersion: meta.resourceVersion })
  }
  return targets
}

export function workloadPods(deployment, pods = []) {
  const group = deploymentGroup(deployment)
  return pods.filter(pod => {
    const binding = deploymentGroup(pod)
    return pod.metadata?.namespace === deployment.metadata.namespace && !pod.metadata.deletionTimestamp &&
      (!binding || !group || binding === group)
  })
}

export function podSelector(deployment) {
  const selector = deployment.spec?.selector
  const labels = Object.entries(selector?.matchLabels || {}).map(([key, value]) => key + '=' + value)
  for (const { key, operator, values } of selector?.matchExpressions || []) {
    if (operator === 'Exists') labels.push(key)
    else if (operator === 'DoesNotExist') labels.push('!' + key)
    else if ((operator === 'In' || operator === 'NotIn') && values?.length) {
      labels.push(`${key} ${operator === 'In' ? 'in' : 'notin'} (${values.join(',')})`)
    } else throw new Error('环境工作负载的 Pod 选择器无效')
  }
  if (!labels.length) throw new Error('未找到环境工作负载的 Pod 选择器')
  return labels.join(',')
}
