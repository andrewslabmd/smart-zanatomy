/**
 * Lay and clinical synonyms for structures whose Terminologia Anatomica English term is a different word.
 * A synonym never names raw GLB nodes: its `targets` are English TA2 terms of the generated alias data, and
 * the structures behind them are whatever that data resolved the term to. A synonym whose target is absent
 * from the data is ignored at load time (and reported by the data-consistency test).
 */
export interface LaySynonym {
  /** Lay or clinical words, any of which designates the targets. */
  terms: readonly string[];
  /** English TA2 terms. */
  targets: readonly string[];
}

export const LAY_SYNONYMS: readonly LaySynonym[] = [
  // Bones
  { terms: ["kneecap", "knee cap"], targets: ["Patella"] },
  { terms: ["collarbone", "collar bone"], targets: ["Clavicle"] },
  { terms: ["thigh bone", "thighbone", "upper leg bone"], targets: ["Femur"] },
  { terms: ["shoulder blade", "shoulderblade", "wing bone"], targets: ["Scapula"] },
  { terms: ["breastbone", "breast bone"], targets: ["Sternum"] },
  { terms: ["shin bone", "shinbone"], targets: ["Tibia"] },
  { terms: ["calf bone"], targets: ["Fibula"] },
  { terms: ["tailbone", "tail bone"], targets: ["Coccyx"] },
  { terms: ["jawbone", "jaw bone", "lower jaw"], targets: ["Mandible"] },
  { terms: ["upper jaw", "upper jawbone"], targets: ["Maxilla"] },
  { terms: ["cheekbone", "cheek bone", "malar bone"], targets: ["Zygomatic bone"] },
  { terms: ["pelvic bone", "innominate bone", "haunch bone"], targets: ["Hip bone"] },
  { terms: ["backbone", "spine", "spinal column"], targets: ["Vertebral column"] },
  // The heel is the calcaneus; Spanish / French "talon" and Italian "tallone" must not be read as "talus" by the fuzzy layer.
  { terms: ["heel bone", "heel", "talon", "tallone", "calcanhar", "calcanar", "ferse", "fersenbein"], targets: ["Calcaneus"] },
  { terms: ["ankle bone"], targets: ["Talus"] },
  { terms: ["wrist bones"], targets: ["Carpal bones"] },
  { terms: ["finger bones", "hand phalanges"], targets: ["Phalanges of hand"] },
  { terms: ["sit bone", "sitting bone"], targets: ["Ischial tuberosity"] },
  { terms: ["rib cage", "ribcage", "chest cage"], targets: ["Thoracic skeleton"] },
  { terms: ["skull"], targets: ["Cranium"] },
  { terms: ["eye socket"], targets: ["Orbit"] },
  { terms: ["pubic bone"], targets: ["Pubic symphysis"] },
  // Organs and soft structures
  { terms: ["windpipe", "wind pipe"], targets: ["Trachea"] },
  { terms: ["voice box", "voicebox"], targets: ["Larynx"] },
  { terms: ["gullet", "food pipe", "esophagus"], targets: ["Oesophagus"] },
  { terms: ["throat"], targets: ["Pharynx"] },
  { terms: ["womb"], targets: ["Uterus"] },
  { terms: ["bladder", "urine bladder"], targets: ["Urinary bladder"] },
  { terms: ["gall bladder"], targets: ["Gallbladder"] },
  { terms: ["large bowel"], targets: ["Large intestine"] },
  { terms: ["small bowel"], targets: ["Small intestine"] },
  { terms: ["belly button", "navel"], targets: ["Umbilicus"] },
  { terms: ["adam's apple", "adams apple"], targets: ["Laryngeal prominence"] },
  { terms: ["eardrum", "ear drum"], targets: ["Tympanic membrane"] },
  { terms: ["tonsil", "tonsils"], targets: ["Palatine tonsil"] },
  { terms: ["tear gland"], targets: ["Lacrimal gland"] },
  { terms: ["brain stem"], targets: ["Brainstem"] },
  { terms: ["achilles tendon", "heel cord"], targets: ["Calcaneal tendon"] },
  { terms: ["funny bone"], targets: ["Ulnar nerve"] },
  { terms: ["wisdom tooth", "wisdom teeth"], targets: ["Upper third molar tooth", "Lower third molar tooth"] },
];
