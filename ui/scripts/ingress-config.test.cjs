const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const source = process.env.INGRESS_SOURCE || path.join(__dirname, '../src/utils/ingress-config.js')
const modulePromise = import('data:text/javascript;base64,' + fs.readFileSync(source).toString('base64'))
const ingress = () => ({ metadata: { name: 'shop-route', resourceVersion: '7', annotations: { team: 'shop' } }, spec: { rules: [{ host: 'shop.test', http: { paths: [
  { path: '/shop', backend: { service: { name: 'shop', port: { number: 9000 } } } },
  { path: '/files', backend: { service: { name: 'files', port: { name: 'http' } } } }
] } }] } })

test('ordinary Service forwarding supports named ports and preserves route settings', async () => {
  const m = await modulePromise, resource = ingress()
  const target = { name: 'shop-proxy', port: { name: 'http' } }
  const patch = m.ingressBackendPatch(resource, ['shop'], target)
  assert.deepEqual(patch, [
    { op: 'test', path: '/metadata/resourceVersion', value: '7' },
    { op: 'replace', path: '/spec/rules/0/http/paths/0/backend/service', value: target },
    { op: 'add', path: '/metadata/annotations', value: { team: 'shop', [m.INGRESS_BACKENDS]: JSON.stringify({ shop: target }) } }
  ])
  assert.equal(resource.spec.rules[0].host, 'shop.test')
  assert.equal(resource.spec.rules[0].http.paths[0].backend.service.name, 'shop')
})

test('backend changes migrate previous keys without overriding explicit addon settings', async () => {
  const m = await modulePromise
  const key = 'addon.w7panel.com/ingress-backends'
  const target = { name: 'proxy', port: { number: 80 } }
  for (const prefix of ['w7.cc/', 'w7panel.com/']) {
    const resource = ingress()
    const annotations = resource.metadata.annotations
    annotations[prefix + 'ingress-backends'] = JSON.stringify({ files: target })
    annotations[prefix + 'ssl-redirect'] = 'true'
    const migrated = m.ingressBackendPatch(resource, ['shop'], target).at(-1).value
    assert.deepEqual(JSON.parse(migrated[key]), { files: target, shop: target })
    assert.equal(migrated['addon.w7panel.com/ssl-redirect'], 'true')
    assert.equal(migrated[prefix + 'ingress-backends'], undefined)
    annotations[key] = '{}'
    annotations['addon.w7panel.com/ssl-redirect'] = 'false'
    const current = m.ingressBackendPatch(resource, ['shop'], target).at(-1).value
    assert.deepEqual(JSON.parse(current[key]), { shop: target })
    assert.equal(current['addon.w7panel.com/ssl-redirect'], 'false')
  }
})

test('unmatched Ingress is skipped', async () => {
  const m = await modulePromise
  assert.equal(m.ingressBackendPatch(ingress(), ['other'], { name: 'proxy', port: { number: 80 } }), null)
})

test('unrelated saved mappings and metadata are retained', async () => {
  const m = await modulePromise, resource = ingress()
  const previous = { files: { name: 'cdn', port: { number: 80 } } }
  resource.metadata.annotations[m.INGRESS_BACKENDS] = JSON.stringify(previous)
  const target = { name: 'proxy', port: { number: 8080 } }
  const patch = m.ingressBackendPatch(resource, ['shop', 'proxy'], target)
  assert.deepEqual(JSON.parse(patch.at(-1).value[m.INGRESS_BACKENDS]), { ...previous, shop: target, proxy: target })
  assert.equal(patch.at(-1).value.team, 'shop')
})

test('invalid saved mappings and invalid target ports are rejected', async () => {
  const m = await modulePromise
  for (const raw of ['{', 'null', '[]', '{"shop":null}', '{"shop":{"name":"proxy","port":{"number":80.5}}}']) {
    const resource = ingress(); resource.metadata.annotations[m.INGRESS_BACKENDS] = raw
    assert.throws(() => m.ingressBackendPatch(resource, ['shop'], { name: 'proxy', port: { number: 80 } }), /转发保留标记/)
  }
  for (const port of [{ number: 0 }, { number: 65536 }, { number: 80, name: 'http' }, { name: '80' }, { name: 'a'.repeat(16) }]) {
    assert.throws(() => m.ingressBackendPatch(ingress(), ['shop'], { name: 'proxy', port }), /转发目标/)
  }
})
