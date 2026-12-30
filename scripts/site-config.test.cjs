const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const babel = require('../ui/node_modules/@babel/core')
const root = path.resolve(__dirname, '../ui/src')
const cache = new Map()
function load(name, mocks = {}) {
  if (mocks[name]) return mocks[name]
  const filename = path.resolve(root, name)
  if (cache.has(filename)) return cache.get(filename)
  const source = fs.readFileSync(filename, 'utf8')
  const exports = {}
  cache.set(filename, exports)
  const code = babel.transformSync(source, { configFile: false, plugins: [require('../ui/node_modules/@babel/plugin-transform-modules-commonjs')] }).code
  vm.runInNewContext(code, { exports, URL, window: {}, setTimeout, require: target => target === './panel' ? { default: {} } : load(path.relative(root, path.resolve(path.dirname(filename), target + '.js')), mocks) })
  return exports
}
const { resolveSiteRoute } = load('utils/site-route.js')
const { siteIdentity, resolveSiteDirectory } = load('utils/site-context.js')
const { normalizeDomain, updateNginxDomain, domainBackend, domainIngress, setAutoHttps } = load('utils/site-domain.js')
const { gatewayConfig, gatewayIngressPatches } = load('utils/gateway-config.js')
const { requiresFastcgi } = load('utils/site-http.js')
const { startupDraft, resolveStartup } = load('utils/runtime-config.js')
const group = { apiVersion: 'w7panel.com/v1alpha1', metadata: { name: 'site', uid: 'group-uid', annotations: { 'w7.cc/default-domain': 'https://site.example.com' } } }
const app = () => ({ metadata: { name: 'site', namespace: 'tenant' }, spec: { template: { spec: { containers: [
  { name: 'sidecar', image: 'helper', volumeMounts: [] }, { name: 'web', image: 'node:22', volumeMounts: [{ name: 'data', subPath: 'www/site/wwwroot', mountPath: '/www/wwwroot' }] }
], volumes: [{ name: 'data', persistentVolumeClaim: { claimName: 'site-data' } }] } } } })
test('legacy and current routes resolve to the same site workspace', () => {
  for (const [input, expected] of [['#/', '/site/basic'], ['#/version', '/site/basic'], ['/nginx', '/site/gateway'], ['https://host/tool/#/files', '/site/files'], ['#/site/files', '/site/files'], ['#/site/terminal', '/site/terminal'], ['#/site/logs', '/site/logs'], ['/environment', '/environment']]) assert.equal(resolveSiteRoute(input), expected)
})
test('namespace and MicroApp menu identity are supplied separately from the tool workload', () => {
  const identity = siteIdentity({ appgroup: 'site', namespace: 'tenant', app_name: 'tool-workload', microappName: 'tool-menu' })
  assert.equal(identity.toolNamespace, 'tenant'); assert.equal(identity.toolName, 'tool-workload'); assert.equal(identity.microAppName, 'tool-menu')
})
test('site directory selects the matching PVC mount in the actual application container', () => {
  const directory = resolveSiteDirectory(app(), group)
  assert.equal(directory.containerName, 'web'); assert.equal(directory.path, '/www/wwwroot')
})
test('ambiguous, missing and dynamic mounts do not open an entire PVC', () => {
  const value = app(); value.spec.template.spec.containers.push(value.spec.template.spec.containers[1])
  assert.throws(() => resolveSiteDirectory(value, group), /多个容器/)
  const dynamic = app(); dynamic.spec.template.spec.containers[1].volumeMounts[0].subPathExpr = '$(SITE)'
  assert.throws(() => resolveSiteDirectory(dynamic, group), /未找到/)
})
test('domains reject protocols, paths, ports and malformed wildcard names', () => {
  assert.equal(normalizeDomain(' *.Example.com. '), '*.example.com')
  for (const value of ['https://a.com', 'a.com:80', 'a.com/path', '127.0.0.1', '*.*.com', '-a.com']) assert.throws(() => normalizeDomain(value))
})
test('adding nginx alias preserves comments, nested blocks, quoted strings and variables', () => {
  const source = '# keep\nhttp { server { server_name "site.example.com" # keep inline\n; location / { return 200 "${name} # {};"; } } server { server_name other.com; } }'
  const actual = updateNginxDomain(source, 'site.example.com', 'alias.example.com')
  assert.equal(actual, source.replace('\n; location', '\n alias.example.com; location'))
  assert.equal(updateNginxDomain(actual, 'site.example.com', 'alias.example.com'), actual)
  assert.ok(updateNginxDomain(actual, 'site.example.com', 'alias.example.com', false).includes('# keep inline'))
})
test('ambiguous nginx servers fail before changing content', () => {
  assert.throws(() => updateNginxDomain('server { server_name site.example.com; } server { server_name site.example.com; }', 'site.example.com', 'alias.com'), /唯一定位/)
  assert.throws(() => updateNginxDomain('server { server_name site.example.com; }', 'site.example.com', 'site.example.com', false), /默认域名/)
})
test('HTTP backends require an explicit port on multi-port services', () => {
  const context = { application: app(), service: { metadata: { name: 'site' }, spec: { ports: [{ port: 80 }, { port: 3000 }] } } }
  assert.throws(() => domainBackend(context), /请选择/)
  assert.equal(domainBackend(context, 3000).port.number, 3000)
  assert.throws(() => domainBackend(context, 4000), /请选择/)
})
test('FastCGI applications cannot disable the HTTP gateway', () => {
  const application = app(); application.spec.template.spec.containers[1].image = 'php:8.3-fpm'
  assert.equal(requiresFastcgi(application), true)
  assert.throws(() => gatewayIngressPatches([], { applicationPort: 9000, requiresFastcgi: true }, false), /PHP-FPM/)
  application.spec.template.spec.containers[1].command = ['php', '-S', '0.0.0.0:8080']
  assert.equal(requiresFastcgi(application), false)
})
test('domain creation uses the gateway, namespace and AppGroup ownership', () => {
  const site = { application: app(), appGroup: group, group: 'site', namespace: 'tenant',
    tool: { metadata: { name: 'site-tool' } }, gatewayEnabled: true, gateway: { toolPort: 8080 } }
  assert.throws(() => domainBackend(site), /未找到网关服务/)
  site.gatewayService = { metadata: { name: 'site-tool' } }
  const value = domainIngress(site, { host: 'alias.example.com', autoHttps: true, ingressClass: 'nginx' }, 'alias')
  assert.equal(value.metadata.labels["w7panel.com/group-name"], "site")
  assert.equal(value.metadata.labels["w7.cc/group-name"], "site")
  assert.equal(value.metadata.annotations["addon.w7panel.com/ssl-redirect"], "false")
  assert.equal(value.metadata.namespace, 'tenant'); assert.equal(value.metadata.ownerReferences[0].uid, 'group-uid')
  assert.equal(value.spec.rules[0].http.paths[0].backend.service.port.number, 8080)
  assert.equal(value.spec.tls[0].secretName, 'alias-tls')
  assert.equal(setAutoHttps(value, false).spec.tls, undefined)
})
test('unchanged startup form preserves exact argv including image default args', () => {
  const container = { command: ['/entrypoint', '--message', 'a b'], args: ['--flag'] }
  assert.equal(JSON.stringify(resolveStartup(startupDraft(container))), JSON.stringify(container))
  const argsOnly = { command: [], args: ['node', 'app.js'] }
  assert.equal(JSON.stringify(resolveStartup(startupDraft(argsOnly))), JSON.stringify(argsOnly))
})
test('explicit resource namespaces including default survive panel proxying', async () => {
  const exports = {}, calls = []; let intercept
  const client = { interceptors: { request: { use(fn) { intercept = fn } } }, post(url, data) { calls.push({ url, data }); return Promise.resolve({}) } }
  const source = fs.readFileSync(path.join(root, 'utils/panel.js'), 'utf8')
  const code = babel.transformSync(source, { configFile: false, plugins: [require('../ui/node_modules/@babel/plugin-transform-modules-commonjs')] }).code
  vm.runInNewContext(code, { exports, window: { $wujie: { props: { namespace: 'tenant', paneltoken: 'token' } } }, localStorage: { getItem: () => '' }, require: () => ({ __esModule: true, default: { create: () => client } }) })
  assert.equal(intercept({ url: '/apis/apps/v1/namespaces/default/deployments/site' }).url, '/k8s-proxy/apis/apps/v1/namespaces/default/deployments/site')
  assert.equal(intercept({ url: '/apis/cert-manager.io/v1/namespaces/tenant/certificates' }).url, '/k8s-proxy/apis/cert-manager.io/v1/namespaces/tenant/certificates')
  await exports.default.exec('web', 'site-pod', 'pwd'); assert.equal(calls[0].data.namespace, 'tenant')
  await exports.default.exec('web', 'site-pod', 'pwd', 'default'); assert.equal(calls[1].data.namespace, 'default')
  await exports.default.execall('web', ['site-pod'], 'pwd', 'other'); assert.equal(calls[2].data.namespace, 'other')
  assert.equal(intercept({ url: '/apis/w7panel.com/v1alpha1/appgroups/team.demo' }).url, '/k8s-proxy/apis/w7panel.com/v1alpha1/appgroups/team.demo')
  assert.equal(intercept({ url: '/panel-api/v1/exec2' }).url, '/panel-api/v1/exec2')
})
test('PHP HTTP startup uses an HTTP upstream when preparing gateway configuration', () => {
  const { defaultGatewayNginxConfig } = load('utils/nginx-config.js')
  const application = app(); application.spec.template.spec.containers[1] = { name: 'web', image: 'php:8.3', command: ['php', '-S', '0.0.0.0:8080'] }
  const config = defaultGatewayNginxConfig(application, { applicationService: 'site', applicationPort: 80 }, 'site.example.com')
  assert.match(config, /proxy_pass http:\/\/site.tenant.svc.cluster.local:80/); assert.ok(!config.includes('fastcgi_pass'))
})
test('file entry uses the existing native toFile event with the application directory', async () => {
  const { openSiteFiles } = load('utils/site-files.js')
  const application = app(); application.spec.template.spec.containers.reverse()
  const context = { group: 'site', application, microAppName: 'site-tool-menu', toolName: 'site-tool-workload', directory: { containerName: 'web', path: '/www/wwwroot/framework/table' } }
  const events = []
  await openSiteFiles(context, { bus: { $emit: (name, data) => events.push({ name, data }) } })
  assert.equal(events.length, 1); assert.equal(events[0].name, 'toFile')
  assert.equal(events[0].data.appgroup, 'site'); assert.equal(events[0].data.appname, 'site'); assert.equal(events[0].data.kind, 'deployments')
  assert.equal(events[0].data.path, '%252Fwww%252Fwwwroot%252Fframework%252Ftable')
  assert.equal(events[0].data.sourceMicroApp, 'site-tool-menu'); assert.equal(events[0].data.sourceMenuDo, '__panel_site_files__')
})
test('native toFile contract preserves Chinese, spaces, reserved characters and literal percent escapes', async () => {
  const { openSiteFiles } = load('utils/site-files.js')
  const application = app(); application.spec.template.spec.containers.reverse()
  for (const path of ['/www/wwwroot/framework/table', '/www/中文 目录', '/www/a&b%file', '/www/literal%2Fsegment']) {
    let target
    await openSiteFiles({ group: 'site', application, directory: { containerName: 'web', path } }, { bus: { $emit: (name, data) => {
      target = `/app/appgroup/${data.appgroup}/${data.kind}/${data.appname}/files#path=${data.path}`
    } } })
    // The existing panel router decodes the string route hash once. Its
    // files.vue then extracts and decodes path; reserved '&' must stay encoded.
    const routeHash = decodeURIComponent(new URL(target, 'http://panel.test').hash)
    const encoded = routeHash.match(/path=([^&]+)/)[1]
    assert.equal(decodeURIComponent(encoded), path)
  }
})
test('invalid directory, unsupported container and missing host do not navigate', async () => {
  const { openSiteFiles } = load('utils/site-files.js')
  const application = app(); let navigated = false
  const bridge = { bus: { $emit: () => { navigated = true } } }
  await assert.rejects(openSiteFiles({ group: 'site', application, directoryError: '目录缺失' }, bridge), /目录缺失/)
  await assert.rejects(openSiteFiles({ group: 'site', application, directory: { containerName: 'web', path: '/www' } }, bridge), /首个容器/)
  application.spec.template.spec.containers.reverse()
  await assert.rejects(openSiteFiles({ group: 'site', application, directory: { containerName: 'web', path: '/www' } }, {}), /从面板打开/)
  assert.equal(navigated, false)
})


