# assembly — V3 Replicad 3D enclosure, mounting, and mechanical relations

3D enclosure and product assembly run through the IterxAI desktop/runtime engine via `iterx assembly`. Missing or failed 3D files never block 2D PCB, firmware build, or electrical simulation. Never hand-edit `design/structure/assembly.json`, `design/structure/parts/*.json`, or `design/mechanical-relations.json` via `iterx project write` (`design/mechanical-relations.json` is a host-managed path and `project write` rejects it with `INSTALLATION_INTENT_MANAGED`) — all three are atomically owned and written by `iterx assembly generate`.

## 1. CLI Workflow (`iterx assembly`)
1. `iterx assembly prepare --json` — check `cadRuntime` readiness and obtain `contextHandle`, `cadFactsDigest`, `version`, live `mechanicalRelations` / `mechanicalRelationsVersion`, adopted modules, and current `enclosureIntent` / `mounting` / `mechanical` status.
2. Query cross-industry standard parts when needed via `iterx assembly standard-parts [--category screw|nut|washer|insert|standoff|extrusion|bracket|bearing|transmission|actuator|piping|electrical|spring|hardware|other] [--query <text>] --json`, `iterx assembly standard-parts --id <family-id> --json` (returns `displayName`, nominal dims, lengths, `holeSpec`, verified `actuatorRatings`, `gearmotorReference`, `geometry`, and set-screw warnings; passing a `shape` id returns candidate family ids), or `iterx assembly standard-parts --motor-selection '<json>' --json` to screen built-in DC gearmotors against rated load/speed/mount criteria.
3. Author intent or physical board mounting when needed via `iterx project write` (`design/enclosure-intent.json`, `design/mounting.json`, or `design/constraints.json#mechanical` ONLY — never `design/mechanical-relations.json`), then re-run `iterx assembly prepare --json` to refresh `contextHandle` and `cadFactsDigest`.
4. Preview the first executable V3 draft: `iterx assembly generate --args-file assembly.json --preview --json` (prepares `codeFiles` into a frozen `codePackage`, validates `design.mechanicalRelations`, and runs real Replicad evaluation + interference/clearance checks without overwriting committed structure).
5. Commit the verified assembly: `iterx assembly generate --args-file assembly.json --json` (host `candidate-installation` atomically persists `design/mechanical-relations.json` and `design/structure/*`). Revert the last committed change with `iterx assembly undo --json`, or inspect/preview candidates via `iterx assembly candidates --json` and `iterx assembly preview-candidate --candidate-id <id> --json`.
6. Inspect, simulate, read, and formally verify: `iterx assembly inspect --json`, `iterx assembly simulate --json`, `iterx assembly installation-choices --json`, `iterx assembly inspect-installation --json`, `iterx assembly read --json`, `iterx verify assembly --json`, and `iterx preview --stage structure`.

## 2. V3 Replicad `cad/**/*.mjs` Contract
- **Entrypoint**: each custom part references a `cad/.../*.mjs` module (`part.geometry = { kind: "cad-code", source: "cad/top-shell.mjs", entrypoint: "build", output: "top-shell", parameters: { ... }, dependencies?: ["./shared.mjs"] }`) exporting:
  `export function build(parameters, facts) { ... }`
  - `parameters`: scalar numbers/strings/booleans from `geometry.parameters`.
  - `facts`: frozen read-only `cadFacts` (complete PCB outline & thickness, module/connector keepout envelopes, clearances, `standardModels[].holeSpec.plasticPilotMm.recommended`). Derive internal cavities from full `facts` envelopes — never shrink modules or move PCB/carrier poses to dodge collisions.
- **Allowed imports ONLY**:
  - `import * as r from 'replicad'`
  - `import { makePrintableThread, makeScrewBoss, makeInsertBoss, cutCounterboreHole, cutClearanceHole } from 'iterx/joints'`
  - Relative package modules `./helper.mjs` (must be listed in both `geometry.dependencies` and `codeFiles`).
  - Dynamic `import()`, Node/DOM/network/filesystem/timers, `Math.random`, and mutable globals are forbidden.
