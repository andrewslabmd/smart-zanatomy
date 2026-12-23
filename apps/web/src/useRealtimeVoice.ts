import { useCallback, useEffect, useRef, useState } from "react";
import { postVoiceCommand, postVoiceSession, type ChatPayload, type SceneCommand } from "./api";

const REALTIME_CALLS_URL = "https://api.openai.com/v1/realtime/calls";
const TOOL_NAME = "control_anatomy_scene";
/** A live voice session ends on its own after this long, so an open tab can't keep spending. */
export const MAX_VOICE_SESSION_MS = 120_000;

export type VoiceStatus = "idle" | "connecting" | "live" | "error";

export type ParsedRealtimeEvent =
  | { kind: "tool_call"; callId: string; name: string; request: string }
  | { kind: "user_transcript"; transcript: string }
  | { kind: "assistant_transcript"; transcript: string }
  | { kind: "ignore" };

const IGNORE: ParsedRealtimeEvent = { kind: "ignore" };

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function parseToolCall(event: Record<string, unknown>): ParsedRealtimeEvent {
  const name = stringField(event, "name");
  const callId = stringField(event, "call_id");
  const args = parseJsonRecord(stringField(event, "arguments") ?? "");
  const request = args === null ? null : stringField(args, "request");
  if (name !== TOOL_NAME || callId === null || request === null) return IGNORE;
  return { kind: "tool_call", callId, name, request };
}

/** Classifies one Realtime server event. Never throws: malformed or unknown events are ignored. */
export function parseRealtimeEvent(raw: string): ParsedRealtimeEvent {
  const event = parseJsonRecord(raw);
  if (event === null) return IGNORE;
  const type = stringField(event, "type");
  const transcript = stringField(event, "transcript");
  switch (type) {
    case "response.function_call_arguments.done":
      return parseToolCall(event);
    case "conversation.item.input_audio_transcription.completed":
      return transcript === null ? IGNORE : { kind: "user_transcript", transcript };
    case "response.output_audio_transcript.done":
    case "response.audio_transcript.done":
      return transcript === null ? IGNORE : { kind: "assistant_transcript", transcript };
    default:
      return IGNORE;
  }
}

export interface VoiceMessage {
  role: "user" | "assistant";
  content: string;
  commands?: SceneCommand[];
  unmatchedNames?: string[];
}

export interface RealtimeVoiceOptions {
  getSceneState: () => ChatPayload["sceneState"];
  onCommands: (commands: SceneCommand[]) => void;
  onVoiceMessage: (message: VoiceMessage) => void;
}

export interface RealtimeVoice {
  status: VoiceStatus;
  error: string | null;
  toggle: () => void;
  stop: () => void;
}

interface VoiceResources {
  pc: RTCPeerConnection | null;
  channel: RTCDataChannel | null;
  stream: MediaStream | null;
  audio: HTMLAudioElement | null;
}

class VoiceCancelled extends Error {}

function releaseResources(resources: VoiceResources): void {
  for (const track of resources.stream?.getTracks() ?? []) track.stop();
  resources.channel?.close();
  resources.pc?.close();
  if (resources.audio) resources.audio.srcObject = null;
}

function isSupported(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function" && typeof RTCPeerConnection !== "undefined";
}

function sendEvent(channel: RTCDataChannel, event: unknown): void {
  if (channel.readyState === "open") channel.send(JSON.stringify(event));
}

/** Resolves a tool call through the API, applies the commands, and hands the outcome back to the model. */
async function runToolCall(
  channel: RTCDataChannel,
  callId: string,
  request: string,
  options: RealtimeVoiceOptions,
): Promise<void> {
  let output: string;
  try {
    const result = await postVoiceCommand(request, options.getSceneState());
    options.onCommands(result.commands);
    options.onVoiceMessage({
      role: "assistant",
      content: result.reply,
      commands: result.commands,
      unmatchedNames: result.unmatchedNames,
    });
    output = JSON.stringify({ ok: result.commands.length > 0, matchedCount: result.matchedRawNames.length, reply: result.reply });
  } catch {
    output = JSON.stringify({ ok: false, matchedCount: 0, reply: "The scene command could not be completed." });
  }
  sendEvent(channel, { type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } });
  sendEvent(channel, { type: "response.create" });
}

