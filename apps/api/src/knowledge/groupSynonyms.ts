/**
 * Lay and clinical names of whole groups of structures whose Z-Anatomy group is called something else.
 * A synonym never names raw GLB nodes: its `targets` are names of groups of the generated group index, and
 * the members are whatever that data holds. A target absent from the data is reported by the
 * data-consistency test.
 */
export interface GroupSynonym {
  /** Lay or clinical words, any of which designates the targets. */
  terms: readonly string[];
  /** Names of groups of data/knowledge/groups.json. */
  targets: readonly string[];
}

export const GROUP_SYNONYMS: readonly GroupSynonym[] = [
  { terms: ["hamstring", "hamstrings"], targets: ["Posterior compartment of thigh"] },
  // Z-Anatomy's own "Quadriceps femoris muscle" collection holds no objects: its heads sit in the thigh compartment.
  { terms: ["quads", "quadriceps", "quadriceps femoris"], targets: ["Anterior compartment of thigh"] },
  { terms: ["rotator cuff"], targets: ["Rotator cuff muscles"] },
  { terms: ["rib cage", "ribcage", "chest cage"], targets: ["Thoracic skeleton"] },
  { terms: ["skull"], targets: ["Cranium"] },
  { terms: ["spine", "backbone", "spinal column"], targets: ["Vertebral column"] },
];
