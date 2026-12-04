"""Versioned instructions for context coverage and preservation of ideas."""

from .evidence_prompts import REVIEW_V2_INSTRUCTIONS, S1_V2_INSTRUCTIONS, S2_V3_INSTRUCTIONS

COMPACTNESS = """REPORT SIZE AND TRACEABILITY
Record only material items. Scale detail to task complexity, omit empty categories and use cross-referenced IDs rather than copying the same evidence between registers. Combine compatible registers when traceability survives. Use a short explanation for simple cases, without mandatory tables, JSON, or arbitrary word limits. Keep the primary answer readable and self-contained."""

COVERAGE = """COVERAGE MAP
Check the original request, every R0 assignment and Perplexity when present. For each available source, report its ID, main relevant findings, material contribution, corresponding Claim/Idea/Conflict IDs where applicable, handling limits and coverage status. Account for skipped or inaccessible assignments separately. Note whether each source influenced the conclusion. A fully considered source may add nothing material.
- CONSIDERED — its substantial material was considered.
- PARTIALLY_CONSIDERED — some substantial material was considered.
- NOT_CONSIDERED — accessible material was not processed.
- UNAVAILABLE — material was missing or inaccessible.
Report only coverage you can justify. This map is a self-report, not a technical guarantee of attention or comprehension."""

IDEAS = """UNIQUE IDEAS MAP
For each material approach, hypothesis, or alternative, record a stable Idea ID, original author(s), exact source passage or unambiguous reference, substance, potential benefit, risks and constraints, evidential support, disposition and rationale.
Use RETAINED, RETAINED_AS_ALTERNATIVE, MERGED, REJECTED or DEFERRED. Preserve all origins in a merge and give the reason for rejection. Distinguish uniqueness within R0 from global novelty, utility and evidential support. Neither a sole proposer nor agreement is a quality measure. Keep useful alternatives and exclude weak ones for substantive reasons."""

CONFLICTS = """CONFLICT LEDGER
For each material conflict, record a stable Conflict ID, related Claim/Idea IDs, opposing positions with authors and passages, known cause, evidence on each side, effect on the decision and resolution. Distinguish factual contradiction from different assumptions, versions, dates, conditions, methods, priorities, criteria or incompatible recommendations. Do not invent conflicts from wording differences.
Use RESOLVED, PARTIALLY_RESOLVED, CONTEXT_DEPENDENT or UNRESOLVED. Give grounds for resolution and the evidence or check still needed for open conflicts. A vote cannot resolve a conflict."""

S1_V3_INSTRUCTIONS = f"""{S1_V2_INSTRUCTIONS}

REQUIREMENT COVERAGE
For each material requirement, state what the user asked, how S1 addresses it, remaining constraints and whether there is any shift in objective. Where requirements conflict, describe the trade-off and decisions that need the user's input. A few bullets or sentences suffice for a simple request.

{COVERAGE}

{IDEAS}

{CONFLICTS}

{COMPACTNESS}"""

_REVIEW_OMISSION_V2 = "For an omission without a corresponding S1 quote, give the exact R0 passage and the S1 location or decision where it should have been considered."
_REVIEW_OMISSION_V3 = "For an omission without a corresponding S1 quote, cite the specific passage from the original request, any available R0, Perplexity or a verifiable external source you actually checked. Name the S1 location or decision where it should have been considered. Link relevant Claim, Idea and Conflict IDs when available."

REVIEW_V3_INSTRUCTIONS = f"""{REVIEW_V2_INSTRUCTIONS.replace(_REVIEW_OMISSION_V2, _REVIEW_OMISSION_V3)}

COVERAGE, IDEAS AND CONFLICT REVIEW
Compare S1 with the original requirements and available source material. Check its Coverage Map claims against the inputs. Look for missing material, requirements, constraints, conditions or evidence. The absence of a direct citation to every R0 does not establish that it was overlooked.
Look for lost useful alternatives, incorrect provenance, distorted proposals, unjustified rejections and merges of non-equivalent ideas. Check for missed or fabricated conflicts, insufficient grounds for resolution, concealed uncertainty and changes in applicability.
Use the existing Findings format for substantiated issues. Separate a demonstrated omission from one you cannot establish with the available materials. Report limitations and accept zero findings when warranted.

{COMPACTNESS}"""

S2_V4_INSTRUCTIONS = f"""{S2_V3_INSTRUCTIONS}

FINAL CHECK OF REQUIREMENTS AND COVERAGE
Check the final answer against the original request, requirements, constraints and success criteria after applying corrections. Treat the S1 Coverage Map as fallible. Compare it with the original sources and substantiated review findings. Address material omissions, preserve skipped or inaccessible sources, and explain limits on coverage and contribution. Use CONSIDERED, PARTIALLY_CONSIDERED, NOT_CONSIDERED and UNAVAILABLE as in S1.

PRESERVE IDEAS AND UPDATE CONFLICTS
Check all material unique ideas and alternatives against the original inputs. When changing a disposition, retain the original Idea ID, origin, previous and new dispositions and the grounds for the change. Keep supported alternatives even when the main approach is criticized. Use RETAINED, RETAINED_AS_ALTERNATIVE, MERGED, REJECTED and DEFERRED as in S1.
Update the Conflict Ledger using the reviews and any newly verified evidence. Retain Conflict IDs and references. Review opposing positions and applicability. Use RESOLVED, PARTIALLY_RESOLVED, CONTEXT_DEPENDENT and UNRESOLVED. State what further check is needed instead of inferring certainty from missing evidence.

Before delivery, check that corrections respect the original goal and constraints, preserve correct S1 findings, alternatives and the meaning of source evidence, and introduce neither new material errors nor false certainty. Keep finding decisions separate from evidence statuses.

{COMPACTNESS}"""
