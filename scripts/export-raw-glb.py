import csv
import json
import os
import re
import sys
from collections import Counter, defaultdict

import bpy


REPO_ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
DATA_DIR = os.path.realpath(os.path.join(REPO_ROOT, "data"))
TA2_PATH = os.path.join(DATA_DIR, "raw", "TA2.csv")


def resolve_inside_data(user_path):
    """Resolve a CLI path and reject anything that does not stay inside <repo_root>/data/."""
    resolved = os.path.realpath(os.path.abspath(user_path))
    if os.path.commonpath([DATA_DIR, resolved]) != DATA_DIR or resolved == DATA_DIR:
        raise SystemExit(f"Refusing output path outside {DATA_DIR}: {user_path}")
    return resolved


def parse_args():
    argv = sys.argv
    if "--" not in argv:
        raise SystemExit("Usage: blender --background <file.blend> --python export-raw-glb.py -- <out.glb> <inventory.json>")
    user_args = argv[argv.index("--") + 1 :]
    if len(user_args) < 2:
        raise SystemExit("Expected <out.glb> and <inventory.json> arguments after '--'")
    return resolve_inside_data(user_args[0]), resolve_inside_data(user_args[1])


def normalize_name(name):
    s = name.strip()
    s = re.sub(r"\.\d+$", "", s)
    s = re.sub(r"\.(l|r|L|R)$", "", s)
    s = re.sub(r"\.(e|g|t|j|s|v|n|m|o|x)$", "", s)
    return s.strip().lower()


def strip_numeric_suffix(name):
    return re.sub(r"\.\d+$", "", name.strip())


def strip_side_suffix(name):
    s = strip_numeric_suffix(name)
    return re.sub(r"\.(l|r|L|R)$", "", s)


def load_ta2(ta2_path):
    if not os.path.exists(ta2_path):
        return None
    with open(ta2_path, "r", encoding="utf-8-sig", newline="") as f:
        sample = f.read(4096)
        f.seek(0)
        try:
            dialect = csv.Sniffer().sniff(sample, delimiters=",;\t")
        except csv.Error:
            dialect = csv.excel
        reader = csv.DictReader(f, dialect=dialect)
        columns = reader.fieldnames or []
        rows = list(reader)
    exact_terms = set()
    lower_terms = set()
    term_columns = []
    for col in columns:
        col_l = col.lower()
        if any(k in col_l for k in ("name", "term", "english", "latin", "preferred")):
            term_columns.append(col)
    if not term_columns:
        term_columns = columns
    for row in rows:
        for col in term_columns:
            val = (row.get(col) or "").strip()
            if val:
                exact_terms.add(val)
                lower_terms.add(val.lower())
    return {
        "path": ta2_path,
        "delimiter": dialect.delimiter,
        "columns": columns,
        "term_columns_checked": term_columns,
        "row_count": len(rows),
        "unique_exact_terms": len(exact_terms),
        "exact_terms": exact_terms,
        "lower_terms": lower_terms,
        "sample_rows": rows[:3],
    }


def collection_tree_summary(scene_col):
    def count_meshes_recursive(col):
        direct_meshes = sum(1 for obj in col.objects if obj.type == "MESH")
        direct_objs = len(col.objects)
        sub_meshes = direct_meshes
        sub_objs = direct_objs
        for child in col.children:
            cm, co = count_meshes_recursive(child)
            sub_meshes += cm
            sub_objs += co
        return sub_meshes, sub_objs

    top_levels = []
    for col in scene_col.children:
        total_m, total_o = count_meshes_recursive(col)
        children = []
        for child in col.children:
            cm, co = count_meshes_recursive(child)
            sample = [o.name for o in child.objects if o.type == "MESH"][:5]
            children.append({
                "name": child.name,
                "direct_objects": len(child.objects),
                "direct_meshes": sum(1 for o in child.objects if o.type == "MESH"),
                "recursive_objects": co,
                "recursive_meshes": cm,
                "sample_mesh_names": sample,
            })
        top_sample = [o.name for o in col.objects if o.type == "MESH"][:5]
        top_levels.append({
            "name": col.name,
            "direct_objects": len(col.objects),
            "direct_meshes": sum(1 for o in col.objects if o.type == "MESH"),
            "recursive_objects": total_o,
            "recursive_meshes": total_m,
            "sample_mesh_names": top_sample,
            "children": children,
        })
    return top_levels


