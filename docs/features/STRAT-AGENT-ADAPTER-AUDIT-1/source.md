# STRAT-AGENT-ADAPTER-AUDIT-1: source notes

Source: pingdotgg/t3code @ f17114b2c2a2 (MIT), read 2026-11-23, docs/internals/03_providers.md, "Cross-provider traps and testing" and "Honest capabilities". The checklist is in the roadmap row. Their rule on proof: "Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior." Their replay test kit is packages/provider-testing (replayGate.ts, replayTranscript.ts, about 600 lines).
