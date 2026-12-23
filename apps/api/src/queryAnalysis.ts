/**
 * Deterministic, language-tolerant analysis of a user request.
 *
 * The catalog holds English raw names only, so a request is reduced to
 *  - an optional command intent (which verb the user used),
 *  - one or more phrases (entities joined by "and" / "y" / commas), and per phrase
 *  - a laterality (left / right, expressed in any supported language) and
 *  - concepts: each concept is a set of alternative lower-case, accent-free word stems
 *    (the original word, simple plural variants and English glossary equivalents).
 *
 * Nothing in here is tied to a particular query: it is data (stop words, verbs, glossary)
 * plus generic rules. Names are never produced here, only search material.
 */

export type Side = "l" | "r";
export type Intent = "focus" | "isolate" | "fade_others" | "hide";

export interface QueryPhrase {
  side: Side | null;
  /** Every concept is satisfied by any one of its alternatives (word-start match). */
  concepts: string[][];
  /**
   * The command verb of the clause this phrase belongs to ("isolate X and then zoom on Y" gives each phrase
   * its own verb). A phrase without a verb of its own continues the previous clause's verb.
   */
  intent?: Intent | null;
  /**
   * Concepts of the entity a possessive pronoun points back to ("... its motor root"): the phrase names a
   * part of that entity, so the part must also match these concepts when the catalog allows it.
   */
  context?: string[][];
  /**
   * The concepts that precede a relative clause ("the X that does Y": the concepts of X). Set only when the
   * phrase has a relative clause with concepts of its own; `concepts` still holds the whole phrase. The clause
   * describes what X does, not what X is, so the group layer may read the head alone as a last resort.
   */
  head?: string[][];
}

export interface QueryAnalysis {
  intent: Intent | null;
  phrases: QueryPhrase[];
}

/**
 * French "côté" (a side) and "côte" (a rib) differ only by their accents, which normalisation erases. The
 * accented form is read as the word "side" first, so "des deux côtés" is a laterality and not the ribs.
 */
const FRENCH_SIDE_WORD = /(?<![\p{L}\p{M}])c[oô]té(s?)(?![\p{L}\p{M}])/giu;

/** Lower-case and strip diacritics so "pulmón" and "pulmon" are the same word. */
export function normalizeText(text: string): string {
  return text
    .normalize("NFC")
    .replace(FRENCH_SIDE_WORD, " side$1 ")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}

export function tokenize(text: string): string[] {
  return normalizeText(text)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

const STOP_WORDS = new Set([
  // English
  "the", "and", "for", "with", "all", "only", "others", "other", "please", "can", "you", "what", "where", "how",
  "does", "this", "that", "from", "about", "tell", "them", "are", "its", "structure", "structures", "view", "me",
  "of", "in", "on", "to", "a", "an", "is", "my", "it", "up", "at", "by", "show", "hide", "isolate", "focus", "fade",
  "display", "zoom", "everything", "part", "parts", "region", "regions", "area", "areas", "can", "could", "would",
  // Spanish / Portuguese / Italian
  "el", "la", "los", "las", "lo", "un", "una", "unos", "unas", "del", "de", "al", "en", "por", "para", "con", "que",
  "me", "mi", "mis", "te", "se", "su", "sus", "favor", "porfavor", "puedes", "podrias", "quiero", "todo", "todos",
  "todas", "resto", "demas", "solo", "solamente", "estructura", "estructuras", "os", "as", "um", "uma", "do", "da",
  "dos", "das", "no", "na", "nos", "nas", "il", "gli", "le", "di", "della", "delle", "dei", "degli", "del", "alla",
  "sul", "sulla", "dal", "dalla", "dallo", "dai", "dagli", "dalle", "tutto", "tutti", "tutte", "pelo", "pela", "pelos", "pelas", "uns", "umas", "eu", "voce",
  // French
  "les", "des", "du", "au", "aux", "dans", "sur", "pour", "avec", "moi", "tout", "tous", "toutes", "seulement",
  "structure", "svp", "stp", "plait", "s", "l", "d", "j",
  // The word for "view" ("center the view on X") in other languages names no structure either.
  "vue", "vista", "vision", "visao", "ansicht",
  // German
  "der", "die", "das", "den", "dem", "ein", "eine", "einen", "und", "von", "mit", "mir", "alle", "alles", "nur",
  "bitte", "des", "im", "am", "zum", "zur", "auf", "aus", "bei", "dann", "danach", "ihn", "ihm", "sie",
]);

/** Words that end one clause and start the next, whether they join entities or order two commands. */
const CONJUNCTIONS = new Set([
  "and", "y", "e", "et", "und", "o", "ou", "or", "oder", "plus", "ademas", "also",
  // Accompanying a structure with another one ("X together with Y", "X as well as Y", "X including Y")
  "together", "along", "well", "including", "include", "zusammen", "sowie", "samt", "mitsamt", "inklusive", "einschliesslich",
  "auch", "ebenfalls", "junto", "juntos", "juntas", "juntamente", "tambien", "incluyendo", "incluido", "incluindo",
  "ensemble", "ainsi", "insieme", "compreso", "incluso", "inclusive", "including", "inclus", "incluant",
  // Sequencing ("isolate X, then zoom on Y")
  "then", "afterwards", "dann", "danach", "anschliessend", "luego", "despues", "entonces", "puis", "ensuite",
  "poi", "depois",
]);

/** Possessive pronouns: the phrase they sit in names a part of the entity mentioned before. */
const PRONOUNS = new Set([
  "its", "his", "her", "their", "seine", "seinen", "seinem", "seiner", "seines", "ihre", "ihren", "ihrem",
  "ihrer", "ihres", "dessen", "deren", "su", "sus", "son", "sa", "ses", "leur", "leurs", "suo", "sua", "suoi",
  "sue", "seu", "seus", "suas",
]);

/**
 * Relative pronouns: the words after one describe a function or a relation of the structure named before it
 * ("the muscles that tense ..."), they do not name it.
 */
const RELATIVE_WORDS = new Set([
  "that", "which", "who", "whom", "whose", "que", "cual", "cuales", "quien", "quienes", "cuyo", "cuya", "cuyos",
  "cuyas", "qui", "dont", "lequel", "laquelle", "lesquels", "lesquelles", "che", "cui", "quale", "quali", "welche",
  "welcher", "welches", "welchen", "qual", "quais",
]);

/** Prepositions meaning "with": they join two entities when a possessive pronoun follows ("X with its branch"). */
const WITH_WORDS = new Set(["with", "mit", "con", "avec", "com", "mitsamt", "samt"]);

/** Words that restrict the scene to the named structures ("show only X"); they scope the whole request. */
const ONLY_WORDS = new Set(["only", "solo", "solamente", "seulement", "nur", "somente", "soltanto"]);

const EXCEPT_WORDS = new Set(["except", "excepto", "salvo", "sauf", "ausser", "exceto", "tranne", "menos", "excluding", "without"]);

interface Stems {
  /** A token matches when it equals or starts with one of these (stems of 4+ letters, or exact short words). */
  exact?: readonly string[];
  prefixes?: readonly string[];
}

const LEFT: Stems = { exact: ["left", "links", "gauche", "esquerda", "esquerdo", "sinistra", "sinistro"], prefixes: ["izquierd", "linke", "esquerd", "sinistr"] };
const RIGHT: Stems = { exact: ["right", "rechts", "droit", "droite", "destra", "destro"], prefixes: ["derech", "rechte", "direit"] };

/**
 * Words that ask for both sides of a paired structure ("both ...", "bilateral"). They carry no anatomical
 * meaning and mean "no laterality filter": the phrase then resolves to the left and the right names.
 */
const BILATERAL: Stems = {
  exact: [
    "both", "ambos", "ambas", "ambo", "ambi", "entrambi", "entrambe", "beide", "beiden", "deux", "each", "either",
    "two", "dois", "duas", "due", "zwei", "chaque", "chacun", "chacune", "cada", "jede", "jeden", "jeder", "jedes", "ogni",
  ],
  prefixes: ["bilater", "beidseit", "ambilater"],
};

/** Words that only name a side ("both sides", "ambos lados") and so are not part of the structure's name. */
const SIDE_NOUNS = new Set([
  "side", "sides", "lado", "lados", "lato", "lati", "seite", "seiten", "laterality",
  // "in the left hemisphere" only says which side; raw names carry the side, never the word "hemisphere".
  "hemisphere", "hemispheres", "hemisferio", "hemisferios", "emisfero", "emisferi", "hemispherium", "hemispharen",
  "hemisphare", "hemisphaere", "hemispheric",
]);

function matchesStems(token: string, stems: Stems): boolean {
  return (stems.exact?.includes(token) ?? false) || (stems.prefixes ?? []).some((prefix) => token.startsWith(prefix));
}

/** True for a word that asks for both sides of a paired structure ("both", "ambos", "bilateral", ...). */
export function isBilateralToken(token: string): boolean {
  return matchesStems(token, BILATERAL);
}

/** True for a word that only names a side or a hemisphere ("side", "lados"): it is no part of a structure's name. */
export function isSideNoun(token: string): boolean {
  return SIDE_NOUNS.has(token);
}

/** True for a word that joins or sequences two clauses ("and", "y", "then", ...). */
export function isConjunctionToken(token: string): boolean {
  return CONJUNCTIONS.has(token);
}

export function sideOfToken(token: string): Side | null {
  if (matchesStems(token, LEFT)) return "l";
  if (matchesStems(token, RIGHT)) return "r";
  return null;
}

/**
 * Collapses spelling variants that sound alike (ph/f, ch/c/k/qu, c/s/z, y/i, silent h, doubled letters,
 * ae/oe) so a phonetic misspelling and the correct word share one key.
 */
export function phoneticKey(word: string): string {
  return normalizeText(word)
    .replace(/[^a-z0-9]/g, "")
    .replace(/ph/g, "f")
    .replace(/ch/g, "k")
    .replace(/qu/g, "k")
    .replace(/ck/g, "k")
    .replace(/[ao]e/g, "e")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/z/g, "s")
    .replace(/y/g, "i")
    .replace(/h/g, "")
    .replace(/(.)\1+/g, "$1");
}