def build_inventory(blend_path, ta2_path):
    objs = list(bpy.data.objects)
    type_counts = Counter(o.type for o in objs)
    meshes = [o for o in objs if o.type == "MESH"]

    total_vertices = 0
    total_polygons = 0
    total_triangles = 0
    for m in meshes:
        mesh_data = m.data
        if mesh_data is None:
            continue
        total_vertices += len(mesh_data.vertices)
        total_polygons += len(mesh_data.polygons)
        for p in mesh_data.polygons:
            vcount = len(p.vertices)
            if vcount >= 3:
                total_triangles += vcount - 2

    names = [o.name for o in meshes]
    name_set_counts = Counter(names)
    dot_numeric = [n for n in names if re.search(r"\.\d+$", n)]
    left_suffix = [n for n in names if re.search(r"\.(l|L)(\.\d+)?$", n)]
    right_suffix = [n for n in names if re.search(r"\.(r|R)(\.\d+)?$", n)]
    single_letter_suffix = Counter()
    for n in names:
        base = strip_numeric_suffix(n)
        m = re.search(r"\.([a-zA-Z])$", base)
        if m:
            single_letter_suffix[f".{m.group(1)}"] += 1
    generic_names = [
        n for n in names
        if re.match(r"^(Cube|Sphere|Cylinder|Plane|Mesh|Object|Empty|BezierCurve|Text)(\.\d+)?$", n, re.IGNORECASE)
    ]

    empty_objs = [o.name for o in objs if o.type == "EMPTY"]
    text_objs = [o.name for o in objs if o.type == "FONT"]

    ta2 = load_ta2(ta2_path)
    ta2_summary = None
    if ta2 is not None:
        exact_hits = 0
        lower_hits = 0
        strip_num_hits = 0
        strip_side_hits = 0
        normalized_hits = 0
        unmatched_samples = []
        for n in names:
            if n in ta2["exact_terms"]:
                exact_hits += 1
            nl = n.strip().lower()
            if nl in ta2["lower_terms"]:
                lower_hits += 1
            if strip_numeric_suffix(n).lower() in ta2["lower_terms"]:
                strip_num_hits += 1
            if strip_side_suffix(n).lower() in ta2["lower_terms"]:
                strip_side_hits += 1
            if normalize_name(n) in ta2["lower_terms"]:
                normalized_hits += 1
            else:
                if len(unmatched_samples) < 25:
                    unmatched_samples.append(n)
        ta2_summary = {
            "delimiter": ta2["delimiter"],
            "columns": ta2["columns"],
            "term_columns_checked": ta2["term_columns_checked"],
            "row_count": ta2["row_count"],
            "unique_exact_terms": ta2["unique_exact_terms"],
            "sample_rows": ta2["sample_rows"],
            "mesh_match_counts": {
                "total_meshes": len(names),
                "exact_match": exact_hits,
                "case_insensitive_match": lower_hits,
                "after_stripping_numeric_suffix": strip_num_hits,
                "after_stripping_side_and_numeric": strip_side_hits,
                "after_stripping_side_letter_and_numeric": normalized_hits,
            },
            "unmatched_samples_after_normalization": unmatched_samples,
        }

    # Check if any objects carry custom properties
    custom_prop_keys = Counter()
    objs_with_custom_props = 0
    for o in meshes:
        keys = [k for k in o.keys() if k != "_RNA_UI"]
        if keys:
            objs_with_custom_props += 1
            for k in keys:
                custom_prop_keys[k] += 1

    # Check top-level collections
    top_collections = collection_tree_summary(bpy.context.scene.collection)

    return {
        "blend_file": blend_path,
        "blender_version": bpy.app.version_string,
        "total_objects": len(objs),
        "objects_by_type": dict(type_counts.most_common()),
        "total_collections": len(bpy.data.collections),
        "total_materials": len(bpy.data.materials),
        "mesh_stats": {
            "count": len(meshes),
            "unique_names": len(name_set_counts),
            "total_vertices": total_vertices,
            "total_polygons": total_polygons,
            "total_triangles_est": total_triangles,
            "objects_with_custom_props": objs_with_custom_props,
            "top_custom_prop_keys": dict(custom_prop_keys.most_common(15)),
        },
        "naming_patterns": {
            "with_numeric_dot_suffix_count": len(dot_numeric),
            "with_numeric_dot_suffix_samples": dot_numeric[:15],
            "with_left_suffix_count": len(left_suffix),
            "with_right_suffix_count": len(right_suffix),
            "single_letter_dot_suffix_counts": dict(single_letter_suffix.most_common(20)),
            "generic_placeholder_names_count": len(generic_names),
            "generic_placeholder_names_samples": generic_names[:15],
            "sample_empty_names": empty_objs[:15],
            "sample_font_text_names": text_objs[:15],
        },
        "ta2_comparison": ta2_summary,
        "top_level_collections": top_collections,
    }


