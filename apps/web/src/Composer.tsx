import { ArrowUp, Contrast, Eye, Focus, MessageSquare, Mic, MicOff, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { describeCommand, type SceneCommand } from "./sceneState";
import type { VoiceStatus } from "./useRealtimeVoice";

export interface ChatMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  commands?: SceneCommand[];
  unmatchedNames?: string[];
  error?: string;
}

const STARTERS = ["Isolate the skull", "Show the heart", "Fade everything except the left femur"];

interface ComposerProps {
  messages: ChatMessage[];
  pending: boolean;
  historyOpen: boolean;
  hasSelection: boolean;
  voiceStatus: VoiceStatus;
  voiceError: string | null;
  onToggleVoice: () => void;
  onDismissVoiceError: () => void;
  onToggleHistory: () => void;
  onCloseHistory: () => void;
  onSend: (text: string) => void;
  onShowAll: () => void;
  onFadeOthers: () => void;
  onIsolateSelected: () => void;
}

const VOICE_LABELS: Record<VoiceStatus, string> = {
  idle: "Start live voice",
  connecting: "Connecting voice",
  live: "Stop live voice",
  error: "Start live voice",
};

export function Composer(props: ComposerProps) {
  const { messages, pending, historyOpen, hasSelection, voiceStatus, voiceError } = props;
  const voiceLabel = VOICE_LABELS[voiceStatus];
  const [draft, setDraft] = useState("");
  const transcriptRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = transcriptRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, pending, historyOpen]);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || pending) return;
    setDraft("");
    props.onSend(text);
  };

  return (
    <div className="composer-wrap">
      {historyOpen && (
        <div className="glass-strong transcript" role="log" aria-label="Chat transcript">
          <button type="button" className="transcript-close" aria-label="Close chat history" title="Close" onClick={props.onCloseHistory}>
            <X size={14} aria-hidden="true" />
          </button>
          <div className="transcript-scroll" ref={transcriptRef}>
            {messages.length === 0 && (
              <div className="starters">
                {STARTERS.map((text) => (
                  <button key={text} type="button" className="chip" disabled={pending} onClick={() => props.onSend(text)}>
                    {text}
                  </button>
                ))}
              </div>
            )}
            {messages.map((message) => (
              <div key={message.id} className={`message message-${message.role}`}>
                <p>{message.error ? `Assistant unavailable: ${message.error}` : message.content}</p>
                {message.commands && message.commands.length > 0 && (
                  <div className="pills">
                    {message.commands.map((command, index) => (
                      <span key={`${command.type}-${index}`} className="pill mono">
                        {describeCommand(command)}
                      </span>
                    ))}
                  </div>
                )}
                {message.unmatchedNames && message.unmatchedNames.length > 0 && (
                  <p className="unmatched">
                    Not found in the raw model: <span className="mono">{message.unmatchedNames.join(", ")}</span>
                  </p>
                )}
              </div>
            ))}
            {pending && <div className="message message-assistant muted">Thinking…</div>}
          </div>
        </div>
      )}

      {voiceError !== null && (
        <div className="glass-strong voice-error" role="alert">
          <span className="voice-error-text">{voiceError}</span>
          <button type="button" className="voice-error-close" aria-label="Dismiss voice error" title="Dismiss" onClick={props.onDismissVoiceError}>
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      <form className="composer" onSubmit={submit}>
        <input
          className="composer-input"
          type="text"
          value={draft}
          placeholder="Ask Atlas a question..."
          aria-label="Ask Atlas a question"
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="composer-row">
          <div className="composer-tools">
            <button type="button" className="icon-plain" aria-label="Show All" title="Show All" onClick={props.onShowAll}>
              <Eye size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-plain"
              aria-label="Fade Others"
              title="Fade Others (selected stays opaque)"
              disabled={!hasSelection}
              onClick={props.onFadeOthers}
            >
              <Contrast size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-plain"
              aria-label="Isolate Selected"
              title="Isolate Selected"
              disabled={!hasSelection}
              onClick={props.onIsolateSelected}
            >
              <Focus size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-plain"
              aria-label="Toggle Chat History"
              title="Toggle Chat History"
              aria-pressed={historyOpen}
              onClick={props.onToggleHistory}
            >
              <MessageSquare size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={voiceStatus === "live" ? "icon-plain voice-live" : "icon-plain"}
              aria-label={voiceLabel}
              title={voiceLabel}
              aria-pressed={voiceStatus === "live"}
              aria-busy={voiceStatus === "connecting"}
              onClick={props.onToggleVoice}
            >
              {voiceStatus === "live" ? <MicOff size={18} aria-hidden="true" /> : <Mic size={18} aria-hidden="true" />}
            </button>
          </div>
          <button type="submit" className="send" aria-label="Send" title="Send" disabled={pending || draft.trim() === ""}>
            <ArrowUp size={18} aria-hidden="true" />
          </button>
        </div>
      </form>
    </div>
  );
}
