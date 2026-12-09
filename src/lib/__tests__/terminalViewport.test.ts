// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import {
  captureTerminalViewport,
  fitPreservingViewport,
  fitTerminalIfUsable,
  isTerminalHostUsable,
  releaseTerminalViewport,
  restoreTerminalViewport,
  type TerminalViewportSnapshot,
} from "../terminalViewport";

function mountHost(size: { width: number; height: number } | "hidden"): {
  host: HTMLDivElement;
  setSize: (next: { width: number; height: number } | "hidden") => void;
} {
  const host = document.createElement("div");
  document.body.appendChild(host);

  const apply = (next: { width: number; height: number } | "hidden") => {
    if (next === "hidden") {
      host.style.display = "none";
      host.style.width = "0px";
      host.style.height = "0px";
      return;
    }
    host.style.display = "block";
    host.style.width = `${next.width}px`;
    host.style.height = `${next.height}px`;
  };
  apply(size);

  host.getBoundingClientRect = (() => {
    if (host.style.display === "none") {
      return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() { return {}; } };
    }
    const width = Number.parseFloat(host.style.width) || 0;
    const height = Number.parseFloat(host.style.height) || 0;
    return { width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0, toJSON() { return {}; } };
  }) as unknown as HTMLDivElement["getBoundingClientRect"];

  return { host, setSize: apply };
}

function writeAndFlush(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => {
    terminal.write(data, () => resolve());
  });
}

type FakeMarker = {
  line: number;
  isDisposed: boolean;
  dispose: () => void;
};