BODY_SYSTEM_COLLECTIONS = (
    "1: Skeletal system",
    "3: Joints",
    "4: Muscular system",
    "5: Cardiovascular system",
    "6: Lymphoid organs",
    "7: Nervous system & Sense organs",
    "8: Visceral systems",
)
EXCLUDED_HELPER_SUFFIXES = (".g", ".j", ".t", ".s", ".st", ".i")


def select_body_system_objects():
    """Select only untouched anatomical meshes and curves inside body systems."""
    scene_col = bpy.context.scene.collection
    selected = []
    seen = set()
    by_collection = {}

    for col_name in BODY_SYSTEM_COLLECTIONS:
        col = scene_col.children.get(col_name)
        if col is None:
            by_collection[col_name] = 0
            continue
        count = 0
        for obj in col.all_objects:
            if obj.name in seen:
                continue
            if obj.type not in ("MESH", "CURVE"):
                continue
            if obj.name.endswith(EXCLUDED_HELPER_SUFFIXES):
                continue
            if obj.type == "MESH" and (obj.data is None or len(obj.data.polygons) == 0):
                continue
            if obj.type == "CURVE" and (obj.data is None or len(obj.data.splines) == 0):
                continue
            seen.add(obj.name)
            selected.append(obj)
            count += 1
        by_collection[col_name] = count

    bpy.ops.object.select_all(action="DESELECT")
    for obj in selected:
        obj.hide_viewport = False
        obj.hide_set(False)
        obj.hide_select = False
        obj.select_set(True)

    return selected, by_collection


BONE_IVORY_RGBA = (0.83, 0.76, 0.63, 1.0)
MUSCLE_CRIMSON_RGBA = (0.54, 0.13, 0.12, 1.0)
SUTURE_IVORY_RGBA = (0.60, 0.55, 0.46, 1.0)
DENTINE_IVORY_RGBA = (0.84, 0.80, 0.68, 1.0)
DEFAULT_TISSUE_RGBA = (0.76, 0.70, 0.64, 1.0)
GLOSSY_NAME_PARTS = ("cornea", "lens", "teeth", "enamel", "vitreous")


