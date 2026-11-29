# Diagnostic codes

Every issue cairn reports carries a stable code. Codes are namespaced by severity and phase: `E01xx` = syntax, `E02xx` = view schema, `W05xx` = completeness / best-practice warnings. Gaps in numbering are reserved for future codes — a gap does not mean a code was removed.

Run `cairn explain <CODE>` for the rationale behind any rule (e.g. `cairn explain E0240`).

## JSON output (`cairn validate --format json`)

```json
{
  "file": "my-system.cairn",
  "diagnostics": [
    {
      "code": "E0203",
      "severity": "error",
      "span": { "file": "my-system.cairn", "line": 14, "col": 3, "len": 13 },
      "message": "flow without a label",
      "note": "the `logical` view forbids unlabelled arrows",
      "help": "add a label describing the exchange: `A -> B \"…\"`",
      "fix": { "insert": " \"…\"", "atEndOfLine": true }
    }
  ],
  "summary": { "errors": 1, "warnings": 0 }
}
```

The `span.file` field is set from the CLI argument — `cairn validate <file>`. Every diagnostic with a deterministic fix carries a `fix` entry for tooling.

## Code table

Errors block a build; warnings are printed but do not (unless `--strict` is set).

| Code | Severity | Meaning |
|---|---|---|
| E0000 | error | Internal error: the engine threw outside normal validation. `compile()` returns a layout failure as this code with `svg: null`; `cairn watch` renders any build failure as an SVG error panel rather than leaving a stale diagram |
| E0101–E0104 | error | Syntax / style-value errors |
| E0106 | error | `order:` value is not a whole number ≥ 0 |
| E0109 | error | `offset:` / `label-offset:` is not a pair of whole numbers (`offset: 40, -20`), or `segment-offset:` is not a run number of 1 or more and a whole delta (`segment-offset: 2, -18`) |
| E0110 | error | `size:` is not a pair of whole numbers (`size: 120, 40`) |
| E0111 | error | `side:` is not one of `left`, `top`, `right`, `bottom` |
| E0200 / E0201 | error | Unknown diagram type / element kind (with did-you-mean) |
| E0202 | error | Duplicate identifier (flat ID namespace, shared with business objects) |
| E0203 | error | Flow without a label |
| E0210–E0218 | error | Nesting violations, per view (blocks / actors / layers / modules / servers / app-instances / network-zones / clusters) |
| E0220 / E0221 | error | Unknown flow reference / unknown business-object reference |
| E0222 | error | Business object used outside the logical view (business objects are logical-view only) |
| E0223 | error | Unknown suffix on a flow endpoint — neither a side nor a role (`A.middle -> B`) |
| E0224 | error | Endpoint role without a queue at the other end of the flow (`A.producer -> B`) |
| E0225 | error | A flow's queue endpoint carries both a declared side and a role (`A.producer -> Q.right`) |
| E0228 | error | `side:` on an element that does not take one — only top-level actor groups and externals, in the logical and application views |
| E0227 | error | One flow endpoint names two attachment sides or two roles (`A.top.bottom`) — a side and a role do accumulate (`A.producer.top`) |
| E0226 | error | `size:` on something not drawn as a container — a kind that is not one, or a container kind holding nothing (both are plain boxes sized by their own label) |
| E0240 | error | Infrastructure flow without a protocol (required in this view, even when the label is omitted) |
| W0501 | warning | No actor declared (logical) |
| W0502 | warning | Element without a label (its ID is displayed as-is) |
| W0510 | warning | Isolated element (no incoming or outgoing flow) |
| W0520 | warning | Too dense for a readable slide / page — split the view |
| W0530 | warning | Business object never carried by any flow |
| W0540 | warning | Application system-to-system flow without a protocol (actor flows exempt) |
| W0570 | warning | Declared attachment side the layout could not honor |
| W0571 | warning | Endpoint resolved as a declared id, so its `.side` / `.role` reading was dropped |
| W0572 | warning | An `offset:`, `label-offset:` or `size:` landed something on something else — honored as written, reported rather than repaired |
| W0573 | warning | An `offset:` was limited to keep the element inside its container, or a `segment-offset:` to keep the flow on the element it attaches to |
| W0574 | warning | A `segment-offset:` names a run the flow's route does not have — run numbers renumber when a route gains or loses a turn |
| W0575 | warning | A `size:` ran out of room: shrinking stops once the empty bands between the children are closed. Growing is never limited — a container past its parent makes the parent grow too |

## Exit codes

- `0` — clean, or warnings only
- `1` — errors (or warnings with `--strict`)
- `2` — usage / file problems
