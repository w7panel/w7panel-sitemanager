const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const nginxPath = process.env.NGINX_UTIL_SOURCE || path.join(__dirname, '../src/utils/nginx-config.js')
const helperNames = ['readSiteTool', 'readGatewayNginxConfigCommand', 'normalizeNginxConfig', 'latestNginxTemplateCommand', 'defaultGatewayNginxConfig', 'requireNginxConfigFileCommand', 'saveNginxConfigCommand', 'checkNginxValidation']
const helperSource = (fs.readFileSync(path.join(path.dirname(nginxPath), 'site-application.js'), 'utf8') + '\n'
  + fs.readFileSync(path.join(path.dirname(nginxPath), 'site-http.js'), 'utf8') + '\n'
  + fs.readFileSync(nginxPath, 'utf8').replace(/^import .*$/gm, '')).replace(/^export /gm, '')
const helpers = new Function(helperSource + '\nreturn { ' + helperNames.join(', ') + ' };')()
const helperValues = helperNames.map(name => helpers[name])

const componentPath = process.env.NGINX_COMPONENT || path.join(__dirname, '../src/views/nginx.vue')
const source = fs.readFileSync(componentPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]
  .replace(/^import .*$/gm, '').replace('export default', 'return')

function harness(api = {}) {
  const component = new Function('panelAxios', 'Editor', 'ElMessageBox', ...helperNames, source)(api, {}, { confirm: async () => {} }, ...helperValues)
  const errors = []
  const ctx = {
    ...component.data(), ...component.methods, $emit() {}, context: { gatewayAvailable: true, toolName: 'nginx', toolNamespace: 'default' },
    $message: { error: value => errors.push(value), warning: value => errors.push(value), success() {} },
    getNginxContainer: async () => ({ containerName: 'nginx', podName: 'nginx-pod' }),
    getNginxConfigFileName: async () => 'site.example.test.conf',
    getNginxDeploymentName: () => 'nginx', getAppgroupName: () => 'app',
    reload: async () => {}, errors
  }
  Object.defineProperty(ctx, 'latestTemplateDiffers', { get: () => component.computed.latestTemplateDiffers.call(ctx) })
  return ctx
}

test('loads live configuration and a separate latest template without changing the editor to the template', async () => {
  const commands = []
  const ctx = harness({ exec: async (container, pod, command) => {
    commands.push(command)
    assert.equal(container, 'nginx'); assert.equal(pod, 'nginx-pod')
    return { data: command.includes('LATEST_FILE=') ? 'server { listen 9100; }' : 'server { listen 9000; }' }
  } })
  await ctx.loadNginxConfig()
  assert.equal(ctx.nginxConfig, 'server { listen 9000; }')
  assert.equal(ctx.appliedNginxConfig, ctx.nginxConfig)
  assert.equal(ctx.latestNginxConfig, 'server { listen 9100; }')
  assert.equal(ctx.latestTemplateDiffers, true)
  assert.equal(ctx.latestTemplateError, '')
  assert.equal(ctx.errors.length, 0)
  assert.equal(commands.length, 2)
})

test('legacy missing template does not block existing configuration editing', async () => {
  const ctx = harness({ exec: async (_container, _pod, command) => ({ data: command.includes('LATEST_FILE=') ? '' : '# live\n' }) })
  await ctx.loadNginxConfig()
  assert.equal(ctx.nginxConfig, '# live\n')
  assert.equal(ctx.latestNginxConfig, null)
  assert.equal(ctx.latestTemplateDiffers, false)
  assert.equal(ctx.latestTemplateError, '')
})

test('template read failure is explicit and retains the live configuration', async () => {
  const ctx = harness({ exec: async (_container, _pod, command) => {
    if (command.includes('LATEST_FILE=')) throw new Error('permission denied')
    return { data: '# live\n' }
  } })
  await ctx.loadNginxConfig()
  assert.equal(ctx.nginxConfig, '# live\n')
  assert.equal(ctx.latestNginxConfig, null)
  assert.match(ctx.latestTemplateError, /permission denied/)
  assert.equal(ctx.errors.length, 0)
  assert.equal(ctx.loading, false)
})

