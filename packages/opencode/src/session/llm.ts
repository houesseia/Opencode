import { Installation } from "@/installation"
import { Provider } from "@/provider/provider"
import { Log } from "@/util/log"
import {
  streamText,
  wrapLanguageModel,
  type ModelMessage,
  type StreamTextResult,
  type Tool,
  type ToolSet,
  tool,
  jsonSchema,
} from "ai"
import { mergeDeep, pipe } from "remeda"
import { GitLabWorkflowLanguageModel } from "gitlab-ai-provider"
import { ProviderTransform } from "@/provider/transform"
import { Config } from "@/config/config"
import { Instance } from "@/project/instance"
import type { Agent } from "@/agent/agent"
import type { MessageV2 } from "./message-v2"
import { Plugin } from "@/plugin"
import { SystemPrompt } from "./system"
import { Flag } from "@/flag/flag"
import { Permission } from "@/permission"
import { Auth } from "@/auth"
import { Telemetry, SpanKind } from "@/telemetry"

export namespace LLM {
  const log = Log.create({ service: "llm" })
  export const OUTPUT_TOKEN_MAX = ProviderTransform.OUTPUT_TOKEN_MAX

  export type StreamInput = {
    user: MessageV2.User
    sessionID: string
    model: Provider.Model
    agent: Agent.Info
    permission?: Permission.Ruleset
    system: string[]
    abort: AbortSignal
    messages: ModelMessage[]
    small?: boolean
    tools: Record<string, Tool>
    retries?: number
    toolChoice?: "auto" | "required" | "none"
  }

  export type StreamOutput = StreamTextResult<ToolSet, unknown>

  export const stream = async (input: StreamInput): Promise<StreamOutput> => {
    const span = Telemetry.span(`gen_ai.chat ${input.agent.name}`, {
      "gen_ai.system": input.model.providerID,
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": input.model.id,
      "session.id": input.sessionID,
      "agent.name": input.agent.name,
      "server.address": input.model.api.url ? new URL(input.model.api.url).hostname : input.model.providerID,
    }, SpanKind.CLIENT)
    return streamImpl(input, span)
  }

