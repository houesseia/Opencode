import { useDialog } from "@tui/ui/dialog"
import { DialogSelect } from "@tui/ui/dialog-select"
import { useRoute } from "@tui/context/route"
import { useSync } from "@tui/context/sync"
import { createMemo, createSignal, createResource, onMount, Show } from "solid-js"
import { Locale } from "@/util/locale"
import { useKeybind } from "../context/keybind"
import { useTheme } from "../context/theme"
import { useSDK } from "../context/sdk"
import { DialogSessionRename } from "./dialog-session-rename"
import { useKV } from "../context/kv"
import { createDebouncedSignal } from "../util/signal"
import { Spinner } from "./spinner"
import { Keybind } from "@/util/keybind"

export function DialogSessionList() {
  const dialog = useDialog()
  const route = useRoute()
  const sync = useSync()
  const keybind = useKeybind()
  const { theme } = useTheme()
  const sdk = useSDK()
  const kv = useKV()

  const [toDelete, setToDelete] = createSignal<string>()
  const [showArchived, setShowArchived] = createSignal(false)
  const [search, setSearch] = createDebouncedSignal("", 150)

  const [searchResults] = createResource(search, async (query) => {
    if (!query) return undefined
    const result = await sdk.client.session.list({ search: query, limit: 30 })
    return result.data ?? []
  })

  const currentSessionID = createMemo(() => (route.data.type === "session" ? route.data.sessionID : undefined))

  const sessions = createMemo(() => searchResults() ?? sync.data.session)

  const options = createMemo(() => {
    const today = new Date().toDateString()
    return sessions()
      .filter((x) => {
        if (x.parentID !== undefined) return false
        if (showArchived()) return !!x.time.archived
        return !x.time.archived
      })
      .toSorted((a, b) => b.time.updated - a.time.updated)
      .map((x) => {
        const date = new Date(x.time.updated)
        let category = date.toDateString()
        if (category === today) {
          category = "Today"
        }
        const isDeleting = toDelete() === x.id
        const status = sync.data.session_status?.[x.id]
        const isWorking = status?.type === "busy"
        return {
          title: isDeleting ? `Press ${keybind.print("session_delete")} again to confirm` : x.title,
          bg: isDeleting ? theme.error : undefined,
          value: x.id,
          category,
          footer: Locale.time(x.time.updated),
          gutter: isWorking ? <Spinner /> : undefined,
        }
      })
  })

  onMount(() => {
    dialog.setSize("large")
  })

  return (
    <DialogSelect
      title={showArchived() ? "Archived Sessions" : "Sessions"}
      options={options()}
      skipFilter={true}
      current={currentSessionID()}
      onFilter={setSearch}
      onMove={() => {
        setToDelete(undefined)
      }}
      onSelect={(option) => {
        if (showArchived()) {
          sdk.client.session.update({
            sessionID: option.value,
            time: { archived: 0 },
          })
          return
        }
        route.navigate({
          type: "session",
          sessionID: option.value,
        })
        dialog.clear()
      }}
      keybind={[
        ...(showArchived()
          ? []
          : [
              {
                keybind: keybind.all.session_delete?.[0],
                title: "delete",
                onTrigger: async (option: { value: string }) => {
                  if (toDelete() === option.value) {
                    sdk.client.session.delete({
                      sessionID: option.value,
                    })
                    setToDelete(undefined)
                    return
                  }
                  setToDelete(option.value)
                },
              },
              {
                keybind: keybind.all.session_archive?.[0],
                title: "archive",
                onTrigger: async (option: { value: string }) => {
                  sdk.client.session.update({
                    sessionID: option.value,
                    time: { archived: Date.now() },
                  })
                },
              },
              {
                keybind: keybind.all.session_rename?.[0],
                title: "rename",
                onTrigger: async (option: { value: string }) => {
                  dialog.replace(() => <DialogSessionRename session={option.value} />)
                },
              },
            ]),
        ...(showArchived()
          ? [
              {
                keybind: keybind.all.session_archive?.[0],
                title: "unarchive",
                onTrigger: async (option: { value: string }) => {
                  sdk.client.session.update({
                    sessionID: option.value,
                    time: { archived: 0 },
                  })
                },
              },
            ]
          : []),
        {
          keybind: Keybind.parse("tab")[0],
          title: showArchived() ? "active" : "archived",
          onTrigger: async () => {
            setShowArchived((prev) => !prev)
            setToDelete(undefined)
          },
        },
      ]}
    />
  )
}
