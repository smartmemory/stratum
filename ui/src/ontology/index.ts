/**
 * ontology — this app's one seam onto the project ontology pack.
 *
 * Anything here that names a pack type (Project, Module, Lane, Feature, Unit, Seat, Session, Gate, ...) imports it
 * from this module and never declares it. `pack.generated.ts` is rendered by Compose's
 * `lib/ontology/gen-stub.js` from the pack `resolve-pack.mjs` finds (a stub until core
 * ships generated .d.ts and JSON Schemas); `tests/ontology-seam.test.ts` fails when the pack moves under it.
 */
export * from "./pack.generated";
