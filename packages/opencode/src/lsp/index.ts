import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Log } from "../util/log"
import { LSPClient } from "./client"
import path from "path"
import { pathToFileURL, fileURLToPath } from "url"
import { LSPServer } from "./server"
import z from "zod"
import { Config } from "../config/config"
import { Instance } from "../project/instance"
import { Flag } from "@/flag/flag"
import { Process } from "../util/process"
import { spawn as lspspawn } from "./launch"
import { Effect, Layer, ServiceMap } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { makeRuntime } from "@/effect/run-service"

export namespace LSP {
  const log = Log.create({ service: "lsp" })

  export const Event = {
    Updated: BusEvent.define("lsp.updated", z.object({})),
  }

  export const Range = z
    .object({
      start: z.object({
        line: z.number(),
        character: z.number(),
      }),
      end: z.object({
        line: z.number(),
        character: z.number(),
      }),
    })
    .meta({
      ref: "Range",
    })
  export type Range = z.infer<typeof Range>

  export const Symbol = z
    .object({
      name: z.string(),
      kind: z.number(),
      location: z.object({
        uri: z.string(),
        range: Range,
      }),
    })
    .meta({
      ref: "Symbol",
    })
  export type Symbol = z.infer<typeof Symbol>

  export const DocumentSymbol = z
    .object({
      name: z.string(),
      detail: z.string().optional(),
      kind: z.number(),
      range: Range,
      selectionRange: Range,
    })
    .meta({
      ref: "DocumentSymbol",
    })
  export type DocumentSymbol = z.infer<typeof DocumentSymbol>

  export const Status = z
    .object({
      id: z.string(),
      name: z.string(),
      root: z.string(),
      status: z.union([z.literal("connected"), z.literal("error")]),
    })
    .meta({
      ref: "LSPStatus",
    })
  export type Status = z.infer<typeof Status>

  enum SymbolKind {
    File = 1,
    Module = 2,
    Namespace = 3,
    Package = 4,
    Class = 5,
    Method = 6,
    Property = 7,
    Field = 8,
    Constructor = 9,
    Enum = 10,
    Interface = 11,
    Function = 12,
    Variable = 13,
    Constant = 14,
    String = 15,
    Number = 16,
    Boolean = 17,
    Array = 18,
    Object = 19,
    Key = 20,
    Null = 21,
    EnumMember = 22,
    Struct = 23,
    Event = 24,
    Operator = 25,
    TypeParameter = 26,
  }

  const kinds = [
    SymbolKind.Class,
    SymbolKind.Function,
    SymbolKind.Method,
    SymbolKind.Interface,
    SymbolKind.Variable,
    SymbolKind.Constant,
    SymbolKind.Struct,
    SymbolKind.Enum,
  ]

  const filterExperimentalServers = (servers: Record<string, LSPServer.Info>) => {
    if (Flag.OPENCODE_EXPERIMENTAL_LSP_TY) {
      if (servers["pyright"]) {
        log.info("LSP server pyright is disabled because OPENCODE_EXPERIMENTAL_LSP_TY is enabled")
        delete servers["pyright"]
      }
    } else {
      if (servers["ty"]) {
        delete servers["ty"]
      }
    }
  }

  const keyFor = (root: string, serverID: string) => `${root}\u0000${serverID}`

  const keyMatchesServer = (key: string, serverID: string) => {
    const split = key.lastIndexOf("\u0000")
    if (split === -1) return false
    return key.slice(split + 1) === serverID
  }

  type LocInput = { file: string; line: number; character: number }

  interface State {
    clients: LSPClient.Info[]
    servers: Record<string, LSPServer.Info>
    broken: Set<string>
    spawning: Map<string, Promise<LSPClient.Info | undefined>>
    generation: Map<string, number>
  }