- **Return value**: return one positive-volume Replicad solid `shape`, or `{ shape, frames }` where `frames` is `{ [frameId]: { originMm: [x, y, z], xDirection: [ux, uy, uz], zDirection: [vx, vy, vz] } }` (perpendicular unit vectors; host derives `y` right-handed). Multi-body parts must `.fuse()` into a single solid; cut tools should extend >= 1 mm past walls to avoid coplanar slivers; `.clone()` before reusing a solid consumed by `.translate()`/`.rotate()`/`.mirror()`.
- **Coordinates & angles**: model in part-local `mm`. Replicad `.rotate(deg, center, axis)` takes **degrees** (`rad * 180 / Math.PI`), whereas assembly JSON `rotation` uses **radians** in product space (`X` right, `Y` down, `Z` forward). Whole-part pose belongs to `construction.nodes[]`, never duplicated inside `build()`.
- **V3 `design` + `codeFiles` payload for `iterx assembly generate`**:
  Pass `{ contextHandle, design: { schemaVersion: 3, title, rationale, sizeMm: [w, h, d], materials: [{ id, color: "#rrggbb", roughness, metalness }], modules: [{ ref, placement: { kind: "carrier" } | { kind: "free", positionMm, rotation }, explodeMm }], mechanicalRelations?: { ... }, presentation?: { supportPlane: { originMm, outwardNormal, provenance: { source: "inferred", note } } }, construction: { schemaVersion: 1, nodes: [...] } }, codeFiles: [{ path: "cad/top-shell.mjs", content: "..." }] }`.
  - `construction.nodes[]`: `{ kind: "absolute", part: { id, label, group: "front"|"rear"|"internal", materialId, positionMm, rotation, explodeMm, geometry: { kind: "cad-code", source, entrypoint: "build", output, parameters } }, anchors?: {...} }`, `{ kind: "relative", placement: {...}, part: <cad-code part without positionMm/rotation> }`, or `{ kind: "standard", id, standard: { family, size, lengthMm? }, placement, fastens }` for library screws/nuts/inserts/standoffs.
  - Omit `sha256`, `factsDigest`, and `mechanicalRelationsRef`: `iterx assembly generate` automatically resolves `mechanicalRelationsRef` from `prepare` and invokes `product-cad:prepare-source` with the current `cadFactsDigest`.

## 3. `design/enclosure-intent.json` (written via `iterx project write`)
Captures product posture, viewing direction, real operations, and style constraints (`schemaVersion: 1`):
```json
{
  "schemaVersion": 1,
  "product": { "primaryTask": "Read temperature on desk", "posture": "desktop", "viewingDirection": "front" },
  "operations": [{ "id": "mode-btn", "action": "Switch display mode", "frequency": "occasional", "controlRef": "BTN1" }],
  "mustExpose": ["OLED screen", "USB-C power port"],
  "mustNotBlock": ["DHT22 sensor intake"],
  "assumptions": ["Indoor desk placement"]
}
```
`product.posture`: `"desktop" | "handheld" | "wall" | "wearable" | "vehicle" | "other"`.

## 4. `design/mounting.json` (written via `iterx project write`)
Declares physical socket/header mating (`mates[]`), wire/DuPont harnesses (`harnesses[]`), fasteners (`fasteners[]`), and per-instance mounting (`installations[]`) (`{ "schemaVersion": 1, "mates": [], "fasteners": [], "installations": [], "harnesses": [] }`):
- Only physical interface pairing (`moduleInstanceRef`/`moduleInterfaceId` ↔ `carrierInstanceRef`/`carrierInterfaceId`, `pinMap`, `harnesses`, `evidence`) lives here; electrical nets remain in `board/netlist.json`.
- **Mandatory Pin-Connection & Male-Female Pairing (DRC / Lint enforced)**:
  - Every pinned component (on-board, off-board, or peer-to-peer) and every carrier pin header (`J_*`) MUST declare an explicit physical connection (`direct-solder` in `installations`, direct `mates`, or wire `harnesses`). Missing connections or unpaired carrier headers fail DRC/lint (`PIN_COMPONENT_CONNECTION_MISSING`, `BOARD_CONNECTOR_UNPAIRED`).
  - **Male ↔ Female strictly paired**:
    - Direct plug-in (`mates[]`, with optional `targetKind: "module"` for module-to-module stacking): `pin-header` (male) MUST mate with `pin-socket` (female). Same-gender mating fails with `PIN_MATING_GENDER_MISMATCH`.
    - Off-board / DuPont wire cables (`harnesses[]`): each endpoint `{ instanceRef, interfaceKind, cableEnd }` MUST use the opposite cable end (`pin-header` → `female`, `pin-socket` → `male`, `solder` → `soldered`, `wire-terminal` → `terminal`). E.g. carrier `J_LED1` (`pin-header`) ↔ off-board `LED1` (`pin-header`) uses a `female`↔`female` `dupont-jumper`. Mismatched ends fail with `HARNESS_END_GENDER_MISMATCH`.
