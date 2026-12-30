import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import * as groups from './appgroup.mjs'

const require = createRequire(new URL('./site/package.json', import.meta.url))
const { GROUP, loadManager, readGroup, deploymentItem, readDeployment, managerIngress,
  checkDomains, environmentTargets, deletionTarget, removeTarget, createEnvironmentCopy } = groups
const owner = 'w7panel.com/namespace'
const apiPath = '/apis/w7panel.com/v1alpha1/appgroups/'
const item = (name, namespace) => ({ kind: 'Deployment', name, namespace })
function group(name = 'team.demo', namespace = 'team', items = [item('demo-site-manager'), item('demo-site-manager-nginx')]) {
  return {
    apiVersion: 'w7panel.com/v1alpha1', kind: 'AppGroup',
    metadata: { name, labels: { [owner]: namespace }, uid: 'id-' + name, resourceVersion: '17' },
    status: { runtime: { items }, network: { defaultDomain: 'https://manager.example.org' } }
  }
}
const apiFor = data => ({
  async get(url) {
    assert.equal(url, apiPath + data.metadata.name)
    return { data }
  }
})
const managerFor = (data = group()) => loadManager(apiFor(data), { appgroup: data.metadata.name })
const failure = status => Object.assign(new Error('HTTP ' + status), { response: { status } })
function workload(name = 'copy-php', namespace = 'team') {
  return {
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name, namespace, uid: 'workload-id', resourceVersion: '15', labels: { [GROUP]: 'team.php' } },
    spec: { selector: { matchLabels: { app: name } }, template: {
      metadata: { annotations: { 'w7panel.com/image_template': 'php:{version}-fpm', 'w7.cc/image_language': 'php' } },
      spec: { containers: [{ name: 'web', image: 'php:8.3-fpm', ports: [{ containerPort: 9000 }] }] }
    } }
  }
}

// Exercise the actual Vue scripts with an in-memory Kubernetes API.
function view(file, api, props, initial = {}, other = {}) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
  const { descriptor, errors } = file.endsWith('.js') ? { descriptor: { script: { content: source } }, errors: [] } : require('@vue/compiler-sfc').parse(source)
  assert.deepEqual(errors, [])
  const { code } = require('@babel/core').transformSync(descriptor.script.content, {
    babelrc: false, configFile: false, plugins: [require('@babel/plugin-transform-modules-commonjs')]
  })
  const imports = {
    vue: { defineAsyncComponent: () => ({}) },
    '../../../appgroup.mjs': groups, '@/utils/panel': api, ...other
  }
  const mod = {}
  new Function('exports', 'require', 'window', code)(mod, id => imports[id] || {}, { $wujie: { props } })
  if (file.endsWith('.js')) return mod
  const component = mod.default
  const vm = { $message: { error: assert.fail }, ...initial }
  Object.assign(vm, component.data.call(vm))
  for (const [key, fn] of Object.entries(component.methods)) vm[key] = fn.bind(vm)
  return { vm, start: () => component.created.call(vm) }
}

test('cluster key, release and workload namespace are independent', async () => {
  assert.equal(groups.panelGroup({ releaseName: 'demo', namespace: 'team' }), 'team.demo')
  assert.equal(groups.panelGroup({ appgroup: 'team.demo', group: 'demo', namespace: 'team' }), 'team.demo')
  const data = group('team.alias', 'team', [item('demo-site-manager', 'default'), item('demo-site-manager-nginx', 'default')])
  data.metadata.annotations = { 'meta.helm.sh/release-namespace': 'team', 'meta.helm.sh/release-name': 'demo' }
  const manager = await managerFor(data)
  assert.equal(manager.namespace, 'default')
  assert.equal(manager.nginx, 'demo-site-manager-nginx')
  assert.equal(manager.paths.deployments, '/apis/apps/v1/namespaces/default/deployments')
  data.status.runtime.items[0].namespace = 'team'
  await assert.rejects(managerFor(data), /同一空间/)
  delete data.metadata.labels[owner]
  await assert.rejects(managerFor(data), /归属/)
})

