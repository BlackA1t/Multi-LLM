import { describe, expect, it } from "vitest";
import { parseCaptureEvent, SYNTHETIC_CLIPBOARD } from "../src/state/clipboard-capture";

const lease = { session_id: "session", lease_id: "abcdefgh", epoch: "worker" };
const frame = { v: 1, ...lease };

describe("optional synthetic clipboard channel", () => {
  it("defaults to disabled outside the dedicated build mode", () => {
    expect(SYNTHETIC_CLIPBOARD).toBe(false);
  });

  it("accepts only a well-formed probe scoped to the current session, lease and epoch", () => {
    const probe = { ...frame, event: "clipboard.capture.probe", probe_id: 3 };
    expect(parseCaptureEvent(probe, lease)).toEqual({ type: "probe", id: 3 });
    expect(parseCaptureEvent({ ...probe, v: 2 }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...probe, epoch: "prior" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...probe, lease_id: "prior" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...probe, probe_id: "3" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...probe, clipboard: "private" }, lease)).toBeNull();
  });

  it("rejects unrecognized states, invalid provenance receipts and raw text fields", () => {
    const event = { ...frame, event: "clipboard.capture.state", state: "WAITING", provider_id: "deepseek" };
    expect(parseCaptureEvent(event, lease)).toEqual({ type: "state", state: "WAITING", provider: "deepseek" });
    expect(parseCaptureEvent({ ...event, state: "ARMED" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...event, provider_id: "invalid label" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...event, text: "private" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...frame, event: "clipboard.response.committed", receipt: {} }, lease)).toBeNull();
  });
});
