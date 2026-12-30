import axios from "axios";
import { getPanelToken } from './auth-token';

const myAxios = axios.create({
    baseURL: '',
    timeout: 900000
});


const newApiSuffix = '/panel-api/v1'

myAxios.interceptors.request.use((config) => {
    config.headers = config.headers || {}
    config.headers.Authorization = `Bearer ${getPanelToken()}`
    if (config.url.includes('/apps/v1') || config.url.includes('/apis/w7panel.com/') || config.url.includes('/api/v1') || config.url.includes('/apis/batch/v1') || config.url.includes('/apis/networking.k8s.io')) {
        config.url = '/k8s-proxy' + config.url
    }
    return config
})

myAxios.exec = function (name, podName, shell, namespace = window.$wujie?.props?.namespace || 'default') {
    return myAxios.post(newApiSuffix + '/exec2', {
        podName: podName,
        containerName: name,
        tty: false,
        namespace,
        command: ["sh", "-c", shell]
    })
}

myAxios.execall = function (name, PodNames, shell, namespace = window.$wujie?.props?.namespace || 'default') {
    return myAxios.post(newApiSuffix + '/exec-all', {
        PodNames,
        containerName: name,
        tty: false,
        namespace,
        command: ["sh", "-c", shell]
    })
}


myAxios.wsExec = function (name, podName, shell, onMessage, onSuccess, onError, namespace = window.$wujie?.props?.namespace || 'default') {
    const ws = new WebSocket(`${newApiSuffix}/exec?podName=${podName}&containerName=${name}&tty=false&namespace=${encodeURIComponent(namespace)}&command=sh&command=-c&command=${encodeURIComponent(shell)}&api-token=${getPanelToken()}`)
    ws.onmessage = onMessage || function () {}
    ws.onclose = onSuccess || function () {}
    ws.onerror = onError || function () {}
}

export default myAxios;
