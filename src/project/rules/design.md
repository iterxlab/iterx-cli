# design — design/constraints.json contract

`design/constraints.json` (`{ "version": 2, ... }`, strict top-level keys) holds pin assignment, digital I/O active-level facts, simulation tests, product form, board outline, placement/routing intent, mechanical space, and check exceptions. Omit host-owned fields (`productForm.realization`, and `simulationVerification` when `simulationTests` is present).

## 1. `pinAssignment`
- `board/netlist.json` is the only wiring truth. A signal never stores a network id, endpoint id or the controller pin it currently uses; it names its net by an **anchor** — any bound non-controller pin on that net — plus the controller that serves it. The controller pin is read from the netlist (the endpoint of `controllerRef` on the anchor's net).
- `pinAssignment.signals[]`: `{ "id", "net": { "componentRef", "partPinId" } (or "REF.PIN"), "controllerRef", "function", "direction"?, "candidatePinIds"?, "fixedPinId"?, "preferredPinId"?, "firmwareSymbol"?, "voltage"?, "peripheralGroup"? }`. `id`, anchor+`controllerRef` and `firmwareSymbol` are each unique. The anchor must not be a pin of `controllerRef` itself, and the controller may have only one pin on that net; `firmware_pin_consistency` stays `blocked` while the controller side of the net is unbound.
- Pins passed only to library constructors (e.g. `Adafruit_NeoPixel(n, PIXEL_PIN, ...)`) cannot be auto-proven from `pinMode`/`digitalWrite`: declare them explicitly. Fixed hardware buses (e.g. AVR `Wire` A4/A5, `Serial` D0/D1) omit `firmwareSymbol` and share `peripheralGroup` (`"Wire"`, `"Serial"`). Library-driven SPI CS pins use `function: "GPIO"` without `peripheralGroup`.
- Pin resource ids (`candidatePinIds`, `fixedPinId`, `preferredPinId`, `reservedPinIds`) are `"<ref>/<pin>"` (each URI-encoded), e.g. `"U1/D6"`; omit `candidatePinIds` and the host expands it to every verified controller pin for `function`:
  `{ "version": 2, "pinAssignment": { "signals": [{ "id": "firmware-PIXEL_PIN", "net": { "componentRef": "LED1", "partPinId": "DIN" }, "controllerRef": "U1", "function": "GPIO", "firmwareSymbol": "PIXEL_PIN", "candidatePinIds": ["U1/D6"] }], "reservedPinIds": [] }, "routing": [{ "net": { "componentRef": "LED1", "partPinId": "DIN" }, "maxLengthMm": 40 }] }`
- `routing[]` rules name their net the same way (`net` = a bound pin of that net). Rewiring the controller side never makes these references stale; `iterx parts add <id> --ref <REF> --replace` moves anchors with the part's pins (same pin id, else the one pin with the same function) or fails with `PART_REPLACE_PIN_UNMAPPED`.
- Older projects (version 1, `networkId`/`endpointId`) are upgraded once when the desktop opens them or a local iterx write command / `iterx pull` touches them; signals that cannot be converted are listed in `.iterx/migrations/wiring-v2/unresolved-signals.json` and must be re-declared with the same `id`.
- Allocatable capabilities come strictly from the adopted Part `pins[].allocation` (`firmwareFunctionPins[boardId][function]` first, else `firmwarePins[boardId]`). Restricted pins (`strapping`, `usb`, `console-uart`, `flash-psram`, `onboard`) are avoided automatically unless pinned via `fixedPinId`.

## 2. `digitalInputs` & `digitalOutputs`
- `digitalInputs[]` (required for buttons/switches/digital triggers so simulation creates semantic controls instead of `semantic-control-missing`):
  `{ "id": "btn-start", "contact": { "componentRef": "BTN1", "signalPinId": "1", "referencePinId": "2" }, "activeLevel": "low", "bias": "pull-up", "reference": "ground", "referenceEndpoint": { "componentRef": "U1", "partPinId": "GND" } }`
  - Valid combinations ONLY:
    1. Active-low (`activeLevel: "low"`): `reference: "ground"`, `bias: "pull-up" | "external"`, `referenceEndpoint` bound on the GND net.
    2. Active-high (`activeLevel: "high"`): `reference: "power"`, `bias: "pull-down" | "external"`, `referenceEndpoint` bound on the VCC/power net. For a 3-pin active module (`VCC/GND/OUT`, high when active), set `contact.signalPinId: "OUT"`, `contact.referencePinId: "VCC"`, `bias: "external"`. `signalPinId` must differ from `referencePinId`.
- `digitalOutputs[]` (declares active level from the module datasheet so semantic `on`/`active` assertions work on GPIO-driven buzzers, relays, LEDs):
  `{ "id": "buzzer", "componentRef": "BZ1", "signalPinId": "IO", "activeLevel": "low" }` (`"low"` or `"high"`, unique per `id` and `(componentRef, signalPinId)`).

## 3. `simulationTests`
Author `simulationTests` (`version: 1`); the project transaction compiles it into the causal `simulationVerification` plan with automatic control runs. Before authoring, run `iterx sim facts --json` to read exact observable paths, input controls, displays, and channels; validate drafts read-only via `iterx sim preview-tests --args-file tests.json --json` (writes nothing, runs no simulation); run non-receipt trial simulations via `iterx verify simulation --trial [--test-ids <id,...>] --json` (never overwrites official receipts or touches `.iterx/verification-repeat-failures.json`) before formal `iterx verify simulation --json`:
```json
{
  "version": 1,
  "startup": {
    "waitMs": 1000,
    "expect": [{ "ref": "D1", "path": "display_on", "equals": true, "covers": ["F1"] }]
  },
  "tests": [
    {
      "id": "increment-count",
      "covers": ["F2"],
      "inputs": ["BTN1"],
      "expect": [{ "ref": "D1", "path": "display_text", "contains": "1" }],
      "withinMs": 1000,
      "judge": "after-release",
      "effect": "change"
    }
  ]
}
```
- `tests[]` fields: `{ id, covers?, note?, inputs, expect, withinMs?, judge?, effect?, long_run? }`. Each test runs independently from power-on; earlier `inputs` establish state (replayed in both test and control runs), and the final entry in `inputs` is the stimulus under test (omitted in the control run). Set `long_run: true` (or top-level `long_run: true` in `SimScenarioPlan`) for extended-duration or deep-sleep fast-forward tests.
- `inputs[]` forms: `"BTN1"` (shorthand press, default 100 ms hold / 300 ms gap) | `{ "press": "BTN1", "control"?: "...", "holdMs"?: 100, "thenWaitMs"?: 300, "with"?: ["BTN2"] }` | `{ "set": "S1", "control"?: "temperature", "value": 35, "unit"?: "celsius", "holdMs"?: 500 }` | `{ "wait": 500 }` (in `SimScenarioPlan` wait steps also support `until_serial`) | `{ "serial": "START\n" }` | `{ "ble": [{ "op": "connect" }] }` | `{ "channel": { "ble" | "mqtt" | "uart" | "ir" | "device": ... } }` | `{ "http": {...} }` | `{ "power": "cycle", "offMs"?: 500 }` | `{ "powerOff": "S1", "offMs"?: 500 }`.
  - `channel.device`: `{ "channel": { "device": { "component_ref": "<REF>", "action": "<action>", "args"?: {...} } } }` targets device-specific actions (e.g. BLE peripheral notify/write/set, serial HMI touch, RF send); do not use it for button/keypad/encoder actions already bound as `press`/`release`.
- `expect[]` forms (`{ ref, path, covers?, ... }`, native property path without `props.` prefix):
  - `equals`: exact boolean/number/string (`{ "ref": "LED1", "path": "on", "equals": true }`)
  - `contains`: substring match (`{ "ref": "D1", "path": "display_text", "contains": "READY" }`)
  - `near`: `{ "value": 90, "tolerance": 2, "textLine"?: "unique" | { "after": "<label>" }, "basis": "requirement" | "datasheet" | "quantization", "source": "..." }` (tolerance cap `max(|value|*5%, 2)`)
  - `between`: `{ "min"?: 20, "max"?: 30, "textLine"?: "unique" | { "after": "<label>" }, "basis": "requirement", "source": "<verbatim quote from docs/00-requirement.md>" }`
  - `differsFromControl`: `true` (asserts output differs from the unstimulated control run at the same window, e.g. dynamic animation/canvas) or `sameAsControl: true`
  - Rhythm assertions (`runs` and `changes`, each requires `source` quoting `docs/00-requirement.md`):
    - `runs`: `{ "count"?: <n | {min,max}>, "onMs"?: {min,max}, "gapMs"?: {min,max}, "source": "..." }` on interval-capable outputs (`intervals` path).
    - `changes`: `{ "count"?: <n | {min,max}>, "intervalMs"?: {min,max}, "trend"?: "decreasing"|"increasing"|"nonincreasing"|"nondecreasing", "toleranceMs"?: <ms>, "mergeWithinMs"?: <ms>, "anchor"?: { "kind": "ble-subscribed", "windowMs": <ms> }, "source": "..." }`. `changes.anchor` applies only to `ble.characteristics.<uuid>.notifications` and measures `windowMs` from the first successful subscription of that characteristic in the step (leave room in step duration for connect + subscribe).
  - `observe: true` (record-only, omit `covers`; observe-only plans emit `judged: false` and do not modify or clear the repeat-failure ledger).
- Authoring shorthands (desktop `write_simulation_tests` compiles these into canonical `judge`/`withinMs` and `ref`/`path` before writing `design/constraints.json`; when writing `design/constraints.json` directly via `iterx project write|patch`, use the canonical fields):
  - `timing`: `{ "when": "while-held" | "after-release", "responseMs": <ms> }` for trailing `press`, `set`, or `powerOff` inputs (`while-held`: `responseMs <= holdMs|offMs`; `after-release`: `withinMs = duration + responseMs`). Never mix `timing` with `judge`, `withinMs`, `thenWaitMs`, or trailing `{ "wait" }`.
  - `evidence`: `"screen_text"` (`display_text` with `contains|equals|near|between`), `"screen_change"` (`display_frame_digest` with `differsFromControl|changes`), `"serial_text"` (`serial_text` with `contains`), or `"numeric_value"` (numeric `ref.path` with `equals|near|between`).
- Optional canonical test controls: `withinMs` (evaluation window from start of last input; defaults: press/set `1000`, channel `3000`, power `2000`; do not combine `withinMs` with last-input `thenWaitMs` or trailing `{ "wait" }`), `judge` (`"after-release"` default for buttons, `"while-held"` for hold actions / set / channel), `effect` (`"change"` default, `"none"` when requirement states input must have no effect, e.g. locked state).

## 4. `productForm` & `boardOutline`
- `productForm` (product skeleton driving default board shape and exposed-part placement; explicit `boardOutline`/`placement` takes precedence; omit host-owned `realization`):
  `{ "form": "handheld", "userFace": "top", "boardShape": "rounded-rect", "exposed": [{ "id": "screen", "kind": "display", "componentRefs": ["D1"], "face": "front", "region": "upper-half", "contentOrientation": "landscape" }, { "id": "usb", "kind": "usb", "componentRefs": ["U1"], "face": "edge", "region": "bottom" }], "battery": "off-board" }`
  - `form`: `"wrist" | "handheld" | "desktop" | "box" | "wall" | "sensor-node" | "lamp" | "other"`.
  - `boardShape`: `"rounded-rect" | "rect" | "strip" | "circle"`.
  - `exposed[].kind`: `"display" | "button" | "knob" | "joystick" | "usb" | "charge_port" | "terminal" | "sensor_window" | "antenna" | "indicator"`; `face`: `"front" | "back" | "edge"`; `region`: `"center" | "top" | "bottom" | "left" | "right" | "upper-half" | "lower-half" | "left-half" | "right-half" | "long-side" | "short-side"`.
  - `battery`: `"none" | "off-board" | "off-board-back" | "back"` (`off-board-back` uses `batteryPack: { widthMm, lengthMm, thicknessMm, clearanceMm? }`); optional `mountingHoles`, `multirotor`, `pinBackside`.
- `boardOutline` (target PCB outline in mm; omit host-owned `autoFit` and `provenance`):
  - Rectangle: `{ "shape": "rect", "width": 60, "height": 40, "cornerRadius": 3, "cutouts": [] }`
  - Polygon: `{ "shape": "polygon", "points": [[0, 0], [60, 0], [60, 40], [0, 40]], "cutouts": [] }`
  - `cutouts[]`: `{ "shape": "rect", "x": 5, "y": 5, "width": 10, "height": 6 }` | `{ "shape": "circle", "cx": 30, "cy": 20, "r": 3 }` | `{ "shape": "polygon", "points": [[...], ...] }`.
