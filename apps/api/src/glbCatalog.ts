import { open } from "node:fs/promises";
import { z } from "zod";
import { emptyGroupIndex, loadGroupIndex, type AnatomyGroup, type GroupIndex } from "./knowledge/groupsIndex.js";

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION = 2;
const JSON_CHUNK_TYPE = 0x4e4f534a; // "JSON"
const HEADER_BYTES = 20; // 12-byte GLB header + 8-byte first chunk header
const MAX_JSON_CHUNK_BYTES = 128 * 1024 * 1024;

export class GlbFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GlbFormatError";
  }
}

export interface CatalogItem {
  /** Exact, untouched glTF node name. */
  name: string;
  meshIndex: number;
  parentName: string | null;
}

export interface CatalogSearchResult {
  total: number;
  items: CatalogItem[];
}

const gltfNodesSchema = z.object({
  nodes: z
    .array(
      z.object({
        name: z.string().optional(),
        mesh: z.number().int().nonnegative().optional(),
        children: z.array(z.number().int().nonnegative()).optional(),
      }),
    )
    .default([]),
});

/**
 * Reads only the first (JSON) chunk of a GLB file. The binary buffer chunk is never read.
 */
export async function readGlbJsonChunk(filePath: string): Promise<unknown> {
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    const headerRead = await handle.read(header, 0, HEADER_BYTES, 0);
    if (headerRead.bytesRead < HEADER_BYTES) {
      throw new GlbFormatError("File is too small to be a GLB");
    }
    if (header.readUInt32LE(0) !== GLB_MAGIC) {
      throw new GlbFormatError("Missing glTF magic bytes");
    }
    if (header.readUInt32LE(4) !== GLB_VERSION) {
      throw new GlbFormatError("Unsupported GLB version");
    }
    const chunkLength = header.readUInt32LE(12);
    if (header.readUInt32LE(16) !== JSON_CHUNK_TYPE) {
      throw new GlbFormatError("First GLB chunk is not JSON");
    }
    if (chunkLength > MAX_JSON_CHUNK_BYTES) {
      throw new GlbFormatError("GLB JSON chunk is unreasonably large");
    }
    const body = Buffer.alloc(chunkLength);
    const bodyRead = await handle.read(body, 0, chunkLength, HEADER_BYTES);
    if (bodyRead.bytesRead < chunkLength) {
      throw new GlbFormatError("GLB JSON chunk is truncated");
    }
    return JSON.parse(body.toString("utf8")) as unknown;
  } finally {
    await handle.close();
  }
}

/** Every node carrying a mesh, with its exact name, mesh index and parent node name. */
export function extractMeshNodes(gltfJson: unknown): CatalogItem[] {
  const { nodes } = gltfNodesSchema.parse(gltfJson);
  const parentIndex = new Map<number, number>();
  nodes.forEach((node, index) => {
    for (const child of node.children ?? []) {
      parentIndex.set(child, index);
    }
  });

  const items: CatalogItem[] = [];
  nodes.forEach((node, index) => {
    if (node.mesh === undefined || node.name === undefined) {
      return;
    }
    const parent = parentIndex.get(index);
    const parentName = parent === undefined ? null : (nodes[parent]?.name ?? null);
    items.push({ name: node.name, meshIndex: node.mesh, parentName });
  });
  return items;
}

/** Lower is a better match; null means no match. */
function rankMatch(lowerName: string, term: string): number | null {
  if (lowerName === term) return 0;
  if (lowerName.startsWith(term)) return 1;
  if (lowerName.includes(term)) return 2;
  return null;
}

interface IndexedItem {
  item: CatalogItem;
  lower: string;
}

export class Catalog {
  readonly names: ReadonlySet<string>;
  private readonly indexed: readonly IndexedItem[];

  constructor(
    readonly items: readonly CatalogItem[],
    /** Layer 1 anatomical group index; members are exact raw names of this catalog. */
    readonly groups: GroupIndex = emptyGroupIndex,
  ) {
    this.names = new Set(items.map((item) => item.name));
    this.indexed = items.map((item) => ({ item, lower: item.name.toLowerCase() }));
  }

  /** The same catalog items with a group index attached. */
  withGroups(groups: GroupIndex): Catalog {
    return new Catalog(this.items, groups);
  }

  /**
   * Every member of a group that exists verbatim in this catalog, in the group's order and without
   * any size cap. Members missing from the GLB (stale index data) are dropped, never rewritten.
   */
  groupMembers(group: AnatomyGroup): string[] {
    return group.members.filter((name) => this.names.has(name));
  }

  /** Groups whose name, id or alias matches the query (see GroupIndex.find); best first. */
  findGroups(query: string, limit = 10): AnatomyGroup[] {
    return this.groups.find(query, limit).map((match) => match.group);
  }

  get size(): number {
    return this.items.length;
  }

  private rankedMatches(term: string): CatalogItem[] {
    const ranked: { item: CatalogItem; rank: number }[] = [];
    for (const { item, lower } of this.indexed) {
      const rank = rankMatch(lower, term);
      if (rank !== null) {
        ranked.push({ item, rank });
      }
    }
    ranked.sort((a, b) => a.rank - b.rank || a.item.name.length - b.item.name.length);
    return ranked.map((entry) => entry.item);
  }

  /** Case-insensitive substring search over the exact raw names. */
  search(query: string | undefined, limit: number): CatalogSearchResult {
    const term = query?.trim().toLowerCase();
    if (!term) {
      return { total: this.items.length, items: this.items.slice(0, limit) };
    }
    const matches = this.rankedMatches(term);
    return { total: matches.length, items: matches.slice(0, limit) };
  }

  /** Top candidate raw names for a set of lower-case terms, spread across the terms. */
  candidates(terms: readonly string[], maxTotal: number): CatalogItem[] {
    if (terms.length === 0) return [];
    const perTerm = Math.max(8, Math.floor(maxTotal / terms.length));
    const picked = new Map<string, CatalogItem>();
    for (const term of terms) {
      for (const item of this.rankedMatches(term).slice(0, perTerm)) {
        picked.set(item.name, item);
      }
    }
    return [...picked.values()].slice(0, maxTotal);
  }
}

export const emptyCatalog = new Catalog([]);

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/**
 * Loads the catalog from a GLB header. A missing file yields an empty catalog. When `groupsPath` is
 * given, the group index is attached (a missing groups file yields an empty index).
 */
export async function loadCatalog(glbPath: string, groupsPath?: string): Promise<Catalog> {
  try {
    const items = extractMeshNodes(await readGlbJsonChunk(glbPath));
    const groups = groupsPath === undefined ? emptyGroupIndex : await loadGroupIndex(groupsPath);
    return new Catalog(items, groups);
  } catch (error) {
    if (isMissingFile(error)) {
      return emptyCatalog;
    }
    throw error;
  }
}
