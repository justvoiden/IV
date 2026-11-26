import { describe, expect, test } from "bun:test"
import { allocatePort, EgressPool, normalizeCountry, normalizeProxyUrl } from "../src/egress-service"

describe("egress-service", () => {
  test("normalizeCountry validates 2-letter ISO codes and handles auto", () => {
    expect(normalizeCountry("de")).toBe("DE")
    expect(normalizeCountry("  NL ")).toBe("NL")
    expect(normalizeCountry("auto")).toBeNull()
    expect(normalizeCountry("")).toBeNull()
    expect(() => normalizeCountry("Germany")).toThrow()
  })

  test("normalizeProxyUrl normalizes bare host:port and rejects invalid schemes", () => {
    expect(normalizeProxyUrl("127.0.0.1:8118")).toBe("http://127.0.0.1:8118")
    expect(normalizeProxyUrl("socks5://127.0.0.1:40000/")).toBe("socks5://127.0.0.1:40000")
    expect(() => normalizeProxyUrl("")).toThrow()
    expect(() => normalizeProxyUrl("ftp://127.0.0.1:21")).toThrow()
    expect(() => normalizeProxyUrl("http://127.0.0.1")).toThrow()
  })

  test("allocatePort returns a usable ephemeral port", async () => {
    const port = await allocatePort()
    expect(Number.isInteger(port)).toBe(true)
    expect(port).toBeGreaterThan(0)
    expect(port).toBeLessThanOrEqual(65535)
  })

  test("EgressPool manages custom proxies and reset cleanly", async () => {
    const pool = new EgressPool()
    await pool.select("custom", "127.0.0.1:9999")
    const state = pool.state()
    expect(state.enabled).toBe(true)
    expect(state.activeTier).toBe("custom")
    expect(state.active).toBe("http://127.0.0.1:9999")

    const cleared = await pool.reset()
    expect(cleared.enabled).toBe(false)
    expect(cleared.proxies).toEqual([])
  })
})
