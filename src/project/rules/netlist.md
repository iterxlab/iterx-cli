# netlist — board/netlist.json (logical connections only)

> **Preferred route:** do not hand-write this file. `iterx parts add <id> --ref <REF>` (MCP `add_part`) adds a part to selection + netlist + the `选型/` adoption snapshot (which holds the catalog pin table) in one step; `iterx netlist connect <REF.PIN> <REF.PIN> --name <NET>` (MCP `connect_pins`) wires pins with validation. Hand-writing below is the last resort.

```json
{
  "version": "2.0.0",
  "components": [
    { "ref": "U1", "model": "Arduino UNO ATmega328P", "kind": "mcu", "catalog_ref": "uno-atmega328p" },
    { "ref": "LED1", "model": "共阴RGB四针灯光模块", "kind": "display", "catalog_ref": "rgb-common-cathode-fourpin-LED-module" }
  ],
  "nets": [
    { "name": "LED_R", "kind": "signal", "pins": ["U1.D13", "LED1.R"] },
    { "name": "GND", "kind": "ground", "pins": ["U1.GND", "LED1.GND"] }
  ]
}
```

- `components[].ref` unique; `model` and `kind` required; `catalog_ref` = selection part id (same identity as `docs/01-selection.json`).
- Each net: unique `name` (and `id` if given), `kind` ∈ power|ground|bus|signal, ≥2 endpoints. No single-ended nets.
- Endpoints are `"<ref>.<Part pin id>"` with a dot (no colon/space); pin ids verbatim from `iterx parts get <id> --facts pins`
  (= the desktop's `connection_pin_ids`). Pin ids differ per Part (`uno-atmega328p` uses `D13`, `A0`, `V5`, `GND`); never assume them from another board.
- Simplest: write `pins: ["U1.D13", "LED1.R"]` (as above). v2 form: `endpoints: [{ id, label, binding?: { componentRef, partPinId } }]` (≥2) — unbound endpoints keep a logical role.
  Hand-written v2 endpoints may omit `id`/`label` (only `binding`, or a `"REF.PIN"` string): `iterx sync` fills them with the desktop's deterministic ids. Never compute ids yourself or import CLI internals.
  The desktop always persists v2 (`serializeNetworkDesignDocument`): writing `pins` is accepted and upgraded on its next write.
- A pin may belong to only one net (otherwise it is a short).
- Only electrical topology: no placement, copper, or geometry. `board/netlist.json` is the only wiring truth; components are instance references only — never write `part_model` or `part_pins` (the desktop write contract rejects them; part identity and pin semantics live in `选型/<part>/part.json`, virtual parts in the selection `project_part`).
- Runtime-owned (omit): `source.selectionDigest` — `iterx sync` computes it.
