import { useCallback, useEffect, useRef, useState } from "react";
import { fetchHealth, MODEL_URL, postChat } from "./api";
import { Composer, type ChatMessage } from "./Composer";
import {
  applyCommand,
  applyCommands,
  initialSceneState,
  requestCamera,
  describeSelection,
  selectNames,
  toApiSceneState,
  type SceneCommand,
  type SceneState,
} from "./sceneState";
import { useGlbModel } from "./useGlbModel";
import { useRealtimeVoice, type VoiceMessage } from "./useRealtimeVoice";
import { Viewer } from "./Viewer";

const MB = 1024 * 1024;
const EXPECTED_MODEL_MB = 115;
const HISTORY_TURNS = 10;

export default function App() {
  const [sceneState, setSceneState] = useState<SceneState>(initialSceneState);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pending, setPending] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [modelUrl, setModelUrl] = useState<string | null>(null);
  const nextMessageId = useRef(1);

  const model = useGlbModel(modelUrl);
  const registry = model.kind === "ready" ? model.registry : null;

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal)
      .then((health) => {
        setModelUrl(health.modelVersion ? `${MODEL_URL}?v=${encodeURIComponent(health.modelVersion)}` : MODEL_URL);
      })
      .catch(() => {
        setModelUrl(MODEL_URL);
      });
    return () => controller.abort();
  }, []);

  // Face the full body anterior as soon as the model is ready.
  useEffect(() => {
    if (model.kind === "ready") setSceneState((state) => requestCamera(state, { kind: "reset" }, true));
  }, [model.kind]);

  const run = useCallback((command: SceneCommand) => {
    setSceneState((state) => applyCommand(state, command));
  }, []);

  const pick = useCallback((name: string | null) => {
    setSceneState((state) => selectNames(state, name === null ? [] : [name]));
  }, []);

  // Live voice runs outside React's render cycle: it reads the latest scene through a ref, never a stale closure.
  const sceneStateRef = useRef(sceneState);
  useEffect(() => {
    sceneStateRef.current = sceneState;
  }, [sceneState]);
  const getSceneState = useCallback(() => toApiSceneState(sceneStateRef.current), []);
  const applyVoiceCommands = useCallback((commands: SceneCommand[]) => {
    setSceneState((state) => applyCommands(state, commands));
  }, []);
  const addVoiceMessage = useCallback((message: VoiceMessage) => {
    setMessages((list) => [...list, { id: nextMessageId.current++, ...message }]);
  }, []);
  const voice = useRealtimeVoice({
    getSceneState,
    onCommands: applyVoiceCommands,
    onVoiceMessage: addVoiceMessage,
  });
  const [voiceErrorDismissed, setVoiceErrorDismissed] = useState<string | null>(null);
  const voiceError = voice.error !== null && voice.error !== voiceErrorDismissed ? voice.error : null;

  const selected = sceneState.selectedNames;
  const selectionSummary = describeSelection(selected);
  const selectedList = [...selected];

  const send = useCallback(
    async (text: string) => {
      const userMessage: ChatMessage = { id: nextMessageId.current++, role: "user", content: text };
      const history = messages.slice(-HISTORY_TURNS).map(({ role, content }) => ({ role, content }));
      setMessages((list) => [...list, userMessage]);
      setHistoryOpen(true);
      setPending(true);
      try {
        const answer = await postChat({ message: text, history, sceneState: toApiSceneState(sceneState) });
        setSceneState((state) => applyCommands(state, answer.commands));
        const reply: ChatMessage = {
          id: nextMessageId.current++,
          role: "assistant",
          content: answer.reply,
          commands: answer.commands,
          unmatchedNames: answer.unmatchedNames,
          ...(answer.modelError ? { error: answer.modelError } : {}),
        };
        setMessages((list) => [...list, reply]);
      } catch (error) {
        const failed: ChatMessage = {
          id: nextMessageId.current++,
          role: "assistant",
          content: "",
          error: error instanceof Error ? error.message : "Request failed",
        };
        setMessages((list) => [...list, failed]);
      } finally {
        setPending(false);
      }
    },
    [messages, sceneState],
  );

  return (
    <div className="app theme-dark">
      <div className="viewport">
        <Viewer registry={registry} state={sceneState} isDark aoEnabled onPick={pick} />
      </div>

      {selected.length > 0 && (
        <div className="glass selection-pill" role="status" aria-live="polite" title={selected.join(", ")}>
          <span className="selection-pill-name selectable">{selectionSummary.label}</span>
          {selectionSummary.extra > 0 && <span className="selection-pill-extra">+{selectionSummary.extra}</span>}
        </div>
      )}

      {model.kind === "loading" && (
        <div className="glass-strong status-pill" role="status">
          Loading {Math.floor(model.loadedBytes / MB)} / {model.totalBytes > 0 ? Math.round(model.totalBytes / MB) : EXPECTED_MODEL_MB} MB
        </div>
      )}
      {model.kind === "error" && (
        <div className="glass-strong status-pill status-error" role="alert">
          Could not load the raw model: {model.message}
        </div>
      )}

      <Composer
        messages={messages}
        pending={pending}
        historyOpen={historyOpen}
        hasSelection={selected.length > 0}
        voiceStatus={voice.status}
        voiceError={voiceError}
        onToggleVoice={() => {
          setVoiceErrorDismissed(null);
          voice.toggle();
        }}
        onDismissVoiceError={() => setVoiceErrorDismissed(voice.error)}
        onToggleHistory={() => setHistoryOpen((value) => !value)}
        onCloseHistory={() => setHistoryOpen(false)}
        onSend={(text) => void send(text)}
        onShowAll={() => run({ type: "show_all" })}
        onFadeOthers={() => run({ type: "fade_others", names: selectedList })}
        onIsolateSelected={() => run({ type: "isolate", names: selectedList })}
      />
    </div>
  );
}