test('difference notice follows applied configuration, not unsaved editor changes', () => {
  const ctx = harness()
  ctx.appliedNginxConfig = '# live'; ctx.nginxConfig = '# live'; ctx.latestNginxConfig = '# new'
  assert.equal(ctx.latestTemplateDiffers, true)
  ctx.nginxConfig = '# new'
  assert.equal(ctx.latestTemplateDiffers, true)
  ctx.appliedNginxConfig = '# new\n'
  assert.equal(ctx.latestTemplateDiffers, false)
})

test('blank lines and CRLF do not show a template difference', () => {
  const ctx = harness()
  ctx.latestNginxConfig = "# user's comment\nserver {\n    listen 80;\n}\n"
  ctx.appliedNginxConfig = "\r\n# user's comment\r\n \t\r\nserver {\r\n\r\n    listen 80;\r\n}\r\n\r\n"
  assert.equal(ctx.latestTemplateDiffers, false)
})

test('meaningful whitespace, comments and quoted blank lines still show differences', () => {
  const ctx = harness()
  for (const [previous, current] of [
    ['server {\n    listen 80;\n}\n', 'server {\n     listen 80;\n}\n'],
    ['server { return 200 "a b"; }\n', 'server { return 200 "a  b"; }\n'],
    ['server { return 200 "a\nb"; }\n', 'server { return 200 "a\n\nb"; }\n'],
    ["server { return 200 'a\nb'; }\n", "server { return 200 'a\n\nb'; }\n"],
    ['# old\nserver { listen 80; }\n', '# new\nserver { listen 80; }\n'],
  ]) {
    ctx.latestNginxConfig = previous; ctx.appliedNginxConfig = current
    assert.equal(ctx.latestTemplateDiffers, true, JSON.stringify([previous, current]))
  }
})

test('escaped quotes and hash characters do not hide blank lines inside quoted values', () => {
  const ctx = harness()
  ctx.latestNginxConfig = 'server { return 200 "a\\"#\nb"; }\n'
  ctx.appliedNginxConfig = 'server { return 200 "a\\"#\n\nb"; }\n'
  assert.equal(ctx.latestTemplateDiffers, true)
  ctx.appliedNginxConfig = ctx.latestNginxConfig.replaceAll('\n', '\r\n')
  assert.equal(ctx.latestTemplateDiffers, false)
})

test('saving applies only user-edited content and keeps the stored latest template', async () => {
  const commands = []
  const ctx = harness({ exec: async (_container, _pod, command) => { commands.push(command) } })
  ctx.appliedNginxConfig = '# live'; ctx.nginxConfig = '# manually merged'; ctx.latestNginxConfig = '# app template'
  await ctx.nginxSave()
  assert.equal(commands.length, 1)
  assert.ok(commands[0].includes('# manually merged'))
  assert.ok(!commands[0].includes('# app template'))
  assert.ok(!commands[0].includes('/template-configs/'))
  assert.equal(ctx.appliedNginxConfig, '# manually merged')
  assert.equal(ctx.latestNginxConfig, '# app template')
})

test('failed apply retains previously applied configuration for the notice', async () => {
  const ctx = harness({ exec: async () => { throw new Error('nginx validation failed') } })
  ctx.appliedNginxConfig = '# live'; ctx.nginxConfig = '# new'; ctx.latestNginxConfig = '# new'
  await ctx.nginxSave()
  assert.equal(ctx.appliedNginxConfig, '# live')
  assert.equal(ctx.latestTemplateDiffers, true)
  assert.equal(ctx.saveLoading, false)
  assert.match(ctx.errors[0], /validation failed/)
})

test('editing while a save is in flight does not mark the new draft as applied', async () => {
  let complete
  const ctx = harness({ exec: async () => new Promise(resolve => { complete = resolve }) })
  ctx.appliedNginxConfig = '# live'; ctx.nginxConfig = '# submitted'; ctx.latestNginxConfig = '# newest draft'
  const saving = ctx.nginxSave()
  while (!complete) await new Promise(resolve => setImmediate(resolve))
  ctx.nginxConfig = '# newest draft'
  complete()
  await saving
  assert.equal(ctx.appliedNginxConfig, '# submitted')
  assert.equal(ctx.nginxConfig, '# newest draft')
  assert.equal(ctx.latestTemplateDiffers, true)
})

