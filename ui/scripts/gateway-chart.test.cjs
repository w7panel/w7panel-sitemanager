const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const yaml = require('yaml')
const chart = process.env.GATEWAY_CHART || path.join(__dirname, '../../charts')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-chart-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.cpSync(chart, dir, { recursive: true })
  const file = path.join(dir, 'templates/_helpers.tpl')
  const helpers = fs.readFileSync(file, 'utf8')
    .replaceAll('lookup "apps/v1" "Deployment" .Release.Namespace (include "tradition-tool.fullname" .)', '.Values.fixtureTool')
    .replaceAll('lookup "v1" "Service" .Release.Namespace (include "tradition-tool.fullname" .)', '.Values.fixtureService')
  fs.writeFileSync(file, helpers)
  return (values, success = true, release = 'sample', namespace = 'default') => {
    const valueFile = path.join(dir, 'fixture.yaml')
    fs.writeFileSync(valueFile, yaml.stringify({ PVC_NAME: 'shared-pvc', DOMAIN_URL: 'site.example.com', ...values }))
    const result = spawnSync('helm', ['template', release, dir, '-n', namespace, '-f', valueFile], { encoding: 'utf8' })
    if (!success) { assert.notEqual(result.status, 0); return result.stderr }
    assert.equal(result.status, 0, result.stderr)
    return yaml.parseAllDocuments(result.stdout).map(doc => doc.toJSON()).filter(Boolean)
  }
}
const key = 'addon.w7panel.com/tradition-runtime-config'
const fields = ['image', 'imagePullPolicy', 'command', 'args', 'ports', 'env']

test('gateway and pause retain the explicit limits for a quota-managed application', t => {
  const render = fixture(t)
  const resources = { limits: { cpu: '250m', memory: '64Mi' } }
  const podAnnotations = { 'kubernetes.io/ingress-bandwidth': '2M', 'kubernetes.io/egress-bandwidth': '3M' }
  for (const gatewayEnabled of [true, false]) {
    const dep = render({ resources, podAnnotations, gatewayEnabled }, true, 'demo', 'team').find(item => item.kind === 'Deployment')
    assert.equal(dep.metadata.annotations['w7panel.com/group-name'], 'team.demo')
    assert.deepEqual(dep.spec.template.spec.containers[0].resources, resources)
    for (const [key, value] of Object.entries(podAnnotations)) assert.equal(dep.spec.template.metadata.annotations[key], value)
  }
})

const runtime = container => ({ metadata: { annotations: { [key]: JSON.stringify({ containers: { 'tradition-tool': fields }, servicePorts: true }) } }, spec: { template: { spec: { containers: [container] } } } })
const service = { spec: { type: 'NodePort', ports: [{ name: 'http', port: 8080, targetPort: 'http', protocol: 'TCP', nodePort: 30080 }] } }

test('tool chart follows publisher defaults without a runtime override', t => {
  const render = fixture(t)
  for (const [value, expected] of [[false, 'registry.k8s.io/pause:3.10'], ['TRUE', 'nginx:latest']]) {
    const documents = render({ gatewayEnabled: value })
    const dep = documents.find(doc => doc.kind === 'Deployment')
    assert.equal(dep.spec.template.spec.containers[0].image, expected)
    assert.deepEqual(JSON.parse(dep.metadata.annotations['w7.cc/tradition-gateway']), { toolService: dep.metadata.name, toolPort: 80 })
  }
})

test('nginx, pause and gateway switch configurations mount only the current site', t => {
  const render = fixture(t)
  for (const domain of ['site.example.com', 'other.example.com']) {
    for (const gatewayEnabled of [true, false]) {
      const dep = render({ DOMAIN_URL: domain, gatewayEnabled }).find(doc => doc.kind === 'Deployment')
      const variants = JSON.parse(dep.metadata.annotations['w7.cc/tradition-gateway-containers'])
      for (const container of [dep.spec.template.spec.containers[0], variants.enabled, variants.disabled]) {
        assert.deepEqual(container.volumeMounts, [
          { name: 'site-storage', mountPath: '/www/server/nginx', subPath: 'www/sample/server/nginx' },
          { name: 'site-storage', mountPath: '/www/wwwroot', subPath: 'www/sample/wwwroot' }
        ])
      }
    }
  }
  assert.match(render({ DOMAIN_URL: '' }, false), /DOMAIN_URL is required/)
})

