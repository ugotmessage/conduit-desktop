import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TerminalView, { disposeTerminalEntry } from '../TerminalView';

type BufferState = { type: string; baseY: number; viewportY: number; cursorY: number; length: number };
interface TestTerm {
  buffer: { active: BufferState };
  emitScroll(): void;
  focus: ReturnType<typeof vi.fn>;
}
const fixture = vi.hoisted(() => ({ terms: [] as TestTerm[], fits: vi.fn() }));
vi.mock('../../../lib/electron', () => ({
  invoke: vi.fn(async () => undefined), listen: vi.fn(async () => () => {}),
}));
vi.mock('../../../hooks/useTerminalFontFamily', () => ({ useTerminalFontFamily: () => {} }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {
  terminal!: TestTerm;
  activate(terminal: TestTerm) { this.terminal = terminal; }
  proposeDimensions() { return { cols: 80, rows: 24 }; }
  fit() {
    fixture.fits();
    // Simulate the viewport reset observed during a fit; the component must restore it.
    this.terminal.buffer.active.viewportY = 0;
  }
} }));
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  buffer = { active: { type: 'normal', baseY: 0, viewportY: 0, cursorY: 0, length: 24 } };
  options = { fontSize: 13 }; rows = 24; cols = 80;
  textarea = document.createElement('textarea');
  private listeners = new Set<() => void>();
  constructor() { fixture.terms.push(this); }
  loadAddon(addon: { activate?: (term: TestTerm) => void }) { addon.activate?.(this); }
  open(host: HTMLElement) { host.appendChild(this.textarea); }
  refresh() {} dispose() {} attachCustomKeyEventHandler() {}
  focus = vi.fn();
  onData() { return { dispose() {} }; }
  onResize() { return { dispose() {} }; }
  onTitleChange() { return { dispose() {} }; }
  onScroll(fn: () => void) { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; }
  emitScroll() { for (const fn of this.listeners) fn(); }
  registerMarker(offset: number) {
    const line = this.buffer.active.baseY + this.buffer.active.cursorY + offset;
    return { line, isDisposed: false, dispose() { this.isDisposed = true; } };
  }
  scrollToLine(line: number) { this.buffer.active.viewportY = line; this.emitScroll(); }
  scrollToBottom() { this.scrollToLine(this.buffer.active.baseY); }
} }));

let frames: Map<number, FrameRequestCallback>;
let nextFrame = 0;
let ids: string[];
function flushFrames() {
  act(() => {
    const batch = [...frames.values()]; frames.clear();
    for (const callback of batch) callback(0);
  });
}
function mount(id: string) {
  ids.push(id);
  const view = render(<TerminalView sessionId={id} isVisible />);
  flushFrames();
  const terminal = fixture.terms[fixture.terms.length - 1]!;
  terminal.buffer.active.baseY = 100;
  terminal.buffer.active.viewportY = 100;
  terminal.buffer.active.length = 124;
  terminal.emitScroll();
  return { view, terminal };
}
beforeEach(() => {
  vi.useFakeTimers(); ids = []; frames = new Map(); fixture.terms.length = 0; fixture.fits.mockClear();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const hidden = this.closest('[data-hidden="true"]');
    return { width: hidden ? 0 : 800, height: hidden ? 0 : 400 } as DOMRect;
  });
});
afterEach(() => {
  cleanup(); for (const id of ids) disposeTerminalEntry(id);
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

describe('TerminalView viewport lifecycle', () => {
  it('never fits a display-collapsed host on a queued window resize', () => {
    const { view } = mount('zero-size');
    view.container.dataset.hidden = 'true';
    fixture.fits.mockClear();
    fireEvent(window, new Event('resize'));
    act(() => { vi.advanceTimersByTime(120); });
    expect(fixture.fits).not.toHaveBeenCalled();
  });

  it.each([100, 40])('preserves bottom/history position %s through hide and show', (position) => {
    const { view, terminal } = mount('toggle-' + position);
    terminal.buffer.active.viewportY = position; terminal.emitScroll();
    view.rerender(<TerminalView sessionId={'toggle-' + position} isActive={false} isVisible={false} />);
    terminal.buffer.active.viewportY = 0;
    terminal.buffer.active.baseY = 120; // output arrived in the hidden session
    fixture.fits.mockClear();
    flushFrames(); act(() => { vi.advanceTimersByTime(120); });
    expect(fixture.fits).not.toHaveBeenCalled();
    view.rerender(<TerminalView sessionId={'toggle-' + position} isVisible />);
    flushFrames();
    expect(fixture.fits).toHaveBeenCalled();
    expect(terminal.buffer.active.viewportY).toBe(position === 100 ? 120 : 40);
  });

  it('restores a visible but keyboard-unfocused split pane without focusing it', () => {
    const { view, terminal } = mount('split');
    terminal.buffer.active.viewportY = 35; terminal.emitScroll();
    view.rerender(<TerminalView sessionId="split" isVisible={false} isActive={false} />);
    terminal.buffer.active.viewportY = 0; terminal.focus.mockClear();
    view.rerender(<TerminalView sessionId="split" isVisible isActive={false} />);
    flushFrames();
    expect(terminal.buffer.active.viewportY).toBe(35);
    expect(terminal.focus).not.toHaveBeenCalled();
  });

  it('cancels an activation frame if the session is hidden again', () => {
    const { view } = mount('rapid');
    view.rerender(<TerminalView sessionId="rapid" isVisible={false} isActive={false} />);
    view.rerender(<TerminalView sessionId="rapid" isVisible />);
    view.rerender(<TerminalView sessionId="rapid" isVisible={false} isActive={false} />);
    fixture.fits.mockClear(); flushFrames();
    expect(fixture.fits).not.toHaveBeenCalled();
  });

  it('honors user scrolling after activation rather than restoring an older position', () => {
    const { view, terminal } = mount('user-scroll');
    terminal.buffer.active.viewportY = 35; terminal.emitScroll();
    view.rerender(<TerminalView sessionId="user-scroll" isVisible={false} isActive={false} />);
    view.rerender(<TerminalView sessionId="user-scroll" isVisible />);
    terminal.buffer.active.viewportY = 60; terminal.emitScroll();
    flushFrames();
    expect(terminal.buffer.active.viewportY).toBe(60);
  });

  it('retains the same terminal and history when remounted under another pane', () => {
    const { view, terminal } = mount('remount');
    terminal.buffer.active.viewportY = 55; terminal.emitScroll(); view.unmount();
    render(<TerminalView sessionId="remount" isVisible />); flushFrames();
    expect(fixture.terms).toHaveLength(1);
    expect(terminal.buffer.active.viewportY).toBe(55);
  });
});
