import { useEffect, useState } from "react";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { buildRegistry, type ModelRegistry } from "./modelRegistry";

export type ModelStatus =
  | { kind: "loading"; loadedBytes: number; totalBytes: number }
  | { kind: "ready"; registry: ModelRegistry }
  | { kind: "error"; message: string };

const MB = 1024 * 1024;

/** Streams the raw GLB with GLTFLoader and indexes its nodes (names stay untouched). */
export function useGlbModel(url: string | null): ModelStatus {
  const [status, setStatus] = useState<ModelStatus>({ kind: "loading", loadedBytes: 0, totalBytes: 0 });

  useEffect(() => {
    if (!url) {
      setStatus({ kind: "loading", loadedBytes: 0, totalBytes: 0 });
      return;
    }
    let cancelled = false;
    let lastReportedMb = -1;
    setStatus({ kind: "loading", loadedBytes: 0, totalBytes: 0 });

    new GLTFLoader().load(
      url,
      (gltf) => {
        if (cancelled) return;
        try {
          setStatus({ kind: "ready", registry: buildRegistry(gltf.scene) });
        } catch (error) {
          setStatus({ kind: "error", message: error instanceof Error ? error.message : "Could not index the model" });
        }
      },
      (event) => {
        if (cancelled) return;
        const loadedMb = Math.floor(event.loaded / MB);
        if (loadedMb === lastReportedMb) return;
        lastReportedMb = loadedMb;
        setStatus({ kind: "loading", loadedBytes: event.loaded, totalBytes: event.lengthComputable ? event.total : 0 });
      },
      (error) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : "Could not load data/exported/z-anatomy-raw.glb";
        setStatus({ kind: "error", message });
      },
    );

    return () => {
      cancelled = true;
    };
  }, [url]);

  return status;
}