test('a default nginx server keeps its named domains after external Ingress changes', () => {
  const content = 'server { listen 80 default_server; server_name old.example.com alias.example.com; root /www/wwwroot; }'
  assert.equal(updateNginxDomain(content, 'externally-renamed.example.com', 'another.example.com'), content)
  assert.equal(updateNginxDomain(content, 'externally-renamed.example.com', 'alias.example.com', false), content)
})


test('a named custom service is selected ahead of the default site during an explicit rename', () => {
  const content = 'server { listen 80 default_server; server_name main.example.com; } server { listen 80; server_name api.example.com; location / { proxy_pass http://api:8080; } }'
  const added = updateNginxDomain(content, 'api.example.com', 'new-api.example.com')
  assert.equal(added, content.replace('server_name api.example.com;', 'server_name api.example.com new-api.example.com;'))
  const cleaned = updateNginxDomain(added, 'new-api.example.com', 'api.example.com', false)
  assert(cleaned.includes('server_name main.example.com;'))
  assert(!cleaned.includes('server_name api.example.com'))
  assert(cleaned.includes('proxy_pass http://api:8080;'))
})

const { defaultGatewayNginxConfig } = load('utils/nginx-config.js')
test('default gateway preserves the configured server name and uses a default listener with the fixed site mount', () => {
  const content = defaultGatewayNginxConfig(app(), { applicationService: 'site', applicationPort: 8080 }, 'site.example.com')
  assert(content.includes('listen 80 default_server;'))
  assert(content.includes('server_name site.example.com;'))
  assert(content.includes('root /www/wwwroot;'))
})