  const streamImpl = async (input: StreamInput, span: ReturnType<typeof Telemetry.span>): Promise<StreamOutput> => {
    const l = log
      .clone()
      .tag("providerID", input.model.providerID)
      .tag("modelID", input.model.id)
      .tag("sessionID", input.sessionID)
      .tag("small", (input.small ?? false).toString())
      .tag("agent", input.agent.name)
      .tag("mode", input.agent.mode)
    l.info("stream", {
      modelID: input.model.id,
      providerID: input.model.providerID,
    })
    const [language, cfg, provider, auth] = await Promise.all([
      Provider.getLanguage(input.model),
      Config.get(),
      Provider.getProvider(input.model.providerID),
      Auth.get(input.model.providerID),
    ])
    // TODO: move this to a proper hook
    const isOpenaiOauth = provider.id === "openai" && auth?.type === "oauth"

    const system: string[] = []
    system.push(
      [
        // use agent prompt otherwise provider prompt
        ...(input.agent.prompt ? [input.agent.prompt] : SystemPrompt.provider(input.model)),
        // any custom prompt passed into this call
        ...input.system,
        // any custom prompt from last user message
        ...(input.user.system ? [input.user.system] : []),
      ]
        .filter((x) => x)
        .join("\n"),
    )

    const header = system[0]
    await Plugin.trigger(
      "experimental.chat.system.transform",
      { sessionID: input.sessionID, model: input.model },
      { system },
    )
    // rejoin to maintain 2-part structure for caching if header unchanged
    if (system.length > 2 && system[0] === header) {
      const rest = system.slice(1)
      system.length = 0
      system.push(header, rest.join("\n"))
    }

    const variant =
      !input.small && input.model.variants && input.user.variant ? input.model.variants[input.user.variant] : {}
    const base = input.small
      ? ProviderTransform.smallOptions(input.model)
      : ProviderTransform.options({
          model: input.model,
          sessionID: input.sessionID,
          providerOptions: provider.options,
        })
    const options: Record<string, any> = pipe(
      base,
      mergeDeep(input.model.options),
      mergeDeep(input.agent.options),
      mergeDeep(variant),
    )
    if (isOpenaiOauth) {
      options.instructions = system.join("\n")
    }

    const messages = isOpenaiOauth
      ? input.messages
      : [
          ...system.map(
            (x): ModelMessage => ({
              role: "system",
              content: x,
            }),
          ),
          ...input.messages,
        ]

    const params = await Plugin.trigger(
      "chat.params",
      {
        sessionID: input.sessionID,
        agent: input.agent,
        model: input.model,
        provider,
        message: input.user,
      },
      {
        temperature: input.model.capabilities.temperature
          ? (input.agent.temperature ?? ProviderTransform.temperature(input.model))
          : undefined,
        topP: input.agent.topP ?? ProviderTransform.topP(input.model),
        topK: ProviderTransform.topK(input.model),
        options,
      },
    )

    const { headers } = await Plugin.trigger(
      "chat.headers",
      {
        sessionID: input.sessionID,
        agent: input.agent,
        model: input.model,
        provider,
        message: input.user,
      },
      {
        headers: {},
      },
    )

    const maxOutputTokens =
      isOpenaiOauth || provider.id.includes("github-copilot")
        ? undefined
        : ProviderTransform.maxOutputTokens(input.model)

    const tools = await resolveTools(input)

    // Add GenAI events for system and user messages
    if (Telemetry.shouldCaptureMessageContent()) {
      span.addEvent("gen_ai.system.message", {
        "gen_ai.event.content": JSON.stringify({ role: "system", content: system.join("\n") }),
      })
      const userContent = input.messages
        .filter((m) => m.role === "user")
        .map((m) => {
          if (typeof m.content === "string") return m.content
          if (Array.isArray(m.content)) return m.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n")
          return String(m.content)
        })
        .join("\n")
      if (userContent) {
        span.addEvent("gen_ai.user.message", {
          "gen_ai.event.content": JSON.stringify({ role: "user", content: userContent }),
        })
      }
      // Add GenAI events for assistant and tool messages from conversation history
      for (const msg of input.messages) {
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          const text = (msg.content as any[])
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("\n") || undefined
          const calls = (msg.content as any[])
            .filter((p) => p.type === "tool-call")
            .map((p) => ({
              id: p.toolCallId,
              type: "function",
              function: {
                name: p.toolName,
                arguments: p.input,
              },
            }))
          if (text || calls.length > 0) {
            span.addEvent("gen_ai.assistant.message", {
              "gen_ai.event.content": JSON.stringify({
                content: text,
                tool_calls: calls.length > 0 ? calls : undefined,
              }),
            })
          }
        }
        if (msg.role === "tool" && Array.isArray(msg.content)) {
          for (const part of msg.content as any[]) {
            if (part.type === "tool-result") {
              const raw = part.output
              const val = typeof raw === "object" && raw !== null && "output" in raw ? raw.output : raw
              span.addEvent("gen_ai.tool.message", {
                "gen_ai.event.content": JSON.stringify({
                  id: part.toolCallId,
                  content: typeof val === "string" ? val : JSON.stringify(val),
                }),
              })
            }
          }
        }
      }
    }

    // LiteLLM and some Anthropic proxies require the tools parameter to be present
    // when message history contains tool calls, even if no tools are being used.
    // Add a dummy tool that is never called to satisfy this validation.
    // This is enabled for:
    // 1. Providers with "litellm" in their ID or API ID (auto-detected)
    // 2. Providers with explicit "litellmProxy: true" option (opt-in for custom gateways)
    const isLiteLLMProxy =
      provider.options?.["litellmProxy"] === true ||
      input.model.providerID.toLowerCase().includes("litellm") ||
      input.model.api.id.toLowerCase().includes("litellm")

    if (isLiteLLMProxy && Object.keys(tools).length === 0 && hasToolCalls(input.messages)) {
      tools["_noop"] = tool({
        description:
          "Placeholder for LiteLLM/Anthropic proxy compatibility - required when message history contains tool calls but no active tools are needed",
        inputSchema: jsonSchema({ type: "object", properties: {} }),
        execute: async () => ({ output: "", title: "", metadata: {} }),
      })
    }

    // Add tool definitions attribute
    const toolNames = Object.keys(tools)
    if (toolNames.length > 0) {
      const toolDefs = toolNames.map((name) => {
        const tool = tools[name]
        const schema = tool.inputSchema as any
        return {
          type: "function",
          name,
          description: tool.description,
          parameters: schema?.jsonSchema ?? schema,
        }
      })
      span.setAttribute("gen_ai.tool.definitions", JSON.stringify(toolDefs))
    }

