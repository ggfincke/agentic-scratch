# python/scratch_agent/evaluate.py
# typed view of a toolkit evaluation of one retained build

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from ._transport import ToolkitError

if TYPE_CHECKING:
    from .build import Artifact


@dataclass(frozen=True)
class Evaluation:
    """The toolkit's acceptance verdict for one exact build, bound to its candidate bytes."""

    evaluation_id: str
    build_id: str
    disposition: str
    candidate_sha256: str
    evidence_sha256: str
    issues: tuple[str, ...]
    # retained result.json artifact ref (path, sha256, byteLength) inside the evidence root
    result_artifact: dict[str, Any] | None
    result: dict[str, Any]

    @property
    def accepted(self) -> bool:
        return self.disposition == 'accepted'

    @classmethod
    def from_result(cls, result: dict[str, Any]) -> 'Evaluation':
        fields = ('evaluationId', 'buildId', 'disposition', 'candidateSha256', 'evidenceSha256')
        missing = [name for name in fields if not isinstance(result.get(name), str)]
        issues = result.get('issues', [])
        if missing or not isinstance(issues, list):
            raise ToolkitError(
                'evaluation.invalid_response',
                f'evaluation response lacks {", ".join(missing) or "issues"}',
                stage='evaluate',
                detail=result,
            )
        artifact = result.get('result')
        return cls(
            evaluation_id=result['evaluationId'],
            build_id=result['buildId'],
            disposition=result['disposition'],
            candidate_sha256=result['candidateSha256'],
            evidence_sha256=result['evidenceSha256'],
            issues=tuple(str(issue) for issue in issues),
            result_artifact=artifact if isinstance(artifact, dict) else None,
            result=result,
        )


def evaluate(artifact: 'Artifact') -> Evaluation:
    """Evaluate a built artifact in its own authoring session; same as `artifact.evaluate()`."""
    return artifact.evaluate()