  export interface Interface {
    readonly init: () => Effect.Effect<void>
    readonly status: () => Effect.Effect<Status[]>
    readonly kill: (name: string) => Effect.Effect<boolean>
    readonly killAll: () => Effect.Effect<boolean>
    readonly hasClients: (file: string) => Effect.Effect<boolean>
    readonly touchFile: (input: string, waitForDiagnostics?: boolean) => Effect.Effect<void>
    readonly diagnostics: () => Effect.Effect<Record<string, LSPClient.Diagnostic[]>>
    readonly hover: (input: LocInput) => Effect.Effect<any>
    readonly definition: (input: LocInput) => Effect.Effect<any[]>
    readonly references: (input: LocInput) => Effect.Effect<any[]>
    readonly implementation: (input: LocInput) => Effect.Effect<any[]>
    readonly documentSymbol: (uri: string) => Effect.Effect<(LSP.DocumentSymbol | LSP.Symbol)[]>
    readonly workspaceSymbol: (query: string) => Effect.Effect<LSP.Symbol[]>
    readonly prepareCallHierarchy: (input: LocInput) => Effect.Effect<any[]>
    readonly incomingCalls: (input: LocInput) => Effect.Effect<any[]>
    readonly outgoingCalls: (input: LocInput) => Effect.Effect<any[]>
  }

  export class Service extends ServiceMap.Service<Service, Interface>()("@opencode/LSP") {}

  export const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const config = yield* Config.Service

      const state = yield* InstanceState.make<State>(
        Effect.fn("LSP.state")(function* () {
          const cfg = yield* config.get()

          const servers: Record<string, LSPServer.Info> = {}

          if (cfg.lsp === false) {
            log.info("all LSPs are disabled")
          } else {
            for (const server of Object.values(LSPServer)) {
              servers[server.id] = server
            }

            filterExperimentalServers(servers)

            for (const [name, item] of Object.entries(cfg.lsp ?? {})) {
              const existing = servers[name]
              if (item.disabled) {
                log.info(`LSP server ${name} is disabled`)
                delete servers[name]
                continue
              }
              servers[name] = {
                ...existing,
                id: name,
                root: existing?.root ?? (async () => Instance.directory),
                extensions: item.extensions ?? existing?.extensions ?? [],
                spawn: async (root) => ({
                  process: lspspawn(item.command[0], item.command.slice(1), {
                    cwd: root,
                    env: { ...process.env, ...item.env },
                  }),
                  initialization: item.initialization,
                }),
              }
            }

            log.info("enabled LSP servers", {
              serverIds: Object.values(servers)
                .map((server) => server.id)
                .join(", "),
            })
          }

          const s: State = {
            clients: [],
            servers,
            broken: new Set(),
            spawning: new Map(),
            generation: new Map(),
          }

          yield* Effect.addFinalizer(() =>
            Effect.promise(async () => {
              await Promise.all(s.clients.map((client) => client.shutdown()))
            }),
          )

          return s
        }),
      )

      const getClients = Effect.fnUntraced(function* (file: string) {
        if (!Instance.containsPath(file)) return [] as LSPClient.Info[]
        const s = yield* InstanceState.get(state)
        return yield* Effect.promise(async () => {
          const extension = path.parse(file).ext || file
          const result: LSPClient.Info[] = []

          async function schedule(server: LSPServer.Info, root: string, key: string) {
            const generation = s.generation.get(key) ?? 0
            const handle = await server
              .spawn(root)
              .then((value) => {
                if (!value && (s.generation.get(key) ?? 0) === generation) s.broken.add(key)
                return value
              })
              .catch((err) => {
                if ((s.generation.get(key) ?? 0) === generation) s.broken.add(key)
                log.error(`Failed to spawn LSP server ${server.id}`, { error: err })
                return undefined
              })

            if (!handle) return undefined
            if ((s.generation.get(key) ?? 0) !== generation) {
              handle.process.kill()
              return undefined
            }
            log.info("spawned lsp server", { serverID: server.id })

            const client = await LSPClient.create({
              serverID: server.id,
              server: handle,
              root,
            }).catch(async (err) => {
              if ((s.generation.get(key) ?? 0) === generation) s.broken.add(key)
              await Process.stop(handle.process)
              log.error(`Failed to initialize LSP client ${server.id}`, { error: err })
              return undefined
            })

            if (!client) return undefined

            if ((s.generation.get(key) ?? 0) !== generation) {
              await client.shutdown().catch(() => {})
              return undefined
            }

            const existing = s.clients.find((x) => x.root === root && x.serverID === server.id)
            if (existing) {
              await client.shutdown().catch(() => {})
              return existing
            }

            s.clients.push(client)
            return client
          }

          for (const server of Object.values(s.servers)) {
            if (server.extensions.length && !server.extensions.includes(extension)) continue

            const root = await server.root(file)
            if (!root) continue
            const key = keyFor(root, server.id)
            if (s.broken.has(key)) continue

            const match = s.clients.find((x) => x.root === root && x.serverID === server.id)
            if (match) {
              result.push(match)
              continue
            }

            const inflight = s.spawning.get(key)
            if (inflight) {
              const client = await inflight
              if (!client) continue
              result.push(client)
              continue
            }

            const task = schedule(server, root, key)
            s.spawning.set(key, task)

            task.finally(() => {
              if (s.spawning.get(key) === task) {
                s.spawning.delete(key)
              }
            })

            const client = await task
            if (!client) continue

            result.push(client)
            Bus.publish(Event.Updated, {})
          }

          return result
        })
      })