/** Optimal-string-alignment distance: insertions, deletions, substitutions and adjacent transpositions. */
export function editDistance(a: string, b: string): number {
  const rows: number[][] = [];
  for (let i = 0; i <= a.length; i += 1) {
    rows.push(new Array<number>(b.length + 1).fill(0));
    (rows[i] as number[])[0] = i;
  }
  for (let j = 0; j <= b.length; j += 1) (rows[0] as number[])[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const row = rows[i] as number[];
    const previous = rows[i - 1] as number[];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min((previous[j] as number) + 1, (row[j - 1] as number) + 1, (previous[j - 1] as number) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, ((rows[i - 2] as number[])[j - 2] as number) + 1);
      }
      row[j] = value;
    }
  }
  return (rows[a.length] as number[])[b.length] as number;
}

/** How many edits a misspelling of this length may contain and still be read as the intended word. */
export function typoBudget(length: number): number {
  if (length < 5) return 0;
  return length <= 7 ? 1 : 2;
}

/**
 * Distance between a typed word and a target word, both as phonetic keys. A typed word that is a
 * (misspelled) beginning of the target counts as one edit more than its prefix distance.
 */
export function typoDistance(typedKey: string, targetKey: string): number {
  let best = editDistance(typedKey, targetKey);
  if (typedKey.length >= 6 && targetKey.length > typedKey.length + 1) {
    best = Math.min(best, editDistance(typedKey, targetKey.slice(0, typedKey.length)) + 1);
  }
  return best;
}

/** A laterality word with a spelling mistake ("isquierda", "derceha"); only for words of six+ letters. */
export function fuzzySideOfToken(token: string): Side | null {
  if (token.length < 6 || !/^[a-z]+$/.test(token)) return null;
  for (const [side, stems] of [["l", LEFT], ["r", RIGHT]] as const) {
    const targets = [...(stems.prefixes ?? []), ...(stems.exact ?? [])].filter((stem) => stem.length >= 6);
    for (const target of targets) {
      const isPrefix = stems.prefixes?.includes(target) ?? false;
      const typed = isPrefix ? token.slice(0, target.length) : token;
      if (typed.length < target.length - 1) continue;
      if (editDistance(typed, target) <= 1 || editDistance(phoneticKey(typed), phoneticKey(target)) <= 1) return side;
    }
  }
  return null;
}

const INTENT_VERBS: readonly { intent: Intent; stems: Stems }[] = [
  {
    intent: "isolate",
    stems: {
      exact: [...ONLY_WORDS],
      prefixes: ["isolat", "isola", "aisl", "isole", "isolier"],
    },
  },
  {
    intent: "hide",
    stems: {
      exact: ["hide", "hid", "remove", "cache", "oculta", "esconde", "nascondi"],
      prefixes: ["hiding", "ocult", "escond", "cacher", "masqu", "nascond", "ausblend", "verstec", "elimin"],
    },
  },
  {
    intent: "fade_others",
    stems: { exact: ["fade", "dim"], prefixes: ["atenu", "transpar", "estomp", "sfum", "ausgrau", "difumin"] },
  },
  {
    intent: "focus",
    stems: {
      exact: [
        "focus", "zoom", "highlight", "locate", "find", "select", "where", "donde", "dove", "onde", "centra",
        "centre", "centrar", "centrer",
      ],
      prefixes: ["zoom", "enfoc", "resalt", "localiz", "encuentr", "busc", "selecc", "destac", "fokus", "trouv", "cherch", "zentrier", "centr"],
    },
  },
  {
    // Showing something is answered by framing it: that also un-hides it.
    intent: "focus",
    stems: {
      exact: ["show", "display", "view", "see", "ver", "visualize", "mostrar", "mostra", "montre", "affiche"],
      prefixes: ["muestr", "mostr", "montr", "affich", "zeig", "visualiz", "ensen", "displa", "presenta"],
    },
  },
];

/**
 * Detects the command verb. "Fade everything except X" is the one exclusion with a single reading
 * (keep X opaque, fade the rest); any other exclusion is left to the language model.
 */
export function detectIntent(tokens: readonly string[]): Intent | null {
  if (tokens.some((token) => EXCEPT_WORDS.has(token))) {
    const fades = INTENT_VERBS.find(({ intent }) => intent === "fade_others");
    return fades !== undefined && tokens.some((token) => matchesStems(token, fades.stems)) ? "fade_others" : null;
  }
  for (const { intent, stems } of INTENT_VERBS) {
    if (tokens.some((token) => matchesStems(token, stems))) return intent;
  }
  return null;
}

/**
 * Foreign-language anatomical vocabulary mapped to the English words used by the raw names.
 * A token that starts with one of the stems also searches for the English words.
 */
