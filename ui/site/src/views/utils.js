import { deploymentGroup, podSelector, workloadPods } from '../../../appgroup.mjs'
import panelAxios from "@/utils/panel"

export const emitWujieEvent = (eventName, ...args) => {
    const handles = window.$wujie?.props?.handles
    const handle = handles?.[eventName]
    if (typeof handle === 'function') {
        return handle.apply(handles, args)
    }

    return window.$wujie?.bus?.$emit?.(eventName, ...args)
}

async function getWorkload(manager, row) {
    const name = row.app_name.replace(/_/g, '-')
    const { data } = await panelAxios.get(manager.paths.deployments + '/' + encodeURIComponent(name))
    const meta = data?.metadata
    const group = deploymentGroup(data)
    if (!meta?.uid || meta.deletionTimestamp || meta.namespace !== manager.namespace || meta.name !== name ||
        !group || group === manager.group || (row.group !== undefined && row.group !== group) ||
        (row.workloadUid && row.workloadUid !== meta.uid)) {
        throw new Error('环境工作负载归属已变化，请刷新后重试')
    }
    return data
}

export async function environmentState(manager, row) {
    const deployment = await getWorkload(manager, row)
    const { data } = await panelAxios.get(manager.paths.pods, { params: { labelSelector: podSelector(deployment) } })
    return { deployment, pods: workloadPods(deployment, data.items) }
}

async function openEnvironment(manager, row, log) {
    const { deployment, pods } = await environmentState(manager, row)
    const containers = deployment.spec.template.spec.containers
    const container = containers.find(c => c.name === deployment.metadata.name) || containers[0]
    const pod = pods.find(p => p.status?.phase === 'Running' && p.spec.containers.some(c => c.name === container.name))
    if (!pod) throw new Error('没有可用的环境 Pod')
    const namespace = manager.namespace
    if (log) {
        emitWujieEvent('podLog', {
            name: pod.metadata.name, container: container.name, namespace, containerList: pod.spec.containers
        })
    } else {
        const params = new URLSearchParams({ pod: pod.metadata.name, namespace, containerName: container.name, type: 'bin/sh' })
        emitWujieEvent('openPage', { title: '终端命令', src: '/dialog/pod-webshell?' + params })
    }
}

export const environmentActions = {
    terminal(row) {
        return openEnvironment(this.manager, row, false).catch(error => this.$message.error(error.message))
    },
    envLog(row) {
        return openEnvironment(this.manager, row, true).catch(error => this.$message.error(error.message))
    },
    async reloadEnvironment(row) {
        try {
            const { metadata } = await getWorkload(this.manager, row)
            await panelAxios.patch(this.manager.paths.deployments + '/' + encodeURIComponent(metadata.name), {
                metadata: { uid: metadata.uid },
                spec: { template: { metadata: { labels: { reload: String(Date.now()) } } } }
            }, { headers: { 'Content-Type': 'application/strategic-merge-patch+json' } })
            this.$message.success('重启成功')
        } catch (error) {
            this.$message.error(error.message)
        }
    }
}

export const isContainerReady = (containerStatus) => {
    if (!containerStatus) {
        return false
    }

    return containerStatus.ready && containerStatus.started !== false && !!containerStatus.state?.running
}

export const isPodReadyForDeployment = (pod, containers) => {
    if (!pod || !containers?.length) {
        return false
    }

    if (pod.metadata?.deletionTimestamp || pod.status?.phase !== 'Running') {
        return false
    }

    const desiredContainers = containers
        .filter(container => container?.name)
        .map(container => ({
            name: container.name,
            image: container.image
        }))

    if (!desiredContainers.length) {
        return false
    }

    const podReady = (pod.status?.conditions || []).some(condition => {
        return condition.type === 'Ready' && condition.status === 'True'
    })

    if (!podReady) {
        return false
    }

    const podSpecContainers = pod.spec?.containers || []
    const containerStatuses = pod.status?.containerStatuses || []

    return desiredContainers.every((container) => {
        const podContainer = podSpecContainers.find(item => item.name === container.name)
        const containerStatus = containerStatuses.find(item => item.name === container.name)

        if (!podContainer || !containerStatus) {
            return false
        }

        if (container.image && podContainer.image !== container.image) {
            return false
        }

        return isContainerReady(containerStatus)
    })
}

export const getEnvironmentStatus = (deployment, pods) => {
    const replicas = deployment?.spec?.replicas ?? 0
    if (replicas <= 0) {
        return 0
    }

    const observedGeneration = deployment?.status?.observedGeneration
    const generation = deployment?.metadata?.generation
    if (generation && observedGeneration && observedGeneration < generation) {
        return 0
    }

    const containers = deployment?.spec?.template?.spec?.containers || []
    if (!containers.length) {
        return 0
    }

    const readyPods = (pods || []).filter(pod => isPodReadyForDeployment(pod, containers))

    return pods?.length > 0 && readyPods.length === pods.length ? 1 : 2
}

const PATH_TOKEN_REGEX = /[^.[\]]+|\[(?:(-?\d+)|'((?:\\.|[^'])*)'|"((?:\\.|[^"])*)")\]/g

const isPlainObject = (value) => {
    return Object.prototype.toString.call(value) === '[object Object]'
}

const cloneValue = (value) => {
    if (Array.isArray(value)) {
        return value.map(item => cloneValue(item))
    }

    if (isPlainObject(value)) {
        return Object.keys(value).reduce((result, key) => {
            result[key] = cloneValue(value[key])
            return result
        }, {})
    }

    return value
}

