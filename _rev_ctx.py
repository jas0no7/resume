import sys, re, os
f = sys.argv[1]
kws = sys.argv[2:]
WIN = int(os.environ.get('WIN', '420'))
s = open(f, encoding='utf-8', errors='ignore').read()
seen = []
for kw in kws:
    for m in re.finditer(re.escape(kw), s):
        if any(abs(m.start() - x) < WIN // 2 for x in seen):
            continue
        seen.append(m.start())
        print('--- [%s @ %d] ---' % (kw, m.start()))
        print(s[max(0, m.start() - WIN):min(len(s), m.end() + WIN)])
        print()
