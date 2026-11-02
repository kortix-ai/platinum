"""Replay retained evidence; an explicit unqualified trial never becomes a PASS or WIN."""
import collections
import hashlib
import json
import pathlib
import sys


def classify(record):
    assert record['schema_version'] == 1
    unqualified = record['result'] == 'not_qualified_no_product_code_shipped'
    gate = record['correctness']['gate']
    if gate == 'PASS':
        assert not unqualified
        return 'PASS'
    assert gate == 'UNQUALIFIED' and unqualified
    assert record['metrics'] == []
    qualification = record['qualification']
    assert qualification['score'] is None
    for flag in ['statistical_win', 'fleet_qualified', 'performance_win',
                 'production_effect_measured', 'guest_execution', 'code_shipped']:
        assert qualification[flag] is False
    release = record['release']
    assert release['state'] == 'no_product_code_release'
    for field in ['pr', 'main_sha', 'receipt']:
        assert field in release and release[field] is None
    return 'UNQUALIFIED'


def replay(root):
    raw = (root / 'research_notes/autoeng-loop/improvement_history.jsonl').read_bytes()
    records = [json.loads(line) for line in raw.splitlines()]
    assert len({record['id'] for record in records}) == len(records)
    classes = collections.Counter()
    cache = {}
    references = 0
    for record in records:
        classes[classify(record)] += 1
        for reference in record['evidence']:
            relative = pathlib.Path(reference['path'])
            assert not relative.is_absolute() and '..' not in relative.parts
            if str(relative) not in cache:
                content = (root / relative).read_bytes()
                cache[str(relative)] = content, json.loads(content)
            content, value = cache[str(relative)]
            assert len(content) == reference['bytes']
            assert hashlib.sha256(content).hexdigest() == reference['sha256']
            for segment in reference['json_pointer'].lstrip('/').split('/') if reference['json_pointer'] else []:
                key = segment.replace('~1', '/').replace('~0', '~')
                value = value[int(key)] if isinstance(value, list) else value[key]
            assert value is not None
            references += 1
    return {'records': len(records), 'record_classes': dict(classes),
            'references': references, 'unique_evidence_files': len(cache),
            'journal_bytes': len(raw), 'journal_sha256': hashlib.sha256(raw).hexdigest()}


if __name__ == '__main__':
    print(json.dumps(replay(pathlib.Path(sys.argv[1]).resolve()), sort_keys=True))
