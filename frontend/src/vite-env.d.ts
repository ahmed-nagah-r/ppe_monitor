/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string
  readonly VITE_WS_URL?: string
  readonly VITE_INFERENCE_URL?: string
  readonly VITE_ENABLE_DEMO_PAGES?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
