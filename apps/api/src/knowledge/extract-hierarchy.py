"""Read-only dump of the Z-Anatomy Blender collection tree and object parenting.

Usage (the .blend is opened read-only and never saved):
  Blender --background <Startup.blend> --python extract-hierarchy.py -- <out.json>

The output is a deterministic (sorted, stable) JSON with the exact raw Blender names:
  collections: every collection reachable from the scene root, with child collections and
               the objects linked directly into it
  objects:     every object with its type, parent object and owning collections
Nothing in the source model is modified; the output path must not be inside data/raw or data/exported.
"""

import json
import os
import sys

import bpy

REPO_ROOT = os.path.realpath(os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "..", "..", ".."))
FORBIDDEN_DIRS = (
    os.path.join(REPO_ROOT, "data", "raw"),
    os.path.join(REPO_ROOT, "data", "exported"),
)


def parse_args():
    if "--" not in sys.argv or len(sys.argv) <= sys.argv.index("--") + 1:
        raise SystemExit("Usage: Blender --background <file.blend> --python extract-hierarchy.py -- <out.json>")
    out = os.path.realpath(os.path.abspath(sys.argv[sys.argv.index("--") + 1]))
    for forbidden in FORBIDDEN_DIRS:
        if os.path.commonpath([forbidden, out]) == forbidden:
            raise SystemExit(f"Refusing to write inside {forbidden}")
    return out


def main():
    out_path = parse_args()
    root = bpy.context.scene.collection

    collections = {}

    def visit(col, parent_name):
        node = collections.get(col.name)
        if node is None:
            node = {
                "name": col.name,
                "parents": [],
                "children": [c.name for c in col.children],
                "objects": sorted(o.name for o in col.objects),
            }
            collections[col.name] = node
            for child in col.children:
                visit(child, col.name)
        if parent_name is not None and parent_name not in node["parents"]:
            node["parents"].append(parent_name)

    for top in root.children:
        visit(top, None)

    objects = []
    for obj in bpy.data.objects:
        objects.append(
            {
                "name": obj.name,
                "type": obj.type,
                "parent": obj.parent.name if obj.parent is not None else None,
                "collections": sorted(c.name for c in obj.users_collection),
            }
        )
    objects.sort(key=lambda o: o["name"])

    result = {
        "blend_file": os.path.basename(bpy.data.filepath),
        "blender_version": bpy.app.version_string,
        "root_collections": [c.name for c in root.children],
        "collections": [collections[name] for name in sorted(collections)],
        "objects": objects,
    }
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(result, handle, ensure_ascii=False, indent=1, sort_keys=True)
        handle.write("\n")
    print(f"[hierarchy] {len(collections)} collections, {len(objects)} objects -> {out_path}")


if __name__ == "__main__":
    main()
