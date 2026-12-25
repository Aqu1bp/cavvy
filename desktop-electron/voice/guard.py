"""Conservative postprocessing. A rejected edit returns the source for review."""
import re

_NUMBER = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split()
_UNITS = {'min':'minutes','minute':'minutes','mins':'minutes','sec':'seconds','s':'seconds','second':'seconds','secs':'seconds','ms':'milliseconds','millisecond':'milliseconds','pixel':'px','pixels':'px','hr':'hours','hour':'hours'}
_TOKEN = re.compile(r"-?\d+(?:\.\d+)*|[a-z]+(?:'[a-z]+)?|%")
_LITERAL = re.compile(r'\b(?:literally|literal|verbatim|exact (?:phrase|value|string|text)|(?:label|message|title|text|placeholder|caption|error|button) (?:is|to|should be|must read|should say|says))\b',re.I)
_CODE = re.compile(r"`[^`]+`|\"[^\"]+\"|(?<!\w)--[\w-]+|\b[\w/-]+\.[a-zA-Z][\w.]*\b|\b[a-z]+[A-Z]\w*\b")

def _features(text):
    words=_TOKEN.findall(text.lower().replace('’',"'"))
    numbers=[str(_NUMBER.index(w)) if w in _NUMBER else w for w in words if w in _NUMBER or w[0].isdigit() or w.startswith('-')]
    units=[_UNITS.get(w,w) for w in words if w in _UNITS or w in _UNITS.values() or w=='%']
    neg=[w for w in words if w in ('not','never','without','unless','only','cannot') or w.endswith("n't")]
    return numbers,units,neg

def protect(raw,edit):
    def reject(reason):
        return raw,reason
    if not edit.strip(): return reject('empty')
    for token in _CODE.findall(raw):
        if token not in edit: return reject('identifier')
    literal=_LITERAL.search(raw)
    if literal and not edit.lower().rstrip(' .?!').endswith(raw[literal.end():].lower().strip(' .?!')):
        return reject('literal')
    numbers,units,neg=_features(raw)
    new,after,negative=_features(edit)
    # Collapse adjacent stutters, without collapsing separated constraints.
    dedup=re.sub(r"\b(\w+n't|never|not|only|unless|without)\s+\1\b",r"\1",raw,flags=re.I)
    if neg!=negative and _features(dedup)[2]!=negative: return reject('constraint')
    if units!=after and not (numbers!=new and len(units)>=2 and units[-1]==units[-2] and units[:-1]==after):
        return reject('unit')
    if numbers!=new:
        # Permit explicit replacement of the last number only.
        correction=re.search(r'\b(?:sorry|actually|no wait|make that)\b',raw,re.I)
        if not (correction and len(numbers)>=2 and new==numbers[:-2]+numbers[-1:] and
                _features(raw[correction.end():])[0]==numbers[-1:]):
            return reject('number')
    return edit,None
