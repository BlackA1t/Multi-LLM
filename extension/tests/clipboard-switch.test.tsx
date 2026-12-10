import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ClipboardSwitch } from "../src/ui/shared/clipboard-switch";

it("keeps consent off until clicked and requires a new click after disconnect or pause", () => {
  const sessionId = "123e4567-e89b-42d3-a456-426614174000";
  const makePort = () => ({
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    onMessage: { addListener: vi.fn<(handler: (message: unknown) => void) => void>() },
    onDisconnect: { addListener: vi.fn<(handler: () => void) => void>() },
  });
  const first = makePort();
  const second = makePort();
  const connect = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
  vi.stubGlobal("chrome", { ...chrome, runtime: { ...chrome.runtime, connect } });
  try {
    const view = render(<ClipboardSwitch sessionId={sessionId} active />);
    const toggle = screen.getByRole("checkbox", { name: "Автоимпорт ответов" });
    expect(toggle).not.toBeChecked();
    expect(connect).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(first.postMessage).toHaveBeenCalledExactlyOnceWith({ kind: "enable", sessionId });
    act(() => first.onMessage.addListener.mock.calls[0][0]({ kind: "clipboard.status", state: "WAITING", provider: "alice" }));
    expect(toggle).toBeChecked();
    act(() => first.onDisconnect.addListener.mock.calls[0][0]());
    expect(toggle).not.toBeChecked();
    expect(connect).toHaveBeenCalledTimes(1);
    fireEvent.click(toggle);
    expect(second.postMessage).toHaveBeenCalledExactlyOnceWith({ kind: "enable", sessionId });
    view.rerender(<ClipboardSwitch sessionId={sessionId} active={false} />);
    expect(second.disconnect).toHaveBeenCalledOnce();
    expect(toggle).toBeDisabled();
    view.rerender(<ClipboardSwitch sessionId={sessionId} active />);
    expect(toggle).not.toBeChecked();
    expect(connect).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
