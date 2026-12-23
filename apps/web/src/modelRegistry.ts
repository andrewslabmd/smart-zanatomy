import * as THREE from "three";
import type { Bounds, Vec3, Visibility } from "./sceneState";
import { unionBounds } from "./sceneState";

/**
 * Raw GLB node names are never changed. three.js sanitises `Object3D.name`
 * (spaces become underscores, `.[]:/` are removed), so GLTFLoader keeps the exact
 * glTF name in `userData.name`. That is the only name used anywhere in the app.
 */
export function readRawName(object: THREE.Object3D): string | null {
  const value: unknown = object.userData["name"];
  return typeof value === "string" ? value : null;
}

/** The glTF scene contains a help board far to the side; it only affects camera framing, never visibility. */
const FRAMING_EXCLUDED_ROOTS: ReadonlySet<string> = new Set(["HOW TO ..."]);

export interface StructureEntry {
  /** Exact raw glTF node name. */
  name: string;
  parentName: string | null;
  rootName: string | null;
  object: THREE.Object3D;
  /** The renderable primitives that belong to this node. */
  meshes: THREE.Mesh[];
  vertexCount: number;
  triangleCount: number;
  bounds: Bounds | null;
}

export interface ModelRegistry {
  scene: THREE.Object3D;
  entries: Map<string, StructureEntry>;
  meshToEntry: Map<THREE.Object3D, StructureEntry>;
  /** Bounds used to frame the camera and place the ground shadow. */
  framingBounds: Bounds | null;
}

function ownMeshes(object: THREE.Object3D): THREE.Mesh[] {
  if (object instanceof THREE.Mesh) return [object];
  // Multi-primitive glTF meshes become a Group of unnamed child Meshes.
  return object.children.filter((child): child is THREE.Mesh => child instanceof THREE.Mesh && readRawName(child) === null);
}

function nearestNamedAncestor(object: THREE.Object3D): string | null {
  for (let parent = object.parent; parent; parent = parent.parent) {
    const name = readRawName(parent);
    if (name !== null) return name;
  }
  return null;
}

function topLevelName(object: THREE.Object3D, scene: THREE.Object3D): string | null {
  let current: THREE.Object3D = object;
  while (current.parent && current.parent !== scene) current = current.parent;
  return readRawName(current);
}

function geometryCounts(mesh: THREE.Mesh): { vertices: number; triangles: number } {
  const position = mesh.geometry.getAttribute("position");
  const vertices = position ? position.count : 0;
  const indexCount = mesh.geometry.index ? mesh.geometry.index.count : vertices;
  return { vertices, triangles: Math.floor(indexCount / 3) };
}

const scratchBox = new THREE.Box3();

function toVec3(v: THREE.Vector3): Vec3 {
  return [v.x, v.y, v.z];
}

const scratchVertex = new THREE.Vector3();

/** Exact world-space bounds from the transformed vertices (a transformed local AABB overestimates rotated meshes). */
export function meshWorldBounds(mesh: THREE.Mesh): Bounds | null {
  mesh.updateWorldMatrix(true, false);
  const position = mesh.geometry.getAttribute("position");
  if (position && position.count > 0) {
    scratchBox.makeEmpty();
    for (let i = 0; i < position.count; i++) {
      scratchVertex.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
      scratchBox.expandByPoint(scratchVertex);
    }
    if (scratchBox.isEmpty()) return null;
    return { min: toVec3(scratchBox.min), max: toVec3(scratchBox.max) };
  }
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
  const local = mesh.geometry.boundingBox;
  if (!local || local.isEmpty()) return null;
  scratchBox.copy(local).applyMatrix4(mesh.matrixWorld);
  return { min: toVec3(scratchBox.min), max: toVec3(scratchBox.max) };
}

export function entryBounds(entry: StructureEntry): Bounds | null {
  if (entry.bounds) return entry.bounds;
  const boxes = entry.meshes.map(meshWorldBounds).filter((box): box is Bounds => box !== null);
  entry.bounds = unionBounds(boxes);
  return entry.bounds;
}

export function structuresBounds(registry: ModelRegistry, names: readonly string[]): Bounds | null {
  const boxes: Bounds[] = [];
  for (const name of names) {
    const entry = registry.entries.get(name);
    const box = entry ? entryBounds(entry) : null;
    if (box) boxes.push(box);
  }
  return unionBounds(boxes);
}

