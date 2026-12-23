"""Dump Z-Anatomy's real hierarchy (read-only) to a JSON file.

Usage:
    blender --background data/raw/extracted/Z-Anatomy/Startup.blend \
        --python apps/api/tools/extract-collections.py -- <out.json>

Two hierarchies are exported:
  * `collections`: the Blender collection tree (collection name -> objects, child collections);
  * `parents`: the object parent tree (object name -> parent object name). Z-Anatomy parents every
    structure to a `<Group>.g` empty, which is the second, finer-grained grouping.

  * `types`: object name -> Blender object type (MESH, CURVE, FONT, EMPTY...).

The output is the input of `apps/api/src/knowledge/buildGroups.ts`. The .blend file is only read, never
modified; object names are written exactly as Blender stores them (and as the raw GLB exports them).
"""

import json
import sys

import bpy


def walk(col):
    return {
        "name": col.name,
        "objects": sorted(obj.name for obj in col.objects),
        "children": [walk(child) for child in col.children],
    }


def main():
    argv = sys.argv
    if "--" not in argv or len(argv) <= argv.index("--") + 1:
        raise SystemExit("Usage: blender --background <file.blend> --python extract-collections.py -- <out.json>")
    out_path = argv[argv.index("--") + 1]
    scene = bpy.context.scene.collection
    payload = {
        "blender_version": bpy.app.version_string,
        "root_objects": sorted(obj.name for obj in scene.objects),
        "collections": [walk(col) for col in scene.children],
        "parents": {obj.name: obj.parent.name for obj in bpy.data.objects if obj.parent is not None},
        "types": {obj.name: obj.type for obj in bpy.data.objects},
    }
    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=1, sort_keys=True)
        handle.write("\n")


main()
