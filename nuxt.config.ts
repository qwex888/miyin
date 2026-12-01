// https://nuxt.com/docs/api/configuration/nuxt-config
import pkg from './package.json' with { type: 'json' }
import { fileURLToPath } from 'node:url'
import { sourceWorkerPlugin } from './build/sourceWorkerPlugin'

const appBaseURL = process.env.NUXT_APP_BASE_URL || process.env.GATEWAY_PREFIX || '/'
const normalizedBase = appBaseURL.endsWith('/') ? appBaseURL : `${appBaseURL}/`

export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  future: { compatibilityVersion: 4 },
  modules: ['@vueuse/nuxt'],
  devtools: { enabled: true },
  css: ['~/assets/css/main.css'],
  // 尝试兼容 iOS 15：声明 safari15 后 Nuxt 会关闭 #entry importmap（该特性需 Safari 16.4+）
  vite: {
    build: {
      target: 'safari15',
    },
  },
  app: {
    // 飞牛统一网关下为 /app/miyin/；本地默认 /
    baseURL: normalizedBase,
    head: {
      htmlAttrs: {
        lang: 'zh-CN',
      },
      // 禁止双指缩放（H5）
      viewport:
        'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover',
      script: [
        {
          // iOS 15.0–15.3 兼容：devalue 解析 __NUXT_DATA__ 时用到 Object.hasOwn（Safari 15.4+），
          // 缺失会导致启动即抛错白屏；内联脚本先于 module 入口执行，可在 payload 解析前补齐
          innerHTML:
            'if(!Object.hasOwn)Object.hasOwn=function(o,k){return Object.prototype.hasOwnProperty.call(o,k)};' +
            'if(!Array.prototype.findLast)Array.prototype.findLast=function(f,t){for(var i=this.length-1;i>=0;i--)if(f.call(t,this[i],i,this))return this[i]};' +
            'if(!Array.prototype.findLastIndex)Array.prototype.findLastIndex=function(f,t){for(var i=this.length-1;i>=0;i--)if(f.call(t,this[i],i,this))return i;return-1};',
        },
      ],
      link: [
        { rel: 'icon', type: 'image/svg+xml', href: `${normalizedBase}favicon.svg` },
        { rel: 'apple-touch-icon', href: `${normalizedBase}logo-192.png` },
      ],
      meta: [{ name: 'theme-color', content: '#0f766e' }],
    },
  },
  nitro: {
    preset: 'node-server',
    rollupConfig: { plugins: [sourceWorkerPlugin(fileURLToPath(new URL('./server/services/sourceRuntimeWorker.ts', import.meta.url)))] },
    esbuild: {
      options: {
        target: 'node20',
      },
    },
    externals: {
      external: ['better-sqlite3'],
    },
  },
  runtimeConfig: {
    // 默认仅占位；运行时优先读 AUTH_TOKEN / SESSION_SECRET 等（见 server/utils/runtimeEnv.ts）
    // Nuxt 亦可被 NUXT_AUTH_TOKEN、NUXT_SESSION_SECRET、NUXT_DATA_DIR、NUXT_DOWNLOAD_DIR 覆盖
    authToken: '',
    dataDir: './data',
    downloadDir: './downloads',
    sessionSecret: '',
    public: {
      appName: '觅音',
      appVersion: pkg.version,
      repoUrl: 'https://github.com/qwex888/miyin',
      feedbackUrl: 'https://github.com/qwex888/miyin/issues/new',
      updateManifestUrl:
        'https://github.com/qwex888/miyin/releases/latest/download/latest.json',
    },
  },
})
