import { BuiltinPanel, type BuiltinPanelTab } from "@opencode/plugin/gui/builtin"
import { MenuItem, type Plugin } from "@opencode/plugin/gui"
import { lazy, Suspense } from "solid-js"
import type definition from "./index"

const KEY = "addons:main"

/**
 * The Addons surface: a tab in the session's side region holding the cards that drive the armed loop and the exit
 * pool. It opens from the side region's surface list or + menu, like the other surfaces.
 */
const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const AddonsPanel = lazy(() => import("./panel"))
  const layout = ctx.layout
  const sessions = ctx.sessions

  const tab: BuiltinPanelTab = {
    id: "main",
    get title() {
      return ctx.t("tab.title")
    },
    label: () => <div>{ctx.t("tab.title")}</div>,
  }

  ctx.add(MenuItem, (): MenuItem | undefined => {
    const session = sessions.current()

    if (!session || layout.narrow()) return undefined

    return {
      menu: "session.panel",
      id: "open",
      title: ctx.t("tab.title"),
      opened: layout.state(KEY, session) !== "closed",
      icon: "sliders",
      order: 60,
      run: () => layout.open(KEY, session),
    }
  })

  ctx.add(
    BuiltinPanel,
    (): BuiltinPanel => ({
      id: "main",
      region: "side",
      mobile: {
        get title() {
          return ctx.t("mobile.title")
        },
        order: 60,
        kind: "menu",
        icon: "sliders",
      },
      list: () => [tab],
      closed: () => ({ title: ctx.t("tab.title"), icon: "sliders" }),
      render: (props) => (
        <div class="relative flex flex-1 min-h-0 flex-col overflow-y-auto">
          <Suspense>
            <AddonsPanel session={props.session} />
          </Suspense>
        </div>
      ),
    }),
  )
}

export default setup
