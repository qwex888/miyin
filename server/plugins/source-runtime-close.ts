import { resetSourceRuntimeState } from '../services/sourceRuntime'

export default defineNitroPlugin((app) => {
  app.hooks.hook('close', () => resetSourceRuntimeState())
})
