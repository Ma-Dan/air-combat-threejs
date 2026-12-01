# open-horizon-web asset tools

`convert.py` converts the (read-only) iOS game pack into web assets under
`public/assets/game/`. Run it with the python that has numpy + Pillow, e.g.

```sh
/Users/dan/miniconda3/envs/game/bin/python tools/convert.py --all
/Users/dan/miniconda3/envs/game/bin/python tools/convert.py --aircraft f22a
/Users/dan/miniconda3/envs/game/bin/python tools/convert.py --map ms30
/Users/dan/miniconda3/envs/game/bin/python tools/convert.py --mission air_battle
```

Inputs come from `/Users/dan/game/open-horizon-ios-pack/ios/pack/` (read-only;
never modified). Formats were derived from the C++ reference implementation in
`/Users/dan/game/open-horizon` (containers/fhm.cpp, renderer/mesh_ndxr.cpp,
renderer/fhm_mesh.cpp, renderer/fhm_location.cpp, phys/physics.cpp,
phys/plane_params.cpp) and calibrated against the actual pack data.

On first run the converter builds `build/astcdec` — a small ASTC decoder
driver linked against the astcenc sources vendored (read-only) in
`/Users/dan/game/open-horizon-ios/deps/astcenc`. The iOS pack textures use the
`ASTC` DDS fourCC, which Pillow cannot decode. `build_astcdec.sh` does the
build manually if you ever need to rerun it.

## Outputs

| file | what it is |
|---|---|
| `f22a.glb` | Player F22 body. Mesh named `body` — first (LOD0) NDXR chunk of `model_id/mech/plyr/p_f22a/p_f22a_pcom.fhm`, triangle strips converted to triangles. Base color from `o_f22a_01_l_col.img` (ASTC). |
| `f15c.glb` / `f14d.glb` | Enemy/ally bodies from `model_id/mech/airp/r_*/r_*_pcom.fhm`, textures resolved by matching NDXR texture-hash ids to the NTXR hashes of the `tdp`-listed tdb `.img` files. |
| `f15m.glb` | From `d_f15m/d_f15m_pcom.fhm` (the only variant that exists). The body color texture (`d_f15m_01_l_col.img`) is absent from the pack, so that render group uses a mid-gray material. |
| `params/f22a.json` | Decoded flight parameters from `Player/Behavior/param_p_f22a.bin` (layout: u16 144, u16 20545, 183 float32s; index map per phys/plane_params.cpp). Raw floats kept under `"raw"`. |
| `ms30/terrain.glb` | The engine's real ground texturing (renderer/fhm_location.cpp add_patch): the full 1025x1025 height grid becomes per-quad 9x9 vertex blocks (one per 1024 m quad, UVs discontinuous across quads), each quad mapping ONE 512 px tile of a 4096x4096 land atlas selected by the chunk 8/9 `patches`/`tex_indices` tables — the actual Paris landcover. Land atlases are the NTXR chunks with hash > 1e9 (engine read_ntxr order), embedded as WebP (alpha channel is the engine's binary water mask — land.nsh `base.a < 0.5` → ocean). Normals are computed at load time. |
| `ms30/terrain_tiles.json` | The extracted engine tiling data: tile_size 512, tile_border 8, the 256-byte patches table (chunk 8), the 1664-byte tex_indices table (chunk 9) and the land-texture list (hash/size per engine texture index). |
| `ms30/detail.png` | Terrain detail texture (`Map/detail_ms30.nut`, NTXR/DXT1) — used at runtime by the ported land.nsh detail layer (`detail_tc = worldXZ*0.01`, `tex*0.5+0.5`, multiplied into the base color). |
| `ms30/heightfield.bin` + `.json` | Raw float32 heights (FHM chunk 5 verbatim — the same array `phys/physics.cpp get_height` samples; patches of 65x65 floats indexed by the chunk-4 patch ids). JSON: `location_size` 16, `world_size` 131072, quad params, min/max height. |
| `ms30/objects.glb` | Static map objects: the 162 `mptx` chunks of `Map/ms30_mpt.fhm`. Vertices/UVs/normals/instances parsed per `read_mptx`; materials shared per texture hash (NTXR registry from Map/ms30.fhm). Instances are emitted as glTF nodes (translation + yaw quaternion) instead of baked copies — otherwise the file is ~80 MB. Per-instance RGBA color tables are not baked. |
| `mission/air_battle.json` | `missions/example_air_battle.zip`: name/description from info.xml, player + all unit attributes verbatim from objects.xml (`type` = the `id` attribute, `team` derived from the unit name), and `script.lua` as `script_lua`. |
| `manifest.json` | Every output with `{file, source_path, bytes, validation}` plus all skipped items and reasons. |

Every `.glb` is re-parsed by the converter's own loader after writing
(header, JSON chunk, bufferView ranges) — see the `== validation ==` output.

## Notes / known degradations

- HLOC chunks of `ms30.fhm` are *collision* meshes (COLH plane lists), not
  render geometry; the visible buildings come from the `mptx` chunks of
  `ms30_mpt.fhm`, which is what the reference engine renders.
- Winding order/culling of converted strips is assumed; all materials are
  emitted `doubleSided` as a safeguard.
- MNT0 skeletons are identity in the reference engine's parse, so NDXR
  vertices are exported in bind-pose space without bone transforms.
- Specular/normal maps and the f22a decal (`pcolNN`) meshes are skipped per
  contract; see `manifest.json` `skipped` for the full list.