const GLOSSARY: readonly { stems: readonly string[]; en: readonly string[] }[] = [
  { stems: ["pulmon", "poumon", "polmon", "lunge"], en: ["lung"] },
  { stems: ["segment", "segmento", "segmente"], en: ["segment"] },
  { stems: ["broncopulmon", "bronchopulmon", "bronchopolmon", "bronkopulmon"], en: ["segmental", "bronch"] },
  { stems: ["bronqui", "bronquio", "bronch", "bronco", "bronchi"], en: ["bronch"] },
  { stems: ["traque"], en: ["trache"] },
  { stems: ["corazon", "coeur", "cuore", "coracao", "herz"], en: ["heart", "cardiac"] },
  { stems: ["cerebr", "cerveau", "cervello", "gehirn", "encefal"], en: ["brain", "cerebr", "cerebral"] },
  { stems: ["circunvol", "circonvol", "circonvoluz", "giro", "giri", "windung"], en: ["gyrus"] },
  { stems: ["surco", "sillon", "solco", "sulco", "furche"], en: ["sulcus"] },
  { stems: ["lobul", "lobo", "lobe", "lappen"], en: ["lobe", "lobule"] },
  { stems: ["corteza", "cortex", "corteccia", "cortice", "rinde"], en: ["cortex", "cortical"] },
  { stems: ["higado", "foie", "fegato", "figado", "leber"], en: ["liver", "hepatic"] },
  { stems: ["rinon", "reins", "rene", "niere"], en: ["kidney", "renal"] },
  { stems: ["estomago", "estomac", "stomaco", "magen"], en: ["stomach", "gastric"] },
  { stems: ["intestin", "intestino", "darm"], en: ["intestine", "intestinal"] },
  { stems: ["colon"], en: ["colon"] },
  { stems: ["vejiga", "vessie", "vescica", "bexiga", "harnblase", "blase"], en: ["bladder"] },
  { stems: ["hueso", "huesos", "osso", "ossos", "knochen", "ossa"], en: ["bone"] },
  { stems: ["craneo", "cranio", "crane", "schadel", "schaedel"], en: ["skull", "cranium", "cranial"] },
  { stems: ["cabeza", "tete", "testa", "cabeca", "kopf"], en: ["head"] },
  { stems: ["cuello", "cou", "collo", "pescoco", "hals"], en: ["neck", "cervical"] },
  { stems: ["columna", "colonne", "colonna", "coluna", "wirbelsaule"], en: ["vertebral", "column", "spine", "vertebra"] },
  { stems: ["vertebr", "wirbel"], en: ["vertebra"] },
  { stems: ["costilla", "cote", "costola", "costela", "rippe"], en: ["rib", "costal"] },
  { stems: ["esternon", "sterno", "brustbein"], en: ["sternum"] },
  { stems: ["femur", "fémur", "femor"], en: ["femur"] },
  { stems: ["humero", "humerus"], en: ["humerus"] },
  { stems: ["rotula", "rotule", "rotola", "kniescheibe"], en: ["patella"] },
  { stems: ["rodilla", "genou", "ginocchio", "joelho", "knie"], en: ["knee", "patell"] },
  { stems: ["hombro", "epaule", "spalla", "ombro", "schulter"], en: ["shoulder", "scapul", "glenohumeral"] },
  { stems: ["codo", "coude", "gomito", "cotovelo", "ellbogen"], en: ["elbow"] },
  { stems: ["muneca", "poignet", "polso", "pulso", "handgelenk"], en: ["wrist", "carpal"] },
  { stems: ["tobillo", "cheville", "caviglia", "tornozelo", "knochel"], en: ["ankle", "talocrural"] },
  { stems: ["mano", "main", "mao", "hand"], en: ["hand", "manus"] },
  { stems: ["pie", "pied", "piede", "fuss"], en: ["foot", "pedis"] },
  { stems: ["dedo", "doigt", "dito", "finger"], en: ["finger", "digit", "phalan"] },
  // Skeleton and limb segments: the raw names use the Latin / English term, other languages use their own word.
  { stems: ["perone", "fibula", "wadenbein"], en: ["fibula", "fibular"] },
  { stems: ["tibia", "schienbein"], en: ["tibia", "tibial"] },
  { stems: ["radio", "radius", "raggio", "speiche"], en: ["radius", "radial"] },
  { stems: ["cubit", "ulna"], en: ["ulna", "ulnar"] },
  { stems: ["clavicul", "clavicol", "schlusselbein"], en: ["clavicle", "clavicular"] },
  { stems: ["omoplat", "escapul", "scapol", "schulterblatt"], en: ["scapula", "scapular"] },
  { stems: ["pelvi", "bassin", "bacino", "bacia", "becken"], en: ["pelvis", "pelvic"] },
  { stems: ["cadera", "hanche", "anca", "quadril", "huefte", "hufte"], en: ["hip", "coxal"] },
  { stems: ["sacro", "sacre", "kreuzbein"], en: ["sacrum", "sacral"] },
  { stems: ["coxis", "coccyx", "coccix", "coccige", "steissbein"], en: ["coccyx", "coccyg"] },
  { stems: ["hioides", "hyoide", "ioide", "zungenbein"], en: ["hyoid"] },
  { stems: ["calcane", "calcagno", "fersenbein"], en: ["calcaneus", "calcaneal"] },
  { stems: ["astragal", "talus", "sprungbein"], en: ["talus"] },
  { stems: ["metacarp", "mittelhand"], en: ["metacarpal", "metacarp"] },
  { stems: ["metatars", "mittelfuss"], en: ["metatarsal", "metatars"] },
  { stems: ["falang", "phalang", "phalanx"], en: ["phalan"] },
  { stems: ["muslo", "cuisse", "coscia", "coxa", "oberschenkel"], en: ["thigh"] },
  { stems: ["pierna", "jambe", "gamba", "perna", "unterschenkel"], en: ["leg", "crural"] },
  { stems: ["antebrazo", "antebraco", "avambraccio", "unterarm"], en: ["forearm", "antebrachi"] },
  { stems: ["torax", "thorax", "torace", "brustkorb"], en: ["thorax", "thoracic"] },
  { stems: ["abdomen", "addome", "bauch"], en: ["abdomen", "abdominal"] },
  { stems: ["musculo", "muscle", "muscolo", "muskel"], en: ["muscle"] },
  { stems: ["tendon", "tendin", "tendine", "sehne"], en: ["tendon"] },
  { stems: ["ligamento", "ligament", "ligamente"], en: ["ligament"] },
  { stems: ["arteria", "artere", "arterie"], en: ["artery", "arteries", "arterial"] },
  { stems: ["vena", "veine", "vene", "veia"], en: ["vein", "venous"] },
  { stems: ["nervio", "nerf", "nervo", "nerve", "nervus", "nervi"], en: ["nerve", "neural"] },
  // Parts of a nerve and other qualifiers that raw names spell in English.
  { stems: ["motorisch", "moteur", "motric", "motriz", "motora", "motore", "motori"], en: ["motor"] },
  { stems: ["sensori", "sensitiv", "sensibil"], en: ["sensory"] },
  { stems: ["wurzel", "raiz", "racine", "radice", "radici"], en: ["root"] },
  { stems: ["zweig", "rama", "ramo", "branche", "rameau", "ramus", "rami", "ast", "aste", "aeste"], en: ["branch", "ramus"] },
  { stems: ["lombar", "lombaire", "lombare", "lumbal"], en: ["lumbar"] },
  { stems: ["ojo", "oeil", "occhio", "olho", "auge"], en: ["eye", "eyeball", "ocular"] },
  { stems: ["oreja", "oido", "oreille", "orecchio", "orelha", "ohr"], en: ["ear", "auricle", "auricular"] },
  { stems: ["nariz", "nez", "naso", "nase"], en: ["nose", "nasal"] },
  { stems: ["boca", "bouche", "bocca", "mund"], en: ["mouth", "oral"] },
  { stems: ["diente", "dent", "dente", "zahn"], en: ["tooth", "teeth", "dental"] },
  { stems: ["lengua", "langue", "lingua", "zunge"], en: ["tongue", "lingual"] },
  { stems: ["mandibula", "mandibule", "mascella", "unterkiefer"], en: ["mandible", "mandibular"] },
  { stems: ["mejilla", "joue", "guancia", "bochecha"], en: ["cheek", "buccal"] },
  { stems: ["frente", "front", "fronte", "stirn"], en: ["frontal", "forehead"] },
  { stems: ["tiroides", "thyroide", "tiroide", "schilddruse"], en: ["thyroid"] },
  { stems: ["pancreas"], en: ["pancreas", "pancreatic"] },
  { stems: ["bazo", "milza", "baco", "milz"], en: ["spleen", "splenic"] },
  { stems: ["esofago", "oesophage", "esofago", "speiserohre"], en: ["esophagus", "oesophagus"] },
  { stems: ["diafragma", "diaphragme", "diaframma", "zwerchfell"], en: ["diaphragm"] },
  { stems: ["piel", "peau", "pelle"], en: ["skin", "cutaneous"] },
  { stems: ["cerebelo", "cervelet", "cervelletto", "kleinhirn"], en: ["cerebellum", "cerebellar"] },
  { stems: ["hipocampo", "hippocampe", "ippocampo", "hippokampus"], en: ["hippocamp"] },
  { stems: ["temporal", "temporale", "temporal"], en: ["temporal"] },
  { stems: ["occipital", "occipitale"], en: ["occipital"] },
  { stems: ["parietal", "pariétal", "parietale", "scheitel"], en: ["parietal"] },
  { stems: ["superior", "superieur", "superiore", "oben", "obere"], en: ["superior"] },
  { stems: ["inferior", "inferieur", "inferiore", "untere"], en: ["inferior"] },
  { stems: ["anterior", "anterieur", "anteriore", "vorder"], en: ["anterior"] },
  { stems: ["posterior", "posterieur", "posteriore", "hinter"], en: ["posterior"] },
  { stems: ["medio", "medial", "mediale", "mittl"], en: ["medial", "middle"] },
  // Latin / foreign "middle" ("medius", "moyen", "mediano"): the raw names spell it "middle".
  { stems: ["medius", "media", "medium", "moyen", "mediano", "mittel"], en: ["middle"] },
  { stems: ["lateral", "laterale", "seitlich"], en: ["lateral"] },
  { stems: ["profund", "profond", "profondo", "tief"], en: ["deep"] },
  // Size qualifiers: raw names spell them in English ("short") or Latin ("brevis").
  { stems: ["court", "corto", "curto", "corta", "curta", "kurz"], en: ["short", "brevis", "brev"] },
  { stems: ["long", "largo", "lungo", "comprido", "lang"], en: ["long", "longus", "longissimus"] },
  { stems: ["superficial", "superficiel", "superficiale", "oberflach"], en: ["superficial"] },
  // Latin / foreign qualifiers of vessels and nerves ("carotis communis"): the raw names spell them in English.
  // Whole words as stems: "communicans" (communicating) is a different word and must not read as "common".
  { stems: ["communis", "commune", "communes", "comune", "comun", "comum", "gemeinsam"], en: ["common", "communis"] },
  { stems: ["extern", "estern"], en: ["external", "externus"] },
  { stems: ["intern"], en: ["internal", "internus"] },
  { stems: ["magn"], en: ["great", "magnus"] },
  { stems: ["parv"], en: ["small", "lesser", "parvus"] },
  { stems: ["proximal", "prossimale"], en: ["proximal"] },
  { stems: ["distal", "distale"], en: ["distal"] },
  { stems: ["apical", "apice", "apex"], en: ["apical", "apex"] },
  { stems: ["basal"], en: ["basal"] },
  { stems: ["lingual"], en: ["lingular", "lingula"] },
  { stems: ["glandula", "glande", "ghiandola", "drüse", "druse"], en: ["gland"] },
  { stems: ["tejido", "tissu", "tessuto", "tecido", "gewebe"], en: ["tissue"] },
  { stems: ["membrana", "membrane", "membran"], en: ["membrane"] },
  { stems: ["valvula", "valve", "valvola", "klappe"], en: ["valve"] },
  { stems: ["ventriculo", "ventricule", "ventricolo", "ventrikel"], en: ["ventricle", "ventricular"] },
  { stems: ["auricula", "oreillette", "atrio", "atrium", "vorhof"], en: ["atrium", "atrial", "auricle"] },
  { stems: ["aorta"], en: ["aorta", "aortic"] },
  { stems: ["sistema", "systeme", "system"], en: ["system"] },
  { stems: ["esqueleto", "squelette", "scheletro", "esqueleto", "skelett"], en: ["skeletal", "skeleton"] },
  // Eye: the raw names use the English / Latin term, other languages their own word for each part.
  { stems: ["cristallin", "cristalin", "cristallino", "lente", "linse"], en: ["lens"] },
  { stems: ["retine", "retini", "netzhaut"], en: ["retina", "retinal"] },
  { stems: ["sclerotique", "sclerotica", "esclerotica", "esclera", "sklera", "lederhaut"], en: ["sclera", "scleral"] },
  { stems: ["cornee", "hornhaut"], en: ["cornea", "corneal"] },
  { stems: ["regenbogenhaut"], en: ["iris"] },
  { stems: ["vitre", "vitreo", "vitreux", "glaskorper", "glaskoerper"], en: ["vitreous"] },
  { stems: ["zonula", "zonule", "zonul"], en: ["zonular", "zonule"] },
  { stems: ["fibra", "fibre", "faser", "fibr"], en: ["fibre", "fiber"] },
  { stems: ["cuerpo", "corps", "corpo", "korper", "koerper"], en: ["body"] },
  { stems: ["optique", "optico", "ottico", "optisch"], en: ["optic"] },
  // Ear: inner-ear organs and the three ossicles.
  { stems: ["cochlee", "coclea", "schnecke"], en: ["cochlea", "cochlear"] },
  { stems: ["martillo", "marteau", "martello", "martelo", "hammer"], en: ["malleus"] },
  { stems: ["yunque", "enclume", "incudine", "incude", "amboss", "anvil"], en: ["incus"] },
  { stems: ["estribo", "etrier", "staffa", "steigbugel", "steigbuegel", "stirrup"], en: ["stapes"] },
  { stems: ["timpan", "trommelfell", "eardrum"], en: ["tympanic", "tympani"] },
  { stems: ["semicirculaire", "semicircolar", "semicircular", "bogengang", "bogengange"], en: ["semicircular"] },
  { stems: ["laberinto", "labyrinthe", "labirinto", "labyrinth"], en: ["labyrinth", "labyrinthine"] },
  { stems: ["vestibulo", "vestibule", "vestibolo"], en: ["vestibule", "vestibular"] },
  // Throat, glands and organs of the trunk.
  { stems: ["laringe", "larynx", "kehlkopf"], en: ["larynx", "laryngeal"] },
  { stems: ["faringe", "pharynx", "rachen"], en: ["pharynx", "pharyngeal"] },
  { stems: ["amigdal", "amygdale", "tonsilla", "mandeln"], en: ["tonsil", "amygdala"] },
  { stems: ["timo", "thym"], en: ["thymus"] },
  // Tubes named by an eponym or by another word for "tube": the raw names say "auditory tube" / "uterine tube".
  { stems: ["trompe", "trompa", "tromba", "tuba", "tubo", "rohre"], en: ["tube", "tuba"] },
  { stems: ["eustach", "eustaqu", "auditiv", "audit", "uditiv", "pharyngotympan", "faringotimpan", "pharyngotymp"], en: ["auditory"] },
  { stems: ["fallop", "falop", "eileiter"], en: ["uterine"] },
  // The pituitary gland is catalogued by its two lobes; "pituitary" alone designates both.
  { stems: ["hipofis", "hypophys", "ipofisi", "pituitar"], en: ["pituitary", "hypophys", "adenohypophys", "neurohypophys"] },
  { stems: ["adenohipofis", "adenohypophys", "adenoipofisi"], en: ["adenohypophys"] },
  { stems: ["neurohipofis", "neurohypophys", "neuroipofisi"], en: ["neurohypophys"] },
  { stems: ["talamo", "thalam"], en: ["thalamus", "thalamic"] },
  { stems: ["hipotalamo", "hypothalam", "ipotalamo"], en: ["hypothalamus"] },
  { stems: ["medula", "moelle", "midollo"], en: ["medulla"] },
  { stems: ["ciego", "caecum", "cieco", "blinddarm"], en: ["cecum", "caecum"] },
  { stems: ["apendice", "appendice"], en: ["appendix", "appendicular"] },
  { stems: ["yeyuno", "jejuno", "digiuno"], en: ["jejunum"] },
  { stems: ["ileon", "ileo"], en: ["ileum", "ileal"] },
  { stems: ["recto", "retto", "mastdarm"], en: ["rectum", "rectal"] },
  { stems: ["uretra", "uretre", "harnrohre"], en: ["urethra", "urethral"] },
  { stems: ["utero", "uterin", "gebarmutter"], en: ["uterus", "uterine"] },
  { stems: ["ovario", "ovaire", "ovaio", "eierstock"], en: ["ovary", "ovarian"] },
  { stems: ["testiculo", "testicule", "testicolo", "hoden"], en: ["testis", "testicular"] },
];

