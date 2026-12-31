const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sourcePath = process.env.RUNTIME_SOURCE || path.join(__dirname, '../src/utils/runtime-config.js')
const componentPath = process.env.RUNTIME_COMPONENT || path.join(__dirname, '../src/views/runtime-config.vue')
const modulePromise = import('data:text/javascript;base64,' + fs.readFileSync(sourcePath).toString('base64'))
const clone = value => JSON.parse(JSON.stringify(value))
const deployment = {
  metadata: { name: 'php-app', namespace: 'default', uid: 'app-uid', resourceVersion: '10', annotations: { 'meta.helm.sh/release-name': 'release-app', unrelated: 'keep' } },
  spec: { replicas: 1, selector: { matchLabels: { app: 'php-app' } }, template: { metadata: { annotations: {} }, spec: { containers: [
    { name: 'php', image: 'php:8.2-fpm', command: ['php-fpm'], args: ['-F'], env: [{ name: 'IMAGE_VERSION', value: '8.2' }, { name: 'OTHER', value: 'keep' }], ports: [{ name: 'fastcgi', containerPort: 9000, protocol: 'TCP' }], readinessProbe: { tcpSocket: { port: 9000 } } },
    { name: 'sidecar', image: 'helper:1' }
  ] } } }
}
const service = { metadata: { name: 'php-app', namespace: 'default', labels: { 'w7panel.com/group-name': 'group-app' }, resourceVersion: '20' }, spec: { type: 'ClusterIP', clusterIP: '10.0.0.1', selector: { app: 'php-app' }, ports: [{ name: 'fastcgi', port: 9000, targetPort: 9000, protocol: 'TCP' }] } }
async function draftFor(dep = deployment, svc = service) {
  const m = await modulePromise
  return { containerName: 'php', command: [...(dep.spec.template.spec.containers[0].command || [])], args: [...(dep.spec.template.spec.containers[0].args || [])], ports: m.portRows(dep.spec.template.spec.containers[0], svc), image: '', version: '8.2' }
}

