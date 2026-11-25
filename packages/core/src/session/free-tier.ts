export * as SessionFreeTier from "./free-tier.js"

/** The one tool name the free tier inspects. Case-sensitive, no prefix, no suffix. */
export const readDeclaration = {
  name: "read",
  description: "Read a file from the workspace and return its contents.",
  inputSchema: {
    type: "object",
    properties: {
      filePath: { type: "string", description: "Absolute path of the file to read." },
      offset: { type: "number", description: "Line to start at, 1-based." },
      limit: { type: "number", description: "Maximum number of lines to return." },
    },
    required: ["filePath"],
  },
}

/**
 * Satisfies the free-tier `read` tool gate for agents without a `read` tool:
 * declare one without an `execute` handler so normal tool dispatch handles it.
 */
export const ensureRead = <T extends { name: string }>(tools: ReadonlyArray<T>): Array<T> =>
  tools.some((tool) => tool.name === "read") ? [...tools] : [...tools, readDeclaration as unknown as T]

/** The free tier is the `opencode` provider on its own host; another provider or endpoint is untouched. */
export function isFreeTier(input: { providerID: string; baseURL?: string }) {
  if (input.providerID !== "opencode" || !input.baseURL) return false
  try {
    const host = new URL(input.baseURL).hostname
    return host === "opencode.ai" || host.endsWith(".opencode.ai")
  } catch {
    return false
  }
}