const NORMALIZED_GLOSSARY = GLOSSARY.map(({ stems, en }) => ({ stems: stems.map(normalizeText), en }));

/**
 * Latin adjective endings (neuter -um, masculine -us, feminine -a) against the English adjectives of the raw
 * names: "arcuatum" -> "arcuate", "popliteum" -> "popliteal", "opticum" -> "optic".
 */
const LATIN_ADJECTIVE_ENDINGS: readonly { endings: readonly string[]; english: string }[] = [
  { endings: ["atum", "atus", "ata"], english: "ate" },
  { endings: ["eum", "eus", "ea"], english: "eal" },
  { endings: ["icum", "ica"], english: "ic" },
];

function addLatinAdjectiveVariants(word: string, variants: Set<string>): void {
  for (const { endings, english } of LATIN_ADJECTIVE_ENDINGS) {
    const ending = endings.find((candidate) => word.endsWith(candidate));
    if (ending !== undefined && word.length - ending.length >= 3) variants.add(`${word.slice(0, -ending.length)}${english}`);
  }
}

/** Simple, language-agnostic plural / Latin-ending variants of a word. */
export function wordVariants(word: string): string[] {
  const variants = new Set<string>([word]);
  if (word.length > 4 && word.endsWith("ies")) variants.add(`${word.slice(0, -3)}y`);
  if (word.length > 4 && word.endsWith("es")) variants.add(word.slice(0, -2));
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) variants.add(word.slice(0, -1));
  if (word.length > 3 && word.endsWith("os")) variants.add(word.slice(0, -2));
  // French masculine plural adjectives ("frontaux", "occipitaux") against the English "-al" ones.
  if (word.length > 5 && word.endsWith("aux")) variants.add(`${word.slice(0, -3)}al`);
  if (word.length > 3 && word.endsWith("i")) {
    variants.add(`${word.slice(0, -1)}us`);
    variants.add(`${word.slice(0, -1)}a`);
  }
  if (word.length > 3 && word.endsWith("ae")) variants.add(`${word.slice(0, -2)}a`);
  // Latin adjectives ("lumbalis", "scapularis", "opticus") against the English / anglicised raw names.
  if (word.length > 5 && word.endsWith("alis")) {
    variants.add(word.slice(0, -2));
    variants.add(`${word.slice(0, -4)}ar`);
  }
  if (word.length > 5 && word.endsWith("aris")) variants.add(word.slice(0, -2));
  if (word.length > 5 && word.endsWith("icus")) variants.add(word.slice(0, -2));
  addLatinAdjectiveVariants(word, variants);
  if (word.length > 3 && word.endsWith("a")) variants.add(`${word.slice(0, -1)}um`);
  if (word.length > 3 && (word.endsWith("o") || word.endsWith("a") || word.endsWith("e"))) {
    variants.add(word.slice(0, -1));
  }
  return [...variants].filter((variant) => variant === word || variant.length >= 4);
}