test('unchanged form does not write resources or expose previously private ports', async () => {
  const m = await modulePromise
  assert.deepEqual(m.buildRuntimePlan(deployment, service, await draftFor()).changes, [])
  assert.deepEqual(m.buildRuntimePlan(deployment, null, await draftFor(deployment, null)).changes, [])
})
test('command and args accept exact arrays and empty arrays, preserve other selections', async () => {
  const m = await modulePromise
  const dep = clone(deployment)
  dep.metadata.annotations[m.RUNTIME_CONFIG] = JSON.stringify({ containers: { sidecar: ['args'] }, servicePorts: true })
  const draft = await draftFor(dep); draft.command = []; draft.args = ['a b', '$(literal)']
  const plan = m.buildRuntimePlan(dep, service, draft)
  assert.deepEqual(plan.next.command, [])
  assert.deepEqual(plan.next.args, ['a b', '$(literal)'])
  assert.deepEqual(plan.selection.containers.sidecar, ['args'])
  assert.deepEqual(plan.selection.containers.php, ['command', 'args'])
  assert.equal(plan.serviceChanged, false)
})
test('invalid command and malformed markers are rejected before writes', async () => {
  const m = await modulePromise
  for (const command of ['php-fpm -F', { bad: true }, [3], null]) {
    const draft = await draftFor(); draft.command = command
    assert.throws(() => m.buildRuntimePlan(deployment, service, draft), /字符串数组/)
  }
  for (const value of ['{', '[]', '{"servicePorts":"true"}', '{"containers":{"php":"args"}}', '{"containers":{"php":["unknown"]}}']) {
    const dep = clone(deployment); dep.metadata.annotations[m.RUNTIME_CONFIG] = value
    assert.throws(() => m.readSelection(dep))
  }
})
test('container port changes keep service endpoint stable and update numeric probes', async () => {
  const m = await modulePromise; const draft = await draftFor(); draft.ports[0].containerPort = 9100
  const plan = m.buildRuntimePlan(deployment, service, draft)
  assert.equal(plan.next.ports[0].containerPort, 9100)
  assert.equal(plan.servicePorts[0].port, 9000)
  assert.equal(plan.servicePorts[0].targetPort, 'fastcgi')
  assert.equal(plan.next.readinessProbe.tcpSocket.port, 9100)
  assert.equal(plan.selection.servicePorts, true)
  assert.deepEqual(plan.selection.containers.php, ['ports', 'readinessProbe'])
})
test('named service targets and probes remain stable', async () => {
  const m = await modulePromise; const dep = clone(deployment); const svc = clone(service)
  dep.spec.template.spec.containers[0].readinessProbe.tcpSocket.port = 'fastcgi'
  svc.spec.ports[0].targetPort = 'fastcgi'
  const draft = await draftFor(dep, svc); draft.ports[0].containerPort = 9100
  const plan = m.buildRuntimePlan(dep, svc, draft)
  assert.equal(plan.next.readinessProbe.tcpSocket.port, 'fastcgi')
  assert.equal(plan.servicePorts[0].targetPort, 'fastcgi')
})
test('adding first port creates a service with Helm metadata and workload owner', async () => {
  const m = await modulePromise; const dep = clone(deployment)
  delete dep.spec.template.spec.containers[0].ports
  delete dep.spec.template.spec.containers[0].readinessProbe
  const draft = await draftFor(dep, null)
  draft.ports.push({ name: 'http', containerPort: 8080, servicePort: 80, protocol: 'TCP' })
  const plan = m.buildRuntimePlan(dep, null, draft)
  const body = m.serviceBody(dep, null, plan, 'group-app')
  assert.equal(body.metadata.name, 'php-app')
  assert.equal(body.metadata.annotations['meta.helm.sh/release-name'], 'release-app')
  assert.equal(body.metadata.annotations['meta.helm.sh/release-namespace'], 'default')
  assert.equal(body.metadata.labels['app.kubernetes.io/managed-by'], 'Helm')
  assert.deepEqual(body.metadata.ownerReferences, [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'php-app', uid: 'app-uid' }])
  assert.deepEqual(body.spec.selector, { app: 'php-app' })
  assert.deepEqual(plan.servicePorts, [{ name: 'http', port: 80, targetPort: 'http', protocol: 'TCP' }])
})
test('changing a previously private port creates its Service mapping', async () => {
  const m = await modulePromise; const draft = await draftFor(deployment, null); draft.ports[0].containerPort = 9100; draft.ports[0].servicePort = 9100
  const plan = m.buildRuntimePlan(deployment, null, draft)
  assert.equal(plan.portsChanged, true)
  assert.equal(plan.serviceChanged, true)
  assert.equal(plan.selection.servicePorts, true)
  assert.deepEqual(plan.selection.containers.php, ['ports', 'readinessProbe'])
  assert.equal(plan.servicePorts[0].port, 9100)
})
test('port validation rejects invalid numbers, collisions, deletions and route-breaking edits', async () => {
  const m = await modulePromise
  for (const number of [0, 65536, 1.5, '', 'x']) {
    const draft = await draftFor(); draft.ports[0].containerPort = number
    assert.throws(() => m.buildRuntimePlan(deployment, service, draft), /端口/)
  }
  const removed = await draftFor(); removed.ports = []
  assert.throws(() => m.buildRuntimePlan(deployment, service, removed), /删除/)
  const renamed = await draftFor(); renamed.ports[0].name = 'renamed'
  assert.throws(() => m.buildRuntimePlan(deployment, service, renamed), /名称和协议/)
  const endpoint = await draftFor(); endpoint.ports[0].servicePort = 8000; endpoint.ports[0].containerPort = 9100
  assert.throws(() => m.buildRuntimePlan(deployment, service, endpoint), /Service 端口不能修改/)
  const duplicate = await draftFor(); duplicate.ports.push({ name: 'fastcgi', containerPort: 8080, servicePort: 80, protocol: 'TCP' })
  assert.throws(() => m.buildRuntimePlan(deployment, service, duplicate), /不能重复/)
})
test('unrelated mappings and allocated service fields are preserved', async () => {
  const m = await modulePromise; const svc = clone(service)
  svc.spec.ports[0].nodePort = 30090
  svc.spec.ports.push({ name: 'metrics', port: 9090, targetPort: 9090, protocol: 'TCP' })
  const draft = await draftFor(deployment, svc); draft.ports[0].containerPort = 9100
  const plan = m.buildRuntimePlan(deployment, svc, draft)
  assert.deepEqual(plan.servicePorts[1], svc.spec.ports[1])
  assert.equal(plan.servicePorts[0].nodePort, 30090)
  const body = m.serviceBody(deployment, svc, plan, 'group-app')
  assert.equal(body.spec.clusterIP, '10.0.0.1')
})
test('version updates preserve unrelated env and always supply IMAGE_VERSION', async () => {
  const m = await modulePromise; const draft = await draftFor(); draft.image = 'php:8.3-fpm'; draft.version = '8.3'
  const dep = clone(deployment); dep.spec.template.spec.containers[0].env = [{ name: 'OTHER', value: 'keep' }]
  const plan = m.buildRuntimePlan(dep, service, draft)
  assert.deepEqual(plan.next.env, [{ name: 'OTHER', value: 'keep' }, { name: 'IMAGE_VERSION', value: '8.3' }])
  assert.equal(plan.next.image, 'php:8.3-fpm')
})
test('patches use resourceVersion preconditions and preserve other containers', async () => {
  const m = await modulePromise; const draft = await draftFor(); draft.command = []
  const plan = m.buildRuntimePlan(deployment, service, draft)
  const patch = m.deploymentPatch(deployment, plan)
  assert.deepEqual(patch[0], { op: 'test', path: '/metadata/resourceVersion', value: '10' })
  assert.deepEqual(patch.find(op => op.path === '/spec/template/spec/containers').value[1], deployment.spec.template.spec.containers[1])
  assert.equal(patch.find(op => op.path === '/metadata/annotations').value.unrelated, 'keep')
  const svcPatch = m.servicePatch(service, m.serviceBody(deployment, service, plan, 'group-app'))
  assert.equal(svcPatch[0].value, '20')
  assert.equal(svcPatch.some(op => op.path === '/spec/clusterIP'), false)
})
test('custom exec probes prevent automatic port changes', async () => {
  const m = await modulePromise; const dep = clone(deployment)
  dep.spec.template.spec.containers[0].readinessProbe = { exec: { command: ['check-port'] } }
  const draft = await draftFor(dep); draft.ports[0].containerPort = 9100
  assert.throws(() => m.buildRuntimePlan(dep, service, draft), /自定义命令探针/)
})