- Modules mounted on the PCB/carrier have pose ownership `{ "kind": "carrier" }` (never override carrier-mounted modules with free coordinates).

## 5. `design.mechanicalRelations` → Host-Managed `design/mechanical-relations.json`
Do **NOT** pass `design/mechanical-relations.json` to `iterx project write` (host rejects with `INSTALLATION_INTENT_MANAGED`). Instead, embed `mechanicalRelations` inside `design` when calling `iterx assembly generate`; host `candidate-installation` validates user-locked choices and atomically persists `design/mechanical-relations.json` on adoption:
```json
{
  "schemaVersion": 1,
  "version": 1,
  "units": "mm",
  "angleUnits": "rad",
  "choices": [
    { "id": "lid-joint", "version": 1, "instanceIds": ["bottom-shell", "top-shell"], "methods": ["snap-fit"], "source": { "kind": "ai-proposal", "reference": "tool-less lid closure" } }
  ],
  "relations": [
    { "id": "rel-lid-snap", "choiceId": "lid-joint", "choiceVersion": 1, "kind": "snap-fit", "a": { "instanceId": "bottom-shell", "frameId": "rim" }, "b": { "instanceId": "top-shell", "frameId": "lip" }, "axis": "z", "source": { "kind": "user-design", "reference": "cantilever lip along +/-X walls" } }
  ]
}
```
- **Distinct `source.kind` enums**:
  - `choices[].source.kind`: `"ai-proposal"` when proposed by AI (preserve any existing live choice with `source.kind === "user"` verbatim — never forge `"user"` or delete user-locked choices).
  - `relations[].source.kind`: **MUST** be one of `"user-design" | "library" | "manufacturer" | "measurement"` (never `"ai-proposal"`!).
  - Every relation's `choiceId` + `choiceVersion` + method must match its `choices[]` entry.
- Supported `methods` / `relations[].kind`:
  - Fasteners: `screw-nut`, `screw-insert`, `screw-boss` (with `roles[]` and real pilot/clearance/counterbore holes via `'iterx/joints'` + `facts.standardModels[].holeSpec`; never drive screws into solid unbored material or bury screw heads).
  - Printed & tool-less joints:
    - `printed-thread`: `{ ..., "kind": "printed-thread", "pitchMm": 2.0, "nominalDiameterMm"?: 24, "clearanceMm"?: 0.25, "engagementTurns"?: 2.5, "hand"?: "right" | "left" }` (build real helical thread geometry with `makePrintableThread` from `'iterx/joints'`, never fake smooth cylinders as threads).
    - `snap-fit`: `{ ..., "kind": "snap-fit", "engagementMm"?: { "value": 0.8, "source": { "kind": "user-design", "reference": "..." } } }` (model real cantilever hook + undercut lip in Replicad).
    - `captive`: `{ ..., "kind": "captive", "constrainedAxes"?: ["x", "y", "z"], "allowsTravelAxis"?: "z" }` (e.g. captive button cap or captured nut pocket).
  - Other joints: `fixed`, `bayonet`, `press-fit`, `dovetail`, `adhesive`, `magnetic`, `hinge`, `slider`, `spring` (`springType: "compression" | "extension" | "torsion"`), `custom`.
