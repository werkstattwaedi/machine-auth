---
name: adr
description: Create a new Architecture Decision Record (ADR) under docs/adr/. Use when the user asks to draft or record an ADR for an architectural choice.
---

# Create Architecture Decision Record

Guide the user through capturing context, decision, and consequences for significant architectural choices. Apply this to the decision or topic the user asked about.

## Documentation Location

- **ADR directory**: `docs/adr/`
- **ADR template**: `docs/adr/template.md`
- **Existing ADRs**: `docs/adr/NNNN-*.md`

## Instructions

1. **Understand the Decision**: Clarify the technical decision, problem solved, alternatives considered, and tradeoffs. Ask clarifying questions if unclear.
2. **Gather Context**: Understand motivation, constraints, requirements, and what has been tried before.
3. **Check Related ADRs**: Read relevant existing ADRs in `docs/adr/` to see whether this relates to or supersedes an existing decision.
4. **Draft the ADR**: Follow `docs/adr/template.md` (Title, Status — typically `Proposed` or `Accepted`, Context, Decision, Consequences).
5. **Determine ADR Number**: List existing `docs/adr/[0-9][0-9][0-9][0-9]-*.md` files to pick the next sequential 4-digit number, then write `docs/adr/NNNN-<slug>.md` and update `docs/adr/README.md` if applicable.