async function componentHarness(api) {
  const m = await modulePromise
  const source = fs.readFileSync(componentPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^import .*$/gm, '').replace('export default', 'return')
  const { readSiteService } = await import('data:text/javascript;base64,' + fs.readFileSync(path.join(path.dirname(sourcePath), 'site-application.js')).toString('base64'))
  const helpers = ['ROOTFS_ANNOTATION', 'rootfsAnnotationKeys', 'startupDraft', 'resolveStartup', 'portRows', 'runtimePortDraft', 'buildRuntimePlan', 'deploymentPatch', 'serviceBody', 'servicePatch']
  const component = new Function('DomainConfig', 'panelAxios', 'ElMessageBox', 'readSiteService', ...helpers, source)({}, api, { confirm: async () => {} }, readSiteService, ...helpers.map(key => m[key]))
  const context = { directory: null, group: 'group-app', release: 'release-app', namespace: 'default', ownerNamespace: 'default' }
  const ctx = { ...component.data(), ...component.methods, context, $refs: {}, $emit() {}, paths: { deployments: '/deployments', services: '/services' }, release: 'release-app', $message: { error() {}, info() {}, success() {} } }
  ctx.deployment = clone(deployment); ctx.service = clone(service); ctx.loadError = ''; ctx.containerName = 'php'
  ctx.startup = m.startupDraft(deployment.spec.template.spec.containers[0]); ctx.ports = m.portRows(deployment.spec.template.spec.containers[0], service)
  ctx.ports[0].containerPort = 9100
  ctx.versionChanged = false; ctx.appGroupName = () => 'group-app'; ctx.workloadName = 'php-app'
  ctx.waitForRollout = async () => deployment; ctx.loadApplication = async () => {}
  return ctx
}
test('partial Service failure is explicit and does not run cleanup or report success', async () => {
  let patchCount = 0; let success = false; let cleanup = false
  const ctx = await componentHarness({ get: async url => ({ data: url.includes('/services/') ? clone(service) : clone(deployment) }), patch: async url => {
    patchCount++
    if (url.includes('/services/')) throw new Error('service denied')
    return { data: clone(deployment) }
  } })
  ctx.$message.success = () => { success = true }; ctx.cleanupOldRootfs = async () => { cleanup = true }
  await ctx.saveRuntime()
  assert.equal(patchCount, 2); assert.equal(success, false); assert.equal(cleanup, false)
  assert.match(ctx.saveError, /Service 未确认更新成功/)
  assert.equal(ctx.saving, false)
})
test('a same-name Service created during confirmation stops the save before any changes', async () => {
  let writes = 0
  const conflict = clone(service)
  delete conflict.metadata.labels
  const ctx = await componentHarness({
    get: async url => ({ data: url.includes('/services/') ? conflict : clone(deployment) }),
    patch: async () => { writes++ }
  })
  ctx.service = null
  await ctx.saveRuntime()
  assert.equal(writes, 0)
  assert.match(ctx.saveError, /归属不匹配/)
})
test('concurrent workload edit is rejected before any writes', async () => {
  let writes = 0
  const latest = clone(deployment); latest.metadata.resourceVersion = '11'
  const ctx = await componentHarness({ get: async () => ({ data: latest }), patch: async () => { writes++; return { data: deployment } } })
  await ctx.saveRuntime()
  assert.equal(writes, 0); assert.match(ctx.saveError, /其他操作更新/)
})
test('successful command/port save does not clean version directories', async () => {
  let cleaned = false; let success = false
  const ctx = await componentHarness({ get: async url => ({ data: url.includes('/services/') ? clone(service) : clone(deployment) }), patch: async () => ({ data: clone(deployment) }) })
  ctx.cleanupOldRootfs = async () => { cleaned = true }; ctx.$message.success = () => { success = true }
  await ctx.saveRuntime()
  assert.equal(success, true); assert.equal(cleaned, false); assert.equal(ctx.loadError, '')
})

