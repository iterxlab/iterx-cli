# selection — docs/01-selection.json (Selection 1.3)

> **Preferred route:** do not hand-write this file. `iterx parts add <id> --ref <REF>` (MCP `add_part`) adds a part to selection + netlist + the `选型/` adoption snapshot (which holds the catalog pin table) in one step; `iterx netlist connect <REF.PIN> <REF.PIN> --name <NET>` (MCP `connect_pins`) wires pins with validation. Hand-writing below is the last resort.

```json
{
  "items": [
    { "id": "uno-atmega328p", "instance_id": "U1", "qty": 1, "firmware_board_id": "arduino-uno" },
    { "id": "<part id from iterx parts search>", "sku_id": "<optional sku>", "instance_id": "led1", "qty": 1 }
  ],
  "notes": "optional"
}
```

- Catalog item (`source` omitted or `"catalog"`): `id` = canonical Part id (required), `sku_id` optional purchase/physical variant, `instance_id` stable member identity (unique), `qty` positive integer, optional `board_mounting: "off_board"`, `firmware_board_id`, `simulation_config`, `driver_library`, `protocol_config`.
- Virtual item (`"source": "virtual_design"`): `kind`, `model`, `qty` required; optional `iface`, `power`, `requirements[]`, `pin_groups`, `project_part` (compiled project Part — function pins live here, not in the netlist).
- No `connections`: module relations are derived from `board/netlist.json` (the only wiring truth). `protocol_config` holds protocol facts (`i2c_address`, `baud_rate`, `spi_mode`, …) but no pins — a preferred controller pin goes on the signal in `design/constraints.json` (`preferredPinId`).
- Exactly one core board: matched from its part id, or set `firmware_board_id` explicitly (see `iterx rules firmware`).
- Runtime-owned: `"version": "1.3.0"` and an ISO UTC `updated_at` are required by the desktop's strict schema, but you do not write them — `iterx sync` stamps them (and refreshes `updated_at` when the selection content changes); `iterx check` reports `SELECTION_VERSION_INVALID` / `SELECTION_UPDATED_AT_INVALID` until you do. Never write `selection_mode`. Only the top-level keys shown above plus `layout`/`libraries` are allowed (`SELECTION_FIELD_UNKNOWN`).
- Changing members/qty/instance config changes the selection digest → the netlist is flagged stale (`NETLIST_SOURCE_STALE`); review the netlist then `iterx sync`.
- SKU never decides functional identity or firmware board; names/compatibility text are not proof.
