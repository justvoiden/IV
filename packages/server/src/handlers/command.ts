import { Command } from "@opencode/core/command"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { CUSTOM_COMMANDS } from "../custom-commands"
import { response } from "../location"

export const CommandHandler = HttpApiBuilder.group(Api, "server.command", (handlers) =>
  handlers.handle("command.list", () =>
    response(
      Command.Service.use((command) => command.list()).pipe(
        Effect.map((items) => {
          const existing = new Set(items.map((item) => item.name))
          return [...items, ...CUSTOM_COMMANDS.filter((item) => !existing.has(item.name))]
        }),
      ),
    ),
  ),
)
