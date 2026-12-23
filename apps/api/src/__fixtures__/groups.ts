import { GROUP_INDEX_VERSION, GroupIndex, type AnatomyGroup } from "../knowledge/groupsIndex.js";

/** Minimal valid group; override what a test cares about. */
export function makeGroup(partial: Partial<AnatomyGroup> & Pick<AnatomyGroup, "id" | "name" | "members">): AnatomyGroup {
  return { kind: "collection", sources: ["collection"], path: [partial.name], parent: null, children: [], aliases: [], ...partial };
}

export function makeGroupIndex(groups: AnatomyGroup[]): GroupIndex {
  return new GroupIndex({
    version: GROUP_INDEX_VERSION,
    source: { blendFile: "f.blend", blenderVersion: "1", glbFile: "f.glb" },
    stats: {
      groups: groups.length,
      glbMeshNames: 0,
      glbNamesInAnyGroup: 0,
      glbNamesWithoutGroup: 0,
      unmatchedMembers: { memberships: 0, distinctObjects: 0, bySuffix: {} },
    },
    groups,
  });
}

/** Raw names (exact, suffixes included) shared by the layer 3 tests. */
export const HEART_PARTS = ["Left atrium", "Right atrium", "Left ventricle", "Right ventricle", "Aortic valve.s"];
export const LUNG_PARTS = ["Superior lobe of left lung", "Inferior lobe of left lung", "Superior lobe of right lung"];
export const CUFF_PARTS = ["Supraspinatus muscle.l", "Supraspinatus muscle.r", "Infraspinatus muscle.l", "Infraspinatus muscle.r"];
export const BASE_NAMES = [
  ...HEART_PARTS,
  ...LUNG_PARTS,
  ...CUFF_PARTS,
  "Patella.l",
  "Patella.r",
  "Clavicle.l",
  "Clavicle.r",
  "Femur.l",
  "Femur.r",
  "Frontal bone.s",
  "Occipital bone.s",
  "Parietal bone.l",
  "Parietal bone.r",
];

export const BASE_GROUPS: AnatomyGroup[] = [
  makeGroup({ id: "heart", name: "Heart", members: [...HEART_PARTS].sort() }),
  makeGroup({ id: "left-lung", name: "Left lung", members: LUNG_PARTS.slice(0, 2) }),
  makeGroup({ id: "lungs", name: "Lungs", members: [...LUNG_PARTS].sort() }),
  makeGroup({ id: "rotator-cuff-muscles", name: "Rotator cuff muscles", aliases: ["rotator cuff"], members: CUFF_PARTS }),
  makeGroup({ id: "patella", name: "Patella", members: ["Patella.l", "Patella.r"] }),
  makeGroup({ id: "clavicle", name: "Clavicle", members: ["Clavicle.l", "Clavicle.r"] }),
  makeGroup({ id: "femur", name: "Femur", members: ["Femur.l", "Femur.r"] }),
  makeGroup({
    id: "cranium",
    name: "Cranium",
    members: ["Frontal bone.s", "Occipital bone.s", "Parietal bone.l", "Parietal bone.r"],
  }),
];