test('tool chart retains its own marked nginx and pause configurations across upgrades', t => {
  const render = fixture(t)
  for (const enabled of [true, false]) {
    const original = render({ gatewayEnabled: enabled }).find(doc => doc.kind === 'Deployment').spec.template.spec.containers[0]
    original.image = enabled ? 'custom-nginx:old' : 'custom-pause:old'
    if (enabled) original.args[0] = '# user startup\n' + original.args[0]
    const documents = render({ gatewayEnabled: !enabled, image: { tag: 'new' }, resources: { requests: { cpu: '100m' } }, service: { enabled: false }, fixtureTool: runtime(original), fixtureService: service })
    const dep = documents.find(doc => doc.kind === 'Deployment')
    const container = dep.spec.template.spec.containers[0]
    for (const field of fields) assert.deepEqual(container[field], original[field])
    assert.deepEqual(container.resources, { requests: { cpu: '100m' } })
    assert.equal(dep.metadata.annotations['w7.cc/tradition-runtime-workload'], undefined)
    assert.deepEqual(JSON.parse(dep.metadata.annotations[key]), { containers: { 'tradition-tool': fields }, servicePorts: true })
    const variants = JSON.parse(dep.metadata.annotations['w7.cc/tradition-gateway-containers'])
    assert.equal(variants.enabled.image, 'nginx:new')
    assert.deepEqual(variants.enabled.volumeMounts, variants.disabled.volumeMounts)
    assert.equal(dep.spec.template.spec.volumes[0].persistentVolumeClaim.claimName, 'shared-pvc')
    assert.equal(JSON.parse(dep.metadata.annotations['w7.cc/tradition-gateway']).toolPort, 8080)
    const svc = documents.find(doc => doc.kind === 'Service')
    assert.equal(svc.spec.type, 'NodePort')
    assert.deepEqual(svc.spec.ports, [{ name: 'http', port: 8080, targetPort: 'http', protocol: 'TCP' }])
    assert.equal(svc.metadata.ownerReferences, undefined)
  }
})

test('unmarked runtime and explicitly disabled preservation use the new publisher defaults', t => {
  const render = fixture(t)
  const container = { name: 'tradition-tool', image: 'old:1', args: ['old'], ports: [{ containerPort: 9000 }] }
  for (const fixtureTool of [runtime(container), { spec: runtime(container).spec }]) {
    const documents = render({ preserveRuntimeConfig: false, gatewayEnabled: false, service: { enabled: false }, fixtureTool, fixtureService: service })
    const dep = documents.find(doc => doc.kind === 'Deployment')
    assert.equal(dep.spec.template.spec.containers[0].image, 'registry.k8s.io/pause:3.10')
    assert.equal(dep.metadata.annotations[key], undefined)
    assert.equal(documents.some(doc => doc.kind === 'Service'), false)
  }
  const docs = render({ gatewayEnabled: false, service: { enabled: false }, fixtureTool: { spec: runtime(container).spec }, fixtureService: service })
  assert.equal(docs.find(doc => doc.kind === 'Deployment').spec.template.spec.containers[0].image, 'registry.k8s.io/pause:3.10')
  assert.equal(docs.some(doc => doc.kind === 'Service'), false)
})

test('invalid tool runtime markers fail rendering', t => {
  const render = fixture(t)
  for (const selection of [[], { servicePorts: 'true' }, { containers: [] }, { containers: null }, { containers: { 'tradition-tool': ['volumeMounts'] } }]) {
    const error = render({ fixtureTool: { metadata: { annotations: { [key]: JSON.stringify(selection) } } } }, false)
    assert.match(error, /tool runtime|unsupported tool/)
  }
})

test('tool capability uses its actual fullname and configured Service port', t => {
  const documents = fixture(t)({ fullnameOverride: 'custom-gateway', service: { enabled: false, port: 8088 } })
  const dep = documents.find(doc => doc.kind === 'Deployment')
  assert.deepEqual(JSON.parse(dep.metadata.annotations['w7.cc/tradition-gateway']), { toolService: 'custom-gateway', toolPort: 8088 })
  assert.equal(documents.some(doc => doc.kind === 'Service'), false)
})