/**
 * A glossary stem stands for the word it begins (an inflection such as a plural or gender ending). It
 * must make up at least half of the typed word: a short stem opening a long compound word is a
 * different word (a compound term merely starting with a stem) and must not be translated.
 */
function stemCoversWord(stem: string, word: string): boolean {
  return stem.length * 2 >= word.length;
}

function conceptFor(token: string): string[] {
  const alternatives = new Set<string>(wordVariants(token));
  for (const { stems, en } of NORMALIZED_GLOSSARY) {
    if (stems.some((stem) => (stem.length <= 3 ? token === stem : token.startsWith(stem) && stemCoversWord(stem, token)))) {
      for (const word of en) alternatives.add(word);
    }
  }
  return [...alternatives];
}

/**
 * English words for a foreign anatomical word that was misspelled (no exact glossary stem fits).
 * Only used once the exact reading found nothing in the catalog.
 */
export function fuzzyGlossaryWords(token: string): string[] {
  if (token.length < 5 || !/^[a-z]+$/.test(token)) return [];
  const typed = phoneticKey(token);
  const words = new Set<string>();
  for (const { stems, en } of NORMALIZED_GLOSSARY) {
    for (const stem of stems) {
      if (stem.length < 5 || !/^[a-z]+$/.test(stem)) continue;
      const key = phoneticKey(stem);
      if (!stemCoversWord(key, typed)) continue;
      const budget = typoBudget(Math.min(typed.length, key.length));
      if (budget > 0 && editDistance(typed.slice(0, key.length), key) <= budget) {
        for (const word of en) words.add(word);
      }
    }
  }
  return [...words];
}

/**
 * Qualifier words that narrow a structure without being part of its identity (size, position, orientation).
 * A concept made of one of them is dropped, as a last resort, when no raw name satisfies the whole phrase.
 */
const QUALIFIER_WORDS = new Set([
  "short", "brevis", "long", "longus", "great", "greater", "small", "lesser", "major", "minor", "big", "large",
  "anterior", "posterior", "superior", "inferior", "medial", "lateral", "middle", "deep", "superficial",
  "proximal", "distal", "upper", "lower", "external", "internal", "dorsal", "ventral",
]);

/**
 * Qualifiers of position that the raw names of a limb joint replace by the bone the structure runs to: the
 * medial collateral ligament of the knee is catalogued as the tibial collateral ligament, that of the elbow as
 * the ulnar one; the lateral ones as the fibular and the radial collateral ligaments.
 */
const POSITION_EPONYMS: Readonly<Record<string, readonly string[]>> = {
  medial: ["tibial", "ulnar"],
  lateral: ["fibular", "radial"],
};

/** The bone words that may stand for the position word of a qualifier concept; empty for any other concept. */
export function positionEponyms(concept: readonly string[]): string[] {
  return [...new Set(concept.flatMap((alternative) => POSITION_EPONYMS[alternative] ?? []))];
}

/** True for a concept that only qualifies a structure ("short", "anterior"), whatever the language it was typed in. */
export function isQualifierConcept(concept: readonly string[]): boolean {
  return concept.some((alternative) => QUALIFIER_WORDS.has(alternative));
}

/**
 * Clinical abbreviations and eponyms for structures the raw names spell out in full or under another term
 * ("IVC" is the inferior vena cava, "LAD" the anterior interventricular artery, Broca's area the opercular
 * and triangular parts of the inferior frontal gyrus). A key is one normalised token. Each expansion is a
 * phrase of its own (a list of concepts, each concept a set of alternative word starts); an alias with several
 * expansions designates the union of them. Names are never listed here, only the words that find them.
 */
interface EntityAlias {
  keys: readonly string[];
  /** Laterality the abbreviation itself carries ("LCA" is the left coronary artery). */
  side?: Side;
  expansions: readonly (readonly (readonly string[])[])[];
}

const ENTITY_ALIASES: readonly EntityAlias[] = [
  { keys: ["lad"], expansions: [[["anterior"], ["interventricular"], ["artery", "arteries"]]] },
  { keys: ["lcx", "lcxa"], expansions: [[["circumflex"], ["artery", "arteries"], ["heart", "cardiac"]]] },
  { keys: ["rca"], side: "r", expansions: [[["coronary"], ["artery", "arteries"]]] },
  { keys: ["lca"], side: "l", expansions: [[["coronary"], ["artery", "arteries"]]] },
  { keys: ["ivc"], expansions: [[["inferior"], ["vena"], ["cava"]]] },
  { keys: ["svc"], expansions: [[["superior"], ["vena"], ["cava"]]] },
  { keys: ["cca"], expansions: [[["common"], ["carotid"], ["artery", "arteries"]]] },
  { keys: ["ica"], expansions: [[["internal"], ["carotid"], ["artery", "arteries"]]] },
  { keys: ["eca"], expansions: [[["external"], ["carotid"], ["artery", "arteries"]]] },
  { keys: ["acl"], expansions: [[["anterior"], ["cruciate"], ["ligament"]]] },
  { keys: ["pcl"], expansions: [[["posterior"], ["cruciate"], ["ligament"]]] },
  { keys: ["mcl"], expansions: [[["tibial"], ["collateral"], ["ligament"]]] },
  { keys: ["lcl"], expansions: [[["fibular"], ["collateral"], ["ligament"]]] },
  { keys: ["tmj"], expansions: [[["temporomandibular"], ["joint"]]] },
  { keys: ["achilles", "achille", "aquiles"], expansions: [[["calcaneal"], ["tendon"]]] },
  {
    keys: ["broca", "brocas"],
    expansions: [
      [["opercular"], ["part"], ["inferior"], ["frontal"], ["gyrus"]],
      [["triangular"], ["part"], ["inferior"], ["frontal"], ["gyrus"]],
    ],
  },
];

