import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface FixtureNode {
  name?: string;
  mesh?: number;
  children?: number[];
}

/** Builds a tiny in-memory GLB (JSON chunk + a small BIN chunk) with the given nodes. */
export function buildGlb(nodes: FixtureNode[]): Buffer {
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes }), "utf8");
  const jsonPadded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const bin = Buffer.alloc(16, 7);
  const total = 12 + 8 + jsonPadded.length + 8 + bin.length;

  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);

  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonPadded.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4);

  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);

  return Buffer.concat([header, jsonHeader, jsonPadded, binHeader, bin]);
}

export const RAW_NODES: FixtureNode[] = [
  { name: "Skeletal system.g", children: [1, 2, 5] },
  { name: "Femur.l", mesh: 0 },
  { name: "Skull bone (raw).s", mesh: 1, children: [3] },
  { name: "Frontal bone.s", mesh: 2 },
  { name: "Heart.t", mesh: 3 },
  { mesh: 4 },
];

export function makeTempDir(prefix = "zanatomy-test-"): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function writeFixtureGlb(dir: string, nodes: FixtureNode[] = RAW_NODES): string {
  const filePath = path.join(dir, "z-anatomy-raw.glb");
  writeFileSync(filePath, buildGlb(nodes));
  return filePath;
}