test('optional template shell reads content literally, succeeds when absent and propagates cat errors', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-template-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'site.conf')
  const command = helpers.latestNginxTemplateCommand('site.conf').replaceAll('/www/server/nginx/template-configs', dir)
  let result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' })
  assert.equal(result.status, 0); assert.equal(result.stdout, '')
  const content = '# $HOME `example` <script>literal</script>\nserver { listen 9000; }\n'
  fs.writeFileSync(file, content)
  result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' })
  assert.equal(result.status, 0); assert.equal(result.stdout, content)
  result = spawnSync('/bin/sh', ['-c', 'cat() { return 7; }\n' + command], { encoding: 'utf8' })
  assert.equal(result.status, 7)
})


function containerHarness(podLists) {
  let queries = 0
  const api = { get: async url => {
    if (url.includes('/deployments/')) return { data: { metadata: { name: 'nginx' }, spec: {
      template: { spec: { containers: [{ name: 'nginx' }] } },
      selector: { matchLabels: { app: 'nginx' } }
    } } }
    return { data: { items: podLists[Math.min(queries++, podLists.length - 1)] } }
  } }
  const component = new Function('panelAxios', 'Editor', 'ElMessageBox', ...helperNames, source)(api, {}, { confirm: async () => {} }, ...helperValues)
  return { ...component.methods, context: { gatewayAvailable: true, toolName: 'nginx', toolNamespace: 'default',
    appGroup: { status: { runtime: { items: [{ kind: 'Deployment', name: 'nginx', namespace: 'default' }] } } } }, getNginxDeploymentName: () => 'nginx' }
}

const nginxPod = (name, ready, state = { running: {} }) => ({
  metadata: { name },
  status: { phase: 'Running', containerStatuses: [{ name: 'nginx', ready, state }] }
})

test('prefers a ready running nginx container over an earlier unready pod', async () => {
  const ctx = containerHarness([[nginxPod('unready', false), nginxPod('ready', true)]])
  assert.deepEqual(await ctx.getNginxContainer(), { podName: 'ready', containerName: 'nginx' })
})

test('unready running nginx container supports reading and applying configuration', async () => {
  const selector = containerHarness([[nginxPod('recoverable', false)]])
  const calls = []
  const ctx = harness({ exec: async (container, pod, command) => {
    calls.push({ container, pod })
    return { data: command.includes('LATEST_FILE=') ? '# latest' : '# current' }
  } })
  ctx.getNginxContainer = selector.getNginxContainer.bind(selector)
  await ctx.loadNginxConfig()
  assert.equal(ctx.nginxConfig, '# current')
  assert.equal(ctx.latestNginxConfig, '# latest')
  ctx.nginxConfig = '# repaired'
  await ctx.nginxSave()
  assert.equal(ctx.appliedNginxConfig, '# repaired')
  assert.deepEqual(calls, Array.from({ length: 3 }, () => ({ container: 'nginx', pod: 'recoverable' })))
  assert.deepEqual(ctx.errors, [])
})

test('ignores deleting pods and containers that are not actually running', async () => {
  const deleting = nginxPod('deleting', true)
  deleting.metadata.deletionTimestamp = '2026-10-15T00:00:00Z'
  const wrongContainer = nginxPod('other-container', true)
  wrongContainer.status.containerStatuses[0].name = 'sidecar'
  const pending = nginxPod('pending', true)
  pending.status.phase = 'Pending'
  const ctx = containerHarness([[
    deleting,
    nginxPod('waiting', true, { waiting: { reason: 'CrashLoopBackOff' } }),
    nginxPod('terminated', true, { terminated: { exitCode: 1 } }),
    nginxPod('missing-state', true, {}),
    wrongContainer, pending,
    nginxPod('usable', false)
  ]])
  assert.deepEqual(await ctx.getNginxContainer(), { podName: 'usable', containerName: 'nginx' })
})

test('retries when no container is running and recovers when one starts', async () => {
  const ctx = containerHarness([
    [nginxPod('starting', false, { waiting: { reason: 'ContainerCreating' } })],
    [nginxPod('started', false)]
  ])
  assert.equal((await ctx.getNginxContainer()).podName, 'started')
})

