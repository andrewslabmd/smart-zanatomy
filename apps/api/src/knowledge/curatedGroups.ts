/**
 * Anatomical groupings that Z-Anatomy's hierarchy does not offer as one collection (the kidneys sit loose in
 * the urinary system, the quadriceps are split across the anterior thigh, "skull" is cranium + mandible...).
 *
 * This is knowledge data, not query handling. Every entry is resolved against the real hierarchy and the raw
 * GLB catalog by `buildGroups.ts`, which fails loudly when a reference no longer matches.
 */
export interface CuratedGroupDef {
  name: string;
  /** Other names the group is known by. */
  aliases?: string[];
  /**
   * Groups of the real hierarchy that belong to it, as a path of group names ending at the wanted group
   * ("Cranium", "Muscles of lower limb/Posterior compartment of thigh"). Must designate exactly one group.
   */
  includes?: string[];
  /**
   * Exact raw GLB names without their `.l` / `.r` side suffix. Both sides of every listed name are members.
   */
  baseNames?: string[];
}

export const CURATED_GROUPS: readonly CuratedGroupDef[] = [
  { name: "Skull", aliases: ["skull and mandible"], includes: ["Cranium", "Mandible"] },
  { name: "Kidneys", aliases: ["kidney"], baseNames: ["Kidney", "Renal pelvis"] },
  { name: "Liver", includes: ["Digestive system/Liver"], baseNames: ["Liver"] },
  {
    name: "Quadriceps",
    aliases: ["quadriceps femoris", "quadriceps femoris muscle", "quads"],
    baseNames: ["Rectus femoris muscle", "Vastus intermedius muscle", "Vastus lateralis muscle", "Vastus medialis muscle"],
  },
  {
    name: "Hamstrings",
    aliases: ["hamstring muscles"],
    baseNames: ["Long head of biceps femoris", "Short head of biceps femoris", "Semimembranosus muscle", "Semitendinosus muscle"],
  },
  { name: "Rib cage", aliases: ["ribcage", "thoracic cage", "bony thorax"], includes: ["Thoracic skeleton"] },
  { name: "Spine", aliases: ["spinal column", "backbone"], includes: ["Vertebral column"] },
];