const ALIAS_BY_KEY = new Map<string, EntityAlias>(
  ENTITY_ALIASES.flatMap((alias) => alias.keys.map((key): [string, EntityAlias] => [normalizeText(key), alias])),
);

/** Every combination of one expansion per branching alias, each appended to the phrase's own concepts. */
function expandBranches(base: readonly string[][], branches: readonly EntityAlias[]): string[][][] {
  let variants: string[][][] = [base.map((concept) => [...concept])];
  for (const alias of branches) {
    variants = variants.flatMap((variant) =>
      alias.expansions.map((expansion) => [...variant, ...expansion.map((concept) => [...concept])]),
    );
  }
  return variants;
}

/**
 * Multi-word terms that raw names express with one word of their own ("anterior pituitary" is the
 * adenohypophysis). Every group of `parts` must be met by some token of the phrase; those tokens, and the
 * `absorbs` words that merely repeat the part's category ("lobe"), are then replaced by one concept.
 */
const COMPOUND_TERMS: readonly {
  parts: readonly (readonly string[])[];
  absorbs: readonly string[];
  en: readonly string[];
}[] = [
  {
    parts: [
      ["anterior", "anterieur", "anteriore", "vorder"],
      ["pituitar", "hipofis", "hypophys", "ipofisi"],
    ],
    absorbs: ["lobe", "lobo", "lobule", "lappen", "gland", "glandula", "glande", "ghiandola", "druse"],
    en: ["adenohypophys"],
  },
  {
    parts: [
      ["posterior", "posterieur", "posteriore", "hinter"],
      ["pituitar", "hipofis", "hypophys", "ipofisi"],
    ],
    absorbs: ["lobe", "lobo", "lobule", "lappen", "gland", "glandula", "glande", "ghiandola", "druse"],
    en: ["neurohypophys"],
  },
];

function tokenIsStem(token: string, stem: string): boolean {
  return stem.length <= 3 ? token === stem : token.startsWith(stem) && stemCoversWord(stem, token);
}

/** Token positions that make up a compound term, mapped to the concept replacing them (at its first position). */
function findCompounds(tokens: readonly string[]): { consumed: Set<number>; concepts: Map<number, string[]> } {
  const consumed = new Set<number>();
  const concepts = new Map<number, string[]>();
  for (const term of COMPOUND_TERMS) {
    const used: number[] = [];
    for (const stems of term.parts) {
      const at = tokens.findIndex((token, index) => !consumed.has(index) && !used.includes(index) && stems.some((stem) => tokenIsStem(token, stem)));
      if (at < 0) break;
      used.push(at);
    }
    if (used.length !== term.parts.length) continue;
    tokens.forEach((token, index) => {
      if (!consumed.has(index) && !used.includes(index) && term.absorbs.some((stem) => tokenIsStem(token, stem))) used.push(index);
    });
    for (const index of used) consumed.add(index);
    concepts.set(Math.min(...used), [...term.en]);
  }
  return { consumed, concepts };
}

interface AnalysedPhrase extends QueryPhrase {
  /** Every laterality word met in the phrase (kept even when the phrase has no concept of its own). */
  sides: ReadonlySet<Side>;
  bilateral: boolean;
  /** A possessive pronoun refers back to an entity named earlier. */
  anaphoric: boolean;
  /** Aliases with several expansions: the phrase designates the union of one expansion per alias. */
  branches: readonly EntityAlias[];
  /** The concepts before a relative clause (see `QueryPhrase.head`). */
  head?: string[][];
}

