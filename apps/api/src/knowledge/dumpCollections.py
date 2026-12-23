"""Dumps the Z-Anatomy collection hierarchy (read only) to a deterministic JSON tree.

Usage (the .blend is only read, never saved):
  blender --background <Startup.blend> --python dumpCollections.py -- <out.json>

Output:
  {"blender_version",
   "roots":   [{"name", "objects": [raw MESH/CURVE object names], "children": [...]}],   # collections
   "objects": [[raw name, Blender type, parent object name or null], ...]}              # parenting
"objects" lists every MESH/CURVE object and every ".g" group object (Z-Anatomy keeps its anatomical
hierarchy in the parent chain of those group objects). Names are the exact raw Blender object names
(the glTF export keeps them verbatim).
"""

import json
import sys

import bpy


def dump_collection(col):
    objects = sorted(o.name for o in col.objects if o.type in ("MESH", "CURVE"))
    return {
        "name": col.name,
        "objects": objects,
        "children": [dump_collection(child) for child in col.children],
    }


def is_group_object(obj):
    return obj.name.endswith(".g")


def dump_objects():
    rows = []
    for obj in bpy.data.objects:
        if obj.type in ("MESH", "CURVE") or is_group_object(obj):
            rows.append([obj.name, obj.type, obj.parent.name if obj.parent else None])
    rows.sort(key=lambda row: row[0])
    return rows


def main():
    argv = sys.argv
    if "--" not in argv or len(argv) <= argv.index("--") + 1:
        raise SystemExit("Usage: blender --background <file.blend> --python dumpCollections.py -- <out.json>")
    out_path = argv[argv.index("--") + 1]
    scene_col = bpy.context.scene.collection
    data = {
        "blender_version": bpy.app.version_string,
        "roots": [dump_collection(child) for child in scene_col.children],
        "objects": dump_objects(),
    }
    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=None, separators=(",", ":"))
        handle.write("\n")
    print(f"[collections] wrote {out_path}")


main()
