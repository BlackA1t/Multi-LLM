import hashlib
import json
import sqlite3
from pathlib import Path

from multi_llm.research import ResearchSessionService
from multi_llm.research.coverage_prompts import REVIEW_V3_INSTRUCTIONS, S1_V3_INSTRUCTIONS, S2_V4_INSTRUCTIONS
from multi_llm.research.finalization import S2ReviewInput, build_s2_package
from multi_llm.research.migration import BASE_SCHEMA, CANCELLATION_SCHEMA, PROMPT_PROFILE_SCHEMA, ROSTER_SCHEMA, SKIP_SCHEMA
from multi_llm.research.models import TaskKind
from multi_llm.research.provider_catalog import REVIEWER_PROVIDERS, REVIEWER_PROVIDERS_V2
from multi_llm.research.reviewer import ReviewerS1Reference, build_reviewer_package
from multi_llm.research.synthesis import SynthesisInput, build_s1_package
from tests.research.test_p105b_synthesis import _advance_s1, _upload
from tests.research.test_p105d_finalization import _advance_s2
from tests.research.test_p109b_prompts import _body


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def comparison_packages(*, versions: tuple[int, int, int]):
    fixture = json.loads((Path(__file__).parent / "fixtures" / "p109c_coverage.json").read_text(encoding="utf-8"))
    inputs = []
    for index, (provider, text) in enumerate({**fixture["r0"], "perplexity": fixture["perplexity"]}.items()):
        inputs.append(SynthesisInput(
            index, provider, None, f"task-{provider}", "RECEIVED" if text else "SKIPPED_WITH_REASON",
            f"result-{provider}" if text else None, 1 if text else None, _sha(text) if text else None,
            None if text else "Explicit synthetic skip", text,
        ))
    s1 = build_s1_package(fixture["question"], inputs, template_version=versions[0])
    ref = ReviewerS1Reference("s1", 1, _sha(fixture["s1"]), "s1-package", s1.input_fingerprint, fixture["s1"])
    review = build_reviewer_package(fixture["question"], ref, inputs, template_version=versions[1])
    reviews = []
    for index, provider in enumerate(REVIEWER_PROVIDERS_V2):
        text = fixture["reviews"][provider]
        reviews.append(S2ReviewInput(index, provider, f"task-review-{provider}", f"review-{provider}", 1,
                                     _sha(text), f"review-package-{provider}", text))
    s2 = build_s2_package(fixture["question"], ref, reviews, inputs,
                          roster=REVIEWER_PROVIDERS_V2, template_version=versions[2])
    return (s1, review, s2), fixture


def test_context_rules_and_original_inputs_in_versioned_packages():
    current, fixture = comparison_packages(versions=(3, 3, 4))
    baseline, _ = comparison_packages(versions=(2, 2, 3))
    # Captured by running the builders from d9c7569 on exactly this fixture.
    assert [(package.input_fingerprint, package.package_sha256) for package in baseline] == [
        ("fd540b710823a5536e144a63569a26224b205531905447cc4ff46a08b10c87b2",
         "a4e69777ccda87cfd1eca39b40a1228948357a084cf273666a55963fc2de0cd9"),
        ("58c0669acc4817fab9192a35c2756f25a3274f1fc13e2b258318f3d3205adfed",
         "4284a1cee213db194be1fee765ea75637390eee75718b918ad0717d8800b9608"),
        ("e788a9e9eb68f1c4cf5ac73216454bdefca05e216e007a2e4eb3ea1f3e6b265b",
         "ed42ead79a3b192e9714e709e1422a9fbc8e0801e4006ac284ee6e1bcc7cba30"),
    ]
    assert current == comparison_packages(versions=(3, 3, 4))[0]
    for package, previous, version, instructions in zip(
        current, baseline, (3, 3, 4), (S1_V3_INSTRUCTIONS, REVIEW_V3_INSTRUCTIONS, S2_V4_INSTRUCTIONS), strict=True,
    ):
        body = _body(package)
        assert f"Template version: {version}" in body
        assert instructions in body
        assert "R0 completeness: PARTIAL" in body
        assert package.input_fingerprint != previous.input_fingerprint
        assert fixture["question"] in body and fixture["perplexity"] in body
        assert all(text in body for text in fixture["r0"].values() if text)
        assert all(len(part.encode()) <= 512 * 1024 for part in package.parts)
    assert "PARTIALLY_CONSIDERED" in _body(current[0])
    assert "RETAINED_AS_ALTERNATIVE" in _body(current[0])
    assert "PARTIALLY_RESOLVED" in _body(current[0])
    assert "give the exact R0 passage" not in REVIEW_V3_INSTRUCTIONS
    assert "original request, any available R0, Perplexity or a verifiable external source" in REVIEW_V3_INSTRUCTIONS
    assert "previous and new dispositions" in _body(current[2])
    assert "does not establish whether the claim is true" in _body(current[2])
    assert not any(text in _body(current[1]) for text in fixture["reviews"].values())
    assert all(text in _body(current[2]) for text in fixture["reviews"].values())


