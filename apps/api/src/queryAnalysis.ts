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
}

export interface QueryAnalysis {
  intent: Intent | null;
  phrases: QueryPhrase[];
}

/** Lower-case and strip diacritics so "pulmón" and "pulmon" are the same word. */
export function normalizeText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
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
  "sul", "sulla", "tutto", "tutti", "tutte", "pelo", "pela", "pelos", "pelas", "uns", "umas", "eu", "voce",
  // French
  "les", "des", "du", "au", "aux", "dans", "sur", "pour", "avec", "moi", "tout", "tous", "toutes", "seulement",
  "structure", "svp", "stp", "plait", "s", "l", "d", "j",
  // German
  "der", "die", "das", "den", "dem", "ein", "eine", "einen", "und", "von", "mit", "mir", "alle", "alles", "nur",
  "bitte", "des", "im", "am", "zum", "zur",
]);

const CONJUNCTIONS = new Set(["and", "y", "e", "et", "und", "o", "ou", "or", "oder", "oder", "plus", "ademas", "also"]);

const EXCEPT_WORDS = new Set(["except", "excepto", "salvo", "sauf", "ausser", "exceto", "tranne", "menos", "excluding", "without"]);

interface Stems {
  /** A token matches when it equals or starts with one of these (stems of 4+ letters, or exact short words). */
  exact?: readonly string[];
  prefixes?: readonly string[];
}

const LEFT: Stems = { exact: ["left", "links", "gauche", "esquerda", "esquerdo", "sinistra", "sinistro"], prefixes: ["izquierd", "linke", "esquerd", "sinistr"] };
const RIGHT: Stems = { exact: ["right", "rechts", "droit", "droite", "destra", "destro"], prefixes: ["derech", "rechte", "direit"] };

function matchesStems(token: string, stems: Stems): boolean {
  return (stems.exact?.includes(token) ?? false) || (stems.prefixes ?? []).some((prefix) => token.startsWith(prefix));
}

export function sideOfToken(token: string): Side | null {
  if (matchesStems(token, LEFT)) return "l";
  if (matchesStems(token, RIGHT)) return "r";
  return null;
}