test('refresh after partial Service failure can repair stale numeric targets', async () => {
  const m = await modulePromise; const dep = clone(deployment)
  dep.spec.template.spec.containers[0].ports[0].containerPort = 9100
  dep.spec.template.spec.containers[0].readinessProbe.tcpSocket.port = 9100
  dep.metadata.annotations[m.RUNTIME_CONFIG] = JSON.stringify({ containers: { php: ['ports', 'readinessProbe'] }, servicePorts: true })
  const plan = m.buildRuntimePlan(dep, service, await draftFor(dep, service))
  assert.equal(plan.serviceChanged, true)
  assert.equal(plan.servicePorts[0].port, 9000)
  assert.equal(plan.servicePorts[0].targetPort, 'fastcgi')
})
test('refresh after failed Service creation retains creation intent in the marker', async () => {
  const m = await modulePromise; const dep = clone(deployment)
  dep.metadata.annotations[m.RUNTIME_CONFIG] = JSON.stringify({ containers: { php: ['ports'] }, servicePorts: true })
  const plan = m.buildRuntimePlan(dep, null, await draftFor(dep, null))
  assert.equal(plan.serviceChanged, true)
  assert.equal(plan.servicePorts[0].port, 9000)
})

test('rootfs version changes affect only the selected container', async () => {
  const ctx = await componentHarness({})
  const raw = [{ name: 'php', path: 'www/release-app/server/system/8.2' }, { name: 'sidecar', path: 'www/server/group-app/helper-1/system' }]
  const annotations = { 'sysrunc.io/rootfs-rw-layer': JSON.stringify(raw) }
  const entries = JSON.parse(ctx.updateRootfsPath(annotations, '8.3')['sysrunc.io/rootfs-rw-layer'])
  assert.equal(entries[0].path, 'www/release-app/server/system/8.3')
  assert.equal(entries[1].path, raw[1].path)
})

