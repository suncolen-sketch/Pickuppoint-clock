import subprocess, csv, io, re

def ocr_words(path):
    out = subprocess.check_output(
        ['tesseract', path, 'stdout', '-l', 'chi_sim+chi_tra', '--psm', '6', 'tsv'],
        stderr=subprocess.DEVNULL, text=True)
    words=[]
    for r in csv.DictReader(io.StringIO(out), delimiter='\t'):
        text=(r.get('text') or '').strip()
        if not text:
            continue
        try:
            conf=float(r['conf'])
        except Exception:
            conf=-1
        if conf < 0:
            continue
        words.append({
            'text': text.replace('库','庫'),
            'x': int(float(r['left'])),
            'y': int(float(r['top'])),
            'w': int(float(r['width'])),
            'h': int(float(r['height'])),
        })
    return words

def cx(w):
    return w['x'] + w['w']/2

def cy(w):
    return w['y'] + w['h']/2

def nearby_text(words, y, tol=16):
    line=[w for w in words if abs(w['y']-y)<=tol]
    line.sort(key=lambda w: w['x'])
    return line

def find_phrase(words, phrase):
    # search concatenated nearby chars
    chars=[w for w in words if not re.fullmatch(r'\d+(\.\d+)?%?', w['text'])]
    hits=[]
    for i, start in enumerate(chars):
        buf=''
        group=[]
        for w in chars:
            if w['x'] < start['x']-2:
                continue
            if abs(w['y']-start['y'])>18:
                continue
            if group and w['x'] - (group[-1]['x']+group[-1]['w']) > 40:
                break
            group.append(w)
            buf += w['text']
            if phrase in buf:
                hits.append(group[:])
                break
            if len(buf) > len(phrase)+6:
                break
    return hits

def numbers(words):
    return [w for w in words if re.fullmatch(r'\d+', w['text'])]

def number_below(words, label_words, max_dx=70, max_dy=140):
    if not label_words:
        return None
    lx = sum(cx(w) for w in label_words)/len(label_words)
    ly = max(w['y']+w['h'] for w in label_words)
    cands=[]
    for n in numbers(words):
        if n['y'] < ly-4:
            continue
        if n['y'] - ly > max_dy:
            continue
        if abs(cx(n)-lx) > max_dx:
            continue
        cands.append(n)
    if not cands:
        return None
    cands.sort(key=lambda n: (n['y'], abs(cx(n)-lx)))
    return cands[0]

def classify(path):
    words=ocr_words(path)
    blob=''.join(w['text'] for w in sorted(words, key=lambda w:(w['y'], w['x'])))
    material_hits = find_phrase(words, '今日入庫') or find_phrase(words, '日入庫')
    pdd_label = find_phrase(words, '入庫量')
    pdd_mark = bool(find_phrase(words, '有貨架入庫')) or bool(pdd_label) or bool(find_phrase(words, '入庫量'))
    material_mark = bool(material_hits) or '今日入庫' in blob or '日入庫' in blob
    result={'kind': None, 'ok': False, 'value': None, 'reason': ''}
    if material_mark and not pdd_mark:
        result['kind']='material'
        num=number_below(words, material_hits[0] if material_hits else [])
        if num:
            result['ok']=True
            result['value']=num['text']
            result['reason']='菜鳥中間有今日入庫數字'
        else:
            result['reason']='菜鳥中間未見今日入庫數字'
        return result
    if pdd_mark and not material_mark:
        result['kind']='pdd'
        if pdd_label:
            num=number_below(words, pdd_label[0], max_dx=80)
        else:
            num=None
            nums=numbers(words)
            # first stats row: numbers clustered by y, take the row with most numbers near top stats
            rows=[]
            for n in nums:
                placed=False
                for row in rows:
                    if abs(row[0]['y']-n['y'])<=18:
                        row.append(n)
                        placed=True
                        break
                if not placed:
                    rows.append([n])
            rows=[row for row in rows if len(row)>=2]
            rows.sort(key=lambda row: min(n['y'] for n in row))
            if rows:
                right=max(rows[0], key=cx)
                # right side: center is to the right of the row midpoint
                xs=[cx(n) for n in rows[0]]
                mid=(min(xs)+max(xs))/2
                if cx(right) > mid:
                    num=right
        if num:
            result['ok']=True
            result['value']=num['text']
            result['reason']='拼多多相右手邊有入庫量數字'
        else:
            result['reason']='拼多多相右手邊未見入庫量數字'
        return result
    result['reason']='未能分辨係菜鳥定拼多多'
    return result

if __name__=='__main__':
    import json, sys
    out=[]
    for path in sys.argv[1:]:
        try:
            item=classify(path)
        except Exception as error:
            item={'kind': None, 'ok': False, 'value': None, 'reason': '未能核對相片'}
        item['path']=path
        out.append(item)
    print(json.dumps(out, ensure_ascii=False))
