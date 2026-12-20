import csv, io, subprocess as sp, time, pathlib

def run(*args):
    return sp.check_output(list(map(str,args)), text=True, timeout=10)

def scan():
    run('import','-window','root','/tmp/screen.png')
    run('convert','/tmp/screen.png','-resize','200%','/tmp/ocr.png')
    data=run('tesseract','/tmp/ocr.png','stdout','--psm','11','tsv')
    words=[(r['text'],(int(r['left'])+int(r['width'])//2)//2,(int(r['top'])+int(r['height'])//2)//2) for r in csv.DictReader(io.StringIO(data),delimiter='\t',quoting=csv.QUOTE_NONE) if r['text']]
    print(words[:115])
    return words

def click(x,y):
    run('xdotool','mousemove',x,y,'click','1')
    time.sleep(2)

def word(words,terms):
    for s,x,y in words:
        if s.lower().strip('.,') in terms.split():
            click(x,y)
            return
    raise Exception('Missing '+terms)

def launch():
    app=sp.Popen(['/usr/bin/papyr-app'])
    time.sleep(7)
    run('xdotool','search','--onlyvisible','--name','Papyr','windowsize','100%','100%')
    time.sleep(2)
    word(scan(),'editor')
    time.sleep(5)
    return app

def select():
    click(585,300)
    run('xdotool','key','ctrl+a','ctrl+c')
    time.sleep(1)
    data=run('xclip','-selection','clipboard','-o')
    print('Editor selection:',data[:140])
    assert 'documentclass' in data
    return data

sp.Popen(['openbox'])
time.sleep(1)
app=launch()
scan()
original=select()
run('xdotool','key','ctrl+Home')
run('xdotool','type','--delay','40','% PapyrBetaRecovery')
run('xdotool','key','Return')
time.sleep(1)
click(85,112)
time.sleep(2)
files=list((pathlib.Path.home()/'.local/share/com.papyr.app/tex').glob('*/main.tex'))
assert len(files)==1 and 'PapyrBetaRecovery' in files[0].read_text()
print('Saved to disk')
app.terminate()
app.wait(timeout=10)
app=launch()
assert select().splitlines()==['% PapyrBetaRecovery']+original.splitlines()
print('Recovered exact edited document after restart')
click(662,94)
run('xdotool','key','Tab','Return')
time.sleep(2)
dialog=scan()
assert any('relay' in s.lower() or 'join' in s.lower() for s,x,y in dialog)
print('Secure sharing dialog verified')
relay=next((x,y) for s,x,y in dialog if s.lower()=='relay' and 490<x<1000)
click(790,relay[1]+32)
run('xdotool','key','ctrl+a')
run('xdotool','type','--delay','40','ws://127.0.0.1:8787')
run('xdotool','key','Tab','Return')
time.sleep(12)
owner=scan()
assert any(s.lower() in ('invite','access','owner','synced') for s,x,y in owner)
assert any(f.is_file() and f.stat().st_size for f in pathlib.Path('/tmp/relay-data').rglob('*'))
print('Created a shared room with a live relay')
app.terminate()