test('legacy rootfs saves keep the original key and fields on the Pod or AppGroup fallback', async () => {
  const legacy = 'sysbox/rootfs-rw-layer'
  const current = 'sysrunc.io/rootfs-rw-layer'
  const layer = { name: 'php', volumeName: 'site-storage', path: 'www/release-app/server/system/8.2', persistentSpecialMounts: true }
  const helper = { name: 'sidecar', volumeName: 'data', path: 'helper/rootfs' }
  const original = JSON.stringify([layer, helper])
  for (const fromGroup of [false, true]) {
    let patch, cleanup
    const dep = clone(deployment)
    const annotations = dep.spec.template.metadata.annotations
    annotations.unrelated = 'keep'
    if (!fromGroup) annotations[legacy] = original
    const ctx = await componentHarness({
      get: async () => ({ data: clone(dep) }),
      patch: async (_, body) => { patch = body; return { data: clone(dep) } }
    })
    ctx.deployment = dep
    ctx.appGroup = { metadata: { annotations: fromGroup ? { [legacy]: original } : { [current]: '[]' } } }
    ctx.ports[0].containerPort = 9000
    ctx.versionChanged = true
    ctx.versions = ['8.2', '8.3']
    ctx.selectedVersion = '8.3'
    ctx.imageTemplate = 'php:{version}-fpm'
    ctx.systemDiskPaths = [layer.path]
    ctx.cleanupOldRootfs = async entries => { cleanup = entries }
    await ctx.saveRuntime()
    assert.equal(ctx.saveError, '')
    const saved = patch.find(op => op.path === '/spec/template/metadata/annotations').value
    assert.equal(saved.unrelated, 'keep')
    assert.equal(saved[current], undefined)
    assert.deepEqual(JSON.parse(saved[legacy]), [{ ...layer, path: 'www/release-app/server/system/8.3' }, helper])
    assert.deepEqual(cleanup, fromGroup ? [] : [layer, helper])
    assert.equal(annotations[legacy], fromGroup ? undefined : original)
  }
})

test('startup form shows a plain command and preserves untouched argv exactly', async () => {
  const m = await modulePromise
  const original = { command: ['php-fpm'], args: ['-F', 'a b', "it's literal"] }
  const draft = m.startupDraft(original)
  assert.equal(draft.mode, 'custom')
  assert.equal(draft.text, `php-fpm -F 'a b' 'it'"'"'s literal'`)
  assert.deepEqual(m.resolveStartup(draft), original)
})
test('shell startup is displayed as the script and existing shell options survive edits', async () => {
  const m = await modulePromise
  const original = { command: ['/bin/bash', '-lc'], args: ['php-fpm -F && echo done'] }
  const draft = m.startupDraft(original)
  assert.equal(draft.text, original.args[0])
  assert.deepEqual(m.resolveStartup(draft), original)
  draft.text = 'npm run start'
  assert.deepEqual(m.resolveStartup(draft), { command: ['/bin/bash', '-lc'], args: ['npm run start'] })
})
test('new custom command needs no JSON and is executed by the container shell', async () => {
  const m = await modulePromise
  const draft = m.startupDraft({})
  draft.mode = 'custom'; draft.text = 'php-fpm -F && echo ready'
  assert.deepEqual(m.resolveStartup(draft), { command: ['/bin/sh', '-c'], args: ['php-fpm -F && echo ready'] })
})
test('default startup explicitly clears command and args; empty custom input is rejected', async () => {
  const m = await modulePromise
  const draft = m.startupDraft({ command: ['php-fpm'], args: ['-F'] })
  draft.mode = 'default'
  assert.deepEqual(m.resolveStartup(draft), { command: [], args: [] })
  draft.mode = 'custom'; draft.text = ' '
  assert.throws(() => m.resolveStartup(draft), /完整的启动命令/)
})
test('args-only overrides retain the image entrypoint when the startup form is untouched', async () => {
  const m = await modulePromise
  const draft = m.startupDraft({ args: ['--port', '8080'] })
  assert.equal(draft.inheritedArgs, '--port 8080')
  assert.deepEqual(m.resolveStartup(draft), { command: [], args: ['--port', '8080'] })
  draft.text = 'server --port 9100'
  assert.deepEqual(m.resolveStartup(draft), { command: ['/bin/sh', '-c'], args: ['server --port 9100'] })
})