const INTENT_VERBS: readonly { intent: Intent; stems: Stems }[] = [
  {
    intent: "isolate",
    stems: {
      exact: ["only", "solo", "solamente", "seulement", "nur", "somente", "soltanto"],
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
      prefixes: ["enfoc", "resalt", "localiz", "encuentr", "busc", "selecc", "destac", "fokus", "trouv", "cherch"],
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

/** Detects the command verb. An exclusion ("everything except ...") is left to the language model. */
export function detectIntent(tokens: readonly string[]): Intent | null {
  if (tokens.some((token) => EXCEPT_WORDS.has(token))) return null;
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
  { stems: ["femur", "fémur"], en: ["femur"] },
  { stems: ["humero", "humerus"], en: ["humerus"] },
  { stems: ["rodilla", "genou", "ginocchio", "joelho", "knie"], en: ["knee", "patell"] },
  { stems: ["hombro", "epaule", "spalla", "ombro", "schulter"], en: ["shoulder", "scapul", "glenohumeral"] },
  { stems: ["codo", "coude", "gomito", "cotovelo", "ellbogen"], en: ["elbow"] },
  { stems: ["muneca", "poignet", "polso", "pulso", "handgelenk"], en: ["wrist", "carpal"] },
  { stems: ["tobillo", "cheville", "caviglia", "tornozelo", "knochel"], en: ["ankle", "talocrural"] },
  { stems: ["mano", "main", "mao", "hand"], en: ["hand", "manus"] },
  { stems: ["pie", "pied", "piede", "fuss"], en: ["foot", "pedis"] },
  { stems: ["dedo", "doigt", "dito", "finger"], en: ["finger", "digit", "phalan"] },
  { stems: ["musculo", "muscle", "muscolo", "muskel"], en: ["muscle"] },
  { stems: ["tendon", "tendin", "tendine", "sehne"], en: ["tendon"] },
  { stems: ["ligamento", "ligament", "ligamente"], en: ["ligament"] },
  { stems: ["arteria", "artere", "arterie"], en: ["artery", "arteries", "arterial"] },
  { stems: ["vena", "veine", "vene", "veia"], en: ["vein", "venous"] },
  { stems: ["nervio", "nerf", "nervo", "nerve"], en: ["nerve", "neural"] },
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
  { stems: ["lateral", "laterale", "seitlich"], en: ["lateral"] },
  { stems: ["profund", "profond", "profondo", "tief"], en: ["deep"] },
  { stems: ["superficial", "superficiel", "superficiale", "oberflach"], en: ["superficial"] },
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
];

const NORMALIZED_GLOSSARY = GLOSSARY.map(({ stems, en }) => ({ stems: stems.map(normalizeText), en }));

/** Simple, language-agnostic plural / Latin-ending variants of a word. */
export function wordVariants(word: string): string[] {
  const variants = new Set<string>([word]);
  if (word.length > 4 && word.endsWith("ies")) variants.add(`${word.slice(0, -3)}y`);
  if (word.length > 4 && word.endsWith("es")) variants.add(word.slice(0, -2));
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) variants.add(word.slice(0, -1));
  if (word.length > 3 && word.endsWith("os")) variants.add(word.slice(0, -2));
  if (word.length > 3 && word.endsWith("i")) {
    variants.add(`${word.slice(0, -1)}us`);
    variants.add(`${word.slice(0, -1)}a`);
  }
  if (word.length > 3 && word.endsWith("ae")) variants.add(`${word.slice(0, -2)}a`);
  if (word.length > 3 && word.endsWith("a")) variants.add(`${word.slice(0, -1)}um`);
  if (word.length > 3 && (word.endsWith("o") || word.endsWith("a") || word.endsWith("e"))) {
    variants.add(word.slice(0, -1));
  }
  return [...variants].filter((variant) => variant === word || variant.length >= 4);
}

function conceptFor(token: string): string[] {
  const alternatives = new Set<string>(wordVariants(token));
  for (const { stems, en } of NORMALIZED_GLOSSARY) {
    if (stems.some((stem) => (stem.length <= 3 ? token === stem : token.startsWith(stem)))) {
      for (const word of en) alternatives.add(word);
    }
  }
  return [...alternatives];
}

function analysePhrase(tokens: readonly string[]): QueryPhrase | null {
  let side: Side | null = null;
  const concepts: string[][] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const tokenSide = sideOfToken(token);
    if (tokenSide !== null) {
      side = tokenSide;
      continue;
    }
    if (STOP_WORDS.has(token) || (token.length < 3 && !/\d/.test(token))) continue;
    if (matchesAny(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    concepts.push(conceptFor(token));
  }
  return concepts.length === 0 ? null : { side, concepts };
}

/** Verb tokens carry no anatomical meaning. */
function matchesAny(token: string): boolean {
  return INTENT_VERBS.some(({ stems }) => matchesStems(token, stems)) || EXCEPT_WORDS.has(token);
}

/** Splits a request at commas and conjunctions into entity phrases. */
function splitPhrases(message: string): string[][] {
  const phrases: string[][] = [];
  for (const chunk of normalizeText(message).split(/[,;]+/)) {
    let current: string[] = [];
    for (const token of chunk.split(/[^a-z0-9]+/).filter((word) => word.length > 0)) {
      if (CONJUNCTIONS.has(token)) {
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

export function analyseQuery(message: string): QueryAnalysis {
  const intent = detectIntent(tokenize(message));
  const phrases: QueryPhrase[] = [];
  for (const tokens of splitPhrases(message)) {
    const phrase = analysePhrase(tokens);
    if (phrase !== null) phrases.push(phrase);
  }
  return { intent, phrases };
}
