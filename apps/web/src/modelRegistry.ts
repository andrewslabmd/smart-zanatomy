import * as THREE from "three";
import type { Bounds, Vec3, Visibility } from "./sceneState";
import { minimumInflation, unionBounds, worldPerPixel } from "./sceneState";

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

const thicknessByMesh = new WeakMap<THREE.Mesh, number>();
const corner = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] as const;

/**
 * Mean thickness of a mesh in its own units: surface area / (pi * length) with the length of the bounding box
 * diagonal, which is the diameter of a tube. Compact bodies measure about their radius, so only genuinely
 * slender structures (nerves, vessels) come out thin. Cached per mesh.
 */
export function meshThickness(mesh: THREE.Mesh): number {
  const cached = thicknessByMesh.get(mesh);
  if (cached !== undefined) return cached;
  const geometry = mesh.geometry;
  const position = geometry.getAttribute("position");
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  let thickness = Number.POSITIVE_INFINITY;
  if (position && box && !box.isEmpty()) {
    const length = box.min.distanceTo(box.max);
    const index = geometry.index;
    const count = index ? index.count : position.count;
    let area = 0;
    for (let i = 0; i + 2 < count; i += 3) {
      for (let k = 0; k < 3; k++) corner[k]?.fromBufferAttribute(position, index ? index.getX(i + k) : i + k);
      const [a, b, c] = corner;
      if (a && b && c) area += b.clone().sub(a).cross(c.clone().sub(a)).length() / 2;
    }
    if (length > 0 && area > 0) thickness = area / (Math.PI * length);
  }
  thicknessByMesh.set(mesh, thickness);
  return thickness;
}

const NO_RENDER_HOOK = (): void => undefined;
const sphereCenter = new THREE.Vector3();

/**
 * Draws a highlighted slender structure with a minimum apparent thickness. A nerve or a vessel only a
 * millimetre thick is thinner than a pixel at whole-limb zoom and would render as a dashed, faint line: its
 * surface is pushed out along the normals by just what brings it up to a couple of pixels. A structure that is
 * thick enough on screen is not changed at all.
 */
function keepVisibleWhenThin(mesh: THREE.Mesh, material: THREE.MeshStandardMaterial): void {
  const inflate = { value: 0 };
  material.onBeforeCompile = (shader) => {
    shader.uniforms["uInflate"] = inflate;
    shader.vertexShader = `uniform float uInflate;\n${shader.vertexShader}`.replace(
      "#include <begin_vertex>",
      "#include <begin_vertex>\n  transformed += normalize(objectNormal) * uInflate;",
    );
  };
  material.customProgramCacheKey = () => "inflate-thin";
  material.needsUpdate = true;
  const thickness = meshThickness(mesh);
  mesh.onBeforeRender = (renderer, _scene, camera) => {
    inflate.value = 0;
    if (!(camera instanceof THREE.PerspectiveCamera) || !Number.isFinite(thickness)) return;
    const geometry = mesh.geometry;
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const sphere = geometry.boundingSphere;
    const scale = mesh.matrixWorld.getMaxScaleOnAxis();
    if (!sphere || !(scale > 0)) return;
    sphereCenter.copy(sphere.center).applyMatrix4(mesh.matrixWorld);
    const pixel = worldPerPixel(camera.position.distanceTo(sphereCenter), camera.fov, renderer.domElement.clientHeight);
    inflate.value = minimumInflation(thickness * scale, pixel) / scale;
  };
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
      keepVisibleWhenThin(mesh, clone);
    }
    this.highlights.set(mesh, clone);
    return clone;
  }

  private releaseHighlight(mesh: THREE.Mesh): void {
    const clone = this.highlights.get(mesh);
    if (!clone) return;
    this.highlights.delete(mesh);
    mesh.onBeforeRender = NO_RENDER_HOOK;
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