test('ambiguous or replaced runtime item cannot select a namesake Deployment', async () => {
  const context = await readGroup(apiFor(group('team.php', 'team', [item('php'), item('php', 'default')])), 'team.php')
  assert.throws(() => deploymentItem(context, 'php'), /唯一/)
  const target = deploymentItem(context, 'php', 'default')
  const data = workload('php', 'default')
  const api = { get: async () => ({ data }) }
  data.metadata.labels[GROUP] = 'php'
  await assert.rejects(readDeployment(api, context, target), /归属/)
  data.metadata.labels[GROUP] = 'team.php'
  target.creationTimestamp = '2026-10-11T09:00:00Z'
  await assert.rejects(readDeployment(api, context, target), /实例/)
  data.metadata.creationTimestamp = target.creationTimestamp
  assert.equal(await readDeployment(api, context, target), data)
  assert.throws(() => groups.podSelector({ spec: {} }), /选择器/)
})

test('new metadata wins and default namespace legacy keys remain readable', () => {
  const dep = workload('php', 'default')
  dep.metadata.annotations = { 'w7.cc/group-name': 'php', 'w7panel.com/image_language': 'python' }
  assert.equal(groups.deploymentGroup(dep), 'team.php')
  assert.equal(groups.environmentMetadata(dep).image_language, 'python')
  delete dep.metadata.labels[GROUP]
  assert.equal(groups.deploymentGroup(dep), 'php')
  dep.metadata.namespace = 'team'
  assert.equal(groups.deploymentGroup(dep), '')
  dep.metadata.annotations['meta.helm.sh/release-name'] = 'php'
  assert.equal(groups.deploymentGroup(dep), 'team.php')
})

test('site form checks only new bindings and scopes the Ingress to the actual Nginx', async () => {
  const data = group('team.demo', 'team', [item('demo-site-manager', 'runtime'), item('demo-site-manager-nginx', 'runtime')])
  data.spec = { network: { domainTemplate: 'site-*.example.org' } }
  checkDomains(data, ['old.example.org', 'site-a.example.org'], ['old.example.org'])
  for (const host of ['site-a.b.example.org', 'site-.example.org', 'site--a.example.org', 'other.org']) {
    assert.throws(() => checkDomains(data, [host]), /模板/)
  }
  const manager = await managerFor(data)
  const ingresses = []
  const api = {
    async get(url, config) {
      if (url === apiPath + 'team.demo') return { data }
      assert.equal(url, '/apis/networking.k8s.io/v1/namespaces/runtime/ingresses')
      return { data: { items: config.params.labelSelector.startsWith(GROUP) ? ingresses : [] } }
    },
    async post(url, body) {
      assert.equal(url, manager.paths.ingresses)
      ingresses.push(body)
    }
  }
  const { vm } = view('./site/src/views/site.vue', api, {}, { manager })
  const domains = [{ domain: 'site-a.example.org', isSSL: true }, { domain: 'site-b.example.org', isSSL: false }]
  await vm.validateDomains(domains)
  await vm.addDomain(domains)
  assert.deepEqual(vm.panelDomainList.map(row => row.domain), ['site-a.example.org'])
  const route = ingresses[0]
  assert.equal(route.metadata.namespace, 'runtime')
  assert.equal(route.metadata.labels[GROUP], 'team.demo')
  assert.equal(route.metadata.ownerReferences[0].uid, data.metadata.uid)
  assert.equal(route.metadata.annotations['meta.helm.sh/release-namespace'], 'team')
  assert.equal(route.spec.rules[0].http.paths[0].backend.service.name, 'demo-site-manager-nginx')
  assert.equal(JSON.parse(route.metadata.annotations['w7.cc/child-hosts'])[0].host, 'site-b.example.org')
  route.metadata.annotations[GROUP] = 'other'
  assert.equal(managerIngress(manager, route), false)
  delete route.metadata.annotations[GROUP]
  route.spec.rules[0].http.paths.push({ backend: { service: { name: 'other' } } })
  assert.equal(managerIngress(manager, route), false)
  await assert.rejects(vm.validateDomains([{ domain: 'bad.org' }]), /模板/)
  manager.resource = structuredClone(manager.resource)
  data.metadata.uid = 'another-id'
  await assert.rejects(vm.validateDomains(domains), /已变化/)
})

