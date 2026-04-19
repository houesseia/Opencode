export type UsageProviderInfo = {
  authKeys: readonly string[]
  displayName: string
  requiresOAuth: boolean
}

// Providers are listed in alphabetical order by company name. Display order
// follows this declaration order end-to-end (see usage/store.ts getAuthenticatedProviders
// and server/routes/instance/usage.ts response mapping, both preserve order).
export const usageProviders = {
  anthropic: {
    authKeys: ["anthropic"],
    displayName: "Anthropic Claude",
    requiresOAuth: true,
  },
  "github-copilot": {
    authKeys: ["github-copilot"],
    displayName: "GitHub Copilot",
    requiresOAuth: true,
  },
  openai: {
    authKeys: ["openai"],
    displayName: "OpenAI ChatGPT",
    requiresOAuth: true,
  },
} as const

export type UsageProviderId = keyof typeof usageProviders

export function isUsageProvider(provider: string): provider is UsageProviderId {
  return provider in usageProviders
}

export function getUsageProviderInfo(provider: string): UsageProviderInfo | null {
  if (!isUsageProvider(provider)) return null
  return usageProviders[provider]
}

export function listUsageProviders(): Array<{ id: UsageProviderId } & UsageProviderInfo> {
  const providers = Object.keys(usageProviders) as UsageProviderId[]
  return providers.map((id) => ({ id, ...usageProviders[id] }))
}