test('site metadata prefers current keys and preserves old deployments', () => {
  const { imageMetadata, readSelection } = load('utils/runtime-config.js')
  const { defaultHostname } = load('utils/site-context.js')
  const appGroup = { metadata: { annotations: {
    'w7.cc/default-domain': 'https://old.example.com', 'w7panel.com/default-domain': 'https://current.example.com',
    'w7.cc/image_template': 'old:{version}', 'w7.cc/image_version': '7.4'
  } } }
  const deployment = { metadata: { annotations: { 'w7.cc/tradition-runtime-config': '{"servicePorts":true}' } },
    spec: { template: { metadata: { annotations: {
      'w7panel.com/image_template': 'php:{version}', 'w7panel.com/image_version': '8.2|8.3', 'w7panel.com/image_language': 'php'
    } } } } }
  assert.equal(defaultHostname(appGroup), '')
  appGroup.status = { network: { defaultDomain: 'https://active.example.com:8443/path', domains: ['https://next.example.com'] } }
  assert.equal(defaultHostname(appGroup), 'active.example.com')
  assert.equal(defaultHostname(appGroup, [{ host: 'next.example.com' }]), 'next.example.com')
  appGroup.status.network.defaultDomain = 'not a URL'
  assert.equal(defaultHostname(appGroup), 'next.example.com')
  const image = imageMetadata(deployment, appGroup)
  assert.equal(image.template, 'php:{version}')
  assert.equal(image.versions, '8.2|8.3')
  assert.equal(image.language, 'php')
  assert.equal(imageMetadata({}, appGroup).versions, '7.4')
  Object.assign(appGroup.metadata.annotations, { 'w7panel.com/image_version': '8.4',
    'w7panel.com/image_language': 'php', 'w7panel.com/image_template': 'php:{version}' })
  assert.equal(imageMetadata({}, appGroup).versions, '8.4')
  assert.equal(imageMetadata({}, appGroup).language, 'php')
  assert.equal(imageMetadata({}, appGroup).template, 'php:{version}')
  assert.equal(readSelection(deployment).servicePorts, true)
  deployment.metadata.annotations['addon.w7panel.com/tradition-runtime-config'] = '{"servicePorts":false}'
  assert.equal(readSelection(deployment).servicePorts, false)
})