function handleChannelMessage(channel: RTCDataChannel, raw: unknown, options: RealtimeVoiceOptions): void {
  if (typeof raw !== "string") return;
  const event = parseRealtimeEvent(raw);
  if (event.kind === "tool_call") {
    void runToolCall(channel, event.callId, event.request, options);
  } else if (event.kind === "user_transcript") {
    options.onVoiceMessage({ role: "user", content: event.transcript });
  }
}

interface ConnectHooks {
  isCurrent: () => boolean;
  onLive: () => void;
  onLost: () => void;
  getOptions: () => RealtimeVoiceOptions;
}

/** Opens the WebRTC session; every acquired resource is recorded in `resources` so `stop` can always release it. */
async function connect(resources: VoiceResources, hooks: ConnectHooks): Promise<void> {
  const guard = (): void => {
    if (!hooks.isCurrent()) throw new VoiceCancelled();
  };
  const session = await postVoiceSession();
  guard();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, autoGainControl: true },
  });
  resources.stream = stream;
  guard();

  const pc = new RTCPeerConnection();
  resources.pc = pc;
  const audio = document.createElement("audio");
  audio.autoplay = true;
  resources.audio = audio;
  pc.ontrack = (event) => {
    audio.srcObject = event.streams[0] ?? null;
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" && hooks.isCurrent()) hooks.onLost();
  };
  for (const track of stream.getTracks()) pc.addTrack(track, stream);

  const channel = pc.createDataChannel("oai-events");
  resources.channel = channel;
  channel.onopen = () => {
    if (hooks.isCurrent()) hooks.onLive();
  };
  channel.onmessage = (event: MessageEvent) => handleChannelMessage(channel, event.data, hooks.getOptions());

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  guard();
  const response = await fetch(REALTIME_CALLS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${session.clientSecret}`, "Content-Type": "application/sdp" },
    body: offer.sdp,
  });
  if (!response.ok) throw new Error(`Live voice connection failed (${response.status})`);
  const answerSdp = await response.text();
  guard();
  await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
}

function errorMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError") return "Microphone access was denied";
  return error instanceof Error && error.message !== "" ? error.message : "Live voice failed";
}

export function useRealtimeVoice(options: RealtimeVoiceOptions): RealtimeVoice {
  const [status, setStatus] = useState<VoiceStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const resourcesRef = useRef<VoiceResources | null>(null);
  const optionsRef = useRef(options);
  const statusRef = useRef<VoiceStatus>("idle");

  useEffect(() => {
    optionsRef.current = options;
  });

  const update = useCallback((next: VoiceStatus, message: string | null = null) => {
    statusRef.current = next;
    setStatus(next);
    setError(message);
  }, []);

  const release = useCallback(() => {
    const resources = resourcesRef.current;
    resourcesRef.current = null;
    if (resources) releaseResources(resources);
  }, []);

  const stop = useCallback(() => {
    release();
    update("idle");
  }, [release, update]);

  const fail = useCallback(
    (message: string) => {
      release();
      update("error", message);
    },
    [release, update],
  );

  const start = useCallback(async () => {
    if (!isSupported()) {
      update("error", "Live voice is not supported in this browser");
      return;
    }
    update("connecting");
    const resources: VoiceResources = { pc: null, channel: null, stream: null, audio: null };
    resourcesRef.current = resources;
    try {
      await connect(resources, {
        isCurrent: () => resourcesRef.current === resources,
        onLive: () => update("live"),
        onLost: () => fail("Live voice connection was lost"),
        getOptions: () => optionsRef.current,
      });
    } catch (cause) {
      if (cause instanceof VoiceCancelled) {
        releaseResources(resources);
        return;
      }
      if (resourcesRef.current === resources) fail(errorMessage(cause));
      else releaseResources(resources);
    }
  }, [fail, update]);

  const toggle = useCallback(() => {
    if (statusRef.current === "connecting" || statusRef.current === "live") stop();
    else void start();
  }, [start, stop]);

  useEffect(() => release, [release]);

  useEffect(() => {
    if (status !== "live") return undefined;
    const timer = setTimeout(stop, MAX_VOICE_SESSION_MS);
    return () => clearTimeout(timer);
  }, [status, stop]);

  return { status, error, toggle, stop };
}
