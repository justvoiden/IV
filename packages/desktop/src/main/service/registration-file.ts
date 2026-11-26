import path from "node:path"

type Channel = "dev" | "beta" | "prod"

// The CLI names its registration file after its channel; the client's default is always
// service.json. Desktop must pass the same file to both discovery and ensure, or a packaged
// prod build looks for a registration that does not exist and waits for a bind it cannot do.
export function registrationFile(channel: Channel | "local", state: string | undefined) {
  if (!state) return undefined
  const name =
    channel === "local"
      ? "service-local.json"
      : channel === "prod"
        ? "service-prod.json"
        : "service.json"
  return path.join(state, "opencode", name)
}