const { loadSiteApplication, readSiteService, releaseFor } = load('utils/site-application.js')
const { serviceBody } = load('utils/runtime-config.js')

test('runtime config uses the canonical addon key on write and accepts both previous spellings', () => {
  const { readSelection, deploymentPatch } = load('utils/runtime-config.js')
  const key = 'addon.w7panel.com/tradition-runtime-config'
  for (const prefix of ['w7.cc/', 'w7panel.com/']) {
    const old = prefix + 'tradition-runtime-config'
    const deployment = app()
    deployment.metadata.annotations = { [old]: '{"servicePorts":true}', keep: 'yes' }
    assert.equal(readSelection(deployment).servicePorts, true)
    deployment.metadata.annotations[key] = '{"servicePorts":false}'
    const selection = readSelection(deployment)
    assert.equal(selection.servicePorts, false)
    const patch = deploymentPatch(deployment, { selection, next: deployment.spec.template.spec.containers[1] })
    assert.equal(patch[1].value[key], '{"servicePorts":false}')
    assert.equal(patch[1].value.keep, 'yes')
    assert.equal(patch[1].value[old], undefined)
    assert.equal(deployment.metadata.annotations[old], '{"servicePorts":true}')
    deployment.metadata.annotations[key] = ''
    assert.equal(readSelection(deployment).servicePorts, undefined)
  }
})

