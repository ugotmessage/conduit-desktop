// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultTerminalEngine, setDefaultTerminalEngine, getSessionTerminalEngine, clearSessionTerminalEngine } from "../terminalEngine";

describe("SSH engine selection", () => {
  afterEach(() => {
    localStorage.clear();
    clearSessionTerminalEngine("first");
    clearSessionTerminalEngine("second");
  });
  it("defaults to xterm", () => expect(getDefaultTerminalEngine()).toBe("xterm"));
  it("uses the new default only for new sessions and preserves the current session on remount", () => {
    expect(getSessionTerminalEngine("first")).toBe("xterm");
    setDefaultTerminalEngine("ghostty");
    expect(getSessionTerminalEngine("first")).toBe("xterm");
    expect(getSessionTerminalEngine("second")).toBe("ghostty");
    clearSessionTerminalEngine("first");
    expect(getSessionTerminalEngine("first")).toBe("ghostty");
  });
  it("rejects unknown persisted values", () => {
    localStorage.setItem("conduit:ssh-terminal-engine", "unknown");
    expect(getDefaultTerminalEngine()).toBe("xterm");
  });
});