      const run = Effect.fnUntraced(function* <T>(file: string, fn: (client: LSPClient.Info) => Promise<T>) {
        const clients = yield* getClients(file)
        return yield* Effect.promise(() => Promise.all(clients.map((x) => fn(x))))
      })

      const runAll = Effect.fnUntraced(function* <T>(fn: (client: LSPClient.Info) => Promise<T>) {
        const s = yield* InstanceState.get(state)
        return yield* Effect.promise(() => Promise.all(s.clients.map((x) => fn(x))))
      })

      const init = Effect.fn("LSP.init")(function* () {
        yield* InstanceState.get(state)
      })

      const status = Effect.fn("LSP.status")(function* () {
        const s = yield* InstanceState.get(state)
        const result: Status[] = []
        for (const client of s.clients) {
          result.push({
            id: client.serverID,
            name: s.servers[client.serverID].id,
            root: path.relative(Instance.directory, client.root),
            status: "connected",
          })
        }
        return result
      })

      const kill = Effect.fn("LSP.kill")(function* (name: string) {
        const s = yield* InstanceState.get(state)
        return yield* Effect.promise(async () => {
          const matches = s.clients.filter((client) => client.serverID === name)

          if (matches.length > 0) {
            s.clients = s.clients.filter((client) => client.serverID !== name)
          }

          for (const client of matches) {
            const key = keyFor(client.root, client.serverID)
            s.generation.set(key, (s.generation.get(key) ?? 0) + 1)
          }

          await Promise.all(
            matches.map((client) =>
              client.shutdown().catch((error) => {
                log.error(`Failed to shutdown LSP client ${name}`, { error })
              }),
            ),
          )

          const spawning = [...s.spawning.keys()].filter((key) => keyMatchesServer(key, name))
          for (const key of spawning) {
            s.generation.set(key, (s.generation.get(key) ?? 0) + 1)
            s.spawning.delete(key)
          }

          const broken = [...s.broken].filter((key) => keyMatchesServer(key, name))
          for (const key of broken) {
            s.broken.delete(key)
          }

          const changed = matches.length > 0 || spawning.length > 0 || broken.length > 0
          if (!changed) return false
          await Bus.publish(Event.Updated, {})
          return true
        })
      })

      const killAll = Effect.fn("LSP.killAll")(function* () {
        const s = yield* InstanceState.get(state)
        return yield* Effect.promise(async () => {
          const clients = [...s.clients]
          if (clients.length === 0 && s.spawning.size === 0 && s.broken.size === 0) return false

          s.clients = []

          for (const client of clients) {
            const key = keyFor(client.root, client.serverID)
            s.generation.set(key, (s.generation.get(key) ?? 0) + 1)
          }

          await Promise.all(
            clients.map((client) =>
              client.shutdown().catch((error) => {
                log.error(`Failed to shutdown LSP client ${client.serverID}`, { error })
              }),
            ),
          )

          for (const key of s.spawning.keys()) {
            s.generation.set(key, (s.generation.get(key) ?? 0) + 1)
          }
          s.spawning.clear()
          s.broken.clear()

          await Bus.publish(Event.Updated, {})
          return true
        })
      })