test('reports the recovery requirement when nginx remains stopped', async () => {
  const ctx = containerHarness([[nginxPod('stopped', false, { waiting: { reason: 'CrashLoopBackOff' } })]])
  await assert.rejects(ctx.getNginxContainer(), /Nginx 容器尚未运行.*请先恢复容器运行/)
})


test('disabled gateway waits for explicit preparation without exec into the pause container', async () => {
  const state = { config: { enabled: false }, initialNginxConfig: '# tool-generated initial configuration' }
  class Controller { async load() { return state } }
  const component = new Function('panelAxios', 'Editor', 'GatewayController', 'GATEWAY_CONTAINERS', ...helperNames, source)({
    get: async () => ({ data: { metadata: { name: 'tool', annotations: { variants: '{}' } }, spec: { template: { spec: { containers: [{ image: 'pause:3.10' }] } } } } })
  }, {}, Controller, 'variants', ...helperValues)
  let readCalls = 0
  const ctx = { ...component.data(), ...component.methods, context: { gatewayAvailable: true, toolName: 'tool', toolNamespace: 'default',
    appGroup: { status: { runtime: { items: [{ kind: 'Deployment', name: 'tool', namespace: 'default' }] } } } },
    getNginxDeploymentName: () => 'tool', getAppgroupName: () => 'app',
    loadNginxConfig: async () => { readCalls++ }
  }
  await component.created.call(ctx)
  assert.equal(ctx.gatewayEnabled, false)
  assert.equal(ctx.gatewayManaged, true)
  assert.equal(ctx.nginxConfig, '')
  assert.equal(ctx.gatewayEditing, false)
  assert.equal(ctx.loading, false)
  assert.equal(readCalls, 0)
})

test('later-enabled gateway reads the stored candidate instead of using workload metadata', async () => {
  const ctx = harness({ exec: async () => ({ data: '# stored template' }) })
  ctx.gatewayController = { state: { config: { defaultEnabled: false, nginxConfig: '# obsolete metadata template' } } }
  await ctx.loadLatestTemplate('nginx', 'pod', 'site.test.conf')
  assert.equal(ctx.latestNginxConfig, '# stored template')
  assert.equal(ctx.latestTemplateError, '')
})

test('a tool-generated initial configuration is not shown as the application latest template', async () => {
  const ctx = harness({ exec: async () => ({ data: '' }) })
  ctx.gatewayController = { state: { initialNginxConfig: '# tool-generated', config: {} } }
  await ctx.loadLatestTemplate('nginx', 'pod', 'site.test.conf')
  assert.equal(ctx.latestNginxConfig, null)
  assert.equal(ctx.latestTemplateDiffers, false)
})

test('preparing displays the existing file or default draft and waits for explicit saving', async () => {
  for (const exists of [true, false]) {
    const ctx = harness({ exec: async () => ({ data: '# candidate' }) })
    ctx.gatewayEnabled = false
    ctx.gatewayController = { prepare: async () => ({ exists, content: exists ? '# stored' : '# default',
      containerName: 'nginx', podName: 'preparation', fileName: 'site.conf' }),
      switch: async () => { throw new Error('must not enable yet') }
    }
    await ctx.prepareGateway()
    assert.equal(ctx.gatewayEditing, true)
    assert.equal(ctx.gatewayConfigExists, exists)
    assert.equal(ctx.gatewayEnabled, false)
    assert.equal(ctx.nginxConfig, exists ? '# stored' : '# default')
    assert.equal(ctx.appliedNginxConfig, exists ? '# stored' : '')
    assert.equal(ctx.latestNginxConfig, '# candidate')
    assert.equal(ctx.gatewayBusy, false)
  }
})

test('preparation failure keeps retry available without allowing save', async () => {
  const ctx = harness()
  ctx.gatewayEnabled = false
  ctx.gatewayController = { prepare: async () => { throw new Error('read denied') } }
  await ctx.prepareGateway()
  assert.equal(ctx.gatewayEditing, false)
  assert.equal(ctx.gatewayRetry, true)
  assert.match(ctx.gatewayError, /read denied/)
})

