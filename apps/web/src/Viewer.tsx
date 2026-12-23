import { Canvas, useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei";
import { EffectComposer, N8AO, SMAA, ToneMapping } from "@react-three/postprocessing";
import { ToneMappingMode } from "postprocessing";
import { useEffect, useLayoutEffect, useMemo, useRef, type ElementRef } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { ErrorBoundary } from "./ErrorBoundary";
import {
  AppearanceController,
  structuresBounds,
  type ModelRegistry,
} from "./modelRegistry";
import {
  boundsCenter,
  boundsRadius,
  computeCameraGoal,
  createVisibilityResolver,
  easeInOutCubic,
  lerpVec3,
  normalize,
  presetDirection,
  type Bounds,
  type CameraGoal,
  type CameraRequest,
  type SceneState,
  type Vec3,
} from "./sceneState";

const ANTERIOR: Vec3 = [0, 0, 1];
const TRANSITION_MS = 450;
/** Height (px) the chat composer covers along the bottom edge of the viewport: framing keeps clear of it. */
const COMPOSER_CLEARANCE_PX = 170;

interface ViewerProps {
  registry: ModelRegistry | null;
  state: SceneState;
  isDark: boolean;
  aoEnabled: boolean;
  onPick: (name: string | null) => void;
}

export function Viewer({ registry, state, isDark, aoEnabled, onPick }: ViewerProps) {
  return (
    <Canvas
      shadows
      gl={{
        antialias: true,
        toneMapping: THREE.AgXToneMapping,
        toneMappingExposure: 1.0,
        preserveDrawingBuffer: true,
      }}
      camera={{ fov: 35, near: 0.002, far: 100, position: [0, 1, 4] }}
      onCreated={({ gl }) => {
        // Shadows are re-rendered on demand (model load / visibility changes), not every frame.
        gl.shadowMap.autoUpdate = false;
      }}
      onPointerMissed={() => onPick(null)}
    >
      {isDark ? <color attach="background" args={["#1e1e1e"]} /> : <color attach="background" args={[1.35, 1.35, 1.35]} />}
      <StudioEnvironment />
      <StudioLights isDark={isDark} bounds={registry?.framingBounds ?? null} />
      {registry && (
        <>
          <ModelView registry={registry} state={state} isDark={isDark} onPick={onPick} />
          <GroundShadow bounds={registry.framingBounds} isDark={isDark} />
        </>
      )}
      <CameraRig registry={registry} request={state.camera} activeNames={activeNames(state)} />
      {aoEnabled && (
        <ErrorBoundary>
          <EffectComposer multisampling={0}>
            <N8AO halfRes color={isDark ? "#111111" : "#6b6b6b"} aoRadius={0.14} distanceFalloff={1.2} intensity={1.5} />
            <ToneMapping mode={ToneMappingMode.AGX} />
            <SMAA />
          </EffectComposer>
        </ErrorBoundary>
      )}
    </Canvas>
  );
}

/** Structures the camera should stay centred on while others are isolated or faded. */
function activeNames(state: SceneState): readonly string[] | null {
  return state.othersMode !== "visible" && state.keepNames.length > 0 ? state.keepNames : null;
}

/** Offline studio IBL: RoomEnvironment prefiltered with PMREMGenerator (no HDRI download). */
function StudioEnvironment() {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);

  useEffect(() => {
    const pmrem = new THREE.PMREMGenerator(gl);
    const room = new RoomEnvironment();
    const target = pmrem.fromScene(room, 0.04);
    scene.environment = target.texture;
    scene.environmentIntensity = 0.55;
    return () => {
      scene.environment = null;
      target.dispose();
      room.dispose();
      pmrem.dispose();
    };
  }, [gl, scene]);

  return null;
}

const FALLBACK_BOUNDS: Bounds = { min: [-0.5, 0, -0.3], max: [0.5, 1.8, 0.3] };

function StudioLights({ isDark, bounds }: { isDark: boolean; bounds: Bounds | null }) {
  const scene = useThree((s) => s.scene);
  const keyRef = useRef<THREE.DirectionalLight>(null);
  const fitted = bounds ?? FALLBACK_BOUNDS;

  // Fit the key light's shadow frustum to the model bounds.
  useLayoutEffect(() => {
    const light = keyRef.current;
    if (!light) return;
    const [cx, cy, cz] = boundsCenter(fitted);
    const radius = boundsRadius(fitted) * 1.15;
    light.target.position.set(cx, cy, cz);
    scene.add(light.target);
    const camera = light.shadow.camera;
    camera.left = -radius;
    camera.right = radius;
    camera.top = radius;
    camera.bottom = -radius;
    camera.near = 1;
    camera.far = 25;
    camera.updateProjectionMatrix();
    return () => {
      scene.remove(light.target);
    };
  }, [fitted, scene]);

  return (
    <>
      <hemisphereLight
        intensity={isDark ? 0.6 : 0.8}
        color={isDark ? "#f7f9fd" : "#ffffff"}
        groundColor={isDark ? "#2f3642" : "#cbd5e1"}
      />
      <directionalLight
        ref={keyRef}
        position={[4, 5, 6]}
        intensity={isDark ? 1.75 : 1.6}
        color="#ffffff"
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-radius={4}
      />
      <directionalLight
        position={[-4, 2, -3]}
        intensity={isDark ? 0.55 : 0.5}
        color={isDark ? "#b8d0ff" : "#dbeafe"}
      />
    </>
  );
}

/** Soft studio shadow receiver right beneath the model. */
function GroundShadow({ bounds, isDark }: { bounds: Bounds | null; isDark: boolean }) {
  if (!bounds) return null;
  const [cx, , cz] = boundsCenter(bounds);
  const size = Math.max(bounds.max[0] - bounds.min[0], bounds.max[2] - bounds.min[2], 1) * 3;
  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[cx, bounds.min[1] - 0.002, cz]} receiveShadow>
      <planeGeometry args={[size, size]} />
      <shadowMaterial transparent opacity={isDark ? 0.28 : 0.14} />
    </mesh>
  );
}