def test_schema_five_session_keeps_profile_and_new_session_selects_coverage(tmp_path):
    database = tmp_path / "research.db"
    old_id = "123e4567-e89b-42d3-a456-426614174000"
    with sqlite3.connect(database) as db:
        db.executescript(BASE_SCHEMA + SKIP_SCHEMA + CANCELLATION_SCHEMA + ROSTER_SCHEMA + PROMPT_PROFILE_SCHEMA)
        db.execute("UPDATE schema_identity SET version = 5")
        db.execute(
            """INSERT INTO research_sessions (session_id, question, phase, status, create_idempotency_key,
                                             created_at, updated_at)
               VALUES (?, 'Synthetic old prompt', 'DRAFT', 'ACTIVE', 'old', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)""",
            (old_id,),
        )
        db.execute("INSERT INTO research_reviewer_rosters VALUES (?, 2)", (old_id,))
        db.execute("INSERT INTO research_prompt_profiles VALUES (?, 1)", (old_id,))
    service = ResearchSessionService(database)
    new = service.create(question="Synthetic new prompt", idempotency_key="new")

    def finish(session_id, versions, roster):
        service.start(session_id, expected_revision=0, idempotency_key=f"{session_id}-start")
        for task in service.list_tasks(session_id):
            if task.kind == TaskKind.R0_RESPONSE:
                _upload(service, session_id, task, f"Synthetic R0 {task.provider_id}", f"{session_id}-r0-{task.provider_id}")
        _advance_s1(service, session_id, key=f"{session_id}-advance-s1")
        s1_package = service.s1_package(session_id)
        s1 = next(task for task in service.list_tasks(session_id) if task.kind == TaskKind.S1_SYNTHESIS)
        receipt = _upload(service, session_id, s1, "Synthetic S1", f"{session_id}-upload-s1")
        service.advance(session_id, expected_revision=receipt.session_revision, idempotency_key=f"{session_id}-review")
        reviewer_packages = service.reviewer_packages(session_id)
        assert tuple(package.provider_id for package in reviewer_packages) == roster
        assert {package.template_version for package in reviewer_packages} == {versions[1]}
        assert len({package.package_sha256 for package in reviewer_packages}) == 1
        for task in service.list_tasks(session_id):
            if task.kind == TaskKind.S1_REVIEW:
                _upload(service, session_id, task, f"Synthetic review {task.provider_id}", f"{session_id}-{task.provider_id}")
        _advance_s2(service, session_id, key=f"{session_id}-advance-s2")
        s2_package = service.s2_package(session_id)
        assert (s1_package.template_version, s2_package.template_version) == (versions[0], versions[2])
        assert not s1_package.stale and not s2_package.stale
        return s1_package, reviewer_packages, s2_package

    old_packages = finish(old_id, (2, 2, 3), REVIEWER_PROVIDERS_V2)
    new_id = str(new.session_id)
    new_packages = finish(new_id, (3, 3, 4), REVIEWER_PROVIDERS)
    service = ResearchSessionService(database)
    for session_id, expected in ((old_id, old_packages), (new_id, new_packages)):
        assert (service.s1_package(session_id), service.reviewer_packages(session_id),
                service.s2_package(session_id)) == expected
