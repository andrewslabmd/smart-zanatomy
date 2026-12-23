import { hasNames, MAX_NAMES_PER_COMMAND, namedCommands, type SceneCommand } from "./commands.js";
import type { Catalog } from "./glbCatalog.js";
import { resolveAliasItems } from "./knowledge/aliasResolver.js";
import type { AliasIndex } from "./knowledge/aliasIndex.js";
import type { GroupResolution } from "./knowledge/groupResolver.js";
import { sideOfRawName } from "./knowledge/laterality.js";
import type { Intent, QueryAnalysis, QueryPhrase } from "./queryAnalysis.js";

/** A phrase that would select more raw names than this is too generic to act on without the model. */
export const MAX_NAMES_PER_PHRASE = 60;

/**
 * Several structures asked on one side only are framed from that side. Seen from the front, a deep structure
 * ("the brachialis on the right arm") hides behind a neighbour of the same list; the camera of its own side
 * looks at the whole list without crossing the body. Applies when the request is a showing or an "all but" fade request, at least
 * two structures are named, every one carries the same side, and the last framing command selects raw names
 * of that side only. Never replaces a view the commands already set.
 */
export function withSideView(commands: readonly SceneCommand[], analysis: QueryAnalysis): SceneCommand[] {
  const unchanged = [...commands];
  if (analysis.phrases.length < 2 || commands.some((command) => command.type === "set_view")) return unchanged;
  const side = analysis.phrases[0]?.side ?? null;
  if (side === null || analysis.phrases.some((phrase) => phrase.side !== side)) return unchanged;
  // One plain showing verb for the whole request (showing, or an explicit "fade everything except ...", both of
  // which keep the listed structures opaque behind faded tissue); a part of an earlier structure ("its motor root")
  // is not a list entry.
  const verb = analysis.intent;
  if (verb !== "focus" && verb !== "fade_others") return unchanged;
  const plainList = analysis.phrases.every(
    (phrase) => (phrase.intent ?? verb) === verb && (phrase.context === undefined || phrase.context.length === 0),
  );
  if (!plainList) return unchanged;
  const framing = commands.filter((command) => command.type === "isolate" || command.type === "focus" || command.type === "fade_others");
  const last = framing[framing.length - 1];
  if (last === undefined || !hasNames(last) || !last.names.every((name) => sideOfRawName(name) === side)) return unchanged;
  return [...commands, { type: "set_view", preset: side === "r" ? "right" : "left" }];
}

/** The surface of the cerebral cortex: gyri and sulci. */
const CORTICAL_SURFACE_WORD = /\b(?:gyr(?:us|i)|sulc(?:us|i))\b/i;

/** The raw name of the core of one cerebral hemisphere, the only mesh of the model that has the shape of a whole hemisphere. */
function hemisphereCoreName(side: string): string {
  return `White matter of telencephalon.${side}`;
}

/**
 * Isolated gyri and sulci float as unrelated fragments in an empty scene: the side, the lobe and the position in the
 * brain cannot be read from them. An `isolate` command whose names are all cortical surface structures (at least two,
 * every one sided) is followed by a `show` of the hemisphere core of each side it covers, so the isolated cortex
 * keeps the shape of its hemisphere to sit on. The core is only added when the catalog has it, and never outweighs
 * the structures asked for (at most one context name per two asked). The structures asked for stay the selection
 * and the framing of the camera. Every name is an exact raw catalog name.
 */
export function withCorticalContext(commands: readonly SceneCommand[], catalog: Catalog): SceneCommand[] {
  const result: SceneCommand[] = [];
  for (const command of commands) {
    result.push(command);
    if (command.type !== "isolate" || command.names.length < 2) continue;
    if (!command.names.every((name) => CORTICAL_SURFACE_WORD.test(name))) continue;
    const sides = new Set(command.names.map((name) => sideOfRawName(name)));
    if (sides.has(null)) continue;
    const context = [...sides]
      .map((side) => hemisphereCoreName(side as string))
      .filter((name) => catalog.names.has(name) && !command.names.includes(name));
    if (context.length === 0 || context.length * 2 > command.names.length) continue;
    result.push({ type: "show", names: context });
  }
  return result;
}

/** Whether raw names cover both the left and the right side of a structure. */
export function coversBothSides(names: readonly string[]): boolean {
  const sides = new Set(names.map((name) => sideOfRawName(name)));
  return sides.has("l") && sides.has("r");
}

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
 * Every returned name is an exact raw catalog name. A phrase that designates anatomical groups (see
 * `resolveGroups`) acts on every member of them; any other phrase on the catalog names it designates.
 */