export function buildRegistry(scene: THREE.Object3D): ModelRegistry {
  scene.updateMatrixWorld(true);
  const entries = new Map<string, StructureEntry>();
  const meshToEntry = new Map<THREE.Object3D, StructureEntry>();

  scene.traverse((object) => {
    const name = readRawName(object);
    if (name === null) return;
    const meshes = ownMeshes(object);
    if (meshes.length === 0) return;

    let entry = entries.get(name);
    if (!entry) {
      entry = {
        name,
        parentName: nearestNamedAncestor(object),
        rootName: topLevelName(object, scene),
        object,
        meshes: [],
        vertexCount: 0,
        triangleCount: 0,
        bounds: null,
      };
      entries.set(name, entry);
    }
    for (const mesh of meshes) {
      const counts = geometryCounts(mesh);
      entry.meshes.push(mesh);
      entry.vertexCount += counts.vertices;
      entry.triangleCount += counts.triangles;
      const mat = Array.isArray(mesh.material) ? null : mesh.material;
      const isTranslucent = Boolean(mat && (mat.transparent || mat.opacity < 0.99));
      if (isTranslucent && mat) {
        mat.depthWrite = false;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        mesh.renderOrder = 1;
      } else {
        mesh.castShadow = true;
        mesh.receiveShadow = false;
        mesh.renderOrder = 0;
      }
      meshToEntry.set(mesh, entry);
    }
  });

  const framingEntries = [...entries.values()].filter(
    (entry) => entry.rootName === null || !FRAMING_EXCLUDED_ROOTS.has(entry.rootName),
  );
  const framingBounds = unionBounds(
    framingEntries.map(entryBounds).filter((box): box is Bounds => box !== null),
  );
  return { scene, entries, meshToEntry, framingBounds };
}

const FADED_OPACITY = 0.07;
const HIGHLIGHT_EMISSIVE_INTENSITY = 0.6;

/**
 * Applies hidden / faded / highlighted appearance to the raw meshes without ever touching names.
 * Hiding uses layers instead of `visible`, because `visible` would also hide child nodes
 * that hang under a mesh node. Highlight materials are cloned per mesh so meshes sharing a
 * material never light up together; originals are restored when the highlight is released.
 */
export class AppearanceController {
  private readonly originals = new Map<THREE.Mesh, THREE.Material>();
  private readonly highlights = new Map<THREE.Mesh, THREE.Material>();
  private readonly fadedByOriginal = new Map<THREE.Material, THREE.Material>();
  private highlightColor = "";

  constructor(private readonly registry: ModelRegistry) {
    for (const entry of registry.entries.values()) {
      for (const mesh of entry.meshes) {
        if (!Array.isArray(mesh.material)) this.originals.set(mesh, mesh.material);
      }
    }
  }

  apply(resolve: (name: string) => Visibility, selected: ReadonlySet<string>, highlightColor: string): void {
    if (highlightColor !== this.highlightColor) {
      this.releaseAllHighlights();
      this.highlightColor = highlightColor;
    }
    for (const entry of this.registry.entries.values()) {
      const visibility = resolve(entry.name);
      const highlighted = visibility !== "hidden" && selected.has(entry.name);
      for (const mesh of entry.meshes) {
        this.applyToMesh(mesh, visibility, highlighted);
      }
    }
  }

  private isTranslucentMaterial(material: THREE.Material | undefined): boolean {
    return Boolean(material && (material.transparent || material.opacity < 0.99));
  }

  dispose(): void {
    this.releaseAllHighlights();
    for (const [mesh, original] of this.originals) {
      mesh.material = original;
      mesh.layers.enable(0);
      mesh.castShadow = !this.isTranslucentMaterial(original);
    }
    for (const material of this.fadedByOriginal.values()) material.dispose();
    this.fadedByOriginal.clear();
  }

  private applyToMesh(mesh: THREE.Mesh, visibility: Visibility, highlighted: boolean): void {
    const original = this.originals.get(mesh);
    if (visibility === "hidden") {
      mesh.layers.disable(0);
      if (original) mesh.material = original;
      this.releaseHighlight(mesh);
      return;
    }
    mesh.layers.enable(0);
    if (!original) return;
    const isTranslucent = this.isTranslucentMaterial(original);

    if (highlighted) {
      mesh.material = this.highlightFor(mesh, original);
      mesh.castShadow = !isTranslucent;
    } else if (visibility === "faded") {
      this.releaseHighlight(mesh);
      mesh.material = this.fadedFor(original);
      mesh.castShadow = false;
    } else {
      this.releaseHighlight(mesh);
      mesh.material = original;
      mesh.castShadow = !isTranslucent;
    }
  }

  private highlightFor(mesh: THREE.Mesh, original: THREE.Material): THREE.Material {
    const existing = this.highlights.get(mesh);
    if (existing) return existing;
    const clone = original.clone();
    if (clone instanceof THREE.MeshStandardMaterial) {
      clone.emissive.set(this.highlightColor);
      clone.emissiveIntensity = HIGHLIGHT_EMISSIVE_INTENSITY;
    }
    this.highlights.set(mesh, clone);
    return clone;
  }

  private releaseHighlight(mesh: THREE.Mesh): void {
    const clone = this.highlights.get(mesh);
    if (!clone) return;
    this.highlights.delete(mesh);
    const original = this.originals.get(mesh);
    if (original && mesh.material === clone) mesh.material = original;
    clone.dispose();
  }

  private releaseAllHighlights(): void {
    for (const mesh of [...this.highlights.keys()]) this.releaseHighlight(mesh);
  }

  private fadedFor(original: THREE.Material): THREE.Material {
    const existing = this.fadedByOriginal.get(original);
    if (existing) return existing;
    const clone = original.clone();
    clone.transparent = true;
    clone.opacity = FADED_OPACITY;
    clone.depthWrite = false;
    this.fadedByOriginal.set(original, clone);
    return clone;
  }
}
