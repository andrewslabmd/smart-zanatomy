import { hasNames, type SceneCommand } from "../commands.js";
import type { Catalog } from "../glbCatalog.js";
import type { Side } from "./laterality.js";
import { rawSide } from "./rawNames.js";
import type { Mention, Resolution } from "./resolver.js";

/**
 * Layer 3 glue between the alias resolver (layer 2) and the group index (layer 1).
 *
 * A mention that layer 2 resolved (any language, synonym, typo, plural) is looked up as an EXACT
 * group name (collection, label, curated group or alias). A matching group expands to ALL of its
 * raw mesh names with no candidate cap. Names are only ever read from the catalog, never rewritten.
 */

const MAX_GROUPS_PER_MENTION = 3;
const MAX_QUERY_CONCEPTS = 3;
const SIDE_WORD = /(?:^|[^a-z])(left|right)(?:[^a-z]|$)/gi;

export interface ResolvedGroup {
  id: string;
  /** Raw Blender collection / label name of the group. */
  name: string;
  /** Folded words of the user's mention that led to this group. */
  matchedText: string;
  /** Side applied to the members; null when unrestricted. */
  side: Side | null;
  /** Every member (side-filtered, verified against the catalog), in group order. */
  members: string[];
}

/** Side of a raw name: `.l` / `.r` suffix, else a leading "Left "/"Right ", else a single side word in the name. */
export function nameSide(rawName: string): Side | null {
  const suffixed = rawSide(rawName);
  if (suffixed !== null) return suffixed;
  const found = new Set<string>();
  for (const match of rawName.matchAll(SIDE_WORD)) found.add((match[1] ?? "").toLowerCase());
  if (found.size !== 1) return null;
  return found.has("left") ? "left" : "right";
}

/** Keeps names on the requested side; midline / unsided names always stay. */
export function filterGroupBySide(names: readonly string[], side: Side | null): string[] {
  if (side === null) return [...names];
  return names.filter((name) => {
    const own = nameSide(name);
    return own === null || own === side;
  });
}

function queryKeys(mention: Mention): string[] {
  const keys = new Set<string>([mention.text]);
  if (mention.matchedAlias !== null) keys.add(mention.matchedAlias);
  // Partial ("group") mentions list many structures: their words are the only reliable key.
  if (mention.kind !== "group" && mention.concepts.length <= MAX_QUERY_CONCEPTS) {
    for (const concept of mention.concepts) keys.add(concept);
  }
  return [...keys];
}

/**
 * Groups addressed by a resolution. Only exact group names count (rank 0), so a loose word never
 * pulls in an unrelated group. A group is dropped when another mention of the same request names a
 * strictly smaller part of it ("the left atrium of the heart"): the user asked for the part.
 * Results are in mention order and de-duplicated by group id and side.
 */
export function resolveGroups(catalog: Catalog, resolution: Resolution): ResolvedGroup[] {
  const out: ResolvedGroup[] = [];
  const seen = new Set<string>();
  for (const mention of resolution.mentions) {
    const side: Side | null = mention.laterality === "left" || mention.laterality === "right" ? mention.laterality : null;
    let taken = 0;
    for (const key of queryKeys(mention)) {
      for (const match of catalog.groups.find(key, 20)) {
        if (match.rank !== 0 || taken >= MAX_GROUPS_PER_MENTION) continue;
        const members = filterGroupBySide(catalog.groupMembers(match.group), side);
        const dedupeKey = `${match.group.id}|${side ?? ""}`;
        if (members.length === 0 || seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        taken += 1;
        out.push({ id: match.group.id, name: match.group.name, matchedText: mention.text, side, members });
      }
    }
  }
  return out.filter((group) => {
    const memberSet = new Set(group.members);
    return !resolution.mentions.some(
      (other) =>
        other.text !== group.matchedText &&
        other.rawNames.length > 0 &&
        other.rawNames.length < memberSet.size &&
        other.rawNames.every((name) => memberSet.has(name)),
    );
  });
}

/** De-duplicated union of every member name of the groups, in order. No cap. */
export function groupMemberNames(groups: readonly ResolvedGroup[]): string[] {
  const names = new Set<string>();
  for (const group of groups) for (const member of group.members) names.add(member);
  return [...names];
}

/**
 * Deterministic completion: a command naming at least one member of a resolved group is widened to
 * every member of that group. This repairs partial answers (a model copying only part of a long list)
 * without ever adding a name that is not a catalog member of a group the user's words matched.
 */
export function completeCommandsWithGroups(commands: readonly SceneCommand[], groups: readonly ResolvedGroup[]): SceneCommand[] {
  return commands.map((command) => {
    if (!hasNames(command)) return command;
    const names = new Set(command.names);
    let widened = false;
    for (const group of groups) {
      if (!group.members.some((member) => names.has(member))) continue;
      for (const member of group.members) {
        if (!names.has(member)) {
          names.add(member);
          widened = true;
        }
      }
    }
    return widened ? { ...command, names: [...names] } : command;
  });
}