      const hasClients = Effect.fn("LSP.hasClients")(function* (file: string) {
        const s = yield* InstanceState.get(state)
        return yield* Effect.promise(async () => {
          const extension = path.parse(file).ext || file
          for (const server of Object.values(s.servers)) {
            if (server.extensions.length && !server.extensions.includes(extension)) continue
            const root = await server.root(file)
            if (!root) continue
            if (s.broken.has(keyFor(root, server.id))) continue
            return true
          }
          return false
        })
      })

      const touchFile = Effect.fn("LSP.touchFile")(function* (input: string, waitForDiagnostics?: boolean) {
        log.info("touching file", { file: input })
        const clients = yield* getClients(input)
        yield* Effect.promise(() =>
          Promise.all(
            clients.map(async (client) => {
              const wait = waitForDiagnostics ? client.waitForDiagnostics({ path: input }) : Promise.resolve()
              await client.notify.open({ path: input })
              return wait
            }),
          ).catch((err) => {
            log.error("failed to touch file", { err, file: input })
          }),
        )
      })

      const diagnostics = Effect.fn("LSP.diagnostics")(function* () {
        const results: Record<string, LSPClient.Diagnostic[]> = {}
        const all = yield* runAll(async (client) => client.diagnostics)
        for (const result of all) {
          for (const [p, diags] of result.entries()) {
            const arr = results[p] || []
            arr.push(...diags)
            results[p] = arr
          }
        }
        return results
      })

      const hover = Effect.fn("LSP.hover")(function* (input: LocInput) {
        return yield* run(input.file, (client) =>
          client.connection
            .sendRequest("textDocument/hover", {
              textDocument: { uri: pathToFileURL(input.file).href },
              position: { line: input.line, character: input.character },
            })
            .catch(() => null),
        )
      })

      const definition = Effect.fn("LSP.definition")(function* (input: LocInput) {
        const results = yield* run(input.file, (client) =>
          client.connection
            .sendRequest("textDocument/definition", {
              textDocument: { uri: pathToFileURL(input.file).href },
              position: { line: input.line, character: input.character },
            })
            .catch(() => null),
        )
        return results.flat().filter(Boolean)
      })

      const references = Effect.fn("LSP.references")(function* (input: LocInput) {
        const results = yield* run(input.file, (client) =>
          client.connection
            .sendRequest("textDocument/references", {
              textDocument: { uri: pathToFileURL(input.file).href },
              position: { line: input.line, character: input.character },
              context: { includeDeclaration: true },
            })
            .catch(() => []),
        )
        return results.flat().filter(Boolean)
      })

      const implementation = Effect.fn("LSP.implementation")(function* (input: LocInput) {
        const results = yield* run(input.file, (client) =>
          client.connection
            .sendRequest("textDocument/implementation", {
              textDocument: { uri: pathToFileURL(input.file).href },
              position: { line: input.line, character: input.character },
            })
            .catch(() => null),
        )
        return results.flat().filter(Boolean)
      })

      const documentSymbol = Effect.fn("LSP.documentSymbol")(function* (uri: string) {
        const file = fileURLToPath(uri)
        const results = yield* run(file, (client) =>
          client.connection.sendRequest("textDocument/documentSymbol", { textDocument: { uri } }).catch(() => []),
        )
        return (results.flat() as (LSP.DocumentSymbol | LSP.Symbol)[]).filter(Boolean)
      })

      const workspaceSymbol = Effect.fn("LSP.workspaceSymbol")(function* (query: string) {
        const results = yield* runAll((client) =>
          client.connection
            .sendRequest("workspace/symbol", { query })
            .then((result: any) => result.filter((x: LSP.Symbol) => kinds.includes(x.kind)))
            .then((result: any) => result.slice(0, 10))
            .catch(() => []),
        )
        return results.flat() as LSP.Symbol[]
      })

