import hashlib
import json
from pathlib import Path

from multi_llm.research.evidence_prompts import REVIEW_V2_INSTRUCTIONS, S1_V2_INSTRUCTIONS, S2_V3_INSTRUCTIONS
from multi_llm.research.finalization import S2ReviewInput, SkippedReview, build_s2_package
from multi_llm.research.provider_catalog import LEGACY_REVIEWER_PROVIDERS, REVIEWER_PROVIDERS_V2
from multi_llm.research.reviewer import ReviewerS1Reference, build_reviewer_package
from multi_llm.research.synthesis import SynthesisInput, build_s1_package


def _body(package):
    body = "".join(part.split("\n\n", 1)[1] for part in package.parts)
    encoded = body.encode()
    assert len(encoded) == package.total_bytes
    assert hashlib.sha256(encoded).hexdigest() == package.package_sha256
    assert f"Input fingerprint: {package.input_fingerprint}" in body
    return body


def test_evidence_grounded_templates_use_original_sources_and_independent_reviews():
    fixture = json.loads((Path(__file__).parent / "fixtures" / "p109b_evidence.json").read_text(encoding="utf-8"))
    inputs = []
    for index, key in enumerate(("r0_a", "r0_b")):
        content = fixture[key]
        inputs.append(SynthesisInput(index, key, None, f"task-{key}", "RECEIVED", key, 1,
                                     hashlib.sha256(content.encode()).hexdigest(), None, content))
    question = fixture["question"]
    s1 = build_s1_package(question, inputs, template_version=2)
    reference = ReviewerS1Reference("s1", 1, hashlib.sha256(fixture["s1"].encode()).hexdigest(),
                                    "s1-package", s1.input_fingerprint, fixture["s1"])
    review_package = build_reviewer_package(question, reference, inputs, template_version=2)
    reviews = [S2ReviewInput(index, provider, f"task-{provider}", f"review-{provider}", 1,
                             hashlib.sha256(text.encode()).hexdigest(), f"package-{provider}", text)
               for index, (provider, text) in enumerate(zip(REVIEWER_PROVIDERS_V2, fixture["reviews"], strict=True))]
    s2 = build_s2_package(question, reference, reviews, inputs, roster=REVIEWER_PROVIDERS_V2, template_version=3)
    assert s1 == build_s1_package(question, inputs, template_version=2)
    assert review_package == build_reviewer_package(question, reference, inputs, template_version=2)
    assert s2 == build_s2_package(question, reference, reviews, inputs, roster=REVIEWER_PROVIDERS_V2, template_version=3)
    for package, version, instructions in (
        (s1, 2, S1_V2_INSTRUCTIONS), (review_package, 2, REVIEW_V2_INSTRUCTIONS), (s2, 3, S2_V3_INSTRUCTIONS),
    ):
        body = _body(package)
        assert f"Template version: {version}" in body
        assert instructions in body and "R0 completeness: PARTIAL" in body
        assert all(text in body for text in (question, fixture["r0_a"], fixture["r0_b"]))
    assert not any(review.text in _body(review_package) for review in reviews)
    assert all(review.text in _body(s2) for review in reviews)
    assert "does not establish whether the claim is true" in _body(s2)
    assert s1.input_fingerprint != build_s1_package(question, inputs, template_version=1).input_fingerprint
    assert review_package.input_fingerprint != build_reviewer_package(
        question, reference, inputs, template_version=1,
    ).input_fingerprint
    assert s2.input_fingerprint != build_s2_package(
        question, reference, reviews, inputs, roster=REVIEWER_PROVIDERS_V2, template_version=2,
    ).input_fingerprint


def test_historical_package_bytes_match_the_pre_upgrade_builders():
    # Reference fingerprints and package SHA-256 from the P1.0.9A builders.
    question = "Research question"
    s1 = ReviewerS1Reference("s1", 1, "a" * 64, "package", "b" * 64, "S1 text")
    cases = [
        (build_s1_package(question, [], template_version=1),
         "1973180f716f20f10f5beef21b098b2befaf29f1e698fe855f75ea747e1f416d",
         "cef17f98c5c6569e436e1041c9f809186380a4bec57bd0af63ad567c42875dd8"),
        (build_reviewer_package(question, s1, [], template_version=1),
         "3deae8e3e379f8d290cdea10306b3afcad141856c38122fe55ed4edae047dccf",
         "5a663e582207e5da4a7ffbbf3dec1bce1b646e0360548361335af99012b19376"),
    ]
    for version, roster, fingerprint, digest in (
        (1, LEGACY_REVIEWER_PROVIDERS, "542d263a6d4ba84a1535cbaef29f8b0a99c8567c261abe944a43be8650a98efa",
         "a0114b650ca7cd259c002684c80a154c6d862962da2b604aac1bbdbf22574548"),
        (2, REVIEWER_PROVIDERS_V2, "9ceb85f735300845fda0a86184ecd2f127c418a0c4688640301388033210de5f",
         "ef8f2fd8da47034eb3f84916530d995f5af96a0cb4cbe2ade0bbb0e131545856"),
    ):
        reviews = [S2ReviewInput(0, roster[0], "task", "review", 1, "c" * 64, "package", "Review text")]
        skips = [SkippedReview(i, p, p, "explicit skip", "2026-01-01T00:00:00Z") for i, p in enumerate(roster) if i]
        cases.append((build_s2_package(question, s1, reviews, [], skips,
                                       roster=roster, template_version=version), fingerprint, digest))
    for package, fingerprint, digest in cases:
        assert (package.input_fingerprint, package.package_sha256) == (fingerprint, digest)
        _body(package)