def _trace_node_color(sock, depth=0):
    if depth > 12:
        return None
    if not sock.is_linked:
        val = sock.default_value
        if hasattr(val, "__len__") and len(val) >= 3:
            return (float(val[0]), float(val[1]), float(val[2]), float(val[3]) if len(val) >= 4 else 1.0)
        return None
    node = sock.links[0].from_node
    if node.type == "RGB":
        val = node.outputs[0].default_value
        return (float(val[0]), float(val[1]), float(val[2]), float(val[3]))
    if node.type == "VALTORGB":
        elems = node.color_ramp.elements
        mid = elems[len(elems) // 2].color
        return (float(mid[0]), float(mid[1]), float(mid[2]), float(mid[3]))
    if node.type in ("MIX_RGB", "MIX"):
        for inp_name in ("A", "B", "Color1", "Color2"):
            if inp_name in node.inputs:
                color = _trace_node_color(node.inputs[inp_name], depth + 1)
                if color is not None:
                    return color
    if node.type in ("GAMMA", "HUE_SAT", "BRIGHTCONTRAST") and "Color" in node.inputs:
        return _trace_node_color(node.inputs["Color"], depth + 1)
    if node.type == "REROUTE" and len(node.inputs) > 0:
        return _trace_node_color(node.inputs[0], depth + 1)
    if node.type == "GROUP" and node.node_tree:
        for inp in node.inputs:
            if inp.type == "RGBA":
                color = _trace_node_color(inp, depth + 1)
                if color is not None:
                    return color
        for gnode in node.node_tree.nodes:
            if gnode.type == "BSDF_PRINCIPLED":
                color = _trace_node_color(gnode.inputs["Base Color"], depth + 1)
                if color is not None:
                    return color
            if gnode.type == "RGB":
                val = gnode.outputs[0].default_value
                return (float(val[0]), float(val[1]), float(val[2]), float(val[3]))
    return None


def _group_names(mat):
    if not mat.use_nodes or not mat.node_tree:
        return set()
    return {
        node.node_tree.name
        for node in mat.node_tree.nodes
        if node.type == "GROUP" and node.node_tree is not None
    }


def _extract_pbr_params(mat):
    name_l = mat.name.lower()
    groups = _group_names(mat)
    if "Bone-Default" in groups:
        return BONE_IVORY_RGBA, 0.58, 1.0
    if "Muscle-Default" in groups:
        return MUSCLE_CRIMSON_RGBA, 0.48, 1.0
    if "Suture" in groups:
        return SUTURE_IVORY_RGBA, 0.68, 1.0

    color = None
    roughness = 0.55
    alpha = 1.0
    has_transparent = False
    mix_alpha = None

    if mat.use_nodes and mat.node_tree:
        for node in mat.node_tree.nodes:
            if node.type == "BSDF_TRANSPARENT":
                has_transparent = True
            elif node.type == "BSDF_PRINCIPLED":
                color = _trace_node_color(node.inputs["Base Color"]) or color
                if not node.inputs["Roughness"].is_linked:
                    roughness = float(node.inputs["Roughness"].default_value)
                if not node.inputs["Alpha"].is_linked:
                    alpha = float(node.inputs["Alpha"].default_value)
            elif node.type == "MIX_SHADER" and not node.inputs[0].is_linked:
                slot1 = node.inputs[1].links[0].from_node.type if node.inputs[1].is_linked else None
                slot2 = node.inputs[2].links[0].from_node.type if node.inputs[2].is_linked else None
                fac = float(node.inputs[0].default_value)
                if slot1 == "BSDF_PRINCIPLED" and slot2 == "BSDF_TRANSPARENT":
                    mix_alpha = 1.0 - fac
                elif slot1 == "BSDF_TRANSPARENT" and slot2 == "BSDF_PRINCIPLED":
                    mix_alpha = fac

        if color is None:
            for node in mat.node_tree.nodes:
                if node.type == "GROUP":
                    color = _trace_node_color(node.inputs[0]) if len(node.inputs) > 0 and node.inputs[0].type == "RGBA" else None
                    if color is None and node.node_tree:
                        for gnode in node.node_tree.nodes:
                            if gnode.type == "BSDF_PRINCIPLED":
                                color = _trace_node_color(gnode.inputs["Base Color"])
                                if color is not None:
                                    break
                if color is not None:
                    break

    if color is None:
        color = DENTINE_IVORY_RGBA if "dentine" in name_l else DEFAULT_TISSUE_RGBA

    if has_transparent and mix_alpha is not None:
        alpha = mix_alpha
    elif alpha >= 0.99 and color[3] < 0.99:
        alpha = color[3]

    if alpha < 0.99:
        alpha = max(0.12, min(0.85, alpha))
    else:
        alpha = 1.0

    is_glossy = any(part in name_l for part in GLOSSY_NAME_PARTS)
    if is_glossy:
        roughness = max(0.08, min(0.75, roughness))
    else:
        roughness = max(0.32 if roughness < 0.25 else roughness, 0.08)
        roughness = min(0.75, roughness)

    return (color[0], color[1], color[2], alpha), roughness, alpha


def bake_pbr_materials(selected):
    """Replace Blender-only shader groups with clean glTF-ready Principled BSDF in memory."""
    mats = {}
    for obj in selected:
        for slot in obj.material_slots:
            if slot.material is not None and slot.material.name not in mats:
                mats[slot.material.name] = slot.material

    translucent_count = 0
    for mat in mats.values():
        rgba, roughness, alpha = _extract_pbr_params(mat)
        mat.use_nodes = True
        tree = mat.node_tree
        tree.nodes.clear()
        out = tree.nodes.new(type="ShaderNodeOutputMaterial")
        bsdf = tree.nodes.new(type="ShaderNodeBsdfPrincipled")
        bsdf.inputs["Base Color"].default_value = (rgba[0], rgba[1], rgba[2], 1.0)
        bsdf.inputs["Metallic"].default_value = 0.0
        bsdf.inputs["Roughness"].default_value = roughness
        bsdf.inputs["Alpha"].default_value = alpha
        tree.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

        if hasattr(mat, "blend_method"):
            mat.blend_method = "BLEND" if alpha < 0.99 else "OPAQUE"
        if alpha < 0.99:
            translucent_count += 1

    print(f"[raw-export] Baked {len(mats)} PBR materials ({translucent_count} translucent) in memory")
    return len(mats), translucent_count


def main():
    out_glb, out_inv = parse_args()
    blend_path = bpy.data.filepath
    ta2_path = TA2_PATH

    os.makedirs(os.path.dirname(out_glb), exist_ok=True)
    os.makedirs(os.path.dirname(out_inv), exist_ok=True)

    print(f"[raw-export] Inspecting untouched blend: {blend_path}")
    inventory = build_inventory(blend_path, ta2_path)

    selected, by_collection = select_body_system_objects()
    baked_total, baked_translucent = bake_pbr_materials(selected)
    inventory["export_filter"] = {
        "mode": "body_systems_only",
        "collections": list(BODY_SYSTEM_COLLECTIONS),
        "excluded_suffixes": list(EXCLUDED_HELPER_SUFFIXES),
        "exported_body_systems_count": len(selected),
        "exported_by_collection": by_collection,
        "pbr_materials_baked": baked_total,
        "pbr_materials_translucent": baked_translucent,
    }
    print(f"[raw-export] Selected {len(selected)} body-system objects across {len(BODY_SYSTEM_COLLECTIONS)} collections")

    with open(out_inv, "w", encoding="utf-8") as f:
        json.dump(inventory, f, indent=2)
    print(f"[raw-export] Wrote inventory to {out_inv}")

    print(f"[raw-export] Exporting untouched body-systems GLB to {out_glb}")
    bpy.ops.export_scene.gltf(
        filepath=out_glb,
        export_format="GLB",
        use_selection=True,
        export_draco_mesh_compression_enable=False,
        export_yup=True,
        export_apply=False,
        export_materials="EXPORT",
    )
    size_mb = os.path.getsize(out_glb) / (1024 * 1024)
    print(f"[raw-export] Wrote GLB ({size_mb:.2f} MB) to {out_glb}")


if __name__ == "__main__":
    main()
