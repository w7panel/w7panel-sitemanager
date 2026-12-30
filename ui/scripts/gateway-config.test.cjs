const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sourcePath = process.env.GATEWAY_SOURCE || path.join(__dirname, '../src/utils/gateway-config.js')
const runtimePath = process.env.RUNTIME_SOURCE || path.join(__dirname, '../src/utils/runtime-config.js')
function moduleURL(filename) {
  const text = fs.readFileSync(filename, 'utf8').replace(/(from\s+)(['"])(\.\/[^'"]+)\2/g, (_, from, quote, target) => from + JSON.stringify(moduleURL(path.resolve(path.dirname(filename), target + '.js'))))
  return 'data:text/javascript;base64,' + Buffer.from(text).toString('base64')
}
const runtimeURL = moduleURL(runtimePath)
const ingressPath = process.env.INGRESS_SOURCE || path.join(__dirname, '../src/utils/ingress-config.js')
const ingressURL = moduleURL(ingressPath)
const nginxPath = process.env.NGINX_UTIL_SOURCE || path.join(__dirname, '../src/utils/nginx-config.js')
const nginxURL = moduleURL(nginxPath)
const source = fs.readFileSync(sourcePath, 'utf8').replace("'./site-application'", JSON.stringify(moduleURL(path.join(path.dirname(sourcePath), 'site-application.js')))).replace("'./runtime-config'", JSON.stringify(runtimeURL)).replace("'./ingress-config'", JSON.stringify(ingressURL)).replace("'./nginx-config'", JSON.stringify(nginxURL)).replace("'./site-http'", JSON.stringify(moduleURL(path.join(path.dirname(sourcePath), 'site-http.js')))).replace("'./nginx-domain'", JSON.stringify(moduleURL(path.join(path.dirname(sourcePath), 'nginx-domain.js'))))
const modulePromise = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
const clone = v => JSON.parse(JSON.stringify(v))
const ANNOTATION = 'addon.w7panel.com/tradition-runtime-config'

async function harness({ initial = false, execError = false, ingressError = false } = {}) {
  const m = await modulePromise
  const enabled = { name: 'tradition-tool', image: 'custom-nginx:2', command: ['sh', '-c'], args: ["mkdir -p /www/server/nginx/conf.d\nnginx -g 'daemon off;'"], ports: [{ name: 'http', containerPort: 80 }], volumeMounts: [{ name: 'site-storage', mountPath: '/www/server/nginx', subPath: 'www/server/nginx' }] }
  const disabled = { name: 'tradition-tool', image: 'pause:3.10', volumeMounts: clone(enabled.volumeMounts) }
  const config = { applicationService: 'app', applicationPort: 9000, toolService: 'tool', toolPort: 8080 }
  const app = { metadata: { name: 'app', uid: 'app-uid', resourceVersion: '1', annotations: {
    [ANNOTATION]: JSON.stringify({ containers: { php: ['ports'] }, servicePorts: true }), 'meta.helm.sh/release-name': 'app', unrelated: 'keep'
  } } }
  const tool = { metadata: { name: 'tool', uid: 'tool-uid', resourceVersion: '2', generation: 1, annotations: { [m.GATEWAY_CONFIG]: JSON.stringify({ toolService: 'tool', toolPort: 8080 }), [m.GATEWAY_CONTAINERS]: JSON.stringify({ enabled, disabled }) } },
    spec: { replicas: 1, selector: { matchLabels: { app: 'tool' } }, template: { metadata: { labels: { app: 'tool' } }, spec: { containers: [clone(initial ? enabled : disabled)], volumes: [{ name: 'site-storage', persistentVolumeClaim: { claimName: 'shared' } }] } } },
    status: { observedGeneration: 1, updatedReplicas: 1, availableReplicas: 1 }
  }
  const ingress = { metadata: { name: 'app-route', resourceVersion: '3', annotations: { unrelated: 'keep', 'w7.cc/ingress-backends': JSON.stringify({ other: { name: 'other-proxy', port: { name: 'http' } } }) } }, spec: { rules: [{ host: 'app.test', http: { paths: [
    { path: '/', backend: { service: { name: initial ? 'tool' : 'app', port: { number: initial ? 8080 : 9000 } } } },
    { path: '/other', backend: { service: { name: 'other', port: { number: 7000 } } } }
  ] } }] } }
  const applicationService = { metadata: { name: 'app', namespace: 'default', labels: { 'w7panel.com/group-name': 'app' } }, spec: { ports: [{ port: 9000, protocol: 'TCP' }] } }
  const events = []
  const api = {
    get: async (url, options) => {
      if (url === '/apis/w7panel.com/v1alpha1/appgroups/app') return { data: {
        metadata: { name: 'app', labels: { 'w7panel.com/namespace': 'default' } },
        status: { network: { defaultDomain: 'https://app.test', domains: [] },
          runtime: { items: [{ kind: 'Deployment', name: 'app' }, { kind: 'Deployment', name: 'tool' }] } }
      } }
      if (url.endsWith('/deployments/app')) return { data: clone(app) }
      if (url.endsWith('/deployments/tool')) return { data: clone(tool) }
      if (url.endsWith('/services/app')) return { data: clone(applicationService) }
      if (url.includes('/services/')) return { data: { metadata: { name: 'tool', namespace: 'default', labels: { 'w7panel.com/group-name': 'app' } }, spec: { selector: { app: 'tool' }, ports: [{ port: 8080, targetPort: 'http' }] } } }
      if (url.endsWith('/ingresses')) return { data: { items: options.params.labelSelector === "w7panel.com/group-name=app" ? [clone(ingress)] : [] } }
      if (url.endsWith('/pods')) return { data: { items: [{ metadata: { name: 'new-pod' }, status: { phase: 'Running', containerStatuses: [{ name: 'tradition-tool', ready: true, state: { running: {} } }] } }] } }
      throw new Error('Unexpected GET ' + url)
    },
    patch: async (url, patches) => {
      const resource = url.endsWith('/app') ? app : url.endsWith('/tool') ? tool : ingress
      if (resource === ingress && ingressError) throw new Error('Ingress denied')
      for (const patch of patches) {
        const keys = patch.path.split('/').slice(1)
        const key = keys.pop()
        const parent = keys.reduce((obj, k) => obj[k], resource)
        if (patch.op === 'test') assert.equal(parent[key], patch.value)
        else parent[key] = clone(patch.value)
      }
      resource.metadata.resourceVersion = String(Number(resource.metadata.resourceVersion) + 1)
      if (resource === tool) { tool.metadata.generation++; tool.status.observedGeneration = tool.metadata.generation }
      events.push({ kind: resource === app ? 'marker' : resource === tool ? 'container' : 'ingress', resource: clone(resource) })
      return { data: clone(resource) }
    },
    exec: async (...args) => { events.push({ kind: 'validate', args }); if (execError) throw new Error('nginx invalid'); return { data: args[2].includes("printf 'EXISTING") ? 'EXISTING\n# existing' : '' } }
  }
  const controller = new m.GatewayController(api, { group: 'app', toolName: 'tool' })
  return { m, controller, api, app, tool, ingress, config, events, enabled, disabled, applicationService }
}

async function enable(h, content = '# confirmed config') {
  await h.controller.prepare()
  return h.controller.switch(true, content, { saveConfig: true })
}

test('gateway drafts work with only network status, a current site route, or no usable domain', async () => {
  const { controller, api } = await harness()
  assert.match((await controller.load()).initialNginxConfig, /server_name app\.test;/)
  controller.identity.hostname = 'renamed.test'
  assert.match((await controller.load()).initialNginxConfig, /server_name renamed\.test;/)
  delete controller.identity.hostname
  const get = api.get
  api.get = async (...args) => {
    const result = await get(...args)
    if (args[0].endsWith('/appgroups/app')) result.data.status.network = { defaultDomain: 'invalid' }
    return result
  }
  assert.match((await controller.load()).initialNginxConfig, /server_name _;/)
})

test('gateway checks new service bindings before changing containers', async () => {
  const { controller, api, events } = await harness()
  const get = api.get
  api.get = async (...args) => {
    const result = await get(...args)
    if (args[0].endsWith('/appgroups/app')) result.data.spec = { network: { domainTemplate: '*.example.com' } }
    return result
  }
  await assert.rejects(controller.prepare(), /应用组模板/)
  assert.deepEqual(events, [])
})

test('switching variants keeps current resource limits, including the temporary preparation container', async () => {
  const h = await harness()
  const limits = { cpu: '300m', memory: '128Mi' }
  h.tool.spec.template.spec.containers[0].resources = { limits }
  await enable(h)
  await h.controller.switch(false)
  const changed = h.events.filter(event => event.kind === 'container')
  assert.equal(changed.length, 3)
  for (const event of changed) assert.deepEqual(event.resource.spec.template.spec.containers[0].resources, { limits })
})

test('enabling validates before routing, preserves mounts and existing runtime selections', async () => {
  const h = await harness()
  await enable(h, 'server { listen 80; }')
  assert.deepEqual(h.events.map(e => e.kind), ['container', 'validate', 'validate', 'container', 'ingress'])
  assert.deepEqual(JSON.parse(h.app.metadata.annotations[ANNOTATION]), { containers: { php: ['ports'] }, servicePorts: true })
  assert.equal(h.app.metadata.annotations.unrelated, 'keep')
  assert.deepEqual(h.tool.spec.template.spec.containers[0], h.enabled)
  assert.deepEqual(JSON.parse(h.tool.metadata.annotations[ANNOTATION]), { containers: { 'tradition-tool': h.m.GATEWAY_RUNTIME_FIELDS }, servicePorts: true })
  assert.equal(h.tool.metadata.annotations['w7.cc/tradition-runtime-workload'], undefined)
  assert.equal(h.ingress.spec.rules[0].http.paths[0].backend.service.name, 'tool')
  assert.equal(h.ingress.spec.rules[0].http.paths[0].backend.service.port.number, 8080)
  assert.equal(h.ingress.spec.rules[0].http.paths[1].backend.service.name, 'other')
  assert.equal(h.ingress.metadata.annotations.unrelated, 'keep')
  assert.deepEqual(JSON.parse(h.ingress.metadata.annotations['addon.w7panel.com/ingress-backends']), {
    app: { name: 'tool', port: { number: 8080 } }, tool: { name: 'tool', port: { number: 8080 } }, other: { name: 'other-proxy', port: { name: 'http' } }
  })
  assert.equal(h.tool.spec.template.spec.volumes[0].persistentVolumeClaim.claimName, 'shared')
})

test('failed syntax validation never switches ingress or records an enabled override', async () => {
  const h = await harness({ execError: true })
  await assert.rejects(enable(h, '# invalid'), /nginx invalid/)
  assert.deepEqual(h.events.map(e => e.kind), ['container', 'validate'])
  assert.equal(JSON.parse(h.app.metadata.annotations[ANNOTATION]).gatewayEnabled, undefined)
  assert.equal(h.ingress.spec.rules[0].http.paths[0].backend.service.name, 'app')
})

test('disabling routes back first and preserves the pause container on the tool', async () => {
  const h = await harness({ initial: true })
  await h.controller.switch(false, '')
  assert.deepEqual(h.events.map(e => e.kind), ['ingress', 'container'])
  assert.equal(JSON.parse(h.app.metadata.annotations[ANNOTATION]).gatewayEnabled, undefined)
  assert.deepEqual(JSON.parse(h.tool.metadata.annotations[ANNOTATION]).containers['tradition-tool'], h.m.GATEWAY_RUNTIME_FIELDS)
  assert.deepEqual(h.tool.spec.template.spec.containers[0], h.disabled)
  assert.equal(h.ingress.spec.rules[0].http.paths[0].backend.service.name, 'app')
  assert.deepEqual(JSON.parse(h.ingress.metadata.annotations['addon.w7panel.com/ingress-backends']).tool, { name: 'app', port: { number: 9000 } })
})

test('partial ingress failure is visible and keeps the running gateway for retry', async () => {
  const h = await harness({ ingressError: true })
  await assert.rejects(enable(h, '# initial'), /部分配置已提交.*Ingress denied/)
  assert.equal(JSON.parse(h.app.metadata.annotations[ANNOTATION]).gatewayEnabled, undefined)
  assert.equal(JSON.parse(h.tool.metadata.annotations[ANNOTATION]).servicePorts, true)
  assert.deepEqual(h.tool.spec.template.spec.containers[0], h.enabled)
})

test('missing capability, invalid marker and absent direct port fail before writes', async () => {
  const h = await harness()
  const bad = clone(h.tool); delete bad.metadata.annotations[h.m.GATEWAY_CONFIG]
  assert.throws(() => h.m.gatewayConfig(h.app, bad), /请先升级 tradition-tool/)
  h.tool.metadata.annotations[ANNOTATION] = '{"servicePorts":"false"}'
  await assert.rejects(enable(h, '# initial'), /标记结构/)
  assert.equal(h.events.length, 0)
  assert.throws(() => h.m.gatewayIngressPatches([h.ingress], { ...h.config, applicationPort: 0 }, false), /没有可直接访问/)
})

test('an unbound application or gateway Service stops preparation before any writes', async () => {
  for (const name of ['app', 'tool']) {
    const h = await harness()
    const get = h.api.get
    h.api.get = (url, options) => url.endsWith('/services/' + name)
      ? { data: { metadata: { name, namespace: 'default' } } } : get(url, options)
    await assert.rejects(h.controller.prepare(), /Service .*归属不匹配/)
    assert.deepEqual(h.events, [])
  }
})

test('new Service is adopted by Helm and points to the gateway selector', async () => {
  const h = await harness()
  const get = h.api.get
  h.api.get = async (url, options) => { if (url.includes('/services/')) throw Object.assign(new Error('missing'), { response: { status: 404 } }); return get(url, options) }
  let body
  h.api.post = async (url, value) => { body = value }
  await enable(h, '# initial')
  assert.equal(body.metadata.annotations['meta.helm.sh/release-name'], 'app')
  assert.equal(body.metadata.ownerReferences[0].uid, 'tool-uid')
  assert.deepEqual(body.spec.selector, { app: 'tool' })
})


test('retrying an already running gateway repairs routing without replacing its container', async () => {
  const h = await harness({ initial: true })
  h.ingress.spec.rules[0].http.paths[0].backend.service = { name: 'app', port: { number: 9000 } }
  await h.controller.switch(true, '# existing')
  assert.deepEqual(h.events.map(e => e.kind), ['validate', 'container', 'ingress'])
})

test('a preparation shell is not mistaken for an active nginx gateway', async () => {
  const h = await harness({ initial: true })
  h.tool.spec.template.spec.containers[0].args = ['while :; do sleep 3600; done']
  assert.equal(h.m.gatewayConfig(h.app, h.tool).enabled, false)
})


test('an already selected target still records its upgrade override atomically', async () => {
  const h = await harness({ initial: true })
  const routes = h.m.gatewayIngressPatches([h.ingress], h.config, true)
  assert.equal(routes.length, 1)
  assert.deepEqual(routes[0].patch.map(p => p.path), ['/metadata/resourceVersion', '/metadata/annotations'])
})

test('invalid Ingress override prevents any gateway writes', async () => {
  const h = await harness()
  h.ingress.metadata.annotations['addon.w7panel.com/ingress-backends'] = '{"other":{"port":{}}}'
  await assert.rejects(enable(h, '# initial'), /转发保留标记结构/)
  assert.equal(h.events.length, 0)
})


test('missing config yields a default draft without writing files, creating Service or routing', async () => {
  const h = await harness()
  h.api.exec = async () => ({ data: 'MISSING\n' })
  const prepared = await h.controller.prepare()
  assert.equal(prepared.exists, false)
  assert.match(prepared.content, /server_name app\.test;/)
  assert.match(prepared.content, /proxy_pass http:\/\/app\.default\.svc\.cluster\.local:9000;/)
  assert.deepEqual(h.events.map(event => event.kind), ['container'])
  assert.equal(h.ingress.spec.rules[0].http.paths[0].backend.service.name, 'app')
})

test('tool capability and actual application Service are sufficient without parent metadata', async () => {
  const h = await harness()
  h.applicationService.spec.ports[0].port = 9100
  h.app.metadata.annotations[h.m.GATEWAY_CONFIG] = '# obsolete parent data must not be read'
  const state = await h.controller.load()
  assert.equal(state.config.applicationService, 'app')
  assert.equal(state.config.applicationPort, 9100)
  assert.equal(state.config.toolService, 'tool')
  assert.equal(state.config.toolPort, 8080)
  assert.equal(h.events.length, 0)
})

test('disabling targets the current application Service port', async () => {
  const h = await harness({ initial: true })
  h.applicationService.spec.ports[0].port = 9100
  await h.controller.switch(false)
  assert.deepEqual(h.ingress.spec.rules[0].http.paths[0].backend.service, { name: 'app', port: { number: 9100 } })
})

test('application Service query errors block writes, only 404 means absent', async () => {
  for (const status of [403, 500, 404]) {
    const h = await harness()
    const get = h.api.get
    h.api.get = async (url, options) => {
      if (url.endsWith('/services/app')) throw Object.assign(new Error('Service query failed'), { response: { status } })
      return get(url, options)
    }
    if (status === 404) {
      assert.equal((await h.controller.load()).config.applicationPort, 0)
      await assert.rejects(h.controller.switch(false), /没有可直接访问/)
    } else {
      await assert.rejects(h.controller.switch(true), /Service query failed/)
    }
    assert.equal(h.events.length, 0)
  }
})


test('tool runtime preservation is independent of the parent runtime marker', async () => {
  const h = await harness()
  h.app.metadata.annotations[ANNOTATION] = '# parent marker is unrelated'
  const original = clone(h.app)
  await enable(h)
  assert.deepEqual(h.app, original)
  assert.equal(JSON.parse(h.tool.metadata.annotations[ANNOTATION]).servicePorts, true)
})

test('a preserved nginx image and startup script remain recognized after chart defaults change', async () => {
  const h = await harness({ initial: true })
  const variants = JSON.parse(h.tool.metadata.annotations[h.m.GATEWAY_CONTAINERS])
  variants.enabled.image = 'custom-nginx:3'
  variants.enabled.args[0] = '# new publisher startup\n' + variants.enabled.args[0]
  h.tool.metadata.annotations[h.m.GATEWAY_CONTAINERS] = JSON.stringify(variants)
  assert.equal(h.m.gatewayConfig(h.app, h.tool).enabled, true)
  const before = clone(h.tool.spec.template.spec)
  await h.controller.switch(true)
  assert.deepEqual(h.tool.spec.template.spec, before)
})

test('a failed preparation does not retain the temporary waiting shell across upgrades', async () => {
  const h = await harness({ execError: true })
  h.tool.metadata.annotations[ANNOTATION] = JSON.stringify({ containers: { 'tradition-tool': h.m.GATEWAY_RUNTIME_FIELDS } })
  await assert.rejects(h.controller.prepare(), /nginx invalid/)
  assert.equal(JSON.parse(h.tool.metadata.annotations[ANNOTATION]).containers['tradition-tool'], undefined)
  assert.equal(h.controller.prepared, null)
})

test('preparation shows the exact existing file without saving, validating or routing', async () => {
  const h = await harness()
  const actual = '# actual stored config\n'
  h.api.exec = async (_container, _pod, command) => {
    assert.ok(!command.includes('nginx -t'))
    assert.ok(!command.includes('cat <<'))
    return { data: 'EXISTING\n' + actual }
  }
  const prepared = await h.controller.prepare()
  assert.equal(prepared.content, actual)
  assert.equal(prepared.exists, true)
  assert.deepEqual(h.events.map(event => event.kind), ['container'])
  assert.equal(h.m.gatewayConfig(h.app, h.tool).enabled, false)
  assert.equal(h.ingress.spec.rules[0].http.paths[0].backend.service.name, 'app')
})

test('an existing empty file is displayed as empty rather than replaced by a default', async () => {
  const h = await harness()
  h.api.exec = async () => ({ data: 'EXISTING\n' })
  const prepared = await h.controller.prepare()
  assert.equal(prepared.exists, true)
  assert.equal(prepared.content, '')
})

test('saving confirmed content validates before nginx startup and routing', async () => {
  const h = await harness()
  await h.controller.prepare()
  h.events.length = 0
  const commands = []
  h.api.exec = async (_container, _pod, command) => { commands.push(command); return { data: '' } }
  await h.controller.switch(true, '# confirmed by user', { saveConfig: true })
  assert.equal(commands.length, 1)
  assert.ok(commands[0].includes('# confirmed by user'))
  assert.ok(commands[0].includes('"$TMP_DIR/backup"'))
  assert.deepEqual(h.events.map(event => event.kind), ['container', 'ingress'])
  assert.deepEqual(h.tool.spec.template.spec.containers[0], h.enabled)
  assert.equal(h.controller.prepared, null)
})

test('repeated syntax failures allow editing again without touching routes or starting nginx', async () => {
  const h = await harness()
  await h.controller.prepare()
  h.events.length = 0
  h.api.exec = async () => ({ data: 'W7_NGINX_VALIDATION_FAILED\nnginx: unexpected "}"\n' })
  for (const content of ['# invalid', '# still invalid']) {
    await assert.rejects(h.controller.switch(true, content, { saveConfig: true }), error =>
      error.nginxValidationFailed && !error.nginxConfigSaved && /unexpected/.test(error.message))
  }
  assert.deepEqual(h.events, [])
  assert.ok(h.controller.prepared)
  assert.equal(h.m.gatewayConfig(h.app, h.tool).enabled, false)
})

test('read errors and unexpected output never allow saving or switching routes', async () => {
  for (const response of [null, '']) {
    const h = await harness()
    h.api.exec = async () => { if (response === null) throw new Error('read denied'); return { data: response } }
    await assert.rejects(h.controller.prepare(), /read denied|读取结果不正确/)
    assert.equal(h.controller.prepared, null)
    await assert.rejects(h.controller.switch(true, '# replacement', { saveConfig: true }), /请先读取/)
    assert.equal(h.events.some(event => event.kind === 'ingress'), false)
  }
})

test('enabling requires a preceding preparation and a nonempty explicit submission', async () => {
  const h = await harness()
  await assert.rejects(h.controller.switch(true), /请先读取/)
  await assert.rejects(h.controller.switch(true, '# replacement', { saveConfig: true }), /请先读取/)
  assert.equal(h.events.length, 0)
  await h.controller.prepare()
  await assert.rejects(h.controller.switch(true, '  ', { saveConfig: true }), /不能为空/)
  assert.equal(h.events.some(event => event.kind === 'ingress'), false)
})

test('concurrent tool replacement invalidates the prepared configuration', async () => {
  const h = await harness()
  await h.controller.prepare()
  h.tool.metadata.uid = 'replacement-tool'
  await assert.rejects(h.controller.switch(true, '# confirmed', { saveConfig: true }), error => error.nginxPreparationRequired)
  assert.equal(h.events.some(event => event.kind === 'ingress'), false)
})

test('a routing failure after saving can retry without rewriting the file', async () => {
  const h = await harness({ ingressError: true })
  await h.controller.prepare()
  await assert.rejects(h.controller.switch(true, '# confirmed', { saveConfig: true }), error =>
    error.nginxConfigSaved && /Ingress denied/.test(error.message))
  assert.equal(h.m.gatewayConfig(h.app, h.tool).enabled, true)
  h.api.exec = async (_container, _pod, command) => {
    assert.ok(command.includes('nginx -t'))
    assert.ok(!command.includes('cat <<'))
    return { data: '' }
  }
  await assert.rejects(h.controller.switch(true), /Ingress denied/)
})

test('Ingress reads and patches use the panel Kubernetes proxy', () => {
  let intercept
  const panelPath = process.env.PANEL_SOURCE || path.join(__dirname, '../src/utils/panel.js')
  const source = fs.readFileSync(panelPath, 'utf8').replace(/^import .*$/gm, '').replace('export default panelAxios', 'return panelAxios').replace(/^export function /gm, 'function ')
  new Function('axios', 'window', 'localStorage', source)({ create: () => ({
    interceptors: { request: { use: handler => { intercept = handler } } }
  }) }, {}, { getItem: () => '' })
  for (const method of ['get', 'patch']) {
    const request = intercept({ method, url: '/apis/networking.k8s.io/v1/namespaces/default/ingresses', headers: {} })
    assert.equal(request.url, '/k8s-proxy/apis/networking.k8s.io/v1/namespaces/default/ingresses')
  }
  assert.equal(intercept({ url: '/panel-api/v1/exec2' }).url, '/panel-api/v1/exec2')
})


test('reopening a gateway preserves domains in separate custom server blocks', async () => {
  const h = await harness()
  const content = 'server { listen 80; server_name app.test; location / { proxy_pass http://main:8080; } }\nserver { listen 80; server_name api.test; location / { proxy_pass http://api:9000; } }'
  h.ingress.spec.rules.push({ host: 'api.test', http: { paths: [{ path: '/', backend: { service: { name: 'app', port: { number: 9000 } } } }] } })
  h.api.exec = async (...args) => {
    h.events.push({ kind: 'validate', args })
    return { data: args[2].includes("printf 'EXISTING") ? 'EXISTING\n' + content : '' }
  }
  const prepared = await h.controller.prepare()
  assert.equal(prepared.content, content)
  await h.controller.switch(true, prepared.content, { saveConfig: true })
  const { saveNginxConfigCommand } = await import(nginxURL)
  const expected = saveNginxConfigCommand(content, 'app.conf', { allowCreate: true })
  assert(h.events.some(event => event.kind === 'validate' && event.args[2] === expected))
  assert.equal(h.tool.spec.template.spec.containers[0].image, h.enabled.image)
})