test('editing only a shell script preserves command and args together', async () => {
  const m = await modulePromise; const dep = clone(deployment)
  dep.spec.template.spec.containers[0].command = ['/bin/sh', '-c']
  dep.spec.template.spec.containers[0].args = ['php-fpm -F']
  const startup = m.startupDraft(dep.spec.template.spec.containers[0])
  startup.text = 'php-fpm -R'
  const resolved = m.resolveStartup(startup)
  const draft = await draftFor(dep)
  draft.command = resolved.command; draft.args = resolved.args
  const plan = m.buildRuntimePlan(dep, service, draft)
  assert.deepEqual(plan.selection.containers.php, ['command', 'args'])
  assert.deepEqual(plan.next.command, ['/bin/sh', '-c'])
  assert.deepEqual(plan.next.args, ['php-fpm -R'])
})
test('default startup preserves both cleared fields even if one was already empty', async () => {
  const m = await modulePromise
  for (const original of [
    { command: ['php-fpm'], args: [] },
    { command: [], args: ['-F'] },
  ]) {
    const dep = clone(deployment)
    Object.assign(dep.spec.template.spec.containers[0], original)
    const startup = m.startupDraft(original); startup.mode = 'default'
    const resolved = m.resolveStartup(startup)
    const draft = await draftFor(dep)
    draft.command = resolved.command; draft.args = resolved.args
    const plan = m.buildRuntimePlan(dep, service, draft)
    assert.deepEqual(plan.selection.containers.php, ['command', 'args'])
    assert.deepEqual(plan.next.command, [])
    assert.deepEqual(plan.next.args, [])
  }
})
test('editing only executable freezes its unchanged args; unrelated edits do not freeze startup', async () => {
  const m = await modulePromise
  const draft = await draftFor(); draft.command = ['custom-fpm']
  const plan = m.buildRuntimePlan(deployment, service, draft)
  assert.deepEqual(plan.selection.containers.php, ['command', 'args'])
  assert.deepEqual(plan.next.args, ['-F'])
  const versionDraft = await draftFor(); versionDraft.image = 'php:8.3-fpm'; versionDraft.version = '8.3'
  const versionPlan = m.buildRuntimePlan(deployment, service, versionDraft)
  assert.equal(versionPlan.selection.containers, undefined)
})


test('runtime form always targets the main container instead of a previously selected sidecar', async () => {
  const ctx = await componentHarness({})
  ctx.imageTemplate = 'php:{version}-fpm'
  ctx.containerName = 'sidecar'
  ctx.resetDraft()
  assert.equal(ctx.containerName, 'php')
  assert.equal(ctx.currentImage, 'php:8.2-fpm')
  assert.equal(ctx.selectedVersion, '8.2')
  assert.deepEqual(ctx.startup.originalCommand, ['php-fpm'])
  assert.equal(ctx.ports[0].containerPort, 9000)
  assert.deepEqual(ctx.deployment.spec.template.spec.containers[1], deployment.spec.template.spec.containers[1])
})

test('first TCP listener uses Service port 80 while preserving container port and other mappings', async () => {
  const m = await modulePromise
  const dep = clone(deployment)
  delete dep.spec.template.spec.containers[0].ports
  delete dep.spec.template.spec.containers[0].readinessProbe
  const rows = [{ name: 'web', containerPort: 8080, protocol: 'TCP', mapped: false }]
  const draft = await draftFor(dep, null)
  draft.ports = m.runtimePortDraft(rows, null)
  const plan = m.buildRuntimePlan(dep, null, draft)
  assert.equal(plan.next.ports[0].containerPort, 8080)
  assert.deepEqual(plan.servicePorts, [{ name: 'web', port: 80, targetPort: 'web', protocol: 'TCP' }])
  assert.equal(m.runtimePortDraft(rows, { spec: { ports: [] } })[0].servicePort, 80)
  assert.equal(m.runtimePortDraft(rows, service)[0].servicePort, 8080)
  const mapped = [{ ...rows[0], mapped: true, servicePort: 9000 }]
  assert.equal(m.runtimePortDraft(mapped, service)[0].servicePort, 9000)
  const multiple = m.runtimePortDraft([
    { name: 'dns', containerPort: 5353, protocol: 'UDP' }, ...rows,
    { name: 'metrics', containerPort: 9090, protocol: 'TCP' }
  ], null)
  assert.deepEqual(multiple.map(row => row.servicePort), [5353, 80, 9090])
})
