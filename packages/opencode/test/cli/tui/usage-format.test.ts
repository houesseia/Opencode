import { describe, expect, test } from "bun:test"
import {
  formatCreditsLabel,
  formatUsageResetAbsolute,
  formatUsageSlotLabel,
  formatUsageWindowLabel,
  usageBarString,
  usageDisplay,
} from "../../../src/cli/cmd/tui/component/usage-format"

describe("usage format", () => {
  test("returns used mode percent and label", () => {
    const result = usageDisplay(64.2, "used")
    expect(result).toEqual({
      percent: 64.2,
      label: "used",
    })
  })

  test("returns remaining mode percent and label", () => {
    const result = usageDisplay(64.2, "remaining")
    expect(result).toEqual({
      percent: 35.8,
      label: "remaining",
    })
  })

  test("clamps invalid values before used/remaining conversion", () => {
    expect(usageDisplay(-10, "used").percent).toBe(0)
    expect(usageDisplay(250, "used").percent).toBe(100)
    expect(usageDisplay(Number.NaN, "used").percent).toBe(0)
    expect(usageDisplay(250, "remaining").percent).toBe(0)
  })

  test("clamps usage bar rendering", () => {
    expect(usageBarString(250, 10)).toBe("██████████")
    expect(usageBarString(-10, 10)).toBe("░░░░░░░░░░")
  })

  test("labels providers explicitly", () => {
    expect(formatUsageWindowLabel("openai", "primary", null)).toBe("5h")
    expect(formatUsageWindowLabel("openai", "secondary", null)).toBe("Weekly")
    expect(formatUsageWindowLabel("anthropic", "primary", null)).toBe("5h")
    expect(formatUsageWindowLabel("anthropic", "secondary", null)).toBe("Weekly")
    expect(formatUsageWindowLabel("github-copilot", "primary", null)).toBe("Monthly")
    expect(formatUsageSlotLabel("github-copilot", "secondary")).toBe("Premium Requests")
  })

  test("formats copilot quota for remaining mode", () => {
    expect(
      formatCreditsLabel(
        "github-copilot",
        {
          hasCredits: true,
          unlimited: false,
          balance: "73",
          total: 300,
          used: 247,
          remaining: 53,
        },
        { mode: "remaining" },
      ),
    ).toBe("Premium Requests Remaining: 53")
  })

  test("formats copilot quota for used mode", () => {
    expect(
      formatCreditsLabel(
        "github-copilot",
        {
          hasCredits: true,
          unlimited: false,
          balance: "73",
          total: 300,
          used: 247,
          remaining: 53,
        },
        { mode: "used" },
      ),
    ).toBe("Premium Requests Used: 247")
  })

  test("formats copilot used mode without counts as unknown", () => {
    expect(
      formatCreditsLabel(
        "github-copilot",
        {
          hasCredits: true,
          unlimited: false,
          balance: "73",
        },
        { mode: "used" },
      ),
    ).toBe("Premium Requests Used: Unknown")
  })

  test("formatUsageResetAbsolute returns 'now' for past or current reset", () => {
    const now = Date.parse("2026-04-19T10:00:00")
    expect(formatUsageResetAbsolute(0, now)).toBe("now")
    expect(formatUsageResetAbsolute(Math.floor(now / 1000) - 100, now)).toBe("now")
    expect(formatUsageResetAbsolute(Math.floor(now / 1000), now)).toBe("now")
  })

  test("formatUsageResetAbsolute prefixes 'today at' for same calendar day", () => {
    const now = new Date(2026, 3, 19, 10, 0, 0).getTime()
    const reset = Math.floor(new Date(2026, 3, 19, 15, 15, 0).getTime() / 1000)
    expect(formatUsageResetAbsolute(reset, now)).toMatch(/^today at /)
  })

  test("formatUsageResetAbsolute prefixes 'tomorrow at' for next calendar day", () => {
    const now = new Date(2026, 3, 19, 10, 0, 0).getTime()
    const reset = Math.floor(new Date(2026, 3, 20, 15, 15, 0).getTime() / 1000)
    expect(formatUsageResetAbsolute(reset, now)).toMatch(/^tomorrow at /)
  })

  test("formatUsageResetAbsolute uses short weekday when within a week", () => {
    const now = new Date(2026, 3, 19, 10, 0, 0).getTime()
    const reset = Math.floor(new Date(2026, 3, 22, 15, 15, 0).getTime() / 1000)
    const result = formatUsageResetAbsolute(reset, now)
    expect(result).toMatch(/ at /)
    expect(result).not.toMatch(/^today/)
    expect(result).not.toMatch(/^tomorrow/)
    // No month/day words — weekday format is short like "Wed"
    expect(result).not.toMatch(/Apr|Jan|Feb|Mar|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec/)
  })

  test("formatUsageResetAbsolute uses month and day beyond a week", () => {
    const now = new Date(2026, 3, 19, 10, 0, 0).getTime()
    const reset = Math.floor(new Date(2026, 3, 30, 15, 15, 0).getTime() / 1000)
    const result = formatUsageResetAbsolute(reset, now)
    expect(result).toMatch(/ at /)
    expect(result).not.toMatch(/^today|^tomorrow/)
  })
})
