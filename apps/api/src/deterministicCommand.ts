import type { SceneCommand } from "./commands.js";
import type { Catalog } from "./glbCatalog.js";
import type { QueryAnalysis } from "./queryAnalysis.js";

/** A phrase that would select more raw names than this is too generic to act on without the model. */
export const MAX_NAMES_PER_PHRASE = 60;
const MAX_NAMES_PER_COMMAND = 500;

export interface DeterministicPlan {
  command: SceneCommand;
  reply: string;
}

const VERB_TEXT: Record<"focus" | "isolate" | "fade_others" | "hide", string> = {
  focus: "Showing",
  isolate: "Isolating",
  fade_others: "Highlighting",
  hide: "Hiding",
};

/**
 * Safety net used when the language model produced no usable named command: if the request has a clear
 * command verb and its entities resolve to catalog names, build the command from the catalog itself.
 * Every returned name is an exact raw catalog name.
 */
export function planDeterministicCommand(analysis: QueryAnalysis, catalog: Catalog): DeterministicPlan | null {
  const intent = analysis.intent;
  if (intent === null) return null;
  const names = new Set<string>();
  for (const phrase of analysis.phrases) {
    for (const item of catalog.resolvePhrase(phrase, MAX_NAMES_PER_PHRASE)) {
      names.add(item.name);
    }
  }
  if (names.size === 0) return null;
  const list = [...names].slice(0, MAX_NAMES_PER_COMMAND);
  const preview = list.slice(0, 3).join(", ");
  const more = list.length > 3 ? ` and ${list.length - 3} more` : "";
  return {
    command: { type: intent, names: list },
    reply: `${VERB_TEXT[intent]} ${list.length} matching structure${list.length === 1 ? "" : "s"}: ${preview}${more}.`,
  };
}