      const prepareCallHierarchy = Effect.fn("LSP.prepareCallHierarchy")(function* (input: LocInput) {
        const results = yield* run(input.file, (client) =>
          client.connection
            .sendRequest("textDocument/prepareCallHierarchy", {
              textDocument: { uri: pathToFileURL(input.file).href },
              position: { line: input.line, character: input.character },
            })
            .catch(() => []),
        )
        return results.flat().filter(Boolean)
      })

      const callHierarchyRequest = Effect.fnUntraced(function* (
        input: LocInput,
        direction: "callHierarchy/incomingCalls" | "callHierarchy/outgoingCalls",
      ) {
        const results = yield* run(input.file, async (client) => {
          const items = (await client.connection
            .sendRequest("textDocument/prepareCallHierarchy", {
              textDocument: { uri: pathToFileURL(input.file).href },
              position: { line: input.line, character: input.character },
            })
            .catch(() => [])) as any[]
          if (!items?.length) return []
          return client.connection.sendRequest(direction, { item: items[0] }).catch(() => [])
        })
        return results.flat().filter(Boolean)
      })

      const incomingCalls = Effect.fn("LSP.incomingCalls")(function* (input: LocInput) {
        return yield* callHierarchyRequest(input, "callHierarchy/incomingCalls")
      })

      const outgoingCalls = Effect.fn("LSP.outgoingCalls")(function* (input: LocInput) {
        return yield* callHierarchyRequest(input, "callHierarchy/outgoingCalls")
      })

      return Service.of({
        init,
        status,
        kill,
        killAll,
        hasClients,
        touchFile,
        diagnostics,
        hover,
        definition,
        references,
        implementation,
        documentSymbol,
        workspaceSymbol,
        prepareCallHierarchy,
        incomingCalls,
        outgoingCalls,
      })
    }),
  )

  export const defaultLayer = layer.pipe(Layer.provide(Config.defaultLayer))

  const { runPromise } = makeRuntime(Service, defaultLayer)

  export const init = async () => runPromise((svc) => svc.init())

  export const status = async () => runPromise((svc) => svc.status())

  export const kill = async (name: string) => runPromise((svc) => svc.kill(name))

  export const killAll = async () => runPromise((svc) => svc.killAll())

  export const hasClients = async (file: string) => runPromise((svc) => svc.hasClients(file))

  export const touchFile = async (input: string, waitForDiagnostics?: boolean) =>
    runPromise((svc) => svc.touchFile(input, waitForDiagnostics))

  export const diagnostics = async () => runPromise((svc) => svc.diagnostics())

  export const hover = async (input: LocInput) => runPromise((svc) => svc.hover(input))

  export const definition = async (input: LocInput) => runPromise((svc) => svc.definition(input))

  export const references = async (input: LocInput) => runPromise((svc) => svc.references(input))

  export const implementation = async (input: LocInput) => runPromise((svc) => svc.implementation(input))

  export const documentSymbol = async (uri: string) => runPromise((svc) => svc.documentSymbol(uri))

  export const workspaceSymbol = async (query: string) => runPromise((svc) => svc.workspaceSymbol(query))

  export const prepareCallHierarchy = async (input: LocInput) => runPromise((svc) => svc.prepareCallHierarchy(input))

  export const incomingCalls = async (input: LocInput) => runPromise((svc) => svc.incomingCalls(input))

  export const outgoingCalls = async (input: LocInput) => runPromise((svc) => svc.outgoingCalls(input))

  export namespace Diagnostic {
    export function pretty(diagnostic: LSPClient.Diagnostic) {
      const severityMap = {
        1: "ERROR",
        2: "WARN",
        3: "INFO",
        4: "HINT",
      }

      const severity = severityMap[diagnostic.severity || 1]
      const line = diagnostic.range.start.line + 1
      const col = diagnostic.range.start.character + 1

      return `${severity} [${line}:${col}] ${diagnostic.message}`
    }
  }
}