export function planDeterministicCommand(
  analysis: QueryAnalysis,
  catalog: Catalog,
  groups?: GroupResolution,
): DeterministicPlan | null {
  if (analysis.intent === null) return null;
  // Every phrase is acted on with the verb of its own clause ("isolate X, then zoom on Y"); consecutive
  // phrases that share a verb make one command.
  const runs: { intent: Intent; names: Set<string>; solid: boolean; paired: boolean }[] = [];
  const listed = exactList(analysis, catalog, groups);
  analysis.phrases.forEach((phrase, index) => {
    const intent = phrase.intent ?? analysis.intent;
    const grouped = groups?.phrases[index]?.names;
    const names = grouped ?? catalog.resolvePhrase(phrase, MAX_NAMES_PER_PHRASE).map((item) => item.name);
    if (intent === null || names.length === 0) return;
    let run = runs[runs.length - 1];
    if (run === undefined || run.intent !== intent) {
      run = { intent, names: new Set<string>(), solid: true, paired: true };
      runs.push(run);
    }
    run.solid &&= grouped !== undefined || listed !== null;
    run.paired &&= grouped !== undefined || exactPairedNames(phrase, catalog).length > 0;
    for (const name of names) run.names.add(name);
  });
  return planFromGroups(runs);
}

/** Builds the plan of command groups (one verb, its raw names): the shape shared by every resolver layer. */
export function planFromGroups(
  groups: readonly { intent: Intent; names: ReadonlySet<string>; solid?: boolean; paired?: boolean }[],
): DeterministicPlan | null {
  if (groups.length === 0) return null;
  const commands: SceneCommand[] = [];
  let primary: SceneCommand | null = null;
  const sentences: string[] = [];
  for (const { intent, names, solid, paired } of groups) {
    // Commands that replace the selection carry at most MAX_NAMES_PER_COMMAND names; hide is split instead.
    const list = intent === "hide" ? [...names] : [...names].slice(0, MAX_NAMES_PER_COMMAND);
    const preview = list.slice(0, 3).join(", ");
    const more = list.length > 3 ? ` and ${list.length - 3} more` : "";
    // Showing a deep structure must not leave it hidden behind outer tissue. A whole anatomical group is
    // isolated (hundreds of faded layers would wash it out); any other structure fades its surroundings.
    const isolating = intent === "focus" && solid === true;
    const verb: Intent = isolating ? "isolate" : intent;
    // A paired structure asked on both sides is isolated first (faded layers would clutter it), then framed.
    const isolatingPair = intent === "focus" && !isolating && paired === true;
    if (intent === "focus" && !isolating) {
      commands.push(...namedCommands(isolatingPair ? "isolate" : "fade_others", list));
    }
    const own = namedCommands(verb, list);
    primary ??= own[0] ?? null;
    commands.push(...own);
    sentences.push(
      `${VERB_TEXT[verb]} ${list.length} matching structure${list.length === 1 ? "" : "s"}: ${preview}${more}.`,
    );
  }
  return { command: primary ?? (commands[0] as SceneCommand), commands, reply: sentences.join(" ") };
}

/**
 * The raw names the request designates when every entity in it is understood: each phrase is exactly the
 * name of some catalog structure. Null when any phrase is unresolved or merely occurs inside longer names
 * (the request is only partly understood, so nothing can be ruled out) or when it names no entity. A phrase
 * that designates anatomical groups is exactly the names of those groups.
 */
