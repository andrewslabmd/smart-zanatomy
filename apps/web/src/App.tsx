import { Contrast, Layers, Moon, RotateCcw, Sparkles, Sun } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchHealth, MODEL_URL, postChat } from "./api";
import { Composer, type ChatMessage } from "./Composer";
import { Inspector } from "./Inspector";
import { SearchPill } from "./SearchPill";
import {
  applyCommand,
  applyCommands,
  initialSceneState,
  requestCamera,
  selectNames,
  toApiSceneState,
  type SceneCommand,
  type SceneState,
} from "./sceneState";
import { useGlbModel } from "./useGlbModel";
import { Viewer } from "./Viewer";

const MB = 1024 * 1024;
const EXPECTED_MODEL_MB = 115;
const HISTORY_TURNS = 10;

export default function App() {
  const [isDark, setIsDark] = useState(true);
  const [aoEnabled, setAoEnabled] = useState(true);
  const [sceneState, setSceneState] = useState<SceneState>(initialSceneState);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pending, setPending] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [rawNodeCount, setRawNodeCount] = useState<number | null>(null);
  const [modelUrl, setModelUrl] = useState<string | null>(null);
  const nextMessageId = useRef(1);

  const model = useGlbModel(modelUrl);
  const registry = model.kind === "ready" ? model.registry : null;

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal)
      .then((health) => {
        setRawNodeCount(health.meshNodeCount);
        setModelUrl(health.modelVersion ? `${MODEL_URL}?v=${encodeURIComponent(health.modelVersion)}` : MODEL_URL);
      })
      .catch(() => {
        setRawNodeCount(null);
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

  const pickFromSearch = useCallback(
    (name: string, isolate: boolean) => run({ type: isolate ? "isolate" : "focus", names: [name] }),
    [run],
  );

  const selected = sceneState.selectedNames;
  const selectedEntry = registry && selected[0] !== undefined ? (registry.entries.get(selected[0]) ?? null) : null;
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
    <div className={`app ${isDark ? "theme-dark" : "theme-light"}`}>
      <div className="viewport">
        <Viewer registry={registry} state={sceneState} isDark={isDark} aoEnabled={aoEnabled} onPick={pick} />
      </div>

      <div className="corner corner-left">
        <button type="button" className="glass icon-circle" aria-label="Reset View" title="Reset View" onClick={() => run({ type: "reset_camera" })}>
          <RotateCcw size={18} aria-hidden="true" />
        </button>
        <button type="button" className="glass icon-circle" aria-label="Show All" title="Show All" onClick={() => run({ type: "show_all" })}>
          <Layers size={18} aria-hidden="true" />
        </button>
      </div>

      <SearchPill rawNodeCount={rawNodeCount} onPick={pickFromSearch} />

      <div className="corner corner-right">
        <button
          type="button"
          className={`glass icon-circle${aoEnabled ? " is-active" : ""}`}
          aria-label="Ambient occlusion"
          aria-pressed={aoEnabled}
          title={aoEnabled ? "Ambient occlusion: on" : "Ambient occlusion: off"}
          onClick={() => setAoEnabled((value) => !value)}
        >
          {aoEnabled ? <Sparkles size={18} aria-hidden="true" /> : <Contrast size={18} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="glass icon-circle"
          aria-label="Toggle theme"
          title={isDark ? "Switch to light" : "Switch to dark"}
          onClick={() => setIsDark((value) => !value)}
        >
          {isDark ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
        </button>
      </div>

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

      <Inspector
        entry={selectedEntry}
        extraCount={Math.max(0, selected.length - 1)}
        onFocus={() => run({ type: "focus", names: selectedList })}
        onIsolate={() => run({ type: "isolate", names: selectedList })}
        onFade={() => run({ type: "fade_others", names: selectedList })}
        onHide={() => run({ type: "hide", names: selectedList })}
        onClose={() => pick(null)}
      />

      <Composer
        messages={messages}
        pending={pending}
        historyOpen={historyOpen}
        hasSelection={selected.length > 0}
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
