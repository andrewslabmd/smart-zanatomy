import { hasNames, type SceneCommand } from "./commands.js";
import type { Catalog } from "./glbCatalog.js";
import { resolveAliasItems } from "./knowledge/aliasResolver.js";
import type { AliasIndex } from "./knowledge/aliasIndex.js";
import type { Intent, QueryAnalysis } from "./queryAnalysis.js";

/** A phrase that would select more raw names than this is too generic to act on without the model. */
export const MAX_NAMES_PER_PHRASE = 60;
const MAX_NAMES_PER_COMMAND = 500;

export interface DeterministicPlan {
  /** The first command the request itself asked for (the only one for a single-verb request). */
  command: SceneCommand;
  /** One command per run of phrases sharing a verb, in the order the request gave them. */
  commands: SceneCommand[];
  reply: string;
}

const VERB_TEXT: Record<Intent, string> = {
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
  if (analysis.intent === null) return null;
  // Every phrase is acted on with the verb of its own clause ("isolate X, then zoom on Y"); consecutive
  // phrases that share a verb make one command.
  const groups: { intent: Intent; names: Set<string> }[] = [];
  for (const phrase of analysis.phrases) {
    const intent = phrase.intent ?? analysis.intent;
    const items = catalog.resolvePhrase(phrase, MAX_NAMES_PER_PHRASE);
    if (items.length === 0) continue;
    let group = groups[groups.length - 1];
    if (group === undefined || group.intent !== intent) {
      group = { intent, names: new Set<string>() };
      groups.push(group);
    }
    for (const item of items) group.names.add(item.name);
  }
  return planFromGroups(groups);
}

/** Builds the plan of command groups (one verb, its raw names): the shape shared by every resolver layer. */
export function planFromGroups(groups: readonly { intent: Intent; names: ReadonlySet<string> }[]): DeterministicPlan | null {
  if (groups.length === 0) return null;
  const commands: SceneCommand[] = [];
  let primary: SceneCommand | null = null;
  const sentences: string[] = [];
  for (const { intent, names } of groups) {
    const list = [...names].slice(0, MAX_NAMES_PER_COMMAND);
    const preview = list.slice(0, 3).join(", ");
    const more = list.length > 3 ? ` and ${list.length - 3} more` : "";
    // Showing a deep structure must not leave it hidden behind opaque outer tissue: fade the surroundings.
    if (intent === "focus") commands.push({ type: "fade_others", names: list });
    const command: SceneCommand = { type: intent, names: list };
    primary ??= command;
    commands.push(command);
    sentences.push(
      `${VERB_TEXT[intent]} ${list.length} matching structure${list.length === 1 ? "" : "s"}: ${preview}${more}.`,
    );
  }
  return { command: primary ?? (commands[0] as SceneCommand), commands, reply: sentences.join(" ") };
}

/**
 * The raw names the request designates when every entity in it is understood: each phrase is exactly the
 * name of some catalog structure. Null when any phrase is unresolved or merely occurs inside longer names
 * (the request is only partly understood, so nothing can be ruled out) or when it names no entity.
 */
export function groundedNames(analysis: QueryAnalysis, catalog: Catalog): Set<string> | null {
  if (analysis.phrases.length === 0) return null;
  const names = new Set<string>();
  for (const phrase of analysis.phrases) {
    const items = catalog.resolveExactEntity(phrase, MAX_NAMES_PER_PHRASE);
    if (items.length === 0) return null;
    for (const item of items) names.add(item.name);
  }
  return names;
}

/**
 * Drops the names a model command selected beyond what the request designates (siblings, branches,
 * neighbours of the entity asked for). Commands are left alone when none of their names is grounded, so a
 * model that understood the request differently from the deterministic reading is never emptied out.
 */
export function restrictToGrounded(commands: readonly SceneCommand[], grounded: ReadonlySet<string>): SceneCommand[] {
  const anyGrounded = commands.some((command) => hasNames(command) && command.names.some((name) => grounded.has(name)));
  if (!anyGrounded) return [...commands];
  const kept: SceneCommand[] = [];
  for (const command of commands) {
    if (!hasNames(command)) {
      kept.push(command);
      continue;
    }
    const names = command.names.filter((name) => grounded.has(name));
    if (names.length > 0) kept.push({ ...command, names });
  }
  return kept;
}

/**
 * The alias layer as a safety net: the request's aliases (any supported language, lay synonyms, misspellings)
 * resolved to raw catalog names under the verb of the request. Null without a verb or without a resolvable alias.
 * An alias that would select too many names is too generic to act on and is skipped.
 */
export function planAliasCommand(
  analysis: QueryAnalysis,
  message: string,
  catalog: Catalog,
  index: AliasIndex,
): DeterministicPlan | null {
  if (analysis.intent === null) return null;
  const { items } = resolveAliasItems(message, catalog, index);
  if (items.length === 0 || items.length > MAX_NAMES_PER_PHRASE) return null;
  return planFromGroups([{ intent: analysis.intent, names: new Set(items.map((item) => item.name)) }]);
}