test('environment page resolves a cross-namespace copy, its Pod selector and real container', async () => {
  const data = group('team.php', 'team', [item('copy-php', 'default'), item('copy-php', 'team')])
  const calls = []
  const api = {
    async get(url, config) {
      if (url === apiPath + 'team.php') return { data }
      if (url === '/apis/apps/v1/namespaces/default/deployments/copy-php') return { data: workload('copy-php', 'default') }
      assert.equal(url, '/api/v1/namespaces/default/pods')
      assert.equal(config.params.labelSelector, 'app=copy-php')
      return { data: { items: [{ metadata: { name: 'pod-1', namespace: 'default' }, status: {
        phase: 'Running', containerStatuses: [{ name: 'web', ready: true, containerID: 'web-id' }]
      } }] } }
    },
    async exec(...args) { calls.push(args); return { data: '/usr/lib/php\n' } }
  }
  const { start, vm } = view('./environment/src/views/environment.vue', api, { appgroup: 'team.php' },
    { $route: { params: { containerName: 'copy-php' }, query: { resourceNamespace: 'default' } } })
  await start()
  assert.equal(vm.version, '8.3')
  assert.equal(vm.containerId, 'web-id')
  assert.deepEqual(calls, [['web', 'pod-1', 'php-config --extension-dir', 'default']])
})

test('copy creates only an internal Service with an owner and a unique selector', async () => {
  const manager = await managerFor()
  const posts = []
  const api = { async post(url, data) {
    posts.push([url, data])
    return { data: { metadata: { ...data.metadata, uid: 'copy-id' } } }
  } }
  const copy = workload()
  copy.metadata.annotations = { 'w7.cc.app/ports': '{"9000":9000}', 'meta.helm.sh/release-name': 'php' }
  await createEnvironmentCopy(api, manager, copy, 'team.php')
  const [deployment, service] = posts
  assert.equal(deployment[0], manager.paths.deployments)
  assert.equal(deployment[1].metadata.uid, undefined)
  assert.equal(deployment[1].metadata.annotations['w7.cc.app/ports'], undefined)
  assert.equal(service[0], manager.paths.services)
  assert.equal(service[1].metadata.ownerReferences[0].uid, 'copy-id')
  assert.equal(service[1].spec.type, 'ClusterIP')
  assert.equal(service[1].spec.ports[0].port, 9000)
  assert.deepEqual(service[1].spec.selector, { app: 'copy-php', [GROUP]: 'team.php' })
  assert.deepEqual(deployment[1].spec.selector.matchLabels, service[1].spec.selector)
  await assert.rejects(createEnvironmentCopy(api, manager, workload('other', 'other'), 'team.php'), /归属/)
  assert.equal(posts.length, 2)
})

test('conflicting Service rolls back only the newly created Deployment UID', async () => {
  const manager = await managerFor()
  const deletes = []
  const api = {
    async post(url, data) {
      if (url === manager.paths.services) throw failure(409)
      return { data: { metadata: { ...data.metadata, uid: 'copy-id' } } }
    },
    async delete(...args) { deletes.push(args) }
  }
  await assert.rejects(createEnvironmentCopy(api, manager, workload(), 'team.php'), /409/)
  assert.deepEqual(deletes, [[manager.paths.deployments + '/copy-php', { data: { preconditions: { uid: 'copy-id' } } }]])
})