function analysePhrase(tokens: readonly string[]): AnalysedPhrase {
  const sides = new Set<Side>();
  let bilateral = false;
  let anaphoric = false;
  const concepts: string[][] = [];
  const branches: EntityAlias[] = [];
  const seen = new Set<string>();
  const compounds = findCompounds(tokens);
  // Number of concepts met before the first relative pronoun that follows a structure.
  let headSize: number | null = null;
  for (const [position, token] of tokens.entries()) {
    const compound = compounds.concepts.get(position);
    if (compound !== undefined) concepts.push(compound);
    if (compounds.consumed.has(position)) continue;
    if (RELATIVE_WORDS.has(token) && !ALIAS_BY_KEY.has(token)) {
      if (headSize === null && concepts.length > 0) headSize = concepts.length;
      continue;
    }
    const alias = ALIAS_BY_KEY.get(token);
    if (alias !== undefined) {
      if (seen.has(token)) continue;
      seen.add(token);
      if (alias.side !== undefined) sides.add(alias.side);
      const [only, ...rest] = alias.expansions;
      if (only !== undefined && rest.length === 0) concepts.push(...only.map((concept) => [...concept]));
      else branches.push(alias);
      continue;
    }
    if (PRONOUNS.has(token)) {
      anaphoric = true;
      continue;
    }
    if (matchesStems(token, BILATERAL)) {
      bilateral = true;
      continue;
    }
    if (SIDE_NOUNS.has(token)) continue;
    const tokenSide = sideOfToken(token) ?? (STOP_WORDS.has(token) || matchesAny(token) ? null : fuzzySideOfToken(token));
    if (tokenSide !== null) {
      sides.add(tokenSide);
      continue;
    }
    if (STOP_WORDS.has(token) || (token.length < 3 && !/\d/.test(token))) continue;
    if (matchesAny(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    concepts.push(conceptFor(token));
  }
  // Both sides named (or asked for) means no side filter at all.
  const only = sides.size === 1 && !bilateral ? [...sides][0] : undefined;
  const head = headSize !== null && concepts.length > headSize ? concepts.slice(0, headSize).map((concept) => [...concept]) : undefined;
  return { side: only ?? null, concepts, sides, bilateral, anaphoric, branches, ...(head === undefined ? {} : { head }) };
}

/** Verb tokens carry no anatomical meaning. */
function matchesAny(token: string): boolean {
  return INTENT_VERBS.some(({ stems }) => matchesStems(token, stems)) || EXCEPT_WORDS.has(token);
}

/** Splits a request at commas and conjunctions into entity phrases. */
export function splitPhrases(message: string): string[][] {
  const phrases: string[][] = [];
  for (const chunk of normalizeText(message).split(/[,;]+/)) {
    let current: string[] = [];
    const chunkTokens = chunk.split(/[^a-z0-9]+/).filter((word) => word.length > 0);
    for (const [index, token] of chunkTokens.entries()) {
      const nextToken = chunkTokens[index + 1];
      if (CONJUNCTIONS.has(token) || (WITH_WORDS.has(token) && nextToken !== undefined && PRONOUNS.has(nextToken))) {
        if (current.length > 0) phrases.push(current);
        current = [];
      } else {
        current.push(token);
      }
    }
    if (current.length > 0) phrases.push(current);
  }
  return phrases;
}

/** For a fade-except request only what follows the exclusion word is kept opaque. */
function entityText(message: string, intent: Intent | null): string {
  if (intent !== "fade_others") return message;
  const normalized = normalizeText(message);
  const words = [...EXCEPT_WORDS].join("|");
  const match = new RegExp(`(?:^|[^a-z0-9])(?:${words})(?![a-z0-9])`).exec(normalized);
  return match === null ? message : normalized.slice(match.index + match[0].length);
}

/**
 * True for a word that never names an anatomical entity: a stop word, a command verb, a laterality or
 * both-sides word, a pronoun or a connective. Used to keep such words out of plain text searches.
 */
export function isNonEntityWord(token: string): boolean {
  return (
    STOP_WORDS.has(token) ||
    PRONOUNS.has(token) ||
    CONJUNCTIONS.has(token) ||
    SIDE_NOUNS.has(token) ||
    matchesAny(token) ||
    matchesStems(token, BILATERAL) ||
    sideOfToken(token) !== null
  );
}

/** The phrases one named entity expanded to, with the sides said about it so far (a later "... and the right" widens them). */
interface EntityGroup {
  entries: QueryPhrase[];
  sides: Set<Side>;
  bilateral: boolean;
  intent: Intent | null;
}

interface Clause {
  tokens: string[];
  phrase: AnalysedPhrase;
}

function namesEntity(phrase: AnalysedPhrase): boolean {
  return phrase.concepts.length > 0 || phrase.branches.length > 0;
}

/** A clause made only of qualifier words ("anterior", "superior"): no structure of its own, it waits for a head noun. */
function isQualifierOnly(phrase: AnalysedPhrase): boolean {
  return phrase.branches.length === 0 && !phrase.anaphoric && phrase.concepts.length > 0 && phrase.concepts.every(isQualifierConcept);
}

/**
 * Coordinated qualifiers share the head of the last one ("the anterior and posterior segments of the eyeball",
 * "superior and inferior vena cava"): a clause of qualifiers only, directly followed by a clause that has both a
 * qualifier and a head, receives the head concepts of that clause. A qualifier-only clause that is not followed by
 * such a parallel clause is left as it was.
 */
function shareCoordinatedHead(clauses: readonly Clause[]): void {
  for (let position = clauses.length - 2; position >= 0; position--) {
    const clause = clauses[position];
    if (clause === undefined || !isQualifierOnly(clause.phrase)) continue;
    const next = clauses[position + 1];
    if (next === undefined || next.phrase.branches.length > 0 || next.phrase.anaphoric) continue;
    const head = next.phrase.concepts.filter((concept) => !isQualifierConcept(concept));
    if (head.length === 0 || head.length === next.phrase.concepts.length) continue;
    clause.phrase.concepts.push(...head.map((concept) => [...concept]));
  }
}

/**
 * A list of structures names the head once and then only the qualifiers ("Gyrus temporalis superior, medius and
 * inferior"): a clause of qualifiers only that directly follows a clause with both a qualifier and a head receives the
 * head concepts of that clause. Clauses are completed in order, so a whole list of qualifiers shares the head. A clause
 * with a verb of its own starts another request and keeps what it said.
 */
function shareLeadingHead(clauses: readonly Clause[]): void {
  for (let position = 1; position < clauses.length; position++) {
    const clause = clauses[position];
    const previous = clauses[position - 1];
    if (clause === undefined || previous === undefined || !isQualifierOnly(clause.phrase)) continue;
    if (previous.phrase.branches.length > 0 || previous.phrase.anaphoric) continue;
    if (detectIntent(clause.tokens.filter((token) => !ONLY_WORDS.has(token))) !== null) continue;
    const head = previous.phrase.concepts.filter((concept) => !isQualifierConcept(concept));
    if (head.length === 0 || head.length === previous.phrase.concepts.length) continue;
    clause.phrase.concepts.push(...head.map((concept) => [...concept]));
  }
}

/**
 * English words of the categories raw names end with ("Temporalis muscle", "Femoral artery"): a noun of one of them
 * is the head noun of a structure, not its identity.
 */
const CATEGORY_WORDS = new Set([
  "muscle", "tendon", "ligament", "artery", "vein", "nerve", "bone", "gland", "vessel", "fascia", "bursa",
]);

function isCategoryConcept(concept: readonly string[]): boolean {
  return concept.some((alternative) => CATEGORY_WORDS.has(alternative));
}

/**
 * A plural category noun closing a coordination is the head noun of every member of it ("the temporalis and the
 * zygomaticus major muscles", "the radial and ulnar arteries"): an earlier clause that names a structure but has
 * no category noun of its own receives it. A clause with a verb of its own starts another command and is not
 * shared across. Only plural nouns are shared: they are what makes the reading a coordination of several
 * structures of one category, so a singular "the femur and the biceps muscle" is left as two structures.
 */
function shareCategoryNoun(clauses: readonly Clause[]): void {
  for (let position = clauses.length - 2; position >= 0; position--) {
    const clause = clauses[position];
    const next = clauses[position + 1];
    if (clause === undefined || next === undefined) continue;
    const { phrase } = clause;
    if (!namesEntity(phrase) || phrase.branches.length > 0 || phrase.anaphoric || phrase.concepts.some(isCategoryConcept)) continue;
    if (next.phrase.branches.length > 0 || next.phrase.anaphoric || detectIntent(next.tokens.filter((token) => !ONLY_WORDS.has(token))) !== null) continue;
    const noun = next.phrase.concepts.find((concept) => isCategoryConcept(concept) && (concept[0] ?? "").endsWith("s"));
    if (noun !== undefined && next.phrase.concepts.length > 1) phrase.concepts.push([...noun]);
  }
}

/** Class nouns other than the categories above that head a structure's name ("frontal gyrus", "occipital lobe"). */
const CLASS_NOUN_WORDS = new Set(["gyrus", "sulcus", "lobe", "lobule", "fissure", "nucleus", "ganglion", "ventricle"]);

function isHeadNounConcept(concept: readonly string[]): boolean {
  return isCategoryConcept(concept) || concept.some((alternative) => CLASS_NOUN_WORDS.has(alternative));
}

function hasOwnVerb(clause: Clause): boolean {
  return detectIntent(clause.tokens.filter((token) => !ONLY_WORDS.has(token))) !== null;
}

/** A clause that names a structure in plain words: no alias with several readings, no pronoun. */
function isPlainClause(clause: Clause): boolean {
  const { phrase } = clause;
  return phrase.branches.length === 0 && !phrase.anaphoric && phrase.concepts.length > 0;
}

/** Where the run of qualifier concepts that closes a list of concepts starts (the length when it has none). */
function trailingQualifierStart(concepts: readonly (readonly string[])[]): number {
  let start = concepts.length;
  while (start > 0 && isQualifierConcept(concepts[start - 1] ?? [])) start--;
  return start;
}

/**
 * A head noun named once and a qualifier said once for a whole coordination of modifiers ("gyrus frontal and
 * occipital inferior", "nervio craneal y espinal superior"): the last clause is modifiers followed by qualifiers, the
 * clauses before it that carry no qualifier are modifiers only, and the first of them also carries the head noun. Every
 * clause of the list then gets the head noun and the qualifiers it lacks, in the order of the full structure. A
 * qualifier that comes first in its clause ("the long head of the triceps") is not a trailing one, a clause with a
 * verb of its own starts another request, and nothing is shared without a head noun to share.
 */
function distributeTrailingQualifiers(clauses: readonly Clause[]): void {
  for (let closing = 1; closing < clauses.length; closing++) {
    const last = clauses[closing];
    if (last === undefined || !isPlainClause(last) || hasOwnVerb(last)) continue;
    const start = trailingQualifierStart(last.phrase.concepts);
    if (start === 0 || start === last.phrase.concepts.length) continue;
    if (last.phrase.concepts.slice(0, start).some(isHeadNounConcept)) continue;
    const qualifiers = last.phrase.concepts.slice(start);
    const members: Clause[] = [];
    let source: Clause | undefined;
    for (let position = closing - 1; position >= 0; position--) {
      const clause = clauses[position];
      if (clause === undefined || !isPlainClause(clause) || clause.phrase.concepts.some(isQualifierConcept)) break;
      if (clause.phrase.concepts.some(isHeadNounConcept)) {
        if (clause.phrase.concepts.some((concept) => !isHeadNounConcept(concept))) source = clause;
        break;
      }
      if (hasOwnVerb(clause)) break;
      members.push(clause);
    }
    if (source === undefined) continue;
    const heads = source.phrase.concepts.filter(isHeadNounConcept);
    for (const clause of [...members, last]) clause.phrase.concepts.unshift(...heads.map((concept) => [...concept]));
    for (const clause of [source, ...members]) clause.phrase.concepts.push(...qualifiers.map((concept) => [...concept]));
  }
}

/**
 * A clause that only names a side ("... the left optic nerve and the right") refers back to the entity before
 * it when no structure follows it, or when it names the side the entity does not have yet. Otherwise its side
 * belongs to the next structure ("left and right femur"). A clause with a verb of its own starts a new request.
 */
function refersBack(
  clause: Clause,
  group: EntityGroup | null,
  pendingSides: ReadonlySet<Side>,
  following: readonly Clause[],
): boolean {
  const { phrase, tokens } = clause;
  if (group === null || phrase.sides.size === 0 || phrase.bilateral || pendingSides.size > 0) return false;
  const ownIntent = detectIntent(tokens.filter((token) => !ONLY_WORDS.has(token)));
  if (ownIntent !== null && ownIntent !== group.intent) return false;
  if (!following.some((next) => namesEntity(next.phrase))) return true;
  return group.sides.size > 0 && !group.bilateral && [...phrase.sides].every((side) => !group.sides.has(side));
}

/**
 * Prepositions that locate a structure ("... on the right arm", "... of the left leg", "... del brazo derecho"):
 * a side said after one of them locates the whole list of structures before it, not only the last one.
 */
const LOCATIVE_WORDS = new Set([
  "on", "of", "in", "at", "over", "within", "en", "sobre", "de", "del", "dentro", "du", "sur", "dans", "auf", "im",
  "am", "no", "na", "nel", "nella", "sul", "sulla", "di", "da", "do",
]);

function isSideWord(token: string): boolean {
  if (sideOfToken(token) !== null) return true;
  return !STOP_WORDS.has(token) && !matchesAny(token) && fuzzySideOfToken(token) !== null;
}

/**
 * True when the side of a clause is said as a location of the structure(s) named before it: a locative
 * preposition that follows an entity word and precedes the side word ("the brachialis on the right arm").
 * A side before the entity ("the left femur") belongs to that entity alone.
 */
function hasTrailingLocation(tokens: readonly string[]): boolean {
  const firstEntity = tokens.findIndex((token) => !isNonEntityWord(token) && !LOCATIVE_WORDS.has(token) && !isSideWord(token));
  if (firstEntity < 0) return false;
  const locative = tokens.findIndex((token, position) => position > firstEntity && LOCATIVE_WORDS.has(token));
  return locative > firstEntity && tokens.slice(locative + 1).some(isSideWord);
}

/**
 * True when the side word comes after the entity words of its clause ("... popliteum rechts", "... tibia izquierda"):
 * a side said after the structure, in the last position, locates the whole list of structures before it that name
 * no side themselves. A side before the entity ("the left femur") belongs to that entity alone.
 */
function hasPostposedSide(tokens: readonly string[]): boolean {
  const isEntity = (token: string) => !isNonEntityWord(token) && !LOCATIVE_WORDS.has(token) && !isSideWord(token);
  let lastEntity = -1;
  tokens.forEach((token, position) => {
    if (isEntity(token)) lastEntity = position;
  });
  if (lastEntity < 0) return false;
  const firstSide = tokens.findIndex((token) => isSideWord(token));
  return firstSide > lastEntity && tokens.slice(firstSide).every((token) => !isEntity(token));
}

/** Adds sides to an entity group: one side keeps the filter, both sides (or a both-sides word) remove it. */
function widenGroup(group: EntityGroup, sides: ReadonlySet<Side>): void {
  for (const side of sides) group.sides.add(side);
  const only = group.sides.size === 1 && !group.bilateral ? ([...group.sides][0] ?? null) : null;
  for (const entry of group.entries) entry.side = only;
}

export function analyseQuery(message: string): QueryAnalysis {
  const allTokens = tokenize(message);
  const intent = detectIntent(allTokens);
  const scopedToSelection = allTokens.some((token) => ONLY_WORDS.has(token));
  const phrases: QueryPhrase[] = [];
  let group: EntityGroup | null = null;
  // Each clause carries its own verb ("isolate X and then zoom on Y"); a clause without one continues the last.
  let lastIntent: Intent | null = null;
  // The last phrase that named an entity in full: a pronoun in a later phrase points back to it.
  let anchor: QueryPhrase | null = null;
  // Sides named in a phrase without any structure ("left and right femur") belong to the next structure.
  const pending = new Set<Side>();
  let pendingBilateral = false;
  // Entity groups of the current request that name no side yet (see `hasTrailingLocation`).
  const unsided: EntityGroup[] = [];
  let previousIntent: Intent | null = null;
  const clauses: Clause[] = splitPhrases(entityText(message, intent)).map((tokens) => ({ tokens, phrase: analysePhrase(tokens) }));
  shareCoordinatedHead(clauses);
  shareLeadingHead(clauses);
  distributeTrailingQualifiers(clauses);
  shareCategoryNoun(clauses);
  for (const [position, clause] of clauses.entries()) {
    const { tokens, phrase } = clause;
    if (intent !== "fade_others") {
      lastIntent = detectIntent(tokens.filter((token) => !ONLY_WORDS.has(token))) ?? lastIntent;
    }
    if (!namesEntity(phrase)) {
      if (group !== null && refersBack(clause, group, pending, clauses.slice(position + 1))) {
        widenGroup(group, phrase.sides);
        continue;
      }
      for (const side of phrase.sides) pending.add(side);
      pendingBilateral ||= phrase.bilateral;
      continue;
    }
    const sides = new Set<Side>([...phrase.sides, ...pending]);
    const bilateral = phrase.bilateral || pendingBilateral;
    pending.clear();
    pendingBilateral = false;
    // A side that was only said before a structure applies when it is the only one; two sides cancel out.
    const side = sides.size === 1 && !bilateral ? ([...sides][0] ?? null) : null;
    let phraseIntent = intent === "fade_others" ? intent : (lastIntent ?? intent);
    if (scopedToSelection && phraseIntent === "focus") phraseIntent = "isolate";
    // An alias with several expansions (an eponym spanning several structures) gives one phrase per expansion.
    let first = true;
    const entries: QueryPhrase[] = [];
    const groupSides = new Set(sides);
    for (const concepts of expandBranches(phrase.concepts, phrase.branches)) {
      const entry: QueryPhrase = { side, concepts, intent: phraseIntent };
      if (phrase.head !== undefined && phrase.branches.length === 0) entry.head = phrase.head;
      if (phrase.anaphoric && anchor !== null) {
        entry.context = anchor.concepts;
        if (sides.size === 0 && !bilateral) {
          entry.side = anchor.side;
          if (anchor.side !== null) groupSides.add(anchor.side);
        }
      } else if (first) {
        anchor = entry;
      }
      first = false;
      entries.push(entry);
      phrases.push(entry);
    }
    group = { entries, sides: groupSides, bilateral, intent: phraseIntent };
    // A side that locates the entity ("A and B on the right arm") also applies to the earlier entities of the
    // same request that have no side of their own; a clause with another verb starts a new request.
    const ownIntent = detectIntent(tokens.filter((token) => !ONLY_WORDS.has(token)));
    if (ownIntent !== null && ownIntent !== previousIntent) unsided.length = 0;
    previousIntent = ownIntent ?? previousIntent;
    if (side !== null && !phrase.anaphoric && (hasTrailingLocation(tokens) || hasPostposedSide(tokens))) {
      for (const earlier of unsided) widenGroup(earlier, groupSides);
      unsided.length = 0;
    } else if (groupSides.size === 0 && !bilateral) {
      unsided.push(group);
    }
  }
  return { intent, phrases };
}