function splitSite() {
  const identity = siteIdentity({ group: 'team.demo', namespace: 'menu', app_name: 'nginx-tool' })
  const annotations = { 'meta.helm.sh/release-name': 'demo', 'meta.helm.sh/release-namespace': 'team' }
  const appGroup = { apiVersion: 'w7panel.com/v1alpha1',
    metadata: { name: 'team.demo', uid: 'team-group', labels: { 'w7panel.com/namespace': 'team' } },
    status: { runtime: { items: [
      { kind: 'Deployment', name: 'nginx-tool', namespace: 'default' },
      { kind: 'Service', name: 'ignored' },
      { kind: 'Deployment', name: 'custom-web', namespace: 'default' }
    ] } } }
  const deployment = app()
  deployment.metadata = { name: 'custom-web', namespace: 'default', uid: 'web-uid', annotations, labels: { 'w7panel.com/group-name': 'team.demo' } }
  deployment.spec.selector = { matchLabels: { app: 'web' } }
  deployment.spec.template.spec.containers[1].volumeMounts[0].subPath = 'www/demo/wwwroot'
  const calls = []
  const api = { async get(url) {
    calls.push(url)
    if (url === '/apis/w7panel.com/v1alpha1/appgroups/team.demo') return { data: appGroup }
    if (url === '/apis/apps/v1/namespaces/default/deployments/custom-web') return { data: deployment }
    if (url === '/api/v1/namespaces/default/services/custom-web') throw { response: { status: 404 } }
    throw new Error('unexpected GET ' + url)
  } }
  return { api, appGroup, deployment, identity, calls }
}

