from test_server_security import request,find_free_port
import os,json,subprocess,tempfile,time,re,pathlib,concurrent.futures
root=pathlib.Path(__file__).resolve().parents[1]
bin=root/'rust/app/target/release/dish-tracker-server'
fixtures=(root/'scratch/test_server_security.py').read_text().split('# 2.2 Valid login')[-1]
port=find_free_port()
url=f'http://127.0.0.1:{port}/api/'
def launch():
    p=subprocess.Popen([bin],env=dict(os.environ,PORT=str(port),REPO_DIR=tmp),stdout=subprocess.DEVNULL)
    for i in range(60):
        try:
            if request(url+'state')[0]==200:return p
        except OSError:time.sleep(.05)
    raise RuntimeError('startup')
def login(user):
    pw=re.search('"username": "'+user+'", "password": "([^"]+)"',fixtures)[1]
    return json.loads(request(url+'login','POST',dict(username=user,password=pw))[2])['token']
def action(name,expected=200,user='serezha',**kw):
    status,_,body=request(url+('admin/undo' if name.startswith('admin_') else 'state'),'POST',dict(_action=name,_authUser=user,_authToken=tokens[user],**kw))
    if expected is None:return status
    assert status==expected,(name,status)
    if status==200:return json.loads(body)
def state():
    data=json.loads(request(url+'state')[2])
    assert '_rollback' not in data
    return data
with tempfile.TemporaryDirectory() as tmp:
    os.mkdir(tmp+'/public')
    p=launch()
    try:
        tokens={u:login(u) for u in ['serezha','mama']}
        baseline=state()
        action('admin_preview',409)
        action('skip')
        skipped=state()
        action('admin_preview',403,'mama')
        action('admin_restore',403,'mama')
        first=action('admin_preview')
        assert first['to']=='serezha' and first['from']=='mama'
        action('reset')
        action('admin_restore',409,version=first['version'])
        p.terminate();p.wait();p=launch()
        version=action('admin_preview')['version']
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            assert sorted(pool.map(lambda _:action('admin_restore',None,version=version),range(2)))==[200,409]
        assert state()==skipped
        action('admin_restore',version=action('admin_preview')['version'])
        assert state()==baseline
        action('admin_preview',409)
        print('Restore OK')
    finally:
        p.terminate();p.wait()