test('only selected fields are retained and user arguments never execute as Helm templates', t => {
  const render = fixture(t)
  const container = { name: 'tradition-tool', image: 'user-nginx:1', args: ['{{ fail "must remain literal" }}'], resources: { limits: { cpu: '1' } } }
  const tool = runtime(container)
  tool.metadata.annotations[key] = JSON.stringify({ containers: { 'tradition-tool': ['args', 'ports'] } })
  const dep = render({ gatewayEnabled: true, fixtureTool: tool }).find(doc => doc.kind === 'Deployment')
  assert.equal(dep.spec.template.spec.containers[0].image, 'nginx:latest')
  assert.deepEqual(dep.spec.template.spec.containers[0].args, container.args)
  assert.equal(dep.spec.template.spec.containers[0].ports, undefined)
  assert.deepEqual(dep.spec.template.spec.containers[0].resources, {})
})


test('different releases with the same domain use different storage directories', t => {
  const render = fixture(t)
  for (const release of ['sample-one', 'sample-two']) {
    const dep = render({ DOMAIN_URL: 'same.example.com' }, true, release).find(doc => doc.kind === 'Deployment')
    const variants = JSON.parse(dep.metadata.annotations['w7.cc/tradition-gateway-containers'])
    for (const container of [dep.spec.template.spec.containers[0], variants.enabled, variants.disabled]) {
      assert.equal(container.volumeMounts[0].subPath, `www/${release}/server/nginx`)
      assert.equal(container.volumeMounts[1].subPath, `www/${release}/wwwroot`)
    }
  }
})

test('tool upgrade reads old runtime configuration and writes the current key', t => {
  const render = fixture(t)
  const original = render({ gatewayEnabled: true }).find(doc => doc.kind === 'Deployment').spec.template.spec.containers[0]
  original.image = 'custom-nginx:legacy'
  for (const old of ['w7.cc/tradition-runtime-config', 'w7panel.com/tradition-runtime-config']) {
    const fixtureTool = runtime(original)
    const annotations = fixtureTool.metadata.annotations
    annotations[old] = annotations[key]
    delete annotations[key]
    const dep = render({ fixtureTool, fixtureService: service }).find(doc => doc.kind === 'Deployment')
    assert.equal(dep.spec.template.spec.containers[0].image, original.image)
    assert.equal(dep.metadata.annotations[key], annotations[old])
    assert.equal(dep.metadata.annotations[old], undefined)
    annotations[key] = '{"servicePorts":false}'
    const current = render({ fixtureTool }).find(doc => doc.kind === 'Deployment')
    assert.equal(current.spec.template.spec.containers[0].image, 'registry.k8s.io/pause:3.10')
  }
})

test('the gateway resources use the full group name without changing selectors or storage paths', t => {
  const render = fixture(t)
  for (const namespace of ['default', 'team']) {
    const resources = render({ gatewayEnabled: true }, true, 'demo', namespace)
    const deployment = resources.find(doc => doc.kind === 'Deployment')
    const service = resources.find(doc => doc.kind === 'Service')
    const name = namespace === 'default' ? 'demo' : 'team.demo'
    for (const item of [deployment, service, deployment.spec.template]) {
      assert.equal(item.metadata.labels['w7panel.com/group-name'], name)
      assert.equal(item.metadata.labels['w7.cc/group-name'], name)
    }
    assert.equal(deployment.metadata.annotations['w7panel.com/group-name'], name)
    assert.equal(deployment.spec.template.metadata.annotations['app.w7panel.com/tradition-tool-restart-revision'], '1')
    assert.equal(deployment.spec.template.metadata.annotations['w7panel.com/tradition-tool-restart-revision'], undefined)
    assert.equal(deployment.spec.selector.matchLabels['w7panel.com/group-name'], undefined)
    assert.equal(service.spec.selector['w7panel.com/group-name'], undefined)
    assert.equal(deployment.spec.template.spec.containers[0].volumeMounts[1].subPath, 'www/demo/wwwroot')
  }
})
