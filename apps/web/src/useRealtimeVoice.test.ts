import { describe, expect, it } from "vitest";
import { parseRealtimeEvent } from "./useRealtimeVoice";

describe("parseRealtimeEvent", () => {
  it("parses a control_anatomy_scene tool call", () => {
    const raw = JSON.stringify({
      type: "response.function_call_arguments.done",
      name: "control_anatomy_scene",
      call_id: "call_1",
      arguments: JSON.stringify({ request: "show the heart" }),
    });
    expect(parseRealtimeEvent(raw)).toEqual({
      kind: "tool_call",
      callId: "call_1",
      name: "control_anatomy_scene",
      request: "show the heart",
    });
  });

  it("ignores tool calls of other functions or with unusable arguments", () => {
    const base = { type: "response.function_call_arguments.done", call_id: "call_2" };
    const other = JSON.stringify({ ...base, name: "other_tool", arguments: JSON.stringify({ request: "x" }) });
    const badArgs = JSON.stringify({ ...base, name: "control_anatomy_scene", arguments: "{not json" });
    const noRequest = JSON.stringify({ ...base, name: "control_anatomy_scene", arguments: "{}" });
    const noCallId = JSON.stringify({ type: base.type, name: "control_anatomy_scene", arguments: JSON.stringify({ request: "x" }) });
    for (const raw of [other, badArgs, noRequest, noCallId]) {
      expect(parseRealtimeEvent(raw)).toEqual({ kind: "ignore" });
    }
  });

  it("never throws on malformed input", () => {
    for (const raw of ["", "{broken", "null", "42", "[]", '"text"']) {
      expect(parseRealtimeEvent(raw)).toEqual({ kind: "ignore" });
    }
  });

  it("parses the user transcript", () => {
    const raw = JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", transcript: "muestra el corazón" });
    expect(parseRealtimeEvent(raw)).toEqual({ kind: "user_transcript", transcript: "muestra el corazón" });
  });

  it.each(["response.output_audio_transcript.done", "response.audio_transcript.done"])(
    "parses the assistant transcript of %s",
    (type) => {
      expect(parseRealtimeEvent(JSON.stringify({ type, transcript: "Here is the heart." }))).toEqual({
        kind: "assistant_transcript",
        transcript: "Here is the heart.",
      });
    },
  );

  it("ignores transcript events without text and unrelated events", () => {
    expect(parseRealtimeEvent(JSON.stringify({ type: "response.output_audio_transcript.done" }))).toEqual({ kind: "ignore" });
    expect(parseRealtimeEvent(JSON.stringify({ type: "session.created" }))).toEqual({ kind: "ignore" });
    expect(parseRealtimeEvent(JSON.stringify({ transcript: "no type" }))).toEqual({ kind: "ignore" });
  });
});