test('delete guards reject foreign, protected and stale resources, allow only 404 as absent', async () => {
  const manager = await managerFor()
  const data = group('team.php', 'team', [item('copy-php')])
  const api = apiFor(data)
  const row = { app_name: 'copy-php', workloadUid: 'workload-id', group: 'team.php' }
  const target = await deletionTarget(api, row.group, manager, row)
  const calls = []
  await removeTarget({ async delete(...args) { calls.push(args) } }, target)
  assert.deepEqual(calls, [[apiPath + 'team.php', { data: { preconditions: { uid: 'id-team.php', resourceVersion: '17' } } }]])
  await assert.rejects(deletionTarget(api, manager.group, manager), /不能/)
  await assert.rejects(deletionTarget(api, row.group, manager, { ...row, app_name: 'other' }), /唯一/)
  data.metadata.labels['w7panel.com/deny-delete'] = 'true'
  await assert.rejects(deletionTarget(api, row.group, manager), /禁止/)
  data.metadata.labels = { [owner]: 'default' }
  await assert.rejects(deletionTarget(api, row.group, manager), /归属/)
  assert.equal(await deletionTarget({ get: async () => { throw failure(404) } }, row.group, manager), null)
  await assert.rejects(deletionTarget({ get: async () => { throw failure(403) } }, row.group, manager), /403/)
  await assert.rejects(removeTarget({ delete: async () => { throw failure(409) } }, target), /409/)
  const dep = workload()
  const svc = { metadata: { name: 'copy-php-lb', namespace: 'team', uid: 'service-id', resourceVersion: '23',
    ownerReferences: [{ kind: 'Deployment', uid: row.workloadUid, name: row.app_name }] } }
  const resources = { get: async url => ({ data: url.endsWith('-lb') ? svc : dep }) }
  assert.equal((await environmentTargets(resources, row, manager)).length, 2)
  svc.metadata.labels = { [GROUP]: 'other' }
  await assert.rejects(environmentTargets(resources, row, manager), /归属/)
  dep.metadata.uid = 'recreated'
  await assert.rejects(environmentTargets(resources, row, manager), /变化/)
})

test('site and environment actions use the actual selector and container for terminal and logs', async () => {
  const manager = await managerFor()
  const events = []
  const props = { handles: { openPage: value => events.push(value), podLog: value => events.push(value) } }
  const dep = workload()
  dep.spec.selector = { matchLabels: { role: 'runtime' }, matchExpressions: [{ key: 'live', operator: 'Exists' }] }
  const api = {
    async get(url, params) {
      if (url === manager.paths.deployments + '/copy-php') return { data: dep }
      assert.equal(url, manager.paths.pods)
      assert.equal(params.params.labelSelector, 'role=runtime,live')
      const pod = { metadata: { name: 'pod-name', namespace: 'team' }, status: { phase: 'Running' }, spec: dep.spec.template.spec }
      const foreign = { ...pod, metadata: { name: 'foreign', namespace: 'team', labels: { [GROUP]: 'team.other' } } }
      return { data: { items: [foreign, pod] } }
    }
  }
  const utils = view('./site/src/views/utils.js', api, props)
  const row = { app_name: 'copy_php', group: 'team.php', workloadUid: 'workload-id' }
  for (const page of ['site', 'environment']) {
    const { vm } = view('./site/src/views/' + page + '.vue', api, props, { manager }, { './utils': utils })
    await vm.terminal(row)
    await vm.envLog(row)
    const url = new URL(events.shift().src, 'https://panel.test')
    assert.equal(url.searchParams.get('namespace'), 'team')
    assert.equal(url.searchParams.get('pod'), 'pod-name')
    assert.equal(url.searchParams.get('containerName'), 'web')
    assert.deepEqual(events.shift(), { name: 'pod-name', container: 'web', namespace: 'team', containerList: dep.spec.template.spec.containers })
  }
  dep.metadata.uid = 'other'
  await assert.rejects(utils.environmentState(manager, row), /归属/)
})