test('new ZPK sites use the installed container template, language and matching root version options', async () => {
  const { loadImageMetadata } = load('utils/runtime-config.js')
  const { api, identity, appGroup } = splitSite()
  const site = await loadSiteApplication(api, identity)
  appGroup.spec = { identifie: 'my-web', install: { zpkUrl: 'https://repo.example.test/web' } }
  appGroup.status.install = { version: '1.2.0' }
  const record = { name: 'demo', namespace: 'team', chart: { values: {
    tradition: { site: { language: 'php' } },
    containers: [
      { name: 'helper', image: { repository: 'other', tag: '{{ .Values.IMAGE_VERSION }}' } },
      { name: 'web', image: { repository: 'registry.test:5000/php', tag: '{{ .Values.IMAGE_VERSION }}-fpm' } }
    ]
  } } }
  const root = { identifie: 'my_web', version: '1.2.0', startParams: [{ name: 'IMAGE_VERSION', options: ['8.2', '8.3'] }] }
  const requests = []
  const panel = { async get(url, { params }) {
    requests.push([url, { ...params }])
    return { data: url.endsWith('/demo') ? { code: 200, data: record } : [root] }
  } }
  const image = await loadImageMetadata(panel, site, 'web')
  assert.equal(image.template, 'registry.test:5000/php:{version}-fpm')
  assert.equal(image.language, 'php')
  assert.equal(image.versions, '8.2,8.3')
  assert.deepEqual(requests, [
    ['/panel-api/v1/helm/releases/demo', { namespace: 'team' }],
    ['/panel-api/v1/zpk/config', { namespace: 'team', groupName: 'team.demo', repoUrl: appGroup.spec.install.zpkUrl }]
  ])
  requests.length = 0
  assert.equal((await loadImageMetadata(panel, site, 'web', { environment: true })).language, 'php')
  assert.equal(requests.length, 1)
  record.namespace = 'default'
  root.version = '2.0.0'
  const mismatched = await loadImageMetadata(panel, site, 'web')
  assert.equal(mismatched.versions, undefined)
  assert.equal(mismatched.template, undefined)
  assert.equal(mismatched.language, undefined)
})

test('installed parameter options take precedence and optional API errors leave local metadata usable', async () => {
  const { loadImageMetadata } = load('utils/runtime-config.js')
  const { api, identity, appGroup, deployment } = splitSite()
  const site = await loadSiteApplication(api, identity)
  appGroup.spec = { install: { zpkUrl: 'https://repo.example.test/demo' } }
  deployment.metadata.annotations['addon.w7panel.com/start-params'] = JSON.stringify([{ name: 'IMAGE_VERSION', options: ['8.4'] }])
  appGroup.metadata.annotations = { 'w7.cc/image_version': '7.0', 'w7panel.com/image_language': 'php' }
  const urls = []
  const offline = { async get(url) { urls.push(url); throw new Error('forbidden') } }
  const image = await loadImageMetadata(offline, site, 'web')
  assert.deepEqual(urls, ['/panel-api/v1/helm/releases/demo'])
  assert.equal(image.versions, '8.4')
  assert.equal(image.language, 'php')
  appGroup.metadata.annotations['w7panel.com/image_template'] = 'php:{version}'
  assert.equal((await loadImageMetadata(offline, site, 'web')).template, 'php:{version}')
  assert.equal(urls.length, 1)
})

test('cluster group, owning namespace, release, runtime deployment and MicroApp can all differ', async () => {
  const { api, identity, calls } = splitSite()
  const site = await loadSiteApplication(api, identity)
  assert.equal(site.group, 'team.demo')
  assert.equal(site.release, 'demo')
  assert.equal(site.ownerNamespace, 'team')
  assert.equal(site.workloadName, 'custom-web')
  assert.equal(site.namespace, 'default')
  assert.equal(site.toolNamespace, 'default')
  assert.equal(resolveSiteDirectory(site.application, site.appGroup).subPath, 'www/demo/wwwroot')
  assert.equal(await readSiteService(api, site), null)
  assert.equal(calls.length, 3)
  const svc = serviceBody(site.application, null, { servicePorts: [{ port: 80 }] }, site.group, site.release, site.ownerNamespace)
  assert.equal(svc.metadata.namespace, 'default')
  assert.equal(svc.metadata.name, 'custom-web')
  assert.equal(svc.metadata.labels['w7panel.com/group-name'], 'team.demo')
  assert.equal(svc.metadata.annotations['meta.helm.sh/release-name'], 'demo')
  assert.equal(svc.metadata.annotations['meta.helm.sh/release-namespace'], 'team')
  assert.equal(svc.metadata.ownerReferences[0].uid, 'web-uid')
  const ingress = domainIngress({ ...site, service: svc }, { host: 'team.example.test', ingressClass: 'nginx' }, 'team-route')
  assert.equal(ingress.metadata.namespace, 'default')
  assert.equal(ingress.metadata.labels['w7panel.com/group-name'], 'team.demo')
  assert.equal(ingress.metadata.annotations['meta.helm.sh/release-namespace'], 'team')
  assert.equal(ingress.metadata.annotations['meta.helm.sh/release-name'], 'demo')
  assert.throws(() => domainIngress({ ...site, release: 'other', service: svc }, { host: 'team.example.test' }, 'other'), /跨空间/)
  assert.equal(ingress.spec.rules[0].http.paths[0].backend.service.name, 'custom-web')
  assert.equal(ingress.metadata.ownerReferences[0].uid, 'team-group')
})

