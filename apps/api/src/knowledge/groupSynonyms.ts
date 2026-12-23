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

/**
 * Groups that Z-Anatomy files elsewhere in its hierarchy but that anatomically are parts of another group:
 * viewing the whole means viewing them too. Like the synonyms, `parts` name groups of the generated index.
 */
export interface GroupParts {
  /** Name of the whole, a group of data/knowledge/groups.json. */
  group: string;
  /** Names of groups of the same data whose members belong to the whole. */
  parts: readonly string[];
}

export const GROUP_PARTS: readonly GroupParts[] = [
  // The coronary arteries and cardiac veins are filed under the cardiovascular system, not under the heart.
  { group: "Heart", parts: ["Cardiac vessels"] },
  // Z-Anatomy's "Larynx" collection holds only the epiglottis: the cartilages, muscles and joints of the larynx are
  // filed under the skeletal system, the neck muscles and the joints.
  { group: "Larynx", parts: ["Laryngeal cartilages", "Laryngeal muscles", "Laryngeal joints"] },
];