test('a changed site association and a recreated environment group stop cleanup', async () => {
  const manager = await managerFor()
  const warnings = []
  const detail = { site: { id: 1, environment_id: 2, domain: 'a.example.org', ext: { k8s_app_name: 'team.updated' } }, site_environment: {} }
  const app = { post: async path => {
    assert.equal(path, '/api/site/info')
    return { data: { data: detail } }
  } }
  const { vm } = view('./site/src/views/site.vue', {}, {}, { manager, $message: { error: e => warnings.push(e) } }, { '@/utils/index': app })
  await vm.del({ ...detail.site, ext: { k8s_app_name: 'team.previous' }, domain: [{ domain: 'a.example.org' }] })
  assert.match(warnings[0], /站点关联信息已变化/)
  const api = apiFor(group('team.php'))
  const env = view('./site/src/views/environment.vue', api, {}, { manager }, {
    '@/utils/index': { post: async () => ({ data: { data: { total: 0 } } }) }
  })
  await assert.rejects(env.vm.checkLanguage('team.php', { uid: 'old' }), /重建/)
})

for (const namespace of ['team', 'default']) {
  test('rendered manager, Nginx and cluster webhook in ' + namespace, async () => {
    const output = execFileSync('helm', ['template', 'demo', 'charts', '-n', namespace], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8', env: { ...process.env, KUBECONFIG: '/dev/null' }
    })
    const objects = require('yaml').parseAllDocuments(output).map(doc => doc.toJSON())
    const key = namespace === 'team' ? 'team.demo' : 'demo'
    const deployments = objects.filter(o => o.kind === 'Deployment')
    const services = objects.filter(o => o.kind === 'Service')
    assert.equal(deployments.length, 2)
    assert.equal(services.length, 2)
    const context = await managerFor(group(key, namespace, deployments.map(d => item(d.metadata.name, namespace))))
    for (const d of deployments) {
      assert.equal(d.metadata.labels[GROUP], key)
      assert.equal(d.metadata.annotations[GROUP], key)
      assert.equal(d.spec.template.metadata.labels[GROUP], key)
      assert.equal(d.spec.selector.matchLabels[GROUP], undefined)
      const svc = services.find(s => s.metadata.name === d.metadata.name)
      assert.equal(svc.metadata.labels[GROUP], key)
      assert.deepEqual(svc.spec.selector, d.spec.selector.matchLabels)
    }
    const env = deployments.find(d => d.metadata.name === context.manager).spec.template.spec.containers[0].env
    assert.equal(env.find(e => e.name === 'POD_NAMESPACE').valueFrom.fieldRef.fieldPath, 'metadata.namespace')
    assert.equal(env.find(e => e.name === 'K8S_APP_GROUP').value, key)
    const hook = objects.find(o => o.kind === 'MutatingWebhookConfiguration').webhooks[0]
    assert.equal(hook.objectSelector.matchLabels[owner], namespace)
    assert.deepEqual(hook.rules[0], { operations: ['DELETE'], apiGroups: ['w7panel.com'],
      apiVersions: ['v1alpha1'], resources: ['appgroups'], scope: 'Cluster' })
  })
}

test('release containing chart name uses the same PVC and full AppGroup label', async () => {
  const output = execFileSync('helm', ['template', 'demo-site-manager', 'charts', '-n', 'team'], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', env: { ...process.env, KUBECONFIG: '/dev/null' }
  })
  const objects = require('yaml').parseAllDocuments(output).map(doc => doc.toJSON())
  const deployments = objects.filter(o => o.kind === 'Deployment')
  const pvc = objects.find(o => o.kind === 'PersistentVolumeClaim')
  for (const deployment of deployments) {
    const volumes = deployment.spec.template.spec.volumes
    assert.equal(volumes.find(v => v.persistentVolumeClaim).persistentVolumeClaim.claimName, pvc.metadata.name)
  }
  const ctx = await managerFor(group('team.demo-site-manager', 'team', deployments.map(d => item(d.metadata.name))))
  assert.equal(ctx.manager, 'demo-site-manager')
  assert.equal(ctx.nginx, 'demo-site-manager-site-manager-nginx')
})