export function groundedNames(analysis: QueryAnalysis, catalog: Catalog, groups?: GroupResolution): Set<string> | null {
  if (analysis.phrases.length === 0) return null;
  const names = new Set<string>();
  for (const [index, phrase] of analysis.phrases.entries()) {
    const phraseNames =
      groups?.phrases[index]?.names ?? catalog.resolveExactEntity(phrase, MAX_NAMES_PER_PHRASE).map((item) => item.name);
    if (phraseNames.length === 0) return null;
    for (const name of phraseNames) names.add(name);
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
 * Completes the commands of the model to whole anatomical groups: a command naming any member of a group
 * resolved for the request carries every member of it (the model may have copied only some). Commands that
 * touch no resolved group, and commands without names, are left alone. Names are only ever added from groups.
 * A group read from the head of a phrase with a relative clause ("the X that does Y") is not completed: the
 * model read the clause and may have narrowed it on purpose.
 */
export function expandToGroups(commands: readonly SceneCommand[], groups: GroupResolution): SceneCommand[] {
  const lists = groups.phrases.flatMap((entry) =>
    entry === null || entry.groups.every((group) => group.method === "head") ? [] : [entry.names],
  );
  return commands.flatMap((command): SceneCommand[] => {
    if (!hasNames(command)) return [command];
    const own = new Set(command.names);
    const names = new Set(command.names);
    for (const list of lists) {
      if (list.some((name) => own.has(name))) for (const name of list) names.add(name);
    }
    return names.size === own.size ? [command] : namedCommands(command.type, [...names]);
  });
}

/**
 * The raw names of a plain showing request that lists several structures, each exactly the name of some
 * catalog structure ("show the A and the B"), all of them deep structures (vessels, nerves, ligaments, ...).
 * Such a list is fully understood, so nothing around it is asked for: it is isolated, where fading the
 * surroundings would leave deep structures behind translucent outer tissue. Null for a single structure, for
 * any structure that is not a deep structure, for any phrase that is not exactly understood, for another verb, and for a part of an
 * earlier structure ("its motor root").
 */
function exactList(analysis: QueryAnalysis, catalog: Catalog, groups?: GroupResolution): Set<string> | null {
  if (analysis.phrases.length < 2) return null;
  const plain = analysis.phrases.every(
    (phrase) => (phrase.intent ?? analysis.intent) === "focus" && (phrase.context === undefined || phrase.context.length === 0),
  );
  if (!plain) return null;
  const names = groundedNames(analysis, catalog, groups);
  return names !== null && names.size >= 2 && [...names].every(isDeepStructure) ? names : null;
}

/**
 * Vessels, nerves, the connective structures of joints (ligaments, tendons, bursae, menisci, capsules) and the
 * parts of the brain (gyri, sulci, nuclei, ganglia): thin or enclosed, deep structures that outer tissue (muscle,
 * fascia, skin, skull) hides when merely faded.
 */
const DEEP_STRUCTURE_WORD =
  /\b(?:arter(?:y|ies)|veins?|nerves?|vessels?|plexus|plexuses|trunks?|ligaments?|tendons?|bursae?|menisc(?:us|i)|capsules?|gyr(?:us|i)|sulc(?:us|i)|nucle(?:us|i)|gangli(?:on|a))\b/i;

function isDeepStructure(rawName: string): boolean {
  return DEEP_STRUCTURE_WORD.test(rawName);
}

/** The exact raw names of a phrase naming a paired structure on both sides; [] for anything else. */
function exactPairedNames(phrase: QueryPhrase, catalog: Catalog): string[] {
  const names = catalog.resolveExactEntity(phrase, MAX_NAMES_PER_PHRASE).map((item) => item.name);
  return coversBothSides(names) ? names : [];
}

/**
 * Makes the groups a request wants to see really visible. The model (like the fallback) shows a structure
 * with `fade_others` + `focus`, which leaves the whole body as translucent layers over it; for a request whose
 * verb is a plain "show / focus" on resolved anatomical groups, the `fade_others` that selects those groups
 * becomes an `isolate` (which frames them as well, so the `focus` of the same names is dropped). An explicit
 * "fade everything except ..." request, and commands on anything but resolved groups (or, with a `catalog`,
 * exact paired structures asked on both sides), are left alone.
 */
export function solidifyFocus(
  commands: readonly SceneCommand[],
  analysis: QueryAnalysis,
  groups: GroupResolution,
  catalog?: Catalog,
): SceneCommand[] {
  const solid = new Set<string>();
  analysis.phrases.forEach((phrase, index) => {
    if ((phrase.intent ?? analysis.intent) !== "focus") return;
    const grouped = groups.phrases[index]?.names;
    const paired = grouped === undefined && catalog !== undefined ? exactPairedNames(phrase, catalog) : [];
    for (const name of grouped ?? paired) solid.add(name);
  });
  for (const name of catalog === undefined ? [] : (exactList(analysis, catalog, groups) ?? [])) solid.add(name);
  if (solid.size === 0) return [...commands];
  const converted: SceneCommand[] = commands.map((command) =>
    command.type === "fade_others" && command.names.some((name) => solid.has(name))
      ? { type: "isolate", names: command.names }
      : command,
  );
  const isolated = new Set(converted.flatMap((command) => (command.type === "isolate" ? command.names : [])));
  return converted.filter(
    (command, index) =>
      !(command.type === "focus" && commands[index - 1]?.type === "fade_others" && command.names.every((name) => isolated.has(name))),
  );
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