test('release resolution preserves dotted names and strips at most one matching non-default prefix', () => {
  const release = (namespace, name) => releaseFor({ metadata: { name, labels: { 'w7panel.com/namespace': namespace } } })
  assert.equal(release('default', 'team.demo'), 'team.demo')
  assert.equal(release('team', 'team.team.demo'), 'team.demo')
  assert.equal(release('team', 'other.demo'), 'other.demo')
  const { appGroup, deployment } = splitSite()
  appGroup.metadata.name = 'custom-group'
  assert.equal(releaseFor(appGroup, deployment), 'demo')
  appGroup.metadata.annotations = { 'meta.helm.sh/release-name': 'conflicting-release' }
  assert.throws(() => releaseFor(appGroup, deployment), /发布名不一致/)
})

test('site lookups reject stale groups, unrelated workloads, ambiguous targets and mismatched Services', async () => {
  const { api, identity, appGroup, deployment } = splitSite()
  await assert.rejects(loadSiteApplication(api, { ...identity, ownerNamespace: 'other' }), /归属空间/)
  await assert.rejects(loadSiteApplication(api, { ...identity, appGroup: { metadata: { uid: 'old' } } }), /UID/)
  const site = await loadSiteApplication(api, identity)
  await assert.rejects(readSiteService({ get: async () => ({ data: { metadata: {
    name: 'custom-web', namespace: 'default', annotations: { 'meta.helm.sh/release-namespace': 'other' }
  } } }) }, site), /归属/)
  await assert.rejects(readSiteService({ get: async () => { throw { response: { status: 403 } } } }, site), error => error.response.status === 403)
  deployment.metadata.labels['w7panel.com/group-name'] = 'other'
  await assert.rejects(loadSiteApplication(api, identity), /工作负载/)
  appGroup.status.runtime.items.push({ kind: 'Deployment', name: 'another' })
  await assert.rejects(loadSiteApplication(api, identity), /唯一定位/)
})

test('gateway switching stops before writing any resource if workloads span namespaces', async () => {
  const { api, identity, appGroup } = splitSite()
  appGroup.status.runtime.items[0].namespace = 'team'
  const { GatewayController } = load('utils/gateway-config.js')
  await assert.rejects(new GatewayController(api, identity).load(), /不在同一命名空间/)
})

test('Service membership requires a full group label and a complete cross-namespace Helm owner', async () => {
  const { api, identity } = splitSite()
  const site = await loadSiteApplication(api, identity)
  const groupKey = 'w7panel.com/group-name'
  const read = (context, labels, annotations = {}, ownerReferences = []) => readSiteService({
    get: async () => ({ data: { metadata: { name: 'custom-web', namespace: context.namespace, labels, annotations, ownerReferences } } })
  }, context)
  const helm = site.application.metadata.annotations
  const full = { [groupKey]: site.group }
  for (const labels of [{}, { group: site.group }, { 'w7.cc/group-name': site.group }, { [groupKey]: 'other' }]) {
    await assert.rejects(read(site, labels, helm), /归属/)
    await assert.rejects(read({ ...site, namespace: 'team' }, labels), /归属/)
  }
  for (const owner of [{}, { 'meta.helm.sh/release-name': 'demo' }, { 'meta.helm.sh/release-namespace': 'team' }])
    await assert.rejects(read(site, full, owner), /归属/)
  assert.ok(await read(site, full, helm))
  await assert.rejects(read(site, full, helm, [{ kind: 'Deployment', name: 'custom-web', uid: 'obsolete' }]), /归属/)
  const local = { ...site, group: 'demo', ownerNamespace: 'default' }
  assert.ok(await read(local, { group: 'demo' }))
  assert.ok(await read(local, { [groupKey]: 'demo', group: 'other' }))
  for (const label of ['other', '']) await assert.rejects(read(local, { [groupKey]: label, group: 'demo' }), /归属/)
})