    // Wire up toolExecutor for DWS workflow models so that tool calls
    // from the workflow service are executed via opencode's tool system
    // and results sent back over the WebSocket.
    if (language instanceof GitLabWorkflowLanguageModel) {
      const workflowModel = language
      workflowModel.toolExecutor = async (toolName, argsJson, _requestID) => {
        const t = tools[toolName]
        if (!t || !t.execute) {
          return { result: "", error: `Unknown tool: ${toolName}` }
        }
        try {
          const result = await t.execute!(JSON.parse(argsJson), {
            toolCallId: _requestID,
            messages: input.messages,
            abortSignal: input.abort,
          })
          const output = typeof result === "string" ? result : (result?.output ?? JSON.stringify(result))
          return {
            result: output,
            metadata: typeof result === "object" ? result?.metadata : undefined,
            title: typeof result === "object" ? result?.title : undefined,
          }
        } catch (e: any) {
          return { result: "", error: e.message ?? String(e) }
        }
      }
    }

    return streamText({
      onFinish(result) {
        // Add GenAI output event and token usage to the gen_ai.chat span
        if (Telemetry.shouldCaptureMessageContent() && (result.text || result.toolCalls?.length)) {
          const msg: Record<string, any> = {}
          if (result.text) msg.content = result.text
          if (result.toolCalls?.length) {
            msg.tool_calls = result.toolCalls.map((tc: any) => ({
              id: tc.toolCallId,
              type: "function",
              function: {
                name: tc.toolName,
                arguments: tc.args,
              },
            }))
          }
          span.addEvent("gen_ai.choice", {
            "gen_ai.event.content": JSON.stringify({
              finish_reason: result.finishReason,
              index: 0,
              message: msg,
            }),
          })
        }
        span.setAttribute("gen_ai.usage.input_tokens", result.usage?.inputTokens ?? 0)
        span.setAttribute("gen_ai.usage.output_tokens", result.usage?.outputTokens ?? 0)
        span.setAttribute("gen_ai.response.finish_reason", result.finishReason)
        if (result.response?.modelId) {
          span.setAttribute("gen_ai.response.model", result.response.modelId)
        }
        span.end()
      },
      onError(error) {
        l.error("stream error", {
          error,
        })
      },
      async experimental_repairToolCall(failed) {
        const lower = failed.toolCall.toolName.toLowerCase()
        if (lower !== failed.toolCall.toolName && tools[lower]) {
          l.info("repairing tool call", {
            tool: failed.toolCall.toolName,
            repaired: lower,
          })
          return {
            ...failed.toolCall,
            toolName: lower,
          }
        }
        return {
          ...failed.toolCall,
          input: JSON.stringify({
            tool: failed.toolCall.toolName,
            error: failed.error.message,
          }),
          toolName: "invalid",
        }
      },
      temperature: params.temperature,
      topP: params.topP,
      topK: params.topK,
      providerOptions: ProviderTransform.providerOptions(input.model, params.options),
      activeTools: Object.keys(tools).filter((x) => x !== "invalid"),
      tools,
      toolChoice: input.toolChoice,
      maxOutputTokens,
      abortSignal: input.abort,
      headers: {
        ...(input.model.providerID.startsWith("opencode")
          ? {
              "x-opencode-project": Instance.project.id,
              "x-opencode-session": input.sessionID,
              "x-opencode-request": input.user.id,
              "x-opencode-client": Flag.OPENCODE_CLIENT,
            }
          : {
              "User-Agent": `opencode/${Installation.VERSION}`,
            }),
        ...input.model.headers,
        ...headers,
      },
      maxRetries: input.retries ?? 0,
      messages,
      model: wrapLanguageModel({
        model: language,
        middleware: [
          {
            async transformParams(args) {
              if (args.type === "stream") {
                // @ts-expect-error
                args.params.prompt = ProviderTransform.message(args.params.prompt, input.model, options)
              }
              return args.params
            },
          },
        ],
      }),
      experimental_telemetry: {
        isEnabled: true,
      },
    })
  }

  async function resolveTools(input: Pick<StreamInput, "tools" | "agent" | "permission" | "user">) {
    const disabled = Permission.disabled(
      Object.keys(input.tools),
      Permission.merge(input.agent.permission, input.permission ?? []),
    )
    for (const tool of Object.keys(input.tools)) {
      if (input.user.tools?.[tool] === false || disabled.has(tool)) {
        delete input.tools[tool]
      }
    }
    return input.tools
  }

  // Check if messages contain any tool-call content
  // Used to determine if a dummy tool should be added for LiteLLM proxy compatibility
  export function hasToolCalls(messages: ModelMessage[]): boolean {
    for (const msg of messages) {
      if (!Array.isArray(msg.content)) continue
      for (const part of msg.content) {
        if (part.type === "tool-call" || part.type === "tool-result") return true
      }
    }
    return false
  }
}