const parsePath = (path) => {
    if (typeof path !== 'string' || !path.trim()) {
        return []
    }

    const tokens = []
    path.replace(PATH_TOKEN_REGEX, (match, numberToken, singleQuoteToken, doubleQuoteToken) => {
        if (numberToken !== undefined) {
            tokens.push(Number(numberToken))
        } else if (singleQuoteToken !== undefined) {
            tokens.push(singleQuoteToken.replace(/\\'/g, "'"))
        } else if (doubleQuoteToken !== undefined) {
            tokens.push(doubleQuoteToken.replace(/\\"/g, '"'))
        } else {
            tokens.push(match)
        }

        return match
    })

    return tokens
}

const parseTargetRule = (target) => {
    if (typeof target !== 'string') {
        return {
            path: [],
            pickIndexes: [],
        }
    }

    const matched = target.match(/^(.*)\[(\s*\d+\s*,\s*\d+(?:\s*,\s*\d+)*)\]\s*$/)
    if (!matched) {
        return {
            path: parsePath(target),
            pickIndexes: [],
        }
    }

    return {
        path: parsePath(matched[1]),
        pickIndexes: matched[2].split(',').map(item => Number(item.trim())).filter(item => !Number.isNaN(item)),
    }
}

const getValueByPath = (source, pathTokens) => {
    return pathTokens.reduce((result, token) => {
        if (result === undefined || result === null) {
            return undefined
        }

        return result[token]
    }, source)
}

const ensureContainer = (nextToken) => {
    return typeof nextToken === 'number' ? [] : {}
}

const setValueByPath = (source, pathTokens, value) => {
    if (!pathTokens.length) {
        return
    }

    let current = source
    for (let index = 0; index < pathTokens.length - 1; index += 1) {
        const token = pathTokens[index]
        const nextToken = pathTokens[index + 1]

        if (current[token] === undefined || current[token] === null) {
            current[token] = ensureContainer(nextToken)
        }

        current = current[token]
    }

    current[pathTokens[pathTokens.length - 1]] = value
}

const isAnnotationPath = (pathTokens) => {
    return pathTokens.includes('annotations')
}

const normalizeListItem = (item) => {
    if (item === undefined || item === null) {
        return ''
    }

    if (typeof item === 'string') {
        return item.trim()
    }

    return item
}

const getUniqueKey = (item) => {
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean' || item === null || item === undefined) {
        return String(item)
    }

    return JSON.stringify(item)
}

const mergeUniqueList = (currentList, nextList) => {
    const merged = []
    const seen = new Set()

    currentList.concat(nextList).forEach(item => {
        const normalizedItem = normalizeListItem(item)
        if (normalizedItem === '') {
            return
        }

        const uniqueKey = getUniqueKey(normalizedItem)
        if (seen.has(uniqueKey)) {
            return
        }

        seen.add(uniqueKey)
        merged.push(cloneValue(normalizedItem))
    })

    return merged
}

const splitCommaString = (value) => {
    return String(value)
        .split(',')
        .map(item => item.trim())
        .filter(item => item !== '')
}

const pickSourceValue = (value, pickIndexes) => {
    if (!pickIndexes.length) {
        return cloneValue(value)
    }

    if (Array.isArray(value)) {
        return pickIndexes.map(index => value[index]).filter(item => item !== undefined)
    }

    if (typeof value === 'string') {
        const parts = value.split(/[/:@]/).map(item => item.trim()).filter(item => item !== '')
        return pickIndexes.map(index => parts[index]).filter(item => item !== undefined)
    }

    return cloneValue(value)
}

const normalizeIncomingValue = (value, currentValue, pathTokens) => {
    const shouldUseCommaString = isAnnotationPath(pathTokens) || typeof currentValue === 'string'
    if (Array.isArray(value) && shouldUseCommaString) {
        return mergeUniqueList([], value).join(',')
    }

    return cloneValue(value)
}

const mergeValue = (currentValue, incomingValue, pathTokens) => {
    if (currentValue === undefined || currentValue === null || currentValue === '') {
        return normalizeIncomingValue(incomingValue, currentValue, pathTokens)
    }

    if (Array.isArray(currentValue)) {
        const nextList = Array.isArray(incomingValue) ? incomingValue : [incomingValue]
        return mergeUniqueList(currentValue, nextList)
    }

    if (typeof currentValue === 'string') {
        const currentList = splitCommaString(currentValue)
        const nextList = Array.isArray(incomingValue)
            ? incomingValue
            : (typeof incomingValue === 'string' ? splitCommaString(incomingValue) : [incomingValue])
        return mergeUniqueList(currentList, nextList).join(',')
    }

    if (isPlainObject(currentValue) && isPlainObject(incomingValue)) {
        return {
            ...currentValue,
            ...incomingValue,
        }
    }

    return cloneValue(incomingValue)
}

export const fillData = (data, autoFillRules, sourceData) => {
    let rules = autoFillRules

    if (typeof rules === 'string') {
        try {
            rules = JSON.parse(rules)
        } catch (error) {
            return data
        }
    }

    if (!Array.isArray(rules)) {
        return data
    }

    rules.forEach(rule => {
        const sourcePath = parsePath(rule?.source)
        const targetRule = parseTargetRule(rule?.target)

        if (!sourcePath.length || !targetRule.path.length) {
            return
        }

        const sourceValue = getValueByPath(sourceData, sourcePath)
        if (sourceValue === undefined || sourceValue === null || sourceValue === '') {
            return
        }

        const incomingValue = pickSourceValue(sourceValue, targetRule.pickIndexes)
        if (Array.isArray(incomingValue) && !incomingValue.length) {
            return
        }

        const currentValue = getValueByPath(sourceData, targetRule.path)
        const mergedValue = mergeValue(currentValue, incomingValue, targetRule.path)
        setValueByPath(data, targetRule.path, mergedValue)
    })

    return data
}