test('gateway reads the current tool in its runtime namespace and rejects a replacement with the same name', async () => {
  const { readSiteTool } = load('utils/site-application.js')
  const { api, identity } = splitSite()
  const context = await loadSiteApplication(api, identity)
  context.tool = { metadata: { uid: 'original' } }
  const metadata = { name: 'nginx-tool', namespace: 'default', uid: 'original', labels: { 'w7panel.com/group-name': 'team.demo' } }
  const toolAPI = { async get(url) {
    assert.equal(url, '/apis/apps/v1/namespaces/default/deployments/nginx-tool')
    return { data: { metadata } }
  } }
  assert.equal((await readSiteTool(toolAPI, context)).metadata.uid, 'original')
  metadata.uid = 'replacement'
  await assert.rejects(readSiteTool(toolAPI, context), /归属不匹配/)
  context.appGroup.status.runtime.items.shift()
  await assert.rejects(readSiteTool(toolAPI, context), /运行列表/)
})

test('current Deployment binding and identity take priority over old group labels and runtime snapshots', async () => {
  const { api, identity, deployment, appGroup } = splitSite()
  const key = 'w7panel.com/group-name'
  deployment.metadata.annotations[key] = 'team.other'
  await assert.rejects(loadSiteApplication(api, identity), /分组不匹配/)
  deployment.kind = 'Deployment'
  deployment.metadata.annotations[key] = 'team.demo'
  deployment.metadata.labels[key] = 'team.other'
  const current = await loadSiteApplication(api, identity)
  const { siteResourceMatches } = load('utils/site-application.js')
  assert.equal(siteResourceMatches(current, { ...deployment, kind: 'Ingress' }), false)
  const snapshot = JSON.parse(JSON.stringify(current))
  deployment.metadata.uid = 'replacement'
  await assert.rejects(loadSiteApplication(api, snapshot), /已变化/)
  appGroup.status.runtime.items[2].creationTimestamp = '2026-10-10T00:00:00Z'
  deployment.metadata.creationTimestamp = '2026-12-10T00:00:00Z'
  await assert.rejects(loadSiteApplication(api, identity), /分组不匹配/)
})

test('new host bindings follow the group template without treating * as a wildcard domain', () => {
  const site = { application: app(), group: 'site', namespace: 'tenant',
    appGroup: { ...group, spec: { network: { domainTemplate: 'www-*.example.com' } } },
    service: { metadata: { name: 'site' }, spec: { ports: [{ port: 80 }] } } }
  const add = host => domainIngress(site, { host, ingressClass: 'nginx' }, 'route')
  assert.equal(add('www-my-app.example.com').spec.rules[0].host, 'www-my-app.example.com')
  for (const host of ['www--bad.example.com', 'www-a.b.example.com', 'www-good.other.com', '*.example.com']) {
    assert.throws(() => add(host), /应用组模板/)
  }
})

test('ambiguous deployments can be identified by the application label on a Pod template', async () => {
  const { api, identity, appGroup, deployment } = splitSite()
  appGroup.spec = { identifie: 'web' }
  appGroup.status.runtime.items.push({ kind: 'Deployment', name: 'worker', namespace: 'default' })
  deployment.spec.template.metadata = { labels: { 'w7panel.com/identifie': 'web' } }
  const worker = { metadata: { name: 'worker', namespace: 'default', labels: { 'w7panel.com/identifie': 'worker' } } }
  const multi = { get: url => url.endsWith('/deployments/worker') ? { data: worker } : api.get(url) }
  assert.equal((await loadSiteApplication(multi, identity)).workloadName, 'custom-web')
  worker.metadata.labels['w7panel.com/identifie'] = 'web'
  await assert.rejects(loadSiteApplication(multi, identity), /唯一定位/)
})