test('syntax failure keeps the editing stage and user draft across repeated submissions', async () => {
  const ctx = harness()
  ctx.gatewayEnabled = false
  ctx.gatewayEditing = true
  ctx.appliedNginxConfig = '# stored'
  ctx.gatewayController = { switch: async () => {
    throw Object.assign(new Error('nginx: unexpected "}"'), { nginxValidationFailed: true })
  } }
  for (const content of ['# invalid', '# edited again']) {
    ctx.nginxConfig = content
    await ctx.switchGateway(true, true)
    assert.equal(ctx.gatewayEditing, true)
    assert.equal(ctx.gatewayEnabled, false)
    assert.equal(ctx.gatewayValidationFailed, true)
    assert.equal(ctx.nginxConfig, content)
    assert.equal(ctx.appliedNginxConfig, '# stored')
    assert.equal(ctx.gatewayBusy, false)
  }
})

test('successful explicit save continues enabling without the normal editor restart', async () => {
  const ctx = harness()
  ctx.gatewayEditing = true
  ctx.gatewayEnabled = false
  ctx.nginxConfig = '# confirmed'
  let restarted = false
  let loaded = false
  ctx.reload = async () => { restarted = true }
  ctx.loadNginxConfig = async () => { loaded = true }
  ctx.gatewayController = { switch: async (enabled, content, options) => {
    assert.equal(enabled, true)
    assert.equal(content, '# confirmed')
    assert.deepEqual(options, { saveConfig: true })
    return { config: { enabled: true } }
  } }
  await ctx.switchGateway(true, true)
  assert.equal(ctx.gatewayEditing, false)
  assert.equal(ctx.gatewayEnabled, true)
  assert.equal(ctx.gatewayError, '')
  assert.equal(loaded, true)
  assert.equal(restarted, false)
})

test('failure after startup exits editing mode and keeps routing retry available', async () => {
  const ctx = harness()
  ctx.gatewayEditing = true
  ctx.gatewayEnabled = false
  ctx.nginxConfig = '# confirmed'
  ctx.gatewayController = {
    switch: async () => { throw Object.assign(new Error('Ingress denied'), { nginxConfigSaved: true }) },
    load: async () => ({ config: { enabled: true } })
  }
  await ctx.switchGateway(true, true)
  assert.equal(ctx.gatewayEditing, false)
  assert.equal(ctx.gatewayEnabled, true)
  assert.equal(ctx.gatewayRetry, true)
  assert.equal(ctx.nginxConfig, '# confirmed')
})

test('normal saves show captured nginx diagnostics without restarting after validation failure', async () => {
  const ctx = harness({ exec: async () => ({ data: 'W7_NGINX_VALIDATION_FAILED\nnginx: [emerg] invalid directive\n' }) })
  let restarted = false
  ctx.reload = async () => { restarted = true }
  ctx.nginxConfig = '# invalid'
  ctx.appliedNginxConfig = '# live'
  await ctx.nginxSave()
  assert.equal(restarted, false)
  assert.equal(ctx.nginxConfig, '# invalid')
  assert.equal(ctx.appliedNginxConfig, '# live')
  assert.match(ctx.errors[0], /invalid directive/)
})

test('shared save shell restores invalid changes, keeps diagnostics and writes literal valid content', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-repair-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'site.conf')
  const candidate = path.join(dir, 'candidate.conf')
  fs.writeFileSync(file, '# original\n', { mode: 0o640 })
  fs.writeFileSync(candidate, '# latest template\n')
  const run = (content, valid) => spawnSync('/bin/sh', ['-c', `nginx() { echo 'nginx: [emerg] invalid directive' >&2; return ${valid ? 0 : 1}; }\n`
    + helpers.saveNginxConfigCommand(content, 'site.conf').replaceAll('/www/server/nginx/conf.d', dir)], { encoding: 'utf8' })
  const invalid = run('# invalid edit', false)
  assert.equal(invalid.status, 0)
  assert.throws(() => helpers.checkNginxValidation(invalid.stdout), /invalid directive/)
  assert.equal(fs.readFileSync(file, 'utf8'), '# original\n')
  assert.equal(fs.readFileSync(candidate, 'utf8'), '# latest template\n')
  assert.equal(fs.statSync(file).mode & 0o777, 0o640)
  const content = '# $HOME `literal` W7_NGINX_EOF\nserver { listen 80; }'
  const valid = run(content, true)
  assert.equal(valid.status, 0)
  assert.doesNotThrow(() => helpers.checkNginxValidation(valid.stdout))
  assert.equal(fs.readFileSync(file, 'utf8'), content)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['candidate.conf', 'site.conf'])
  for (const name of ['../site.conf', 'site.conf;echo bad', 'site\n.conf']) {
    assert.throws(() => helpers.requireNginxConfigFileCommand(name), /文件名不合法/)
  }
})

