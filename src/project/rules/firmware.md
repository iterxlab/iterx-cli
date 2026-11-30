# firmware — src/main.ino + iterx.json firmware

`src/main.ino` must keep all 7 section markers, in order, even when empty:

```cpp
// ===== INCLUDES =====

// ===== DEFINES =====
#define LED_PIN 13

// ===== GLOBALS =====

// ===== DECLARATIONS =====

// ===== SETUP =====
void setup() { pinMode(LED_PIN, OUTPUT); }

// ===== LOOP =====
void loop() { digitalWrite(LED_PIN, HIGH); delay(500); digitalWrite(LED_PIN, LOW); delay(500); }

// ===== FUNCTIONS =====
```

- Use firmware symbols (`#define` in DEFINES) whose values come from the Part's firmware expression for the current board; never guess GPIO from logical-N names or silkscreen. Behaviour code references the symbol, not a literal pin.
- The DEFINES section holds only comments, `#define NAME value` lines and single-line integer/float constants (`constexpr int X = 3;`). Put `enum`, `struct`, arrays and objects in GLOBALS: one other line in DEFINES makes every pin macro unprovable and the desktop check `firmware_pin_consistency` blocks. No `/* */` comments or `#if` anywhere in the file for the same reason.
- Requirement constant binding (`// @iterx-req:`): for any constant in DEFINES or GLOBALS that implements a product-fact parameter in `docs/00-requirement.md` (duration, threshold, count, password, etc.), append `// @iterx-req: <name> [<unit>]` at the end of the same line, where `<name>` matches the requirement fact name verbatim and `[<unit>]` is the constant's unit (omit `[<unit>]` for strings or unitless values), e.g. `#define SAMPLE_INTERVAL_MS 30000UL // @iterx-req: 检测间隔 [ms]`. The host checks these bindings against requirements and preserves them across Blockly round-trips; on mismatch, fix the constant rather than deleting the comment or editing the requirement.
- Companion source and header files under `src/`: local headers (`*.h`, `*.hh`, `*.hpp`, `*.hxx`, `*.tpp`, `*.ipp`) and companion sources (`*.c`, `*.cc`, `*.cpp`, `*.cxx`, `*.S`, `*.s`) placed under `src/` are staged and compiled alongside `src/main.ino`. Double-quoted `#include "local.h"` resolving to an existing header under `src/` is stripped before the third-party dependency gate (`DEPENDENCY_UNDECLARED`). `build/receipt.json` records `companionDigest` alongside `sourceDigest` (`src/main.ino`) so any companion edit invalidates stale flash receipts (`RECEIPT_STALE`). Extra `.ino`/`.pde` files under `src/` are ignored (`SOURCE_FILES_IGNORED`); desktop Blockly derived files (`src/main.blocks.*`, etc.) are ignored automatically.
- A legal pin swap updates netlist + macro in the same change, then rebuild/re-simulate.
- Third-party libraries: only the desktop firmware registry libraries exist (`iterx rules firmware --json` → data.libraries, each pinned to one exact version). `#include` a registry header and run `iterx sync`: it locks that library and its dependency closure into `iterx.json` `firmware.dependencies` (a selection item's `driver_library` is locked the same way). `iterx build`/`check`/`sim run` apply the desktop dependency gate (`DEPENDENCY_UNDECLARED`): unlocked registry headers, excluded libraries (data.excludedLibraries: undetermined/proprietary license, indeterminate configuration, or outside index, e.g. LiquidCrystal_I2C, NewPing), libraries whose architectures exclude the board and headers no toolchain provides are refused; use a listed library or a library-free direct driver (data.directDrivers). Builds see only the locked versions.
- License reminder (non-blocking): license is not a dependency gate — GPL/LGPL libraries in the registry (such as `AccelStepper`, GPL-3.0) lock and compile normally alongside permissive libraries. `iterx build --json` returns `data.licenses` (`items`, `obligations`, `libraryCount`, `gplCount`, `note`) covering the board core and actually linked user libraries (`location=user`). When GPL libraries are used, remind the user that distributing the firmware requires publishing the full firmware source under GPL (no obligation if not distributed); do not block or swap libraries because of license.
- `iterx.json` `firmware` is derived from the selection's core board: `{ schemaVersion:1, boardId, framework:"arduino", backend, fqbn, dependencies[], transport }`. Do not hand-edit; run `iterx sync`.
- Supported board ids: see the list appended below (`iterx rules firmware --json` → data.boards); anything else is `FIRMWARE_BOARD_UNKNOWN`.
- Build with `iterx build`; it writes `build/receipt.json` (`sourceSha256`/`sourceDigest`, `firmwareDigest`, `companionDigest`). `iterx flash` refuses stale receipts (`RECEIPT_STALE`).
- Compile success is not runtime proof: behaviour is proven by `iterx sim run --plan` (SimScenarioPlan, see `iterx rules firmware-simulation`), `iterx verify simulation [--trial]`, or on hardware.
