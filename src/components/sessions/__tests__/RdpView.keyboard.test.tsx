import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RdpView from '../RdpView';

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(async (_cmd: string, _args?: unknown) => undefined),
  listen: vi.fn(async () => () => {}),
}));
vi.mock('../../../lib/electron', () => ipc);
vi.mock('../../../hooks/useRemoteClipboard', () => ({ useRemoteClipboard: () => {} }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });
const meta = { key: 'Meta', code: 'MetaLeft', metaKey: true };
const letter = { key: 'l', code: 'KeyL' };
function keys() { return ipc.invoke.mock.calls.filter(([cmd]) => cmd === 'rdp_key_down' || cmd === 'rdp_key_up'); }
function setup() {
  const view = render(<RdpView width={1280} height={800} sessionId="keyboard-test" />);
  const target = view.container.querySelector('[data-session-keyboard]')!;
  ipc.invoke.mockClear();
  return { ...view, target };
}

describe('RDP stuck modifier recovery', () => {
  it('releases a swallowed Cmd keyup before plain L reaches Windows', () => {
    const { target } = setup();
    fireEvent.keyDown(target, meta);
    fireEvent.keyDown(target, letter);
    expect(keys().map(([cmd, args]) => [cmd, (args as { code: string }).code])).toEqual([
      ['rdp_key_down', 'MetaLeft'], ['rdp_key_up', 'MetaLeft'], ['rdp_key_down', 'KeyL'],
    ]);
  });

  it.each(['MetaLeft', 'MetaRight', 'ControlLeft', 'AltRight', 'ShiftLeft'])('releases %s on window blur once', (code) => {
    const { target } = setup();
    fireEvent.keyDown(target, { key: code.replace(/Left|Right/, ''), code, metaKey: code.startsWith('Meta') });
    fireEvent(window, new Event('blur'));
    fireEvent(window, new Event('blur'));
    expect(keys().filter(([cmd]) => cmd === 'rdp_key_up')).toHaveLength(1);
  });

  it('releases held keys when leaving the session and ignores inactive input', () => {
    const { target, rerender } = setup();
    fireEvent.keyDown(target, meta);
    rerender(<RdpView width={1280} height={800} sessionId="keyboard-test" isActive={false} />);
    fireEvent.keyDown(target, letter);
    expect(keys().map(([cmd]) => cmd)).toEqual(['rdp_key_down', 'rdp_key_up']);
  });

  it('preserves deliberate Win+L and repeat until actual release', () => {
    const { target } = setup();
    fireEvent.keyDown(target, meta);
    fireEvent.keyDown(target, { ...letter, metaKey: true });
    fireEvent.keyDown(target, { ...letter, metaKey: true, repeat: true });
    expect(keys().every(([cmd]) => cmd === 'rdp_key_down')).toBe(true);
    fireEvent.keyUp(target, { ...letter, metaKey: true });
    fireEvent.keyUp(target, { ...meta, metaKey: false });
    expect(keys().slice(-2).map(([, args]) => (args as { code: string }).code)).toEqual(['KeyL', 'MetaLeft']);
  });

  it('releases remaining keys on unmount and document hide', () => {
    const { target, unmount } = setup();
    fireEvent.keyDown(target, meta);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    unmount();
    expect(keys().filter(([cmd]) => cmd === 'rdp_key_up')).toHaveLength(1);
    vi.restoreAllMocks();
  });
});