test('tool defaults provide PHP-FPM, HTTP proxy and static site starting points', async () => {
  const config = { applicationService: 'app', applicationPort: 9000 }
  const application = { metadata: { name: 'app', namespace: 'default' } }
  application.spec = { template: { spec: { containers: [{ image: 'registry.test/php-env:8.3' }] } } }
  const php = helpers.defaultGatewayNginxConfig(application, config, 'app.test')
  assert.match(php, /fastcgi_pass app\.default\.svc\.cluster\.local:9000;/)
  assert.ok(php.includes('location ~ ^/(.+\\.php)(/.*)?$'))
  assert.ok(php.includes('location ~ /\\.'))
  assert.ok(php.includes('SCRIPT_FILENAME /www/wwwroot$fastcgi_script_name;'))
  assert.match(php, /root \/www\/wwwroot;/)
  application.spec.template.spec.containers[0].image = 'node:22'
  const http = helpers.defaultGatewayNginxConfig(application, config, 'app.test')
  assert.match(http, /proxy_pass http:/)
  assert.ok(!http.includes('fastcgi_pass'))
  const staticSite = helpers.defaultGatewayNginxConfig(application, { ...config, applicationPort: 0 }, 'app.test')
  assert.match(staticSite, /try_files \$uri \$uri\/ =404;/)
  assert.ok(staticSite.includes('location ~ \\.php(?:/|$)'))
  assert.ok(!staticSite.includes('proxy_pass'))
  assert.throws(() => helpers.defaultGatewayNginxConfig(application, config, 'app.test;return 200'), /站点域名/)
})

test('first save creates a valid file and removes an invalid new file, preserving drafts outside storage', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-first-save-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'conf.d', 'site.test.conf')
  const run = (content, valid) => spawnSync('/bin/sh', ['-c', `nginx() { return ${valid ? 0 : 1}; }\n`
    + helpers.saveNginxConfigCommand(content, 'site.test.conf', { allowCreate: true }).replaceAll('/www/server/nginx', dir)], { encoding: 'utf8' })
  const invalidFirst = run('# invalid first', false)
  assert.equal(invalidFirst.status, 0)
  assert.match(invalidFirst.stdout, /^W7_NGINX_VALIDATION_FAILED\n/)
  assert.equal(fs.existsSync(file), false)
  assert.equal(run('# confirmed $HOME `literal`', true).status, 0)
  const existing = fs.readFileSync(file, 'utf8')
  assert.equal(existing, '# confirmed $HOME `literal`')
  const invalidExisting = run('# invalid replacement', false)
  assert.equal(invalidExisting.status, 0)
  assert.match(invalidExisting.stdout, /^W7_NGINX_VALIDATION_FAILED\n/)
  assert.equal(fs.readFileSync(file, 'utf8'), existing)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['site.test.conf'])
})

test('preparation shell reads exact content, distinguishes empty from missing and never creates a file', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-read-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'site.conf')
  const read = () => spawnSync('/bin/sh', ['-c', helpers.readGatewayNginxConfigCommand('site.conf').replaceAll('/www/server/nginx/conf.d', dir)], { encoding: 'utf8' })
  assert.equal(read().stdout, 'MISSING\n')
  assert.deepEqual(fs.readdirSync(dir), [])
  fs.writeFileSync(file, '')
  assert.equal(read().stdout, 'EXISTING\n')
  fs.writeFileSync(file, '# $HOME `literal`\n')
  assert.equal(read().stdout, 'EXISTING\n# $HOME `literal`\n')
  fs.unlinkSync(file)
  fs.mkdirSync(file)
  assert.notEqual(read().status, 0)
})