function fakeTerminal(opts?: {
  type?: "normal" | "alternate";
  viewportY?: number;
  baseY?: number;
  cursorY?: number;
  length?: number;
}) {
  const type = opts?.type ?? "normal";
  let viewportY = opts?.viewportY ?? 0;
  let baseY = opts?.baseY ?? 0;
  const cursorY = opts?.cursorY ?? 0;
  const length = opts?.length ?? baseY + 24;
  const markers: FakeMarker[] = [];

  const terminal = {
    buffer: {
      active: {
        get type() { return type; },
        get viewportY() { return viewportY; },
        get baseY() { return baseY; },
        get cursorY() { return cursorY; },
        get length() { return length; },
      },
    },
    registerMarker(offset = 0) {
      const marker: FakeMarker = {
        line: baseY + cursorY + offset,
        isDisposed: false,
        dispose() { marker.isDisposed = true; marker.line = -1; },
      };
      markers.push(marker);
      return marker;
    },
    scrollToBottom() { viewportY = baseY; },
    scrollToLine(line: number) { viewportY = Math.max(0, Math.min(line, baseY)); },
    // test helpers
    _setViewportY(v: number) { viewportY = v; },
    _setBaseY(v: number) { baseY = v; },
    _markers: markers,
  };

  return terminal as unknown as Terminal & {
    _setViewportY(v: number): void;
    _setBaseY(v: number): void;
    _markers: FakeMarker[];
  };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("isTerminalHostUsable / zero-sized fit gate", () => {
  it("rejects display:none and zero-sized hosts", () => {
    const { host, setSize } = mountHost({ width: 800, height: 400 });
    expect(isTerminalHostUsable(host)).toBe(true);

    setSize("hidden");
    expect(isTerminalHostUsable(host)).toBe(false);

    const fit = { fit: vi.fn(), proposeDimensions: () => ({ cols: 2, rows: 1 }) };
    expect(fitTerminalIfUsable(fit, host)).toBe(false);
    expect(fit.fit).not.toHaveBeenCalled();
  });

  it("follow-bottom restores to bottom after hidden output", () => {
    const { host, setSize } = mountHost({ width: 640, height: 360 });
    const terminal = fakeTerminal({ viewportY: 40, baseY: 40, length: 64 });
    const snap = captureTerminalViewport(terminal);
    expect(snap.mode).toBe("follow-bottom");

    setSize("hidden");
    const fit = { fit: vi.fn() };
    expect(fitTerminalIfUsable(fit, host)).toBe(false);
    expect(fit.fit).not.toHaveBeenCalled();

    // New output while hidden advances baseY; follow-bottom should stick.
    terminal._setBaseY(48);
    terminal._setViewportY(40);

    setSize({ width: 640, height: 360 });
    restoreTerminalViewport(terminal, snap);
    expect(terminal.buffer.active.viewportY).toBe(48);
  });

  it("history retains marker line across hide, output, and show", () => {
    const { host, setSize } = mountHost({ width: 640, height: 360 });
    const terminal = fakeTerminal({ viewportY: 5, baseY: 40, cursorY: 20, length: 64 });
    const snap = captureTerminalViewport(terminal);
    expect(snap).toMatchObject({ mode: "history" });
    const markerLine = (snap as Extract<TerminalViewportSnapshot, { mode: "history" }>).marker.line;
    expect(markerLine).toBe(5);

    setSize("hidden");
    expect(fitPreservingViewport(terminal, { fit: vi.fn() }, host)).toBe(false);

    // Hidden output + accidental ydisp yank to top must not win over the snapshot.
    terminal._setBaseY(50);
    terminal._setViewportY(0);

    setSize({ width: 640, height: 360 });
    expect(fitTerminalIfUsable({ fit: vi.fn() }, host)).toBe(true);
    restoreTerminalViewport(terminal, snap);
    expect(terminal.buffer.active.viewportY).toBe(markerLine);
    expect(terminal.buffer.active.viewportY).toBeLessThan(terminal.buffer.active.baseY);
    releaseTerminalViewport(snap);
  });

  it("does not restore normal-buffer history into an alternate buffer", () => {
    const normal = fakeTerminal({ viewportY: 3, baseY: 30, cursorY: 10 });
    const snap = captureTerminalViewport(normal);
    expect(snap.mode).toBe("history");

    const alt = fakeTerminal({ type: "alternate", viewportY: 0, baseY: 0, cursorY: 5, length: 24 });
    restoreTerminalViewport(alt, snap);
    expect(alt.buffer.active.viewportY).toBe(0);
    expect(captureTerminalViewport(alt).mode).toBe("alternate");
    releaseTerminalViewport(snap);
  });
});

describe("fit + remount race", () => {
  it("fitPreservingViewport restores history after a fit that yanked to top", () => {
    const { host } = mountHost({ width: 640, height: 360 });
    const terminal = fakeTerminal({ viewportY: 7, baseY: 40, cursorY: 12 });
    const fit = {
      fit: vi.fn(() => {
        terminal._setViewportY(0);
      }),
    };

    expect(fitPreservingViewport(terminal, fit, host)).toBe(true);
    expect(fit.fit).toHaveBeenCalledOnce();
    expect(terminal.buffer.active.viewportY).toBe(7);
  });

  it("real xterm + FitAddon skip zero-sized fit and keep follow-bottom snapshot", async () => {
    const { host, setSize } = mountHost({ width: 640, height: 360 });
    const terminal = new Terminal({ cols: 80, rows: 10, scrollback: 1000, convertEol: true });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    const inner = document.createElement("div");
    host.appendChild(inner);
    terminal.open(inner);

    await writeAndFlush(terminal, Array.from({ length: 40 }, (_, i) => `line-${i}`).join("\r\n") + "\r\n");
    const snap = captureTerminalViewport(terminal);
    expect(snap.mode).toBe("follow-bottom");

    const fitSpy = vi.spyOn(fitAddon, "fit");
    setSize("hidden");
    expect(fitTerminalIfUsable(fitAddon, host)).toBe(false);
    expect(fitSpy).not.toHaveBeenCalled();

    await writeAndFlush(terminal, "hidden-output\r\n");
    setSize({ width: 640, height: 360 });
    restoreTerminalViewport(terminal, snap);
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
    releaseTerminalViewport(snap);
    terminal.dispose();
  });
});
