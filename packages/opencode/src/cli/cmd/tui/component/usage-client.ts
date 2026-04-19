import { createMemo, createResource, createRoot, type Accessor } from "solid-js"
import { useLocal } from "@tui/context/local"
import { useSDK } from "@tui/context/sdk"
import { useTuiConfig } from "../context/tui-config"
import type { UsageResult } from "./usage-data"
import { resolveUsageProvider, type UsageDisplayMode, type UsageScope } from "@/usage/command"

type UsageResource = {
  data: Accessor<UsageResult | undefined>
  refetch: () => void
  scope: () => UsageScope
  provider: () => string | null
}

export async function fetchUsage(
  sdk: ReturnType<typeof useSDK>,
  params: {
    provider?: string
    refresh?: boolean
    command?: string
    modelProviderID?: string
    showUsageProviderScope?: UsageScope
    showUsageValueMode?: UsageDisplayMode
  },
): Promise<UsageResult> {
  const response = await sdk.client.usage.get(params)
  const data = response.data as UsageResult | undefined
  return {
    entries: data?.entries ?? [],
    errors: data?.errors ?? [],
    error: data?.error,
    mode: data?.mode,
  }
}

// The usage resource is cached at module scope. The sidebar plugin's slot callback
// re-runs every time the slot system re-renders, which would otherwise instantiate
// a fresh createResource on every call — each instance firing its own initial fetch.
// We detach the resource into a long-lived reactive root the first time the hook is
// called, and return the same accessors from then on. Provider/scope inputs are
// read from the useLocal / useTuiConfig contexts, which are app-wide singletons, so
// reusing the resource across callers is safe.
let cached: UsageResource | null = null

export function useUsageResource(): UsageResource {
  if (cached) return cached

  const local = useLocal()
  const sdk = useSDK()
  const tuiConfig = useTuiConfig()

  createRoot(() => {
    const scope = createMemo<UsageScope>(() => tuiConfig.show_usage_provider_scope ?? "current")
    const provider = createMemo(() =>
      resolveUsageProvider({
        scope: scope(),
        modelProviderID: local.model.current()?.providerID ?? null,
      }),
    )

    const [data, { refetch }] = createResource(
      () => `${scope()}\u0000${provider() ?? ""}`,
      async () => {
        const currentScope = scope()
        const currentProvider = provider()
        if (currentScope === "current" && !currentProvider) {
          return { entries: [], errors: [] }
        }
        return fetchUsage(sdk, { provider: currentProvider ?? undefined, refresh: false })
      },
      { initialValue: { entries: [], errors: [] } },
    )

    cached = { data, refetch, scope, provider }
  })

  return cached!
}