function isRenderable(object: THREE.Object3D): boolean {
  for (let current: THREE.Object3D | null = object; current; current = current.parent) {
    if (!current.visible) return false;
  }
  return object.layers.isEnabled(0);
}

interface ModelViewProps {
  registry: ModelRegistry;
  state: SceneState;
  isDark: boolean;
  onPick: (name: string | null) => void;
}

function ModelView({ registry, state, isDark, onPick }: ModelViewProps) {
  const gl = useThree((s) => s.gl);
  const controller = useMemo(() => new AppearanceController(registry), [registry]);

  useEffect(() => () => controller.dispose(), [controller]);

  useEffect(() => {
    controller.apply(createVisibilityResolver(state), new Set(state.selectedNames), isDark ? "#3b82f6" : "#60a5fa");
    gl.shadowMap.needsUpdate = true;
  }, [controller, state, isDark, gl]);

  const handleClick = (event: ThreeEvent<MouseEvent>): void => {
    for (const hit of event.intersections) {
      const entry = registry.meshToEntry.get(hit.object);
      if (entry && isRenderable(hit.object)) {
        event.stopPropagation();
        onPick(entry.name);
        return;
      }
    }
  };

  return <primitive object={registry.scene} onClick={handleClick} />;
}

interface Transition {
  startedAt: number;
  from: { position: Vec3; target: Vec3 };
  goal: CameraGoal;
}

function toTuple(v: THREE.Vector3): Vec3 {
  return [v.x, v.y, v.z];
}

/**
 * Applies any residual damping (panOffset / sphericalDelta) in one update so it can't drift
 * `controls.target` after we move it programmatically.
 */
function flushControls(controls: { enableDamping: boolean; update: () => unknown }): void {
  controls.enableDamping = false;
  controls.update();
  controls.enableDamping = true;
}

function resolveGoal(
  request: CameraRequest,
  registry: ModelRegistry,
  camera: THREE.PerspectiveCamera,
  orbitTarget: THREE.Vector3,
  aspect: number,
  activeNames: readonly string[] | null,
  bottomInset: number,
): CameraGoal | null {
  const { target } = request;
  switch (target.kind) {
    case "reset":
      return registry.framingBounds ? computeCameraGoal(registry.framingBounds, ANTERIOR, camera.fov, aspect, bottomInset) : null;
    case "preset": {
      const bounds = (activeNames ? structuresBounds(registry, activeNames) : null) ?? registry.framingBounds;
      return bounds ? computeCameraGoal(bounds, presetDirection(target.preset), camera.fov, aspect, bottomInset) : null;
    }
    case "frame": {
      const bounds = structuresBounds(registry, target.names);
      if (!bounds) return null;
      // Keep the current viewing direction while framing the structures.
      const current = toTuple(camera.position.clone().sub(orbitTarget));
      const hasDirection = Math.hypot(...current) > 1e-6;
      return computeCameraGoal(bounds, hasDirection ? normalize(current) : ANTERIOR, camera.fov, aspect, bottomInset);
    }
  }
}

/** OrbitControls plus smooth, cancellable camera transitions. */
function CameraRig({
  registry,
  request,
  activeNames,
}: {
  registry: ModelRegistry | null;
  request: CameraRequest | null;
  activeNames: readonly string[] | null;
}) {
  const camera = useThree((s) => s.camera);
  const size = useThree((s) => s.size);
  const controlsRef = useRef<ElementRef<typeof OrbitControls>>(null);
  const transition = useRef<Transition | null>(null);
  const aspectRef = useRef(1);
  aspectRef.current = size.width / Math.max(size.height, 1);
  const insetRef = useRef(0);
  insetRef.current = COMPOSER_CLEARANCE_PX / Math.max(size.height, 1);

  useEffect(() => {
    const controls = controlsRef.current;
    if (!request || !registry || !controls || !(camera instanceof THREE.PerspectiveCamera)) return;
    const goal = resolveGoal(request, registry, camera, controls.target, aspectRef.current, activeNames, insetRef.current);
    if (!goal) return;
    if (request.immediate) {
      transition.current = null;
      camera.position.set(...goal.position);
      controls.target.set(...goal.target);
      flushControls(controls);
      return;
    }
    transition.current = {
      startedAt: performance.now(),
      from: { position: toTuple(camera.position), target: toTuple(controls.target) },
      goal,
    };
    // Only a new request (or a newly loaded model) starts a transition.
  }, [request?.id, registry]);

  useFrame(() => {
    const controls = controlsRef.current;
    const active = transition.current;
    if (!controls || !active) return;
    const t = (performance.now() - active.startedAt) / TRANSITION_MS;
    const eased = easeInOutCubic(t);
    camera.position.set(...lerpVec3(active.from.position, active.goal.position, eased));
    controls.target.set(...lerpVec3(active.from.target, active.goal.target, eased));
    flushControls(controls);
    if (t >= 1) {
      camera.position.set(...active.goal.position);
      controls.target.set(...active.goal.target);
      flushControls(controls);
      transition.current = null;
    }
  });

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enableDamping
      dampingFactor={0.12}
      minDistance={0.005}
      maxDistance={15}
      onStart={() => {
        // The user took over: snap the pivot to the goal so it is never stranded mid-transition, then cancel.
        const controls = controlsRef.current;
        const active = transition.current;
        if (controls && active) {
          controls.target.set(...active.goal.target);
          flushControls(controls);
        }
        transition.current = null;
      }}
    />
  );
}
