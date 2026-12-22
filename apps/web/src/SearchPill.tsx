import { Search } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { fetchCatalog, type CatalogResult } from "./api";

interface SearchPillProps {
  /** Total raw node count, shown as a badge. */
  rawNodeCount: number | null;
  /** Shift-click isolates instead of focusing. */
  onPick: (name: string, isolate: boolean) => void;
}

const RESULT_LIMIT = 60;
const DEBOUNCE_MS = 180;

export function SearchPill({ rawNodeCount, onPick }: SearchPillProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<CatalogResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchCatalog(query, RESULT_LIMIT, controller.signal)
        .then((next) => {
          setResult(next);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (cause instanceof DOMException && cause.name === "AbortError") return;
          setError(cause instanceof Error ? cause.message : "Search failed");
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const onPointerDown = (event: globalThis.MouseEvent): void => {
      if (wrapRef.current && event.target instanceof Node && !wrapRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const pick = (name: string, isolate: boolean): void => {
    onPick(name, isolate);
    setOpen(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Escape") setOpen(false);
    const first = result?.items[0];
    if (event.key === "Enter" && first) pick(first.name, event.shiftKey);
  };

  const total = rawNodeCount ?? result?.total ?? 0;

  return (
    <div className="search-wrap" ref={wrapRef}>
      <button
        type="button"
        className="glass search-pill"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((value) => !value)}
      >
        <Search size={16} aria-hidden="true" />
        <span>Search</span>
      </button>
      {open && (
        <div className="glass-strong search-dropdown">
          <input
            ref={inputRef}
            className="search-input"
            type="text"
            value={query}
            placeholder="Search raw structure names…"
            aria-label="Search raw structure names"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="search-meta">
            <span className="badge">{total.toLocaleString("en-US")} raw nodes</span>
            {result && query.trim() !== "" && (
              <span className="muted">
                {result.total.toLocaleString("en-US")} match{result.total === 1 ? "" : "es"}
              </span>
            )}
            <span className="muted hint">Shift-click isolates</span>
          </div>
          {error && <div className="search-empty">{error}</div>}
          <ul className="search-results" role="listbox">
            {result?.items.map((item) => (
              <li key={`${item.meshIndex}:${item.name}`} role="option" aria-selected="false">
                <button
                  type="button"
                  className="search-result"
                  onClick={(event: MouseEvent<HTMLButtonElement>) => pick(item.name, event.shiftKey)}
                >
                  <span className="mono">{item.name}</span>
                  {item.parentName && <span className="muted mono small">{item.parentName}</span>}
                </button>
              </li>
            ))}
          </ul>
          {result && result.items.length === 0 && !error && <div className="search-empty">No raw names match.</div>}
        </div>
      )}
    </div>
  );
}
