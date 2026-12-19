"""Launch the packaged app through macOS LaunchServices and verify its lifecycle.

Fresh profile, no accounts/Keychain/provider calls. Marionette only observes the
compiled-in integration; it never inserts the product panel or starts its service.
This is an automatic integration check, not visual UX or notarization evidence.
"""
import base64
import json
import os
import plistlib
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse
from uuid import uuid4

from artifacts import check_tree, tree_entries, preserve, sha, write_json
from verify_cli import CLI_APP_CHECKS, CLI_CHECKS, CLI_HEADLESS_CHECKS, Cli, after_quit, bootstrap, browsing_scenarios, cli_page, headless_scenarios, launched_by_run, read_settings_scenarios, start_scenarios, wait_ai_completion, ai_write_scenarios, AI_WRITE_PROMPT, AI_WRITE_HOLD, AI_WRITE_ANSWER, AI_WRITE_PARTIAL, export_page, export_scenarios
from verify_cli import ai_flow_scenarios, ai_flow_request, ai_flow_completion, AI_FLOW_MODELS
from verify_cli import bookmark_scenarios, places_history_scenarios, permissions_scenarios, defaults_scenarios, connections_scenarios, batch1_settings_scenarios, accounts_scenarios
from verify_cli import batch6_password_scenarios, batch5_scenarios, batch4_scenarios, batch2_browser_scenarios, batch3_password_scenarios, batch3_search_network_scenarios, batch3_options_scenarios, native_relaunches
from verify_cli import ai_attach_scenarios, ai_attach_turn, ai_attach_completion
from verify_cli import ai_task_scenarios, ai_task_turn, ai_task_completion, AI_TASK_PAGE, AI_TASK_ANSWERS

HEADLESS_CHECKS = ('headlessLaunch', 'serviceReady', 'panelReady', 'tokenRemovedFromURL', 'unprivilegedPanel',
                   'uiShort', 'uiLong', 'uiMenus', 'uiLocal', 'uiLight420', 'uiDark420', 'uiDark300',
                   'shellControls', 'shellLight', 'shellDark', 'shellCollapsed',
                   'workspaceNewtab', 'workspaceFull', 'workspaceHub', 'workspaceSettings', 'workspacePasswords', 'workspaceMentions', 'workspaceFiles', 'workspaceEdit', 'workspaceCompact', 'workspaceBranch', 'workspaceReasoning', 'workspaceFollowups', 'workspaceModels', 'workspaceAutocompact', 'autoCompactRequests', 'workspaceSearch', 'workspaceSearchtext', 'searchLocal',
                   'pageRead', 'pageReadExclusions', 'taskTabs', 'task_shadow', 'task_select', 'task_frame',
                   'task_hiddenFrame', 'task_frameCoverRejected', 'task_popup', 'task_grouped',
                   'login_listed', 'login_filled', 'login_usable', 'login_secretHidden', 'login_denied', 'login_excluded',
                   'gracefulQuit', 'noRemainingProcesses', 'noRemainingListeners', *CLI_CHECKS, *CLI_HEADLESS_CHECKS)
CAPTURES = ('light-420', 'dark-420', 'dark-300', 'shell-light', 'shell-dark', 'shell-collapsed', 'workspace-newtab', 'workspace-full', 'workspace-hub', 'workspace-settings', 'workspace-passwords', 'workspace-mentions', 'workspace-files', 'workspace-edit', 'workspace-compact', 'workspace-branch', 'workspace-reasoning', 'workspace-followups', 'workspace-models', 'workspace-autocompact', 'workspace-search', 'workspace-searchtext')
# tempfile.mkdtemp(prefix=...) names: one verification run.
RUN_NAME = re.compile(r'beside-app-verification-[A-Za-z0-9_]{1,64}')
# The verifier's prepared profile identity (BesideControl's pref) and service.
IDENTITY = """
  const done = arguments[arguments.length - 1];
  const {setTimeout} = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  const {Beside} = ChromeUtils.importESModule('resource:///modules/Beside.sys.mjs');
  (async () => {
    const deadline = Date.now() + 30000;
    while (!Beside.startup) {
      if (Date.now() > deadline) throw new Error('Beside did not start its service');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    let state = 'ready', origin = null;
    try { origin = (await Beside.startup).origin; }
    catch (error) { state = error?.degraded ? 'degraded' : 'failed'; }
    done({state, origin, browserPid: Services.appinfo.processID, pid: Beside.process?.pid ?? null,
      profileId: Services.prefs.getStringPref('beside.control.profileId', '')});
  })().catch(error => done({error: String(error)}));
"""


def capture_directory(pipeline, run):
    """Where one run's synthetic captures are kept: next to its receipt, not in
    the temporary run folder (macOS may clean that) or the Documents-free profile."""
    return pipeline.work / 'verification-captures' / run


def preserve_captures(pipeline, run, captures):
    """Copy only this run's capture PNGs; a copy that differs from what the
    checks recorded fails the run before any receipt is written."""
    if not RUN_NAME.fullmatch(run) or set(captures) != set(CAPTURES):
        raise RuntimeError('Unexpected verification run or capture set')
    final = capture_directory(pipeline, run)
    final.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(final):
        raise RuntimeError('Captures of this verification run were already preserved')
    staging = final.with_name('.staging-' + run + '-' + uuid4().hex)
    staging.mkdir()
    preserved = {}
    for name, capture in captures.items():
        source, target = Path(capture['path']), staging / (name + '.png')
        if source.is_symlink() or not source.is_file():
            raise RuntimeError('Capture is not a file: ' + name)
        shutil.copyfile(source, target)
        if sha(target) != capture['sha256']:
            raise RuntimeError('Capture changed before it was preserved: ' + name)
        preserved[name] = {**capture, 'path': str(final / (name + '.png'))}
    staging.rename(final)
    return preserved


def headless_inputs(pipeline):
    return {**pipeline.verification_inputs(), 'mode': 'headless-fixture-copy',
            'fixtureEntry': sha(pipeline.b.ROOT / 'build/verify-entry.mjs'),
            'uiProbe': sha(pipeline.b.ROOT / 'browser/check-panel-ui.js'),
            'seed': sha(pipeline.b.ROOT / 'build/seed-panel-fixture.mjs'),
            'shellProbe': sha(pipeline.b.ROOT / 'browser/check-shell-ui.js'),
            'workspaceProbe': sha(pipeline.b.ROOT / 'browser/check-workspace-ui.js')}


def check_headless(pipeline, verify=False):
    if not pipeline.check_distribution(verify)[0]:
        return False, '화면 없는 검증의 앱 입력·파일 기록이 현재와 다름'
    record = pipeline.b.read_json(pipeline.work / 'verify-headless.json')
    if not record or record.get('inputs') != headless_inputs(pipeline):
        return False, '현재 앱의 화면 없는 패널·브라우저·종료 검사 필요'
    if not all(record.get('checks', {}).get(key) is True for key in HEADLESS_CHECKS):
        return False, '화면 없는 앱 검사 항목 미완료'
    captures = record.get('captures', {})
    if set(captures) != set(CAPTURES):
        return False, '패널 캡처 기록 미완료'
    # Every capture of the receipt is this run's preserved copy, not a temporary file or another run's.
    run = record.get('run')
    if not isinstance(run, str) or not RUN_NAME.fullmatch(run):
        return False, '패널 캡처의 실행 기록 없음'
    folder = capture_directory(pipeline, run)
    if folder.is_symlink() or folder.parent.is_symlink():
        return False, '보존된 패널 캡처 위치가 다름'
    for name, capture in captures.items():
        path = folder / (name + '.png')
        if capture.get('path') != str(path) or path.is_symlink() or not path.is_file() or sha(path) != capture.get('sha256'):
            return False, '보존된 패널 캡처 파일이 검사 기록과 다름'
    return True, '화면 없는 실제 앱·패널·브라우저 조작·종료 확인 (아이콘 실행/실계정 별도)'


def auto_compaction_requests(log):
    """What the test model received during the panel's automatic compaction check.

    A stopped summary, a summary then the one answer (with the app's instructions
    and tools, the summary and the new question, without the summarized first
    turn), and a refused summary with nothing sent after it. No summary request
    carries the question it was made for, and no request ever carried the whole
    history the summaries replaced.
    """
    summaries = [entry for entry in log if entry['kind'] == 'summary']
    answers = [entry for entry in log if entry['kind'] == 'answer']
    return (len(log) == 4 and len(summaries) == 3 and [entry['fail'] for entry in summaries] == [False, False, True]
            and all(entry['first'] and not entry['question'] for entry in summaries)
            and len(answers) == 1 and log[2] is answers[0] and answers[0]['summary'] and answers[0]['question']
            and not answers[0]['first'] and answers[0]['system'] and answers[0]['tools'] > 0)


def listening(port):
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=.3):
            return True
    except OSError:
        return False


def processes():
    # C locale: lstart has one format (verify_cli.launched_by_run reads it).
    output = subprocess.run(['/bin/ps', '-axo', 'pid=,ppid=,lstart=,command='], env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'},
                            check=True, capture_output=True, text=True).stdout
    result = {}
    for line in output.splitlines():
        fields = line.split(None, 7)
        if len(fields) == 8:
            result[int(fields[0])] = {'parent': int(fields[1]), 'started': ' '.join(fields[2:7]), 'command': fields[7]}
    return result


def descendants(snapshot, roots):
    found = set(roots)
    while True:
        expanded = found | {pid for pid, value in snapshot.items() if value['parent'] in found}
        if expanded == found:
            return {pid: snapshot[pid] for pid in found if pid in snapshot}
        found = expanded


def still_running(tracked):
    current = processes()
    return {pid: record for pid, record in tracked.items()
            if pid in current and current[pid]['started'] == record['started']
            and current[pid]['command'] == record['command']}


class AIWriteFixture:
    """Two explicitly marked requests on the existing keyless loopback model.

    The held stream flushes one chunk, then waits for verifier cleanup (20s
    maximum). Stop is sent only after both this event and the GUI partial.
    No delayed natural completion can be mistaken for a successful stop.
    """
    def __init__(self):
        self.started, self.release, self.finished = threading.Event(), threading.Event(), threading.Event()
        self.lock = threading.Lock()
        self.requests, self.gate_timed_out = [], False

    def snapshot(self):
        with self.lock:
            return {'requests': self.requests[:], 'count': len(self.requests), 'firstChunk': self.started.is_set(),
                    'gateReleased': self.release.is_set(), 'gateTimedOut': self.gate_timed_out, 'handlerFinished': self.finished.is_set()}

    def respond(self, handler, payload):
        messages = payload.get('messages') or []
        last = messages[-1] if messages else {}
        content = last.get('content')
        if isinstance(content, list):
            content = ''.join(row.get('text', '') for row in content if row.get('type') == 'text')
        if last.get('role') != 'user' or content not in (AI_WRITE_PROMPT, AI_WRITE_HOLD):
            return False  # Existing workspace requests keep their exact handler.
        if payload.get('model') != 'beside-fixture':
            handler.send_error(400)
            return True
        held = content == AI_WRITE_HOLD
        with self.lock:
            self.requests.append('hold' if held else 'answer')
        handler.send_response(200)
        handler.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        handler.end_headers()
        chunk = {'id': 'cli-write-fixture', 'object': 'chat.completion.chunk', 'created': 1, 'model': payload['model'],
                 'choices': [{'index': 0, 'delta': {'content': AI_WRITE_PARTIAL if held else AI_WRITE_ANSWER}, 'finish_reason': None}]}
        try:
            handler.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
            handler.wfile.flush()
            if held:
                self.started.set()
                if not self.release.wait(20):
                    with self.lock:
                        self.gate_timed_out = True
                # No final answer, even at the safety deadline. Only CLI stop
                # may satisfy the required interrupted result before release.
            else:
                chunk['choices'] = [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]
                handler.wfile.write(('data: ' + json.dumps(chunk) + '\n\ndata: [DONE]\n\n').encode())
                handler.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            if held:
                self.finished.set()
        return True


class AITaskFixture:
    """Existing loopback model, five runs and bounded tool rounds/hold gates."""
    def __init__(self):
        self.lock=threading.Lock()
        self.starts, self.rounds, self.completions=[],[],[]
        self.gate_timed_out=False
        self.gates={key:{name:threading.Event() for name in ('started','release','finished')} for key in ('wait','stop')}

    def snapshot(self):
        with self.lock:
            return {'starts':self.starts[:], 'rounds':self.rounds[:], 'completions':self.completions[:],
                    'gateTimedOut':self.gate_timed_out,
                    'gates':{key:{name:event.is_set() for name,event in gate.items()} for key,gate in self.gates.items()}}

    def respond(self,handler,payload,url):
        key,tail=ai_task_turn(payload)
        if key is None: return False
        gate=self.gates.get(key)
        with self.lock:
            if not any(row.get('role')=='tool' for row in tail): self.starts.append(key)
        if key=='error':
            body=b'{"error":{"message":"M1 synthetic model failure","type":"invalid_request_error"}}'
            handler.send_response(400); handler.send_header('Content-Type','application/json')
            handler.send_header('Content-Length',str(len(body))); handler.end_headers(); handler.wfile.write(body)
            return True
        if gate:
            delta,finish={'content':'M1 held partial'},'stop'
        else:
            delta,finish,record=ai_task_completion(key,tail,url)
            with self.lock:
                self.rounds.append(record)
                if record['matched']: self.completions.append(key)
        handler.send_response(200); handler.send_header('Content-Type','text/event-stream; charset=utf-8'); handler.end_headers()
        chunk={'id':'m1-task-fixture','object':'chat.completion.chunk','created':1,'model':payload['model'],
               'choices':[{'index':0,'delta':delta,'finish_reason':None}]}
        def send():
            handler.wfile.write(('data: '+json.dumps(chunk)+'\n\n').encode()); handler.wfile.flush()
        try:
            send()
            if gate:
                gate['started'].set()
                if not gate['release'].wait(20):
                    with self.lock: self.gate_timed_out=True
                if key=='stop': return True
                # The final content replaces nothing: stream a suffix so the
                # receipt is the concatenation of the observed partial chunks.
                chunk['choices']=[{'index':0,'delta':{'content':' completed'},'finish_reason':None}]; send()
            chunk['choices']=[{'index':0,'delta':{},'finish_reason':finish}]; send()
            handler.wfile.write(b'data: [DONE]\n\n'); handler.wfile.flush()
        except (BrokenPipeError,ConnectionResetError):
            pass
        finally:
            if gate: gate['finished'].set()
        return True


class AIFlowFixture:
    """Finite loopback gates; captures only synthetic fixture payloads."""
    def __init__(self):
        self.lock=threading.Lock();self.starts=[];self.rounds=[];self.payloads=[];self.gate_timed_out=False
        self.gates={key:{name:threading.Event() for name in ('started','release','finished')} for key in ('main','hold','guihold','summary_ok','summary_stop')}
    def snapshot(self):
        with self.lock:return dict(starts=self.starts[:],rounds=self.rounds[:],payloads=self.payloads[:],gateTimedOut=self.gate_timed_out,
            gates={key:{name:ev.is_set() for name,ev in gate.items()} for key,gate in self.gates.items()})
    def release_all(self):
        for gate in self.gates.values():gate['release'].set()
    def respond(self,handler,payload,origin):
        key,tail,text=ai_flow_request(payload)
        if key is None:return False
        summary=key=='summary'
        gatekey=('summary_stop' if 'M3_SUMMARY_STOP' in text else 'summary_ok') if summary else key
        gate=self.gates.get(gatekey) if not any(row.get('role')=='tool' for row in tail) or summary else None
        failure=summary and 'M3_SUMMARY_FAIL' in text
        if failure:gate=None
        with self.lock:
            self.payloads.append(payload)
            if not summary and key!='steer' and not any(row.get('role')=='tool' for row in tail):self.starts.append(key)
        try:
            if gate:
                gate['started'].set()
                if not gate['release'].wait(60):
                    with self.lock:self.gate_timed_out=True
            if failure:
                body=b'{"error":{"message":"M3 synthetic summary failure"}}'
                handler.send_response(400);handler.send_header('Content-Type','application/json');handler.send_header('Content-Length',str(len(body)))
                handler.end_headers();handler.wfile.write(body);return True
            delta,finish,record=ai_flow_completion(payload,origin)
            with self.lock:self.rounds.append(record)
            handler.send_response(200);handler.send_header('Content-Type','text/event-stream');handler.end_headers()
            chunk={'id':'m3-flow','object':'chat.completion.chunk','created':1,'model':payload['model'],
              'choices':[{'index':0,'delta':delta,'finish_reason':None}]}
            handler.wfile.write(('data: '+json.dumps(chunk)+'\n\n').encode());handler.wfile.flush()
            chunk['choices']=[{'index':0,'delta':{},'finish_reason':finish}]
            handler.wfile.write(('data: '+json.dumps(chunk)+'\n\ndata: [DONE]\n\n').encode());handler.wfile.flush()
        except (BrokenPipeError,ConnectionResetError):pass
        finally:
            if gate:gate['finished'].set()
        return True


class AIAttachFixture:
    """Finite actual attachment observations; run starts are separate from tool rounds."""
    def __init__(self):
        self.lock=threading.Lock();self.starts=[];self.rounds=[];self.completions=[];self.gate_timed_out=False
        self.started=threading.Event();self.release=threading.Event();self.finished=threading.Event()
    def snapshot(self):
        with self.lock:
            return dict(starts=self.starts[:],rounds=self.rounds[:],completions=self.completions[:],gateTimedOut=self.gate_timed_out)
    def respond(self,handler,payload,origin):
        key,history,tail=ai_attach_turn(payload)
        if key is None:return False
        initial=not any(row.get('role')=='tool' for row in tail)
        with self.lock:
            if initial:self.starts.append(key)
        held=key=='stale' and initial
        try:
            if held:
                self.started.set()
                if not self.release.wait(15):
                    with self.lock:self.gate_timed_out=True
            delta,finish,record=ai_attach_completion(payload,origin)
            with self.lock:
                self.rounds.append(record)
                if record['matched']:self.completions.append(key)
            handler.send_response(200);handler.send_header('Content-Type','text/event-stream');handler.end_headers()
            chunk={'id':'m2-attachment','object':'chat.completion.chunk','created':1,'model':payload['model'],
                   'choices':[{'index':0,'delta':delta,'finish_reason':None}]}
            handler.wfile.write(('data: '+json.dumps(chunk)+'\n\n').encode());handler.wfile.flush()
            chunk['choices']=[{'index':0,'delta':{},'finish_reason':finish}]
            handler.wfile.write(('data: '+json.dumps(chunk)+'\n\ndata: [DONE]\n\n').encode());handler.wfile.flush()
        except (BrokenPipeError,ConnectionResetError):pass
        finally:
            if held:self.finished.set()
        return True


def panel_auth_matches(panel, synthetic_auth):
    # An enabled synthetic login is not native Keychain access. Keep the old
    # disabled-login requirement for the ordinary verification profile.
    return (panel.get('keychainDisabled') is False and panel.get('loginEnabled') is True
            and panel.get('authState') == 'disconnected' and panel.get('authProfiles') == 0
            if synthetic_auth else panel.get('keychainDisabled') is True)


class AccountFixture:
    """Verifier-only control of synthetic OAuth completion, never credentials."""
    def __init__(self):
        self.lock = threading.Lock()
        self.sequence = 0
        self.completed = set()
        self.counts = dict(start=0, open=0, catalog=0, revoke=0, result=0)

    def complete(self, sequence):
        with self.lock:
            if not 0 < sequence <= self.sequence: raise ValueError('Unknown owned OAuth flow')
            self.completed.add(sequence)

    def snapshot(self):
        with self.lock:
            return dict(sequence=self.sequence, completed=sorted(self.completed), counts=dict(self.counts))

    def answer(self, path):
        with self.lock:
            operation = path.removeprefix('/verify-auth/')
            if operation in ('start', 'open', 'catalog', 'revoke'):
                self.counts[operation] += 1
                if operation == 'start': self.sequence += 1
                return dict(sequence=self.sequence) if operation == 'start' else dict(ok=True)
            if re.fullmatch(r'result/[1-9][0-9]{0,2}', operation):
                sequence = int(operation.split('/')[1])
                if sequence <= self.sequence:
                    self.counts['result'] += 1
                    return dict(complete=sequence in self.completed)
        raise ValueError('Unknown verification auth operation')

    def respond(self, handler):
        # The explicit app-entry fixture sends no body, bearer token or URL.
        if handler.headers.get('Authorization') or handler.headers.get('Content-Length', '0') != '0':
            handler.send_error(400); return
        try: body = json.dumps(self.answer(handler.path)).encode()
        except ValueError: handler.send_error(404); return
        handler.send_response(200); handler.send_header('Content-Type', 'application/json')
        handler.send_header('Content-Length', str(len(body))); handler.end_headers()
        try: handler.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError): pass


class ExportFixture:
    """Finite attachment responses; only first/cancel are held at an explicit body gate."""
    def __init__(self):
        self.gates={k:{'started':threading.Event(),'advance':threading.Event(),'release':threading.Event(),'finished':threading.Event()} for k in ('first','cancel','broken','pause','retry')}
        self.requests=[]
        self.ranges=[]
        self.timed_out=False

    @staticmethod
    def body(key):
        return (('M4A_DOWNLOAD_'+key+'\n')*(65536 if key in ('pause','retry') else 4096)).encode()

    def started(self,key):
        return self.gates[key]['started'].is_set()

    def release(self,key):
        self.gates[key]['advance'].set()
        self.gates[key]['release'].set()

    def advance(self,key):
        self.gates[key]['advance'].set()

    def release_all(self):
        for gate in self.gates.values():gate['advance'].set();gate['release'].set()

    def rearm(self,key):
        if key not in ('pause','retry') or not self.gates[key]['finished'].is_set():raise ValueError('Transfer still active')
        self.gates[key]={n:threading.Event() for n in ('started','advance','release','finished')}

    def snapshot(self):
        return {'requests':list(self.requests),'ranges':list(self.ranges),'timedOut':self.timed_out,
                'gates':{k:{n:e.is_set() for n,e in g.items()} for k,g in self.gates.items()}}

    def respond(self,handler,key):
        if key not in ('first','second','cancel','broken','private','pause','retry'):
            handler.send_error(404);return
        body=self.body(key);gate=self.gates.get(key);self.requests.append(key)
        # nsHttpTransaction::Close checks a short Content-Length as a partial
        # transfer only for HTTP/1.1+. HTTP/1.0 EOF can be a successful download.
        if key=='broken':handler.protocol_version='HTTP/1.1';handler.close_connection=True
        offset=0;partial=key in ('pause','retry')
        if partial:
            value=handler.headers.get('Range')
            if value:
                match=re.fullmatch(r'bytes=(\d+)-',value)
                if not match or int(match[1])>=len(body):handler.send_error(416);return
                offset=int(match[1])
            self.ranges.append(dict(key=key,offset=offset));handler.protocol_version='HTTP/1.1';handler.close_connection=True
        handler.send_response(206 if offset else 200);handler.send_header('Content-Type','application/octet-stream')
        if partial:
            handler.send_header('Accept-Ranges','bytes');handler.send_header('ETag','"batch1-'+key+'"')
            handler.send_header('Connection','close')
            if offset:handler.send_header('Content-Range',f'bytes {offset}-{len(body)-1}/{len(body)}')
        handler.send_header('Content-Disposition','attachment; filename="M4A export.bin"')
        if key=='broken':handler.send_header('Connection','close')
        handler.send_header('Content-Length',str(len(body)-offset));handler.end_headers()
        try:
            chunk=32768 if partial else 4096
            handler.wfile.write(body[offset:offset+chunk]);handler.wfile.flush()
            if gate:
                gate['started'].set()
                if partial:
                    # First establish the native nsITransfer. A later data chunk
                    # then supplies its progress event; never infer progress from
                    # bytes buffered before the transfer callback was attached.
                    if not gate['advance'].wait(25):self.timed_out=True;return
                    end=min(len(body),offset+chunk+262144)
                    handler.wfile.write(body[offset+chunk:end]);handler.wfile.flush()
                    chunk=end-offset
                if not gate['release'].wait(25):self.timed_out=True;return
            if key!='broken':handler.wfile.write(body[offset+chunk:]);handler.wfile.flush()
        except (BrokenPipeError,ConnectionResetError):pass
        finally:
            if gate:gate['finished'].set()


def prepare_fixture_copy(app, original, entry, expected_hash):
    # Only the private headless clone gets synthetic credentials and models.
    # Re-sign only the outer bundle and require every other file to match.
    target = 'Contents/Resources/beside/src/app-entry.mjs'
    executable = 'Contents/MacOS/' + plistlib.loads((app / 'Contents/Info.plist').read_bytes())['CFBundleExecutable']
    if sha(entry) != expected_hash or (app / target).is_symlink():
        raise RuntimeError('Invalid verifier entry')
    shutil.copyfile(entry, app / target)
    subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', str(app)], check=True)
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', '--verbose=2', str(app)], check=True)
    actual = tree_entries(app)
    changed = {name for name in actual.keys() | original.keys() if actual.get(name) != original.get(name)}
    if (actual.keys() != original.keys() or actual[target].get('sha256') != expected_hash or
            changed - {target, executable, 'Contents/_CodeSignature/CodeResources'}):
        raise RuntimeError('Unexpected change in verifier bundle')
    return actual


def isolate_credentials(profile):
    # The real helper must acquire a regular lock file before any Keychain
    # access. Directories at both paths force storage_unavailable in this
    # disposable profile, including on restart, without changing the app.
    root = profile / 'beside/sessions/auth'
    root.mkdir(parents=True, mode=0o700)
    for name in ('vault.lock', 'connections.lock'):
        (root / name).mkdir(mode=0o700)


def verify(pipeline, headless=False):
    b = pipeline.b
    # App inputs already bind the upstream recipes and build receipt. Verify the
    # actual executable bundle here, without re-reading the entire source tree.
    if not b.evaluate('verify-distribution', True)[0]:
        raise RuntimeError('App verification requires distribution verification of the signed app')
    current_inputs = lambda: headless_inputs(pipeline) if headless else pipeline.verification_inputs()
    inputs = current_inputs()
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', '--verbose=2', str(pipeline.app)], check=True)
    sys.path.insert(0, str(b.ROOT / 'browser'))
    from marionette_client import MarionetteClient
    # A repository inside Documents must not make the test request access to
    # personal Documents. Keep the app copy and all test data in the
    # user's normal temporary directory; never grant or alter TCC permissions.
    run = Path(tempfile.mkdtemp(prefix='beside-app-verification-'))
    app = run / 'Beside.app'
    subprocess.run(['/bin/cp', '-cR', str(pipeline.app), str(app)], check=True)
    expected_entries = b.read_json(pipeline.work / 'app.json')['entries']
    if not check_tree(app, expected_entries, True):
        raise RuntimeError('Verification app copy differs from the signed artifact')
    profile = run / 'profile'
    profile.mkdir(parents=True, mode=0o700)
    if headless:
        expected_entries = prepare_fixture_copy(app, expected_entries, b.ROOT / 'build/verify-entry.mjs', inputs['fixtureEntry'])
    else:
        isolate_credentials(profile)
    for directory in ('home', 'tmp', 'cli-home'):
        (run / directory).mkdir(mode=0o700)
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    prefs = {'marionette.port': port, 'remote.log.level': 'Trace',
             'devtools.console.stdout.chrome': True, 'network.proxy.type': 0, 'print.prefer_system_dialog': False, 'print.always_print_silent': False,
             'browser.shell.checkDefaultBrowser': False, 'browser.aboutwelcome.enabled': False,
             'browser.startup.page': 0, 'browser.startup.homepage': 'about:blank',
             'browser.newtabpage.enabled': True, 'browser.startup.homepage_override.mstone': 'ignore'}
    user_js = lambda values: '\n'.join(f'user_pref({json.dumps(k)}, {json.dumps(v)});' for k, v in values.items()) + '\n'
    (profile / 'user.js').write_text(user_js(prefs))
    client = launched_process = None
    launch_scope = None  # verify-app: what `app start` of this run may have launched (launched_by_run).
    extras = []  # Other dedicated profiles verify-headless starts for the CLI checks.
    instance = cli = None

    def launch(name, broken=False):
        """verify-headless: one more dedicated profile, started like the first one."""
        directory = run / name
        directory.mkdir(mode=0o700, exist_ok=True)  # A restart reuses the same profile.
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            extra_port = probe.getsockname()[1]
        (directory / 'user.js').write_text(user_js({**prefs, 'marionette.port': extra_port}))
        if broken:
            # The existing verification model fixture, made invalid: the service's
            # startup fails in its own code and the parent takes its degraded path.
            sessions = directory / 'beside/sessions'
            sessions.mkdir(parents=True, mode=0o700, exist_ok=True)
            (sessions / 'verify-model.json').write_text('{"baseUrl": ')
        with (run / (name + '-browser.log')).open('ab') as output:
            process = subprocess.Popen([str(app / 'Contents/MacOS' / info['CFBundleExecutable']), '--headless', '--no-remote',
                                        '--profile', str(directory), '--marionette', '--remote-allow-system-access', 'about:blank'],
                                       env=env, stdout=output, stderr=subprocess.STDOUT)
        handle = {'name': name, 'process': process, 'port': extra_port, 'servicePort': None, 'client': None}
        extras.append(handle)
        deadline = time.monotonic() + 60
        while handle['client'] is None:
            tracked.update(descendants(processes(), [process.pid]))
            if process.poll() is not None:
                raise RuntimeError(name + ' exited before its verification listener was ready')
            if time.monotonic() > deadline:
                raise RuntimeError(name + ' did not open its verification listener')
            if listening(extra_port):
                try:
                    handle['client'] = MarionetteClient.connect(extra_port, timeout=5)
                except (ConnectionResetError, ConnectionRefusedError, TimeoutError):
                    pass
            time.sleep(.2)
        connection = handle['client']
        connection.socket.settimeout(60)
        # A dialog (the quit warning of verify_cli.quit_through_cli) is left to
        # the verifier's explicit answer, never handled by Marionette itself.
        connection.request('WebDriver:NewSession', {'unhandledPromptBehavior': 'ignore'})
        connection.request('Marionette:SetContext', {'value': 'chrome'})
        connection.request('WebDriver:SetTimeouts', {'script': 40000})
        identity = connection.execute(IDENTITY, asynchronous=True)
        parent = processes().get(identity.get('browserPid'), {}).get('command', '')
        # The listener must belong to this profile's browser of the copied app, not another Beside.
        if identity.get('error') or not identity.get('pid') or str(directory) not in parent or str(app) not in parent:
            raise RuntimeError(name + ' did not report its own browser and service: ' + str(identity))
        tracked.update(descendants(processes(), [process.pid, identity['browserPid'], identity['pid']]))
        if identity['state'] == 'ready':
            parsed = urlparse(identity.get('origin') or '')
            if parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or not parsed.port:
                raise RuntimeError(name + ' service did not use a loopback listener')
            handle['servicePort'] = parsed.port
        handle.update(pid=identity['pid'], browserPid=identity['browserPid'], profileId=identity['profileId'], state=identity['state'])
        return handle

    def quit(handle, request=True):
        """Normal quit of one extra profile; True when its processes and listeners are gone.
        request=False: the quit was asked another way (the CLI); only wait for it."""
        own = descendants(processes(), [handle['process'].pid, handle['browserPid']])
        ports = [value for value in (handle['port'], handle['servicePort']) if value]
        if request:
            handle['client'].request('Marionette:Quit', {'flags': ['eAttemptQuit']})
        handle['client'].close()
        handle['client'] = None
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and (still_running(own) or any(map(listening, ports))):
            handle['process'].poll()
            time.sleep(.2)
        handle['process'].poll()
        return not still_running(own) and not any(map(listening, ports))

    def restart_owner(handle, begin):
        """Attach to this copy's native relaunch; never start another app ourselves."""
        directory = run / handle['name']
        executable = app / 'Contents/MacOS' / info['CFBundleExecutable']
        since = time.time()
        before = processes()
        previous_pid, previous_service = handle['browserPid'], handle['pid']
        waiting = begin()
        handle['client'].close()
        handle['client'] = None
        try:
            deadline = time.monotonic() + 60
            while handle['process'].poll() is None:
                tracked.update(native_relaunches(processes(), executable, before, since))
                if time.monotonic() > deadline:
                    raise RuntimeError('Native restart did not end the original owned process')
                time.sleep(.1)
            result = waiting.finish('app restart')
            owner = result['instance']
            snapshot = processes()
            relaunched = native_relaunches(snapshot, executable, before, since)
            # Register exact-copy processes for cleanup before any new command.
            tracked.update(relaunched)
            if (owner['browserPid'] == previous_pid or owner['pid'] == previous_service
                    or owner['browserPid'] not in relaunched or owner['pid'] not in relaunched
                    or owner['profileId'] != handle['profileId']
                    or previous_pid in snapshot or previous_service in snapshot):
                raise RuntimeError('Native restart did not report the exact owned app/profile')
            tracked.update(descendants(snapshot, [owner['browserPid'], owner['pid']]))
            connection = MarionetteClient.connect(handle['port'], timeout=10)
            handle['client'] = connection
            connection.socket.settimeout(60)
            connection.request('WebDriver:NewSession', {'unhandledPromptBehavior': 'ignore'})
            connection.request('Marionette:SetContext', {'value': 'chrome'})
            connection.request('WebDriver:SetTimeouts', {'script': 40000})
            identity = connection.execute(IDENTITY, asynchronous=True)
            profile_path = connection.execute("return Services.dirsvc.get('ProfD', Ci.nsIFile).path;")
            if (identity.get('error') or identity['pid'] != owner['pid']
                    or identity['browserPid'] != owner['browserPid'] or identity['profileId'] != owner['profileId']
                    or Path(profile_path).resolve() != directory.resolve()):
                raise RuntimeError('Native restart Marionette owner differs from CLI receipt')
            handle['restartObservation'] = dict(exactCopiedApp=True, exactProfileDirectory=True,
                originalBrowserExited=True, originalServiceExited=True, newBrowserPid=owner['browserPid'],
                newServicePid=owner['pid'], started=snapshot[owner['browserPid']]['started'])
            handle.update(pid=identity['pid'],browserPid=identity['browserPid'],profileId=identity['profileId'],state=identity['state'])
            handle['servicePort'] = urlparse(identity['origin']).port
            return result
        finally:
            tracked.update(native_relaunches(processes(), executable, before, since))

    extra_listeners = lambda: any(listening(value) for handle in extras
                                  for value in (handle['port'], handle['servicePort']) if value)
    tracked = {}
    browser_pid = service_pid = service_port = None
    class PageFixture(BaseHTTPRequestHandler):
        def compact_model(self, body):
            # The verifier's API test model (seed-panel-fixture.mjs and
            # verify-entry.mjs) uses a 16,000-token window and a key entered in Settings.
            # pi's summary requests get a fixed summary after a pause, or are
            # refused for the conversation marked AUTO_FAIL_PROBE; any other
            # request is answered with whether it carried the summary instead
            # of the summarized first turn. Each request is recorded.
            if (not 0 < len(body) < 400000 or self.headers.get('Authorization') != 'Bearer beside-verify-key'):
                self.send_error(400)
                return
            payload = json.loads(body)
            messages = payload.get('messages') or []
            if payload.get('model') != 'beside-verify-small' or not messages:
                self.send_error(400)
                return
            text = json.dumps(messages, ensure_ascii=False)
            summary = 'context summarization assistant' in text
            entry = {'kind': 'summary' if summary else 'answer', 'fail': 'AUTO_FAIL_PROBE' in text,
                     'first': 'AUTO_FIRST_TURN' in text, 'question': 'AUTO_COMPACT_PROBE' in text,
                     'summary': 'AUTO_SUMMARY_FACT' in text,
                     'system': messages[0].get('role') in ('system', 'developer') and 'You are Beside' in str(messages[0].get('content')),
                     'tools': len(payload.get('tools') or [])}
            self.server.compaction_log.append(entry)
            if summary and entry['fail']:
                body = json.dumps({'error': {'message': 'Summary refused by the verifier'}}).encode()
                self.send_response(400)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.end_headers()
            reply = '## Goal\n- AUTO_SUMMARY_FACT 유지' if summary else \
                ('요약 이어받음' if entry['summary'] and not entry['first'] else '요약 없음')
            try:
                if summary:
                    time.sleep(2)  # Long enough for the panel's progress row and a stop.
                chunk = {'id': 'fixture', 'object': 'chat.completion.chunk', 'created': 1, 'model': payload['model'],
                         'choices': [{'index': 0, 'delta': {'content': reply}, 'finish_reason': None}]}
                self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
                chunk['choices'] = [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]
                self.wfile.write(('data: ' + json.dumps(chunk) + '\n\ndata: [DONE]\n\n').encode())
            except (BrokenPipeError, ConnectionResetError):
                pass  # The panel stopped this response.

        def searched(self, data=b''):
            # The search check's markers (seeded text and typed queries) must
            # never reach the model endpoints or any page this server serves.
            if any(marker in (self.path.encode() + data).lower() for marker in (b'search_probe', b'search_ask_probe', b'keep__shown', b'tall-target-probe', b'wide-code-probe')):
                self.server.search_leaks.append(self.path)

        def history(self, method):
            # Pages for tabs back/forward/reload (verify_cli.history_scenarios).
            # Each request is logged with the cache headers Firefox sent (a
            # reload that bypasses the cache asks with Pragma: no-cache) and
            # read back at /history/log. /history/form posts itself once
            # loaded (a page sent with POST, whose reload asks to resend);
            # /history/slow answers late and is never cached. /history/cached
            # may be kept a minute (max-age), as may its image
            # (/history/cached-image.svg, as wide as its response's number)
            # and its frame (/history/cached-frame, titled with it); each
            # response's number is the requests for that path so far, and the
            # page's title, set once it has loaded, names all three: one
            # taken from the cache shows an older one. ?slow: the page answers late.
            if self.path == '/history/log':
                body = json.dumps(self.server.history_log).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.server.history_log.append({'method': method, 'path': self.path, 'pragma': self.headers.get('Pragma'),
                                            'cacheControl': self.headers.get('Cache-Control')})
            headers, content_type = {}, 'text/html; charset=utf-8'
            if self.path.startswith('/history/slow'):
                time.sleep(4)
                headers['Cache-Control'] = 'no-store'
            route, _, query = self.path.partition('?')
            if route in ('/history/cached', '/history/cached-image.svg', '/history/cached-frame'):
                generation = sum(1 for item in self.server.history_log if item['path'] == self.path)
                headers['Cache-Control'] = 'max-age=60'
                if route == '/history/cached-image.svg':
                    content_type = 'image/svg+xml'
                    body = f'<svg xmlns="http://www.w3.org/2000/svg" width="{generation}" height="1"/>'.encode()
                elif route == '/history/cached-frame':
                    body = f'<!doctype html><title>{generation}</title><p>HISTORY_MARKER</p>'.encode()
                else:
                    if 'slow' in query.split('&'):
                        time.sleep(4)
                    body = (f'<!doctype html><p>HISTORY_MARKER</p><img src="/history/cached-image.svg?{query}">'
                            f'<iframe src="/history/cached-frame?{query}"></iframe><script>addEventListener("load", () => {{'
                            f'document.title = "Beside history cached {generation} image " + document.images[0].naturalWidth'
                            f' + " frame " + frames[0].document.title; }});</script>').encode()
            elif self.path == '/history/form':
                body = (b'<!doctype html><title>Beside history form</title><form method="post" action="/history/posted">'
                        b'<input name="v" value="1"></form>'
                        b'<script>addEventListener("load", () => setTimeout(() => document.forms[0].submit(), 0));</script>')
            elif self.path == '/history/posted' and method == 'POST':
                body = b'<!doctype html><title>Beside history posted</title><p>HISTORY_POSTED_MARKER</p>'
            elif re.fullmatch(r'/history/CLI_HISTORY_[0-9a-f]{12}_[ABC]', self.path):
                body = f'<!doctype html><title>{self.path.rsplit("/",1)[-1]}</title><p>HISTORY_MARKER</p>'.encode()
            else:
                body = b'<!doctype html><title>Beside history fixture</title><p>HISTORY_MARKER</p>'
            try:
                self.send_response(200)
                self.send_header('Content-Type', content_type)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass  # The navigation that asked was replaced: Firefox went away.

        def connection_probe(self):
            # Dedicated endpoints of the GUI/CLI-created fixture connections. Never log headers/body/key.
            if not self.path.startswith('/connections-probe-'):return False
            self.server.connections_requests.append({'method':self.command,'path':self.path})
            self.send_error(400)
            return True

        def do_POST(self):
            if self.connection_probe():return
            if self.path.startswith('/verify-auth/'):
                self.server.accounts.respond(self);return
            # Synthetic OpenAI-compatible server for the real panel -> SDK path.
            length = int(self.headers.get('Content-Length', '0'))
            body = self.rfile.read(length) if 0 < length < 400000 else b''
            self.searched(body)
            if self.path.startswith('/history/'):
                self.history('POST')
                return
            if self.path in ('/v1/chat/completions','/compact/v1/chat/completions') and 0 < length < 400000:
                payload=json.loads(body)
                if payload.get('model') in AI_FLOW_MODELS:
                    if self.path!='/compact/v1/chat/completions' or self.headers.get('Authorization')!='Bearer beside-verify-key':
                        self.send_error(400);return
                    if self.server.ai_flow.respond(self,payload,f'http://127.0.0.1:{self.server.server_port}'):return
                    self.send_error(400);return
                m2=ai_attach_turn(payload)[0]
                if m2 is not None:
                    expected_key='Bearer beside-verify-key' if self.path.startswith('/compact/') else None
                    expected_model='beside-verify-image' if self.path.startswith('/compact/') else 'beside-fixture'
                    if self.headers.get('Authorization')!=expected_key or payload.get('model')!=expected_model:
                        self.send_error(400);return
                    self.server.ai_attach.respond(self,payload,f'http://127.0.0.1:{self.server.server_port}');return
            if self.path == '/compact/v1/chat/completions':
                self.compact_model(body)
                return
            if self.path == '/cli-wait-ai/v1/chat/completions' and 0 < length < 100000 and not self.headers.get('Authorization'):
                payload = json.loads(body)
                if payload.get('model') != 'beside-wait-fixture':
                    self.send_error(400)
                    return
                delta, finish, matched = wait_ai_completion(payload)
                self.server.wait_ai_reads.append(matched)
                chunk = {'id': 'wait-fixture', 'object': 'chat.completion.chunk', 'created': 1, 'model': payload['model'],
                         'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]}
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                try:
                    self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
                    chunk['choices'] = [{'index': 0, 'delta': {}, 'finish_reason': finish}]
                    self.wfile.write(('data: ' + json.dumps(chunk) + '\n\ndata: [DONE]\n\n').encode())
                except (BrokenPipeError, ConnectionResetError):
                    pass
                return
            if self.path != '/v1/chat/completions' or not 0 < length < 100000 or self.headers.get('Authorization'):
                self.send_error(400)
                return
            payload = json.loads(body)
            # A second model name on the same server stands for another model the
            # conversation can move to; it says whether the earlier turns reached it.
            if payload.get('model') not in ('beside-fixture', 'beside-fixture-b'):
                self.send_error(400)
                return
            if self.server.ai_write.respond(self, payload):
                return
            if self.server.ai_task.respond(self, payload, f'http://127.0.0.1:{self.server.server_port}/cli-task-m1'):
                return
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.end_headers()
            # A question marked SLOW_PROBE keeps its response running long enough
            # for the follow-up probe to queue a message behind it, or stop it.
            slow = 'SLOW_PROBE' in json.dumps((payload.get('messages') or [{}])[-1], ensure_ascii=False)
            earlier = json.dumps(payload.get('messages') or [], ensure_ascii=False)
            words = ('로컬 ', '연결 ', '확인') if payload['model'] == 'beside-fixture' else \
                ('다른 ', '모델 ', '기록 이어받음' if '모델 변경 첫 질문' in earlier and '로컬 연결 확인' in earlier else '기록 없음')
            try:
                for text in words:
                    chunk = {'id': 'fixture', 'object': 'chat.completion.chunk', 'created': 1, 'model': payload['model'],
                             'choices': [{'index': 0, 'delta': {'content': text}, 'finish_reason': None}]}
                    self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
                    self.wfile.flush()
                    time.sleep(1 if slow else .05)
                chunk['choices'] = [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]
                self.wfile.write(('data: ' + json.dumps(chunk) + '\n\ndata: [DONE]\n\n').encode())
            except (BrokenPipeError, ConnectionResetError):
                pass  # The panel stopped this response.

        def do_GET(self):
            if self.connection_probe():return
            self.searched()
            if self.path == '/m4b/viewer.pdf' and getattr(self.server.exports,'pdf_bytes',None):
                body=self.server.exports.pdf_bytes
                self.send_response(200);self.send_header('Content-Type','application/pdf')
                self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body);return
            if self.path.startswith('/m4a/file/'):
                self.server.exports.respond(self,self.path.rsplit('/',1)[1]);return
            export=export_page(self.path,self.server.server_port)
            if export is not None:
                body=export.encode();self.send_response(200);self.send_header('Content-Type','text/html; charset=utf-8')
                self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body);return
            if self.path in ('/cli-attach/alpha','/cli-attach/beta','/cli-attach/replacement'):
                label=self.path.rsplit('/',1)[1]
                body=f'<!doctype html><title>M2 source {label}</title><p>M2_{label.upper()}_MARKER</p>'.encode()
                self.send_response(200);self.send_header('Content-Type','text/html; charset=utf-8');self.send_header('Content-Length',str(len(body)))
                self.end_headers();self.wfile.write(body);return
            if self.path == '/cli-task-m1':
                self.send_response(200)
                self.send_header('Content-Type','text/html; charset=utf-8')
                self.send_header('Content-Length',str(len(AI_TASK_PAGE)))
                self.end_headers(); self.wfile.write(AI_TASK_PAGE)
                return
            if self.path.startswith('/history/'):
                self.history('GET')
                return
            wait = re.fullmatch(r'/cli-wait-(block|release)-([a-f0-9]{16})\.svg', self.path)
            if wait:
                gate = self.server.wait_gates.setdefault(wait[2], threading.Event())
                if wait[1] == 'release':
                    gate.set()
                else:
                    gate.wait(12)
                pixel = b'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
                try:
                    self.send_response(200)
                    self.send_header('Content-Type', 'image/svg+xml')
                    self.send_header('Content-Length', str(len(pixel)))
                    self.send_header('Cache-Control', 'no-store')
                    self.end_headers()
                    self.wfile.write(pixel)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # A synthetic tab closed before the gate released.
                return
            body = b'''<!doctype html><title>Beside page read fixture</title>
              <p>VISIBLE_PAGE_MARKER</p><p hidden>HIDDEN_MARKER</p>
              <p style="display:none">CSS_HIDDEN_MARKER</p>
              <input type="password" value="PASSWORD_MARKER">
              <textarea>TEXTAREA_MARKER</textarea><div contenteditable>EDITABLE_MARKER</div>
              <label>Task input<input id="task-input" aria-label="Task input"></label>
              <button id="task-button" onclick="document.getElementById('result').textContent='CLICKED:'+document.getElementById('task-input').value+':'+event.isTrusted">Apply test</button>
              <p id="result"></p>
              <select aria-label="Task choice" onchange="document.getElementById('selection').textContent='SELECTED:'+this.value">
                <option value="a">Alpha</option><option value="b">Beta</option></select><p id="selection"></p>
              <button onclick="window.open('/popup','_blank')">Open task popup</button>
              <div id="shadow"></div>
              <div style="position:relative;width:500px;height:220px">
                <iframe title="Task frame" src="FRAME_URL" style="width:480px;height:200px"></iframe>
                <div id="cover" hidden style="position:absolute;inset:0;background:white">Frame covered</div>
              </div>
              <button onclick="document.getElementById('cover').hidden=false">Cover frame</button>
              <iframe hidden src="/hidden-frame"></iframe>
              <script>/* SCRIPT_MARKER */
                const root=document.getElementById('shadow').attachShadow({mode:'open'});
                root.innerHTML='<p>SHADOW_VISIBLE_MARKER</p><input aria-label="Shadow input"><button>Apply shadow</button><p id="out"></p>';
                root.querySelector('button').onclick=()=>root.getElementById('out').textContent='SHADOW:'+root.querySelector('input').value;
              </script>'''
            body = body.replace(b'FRAME_URL', f'http://localhost:{self.server.server_port}/frame'.encode())
            if self.path == '/frame':
                body = b'''<!doctype html><title>Task frame</title><p>FRAME_VISIBLE_MARKER</p>
                  <input aria-label="Frame input"><button onclick="document.getElementById('out').textContent='FRAME:'+document.querySelector('input').value">Apply frame</button><p id="out"></p>'''
            elif self.path == '/hidden-frame':
                body = b'<!doctype html><p>HIDDEN_FRAME_MARKER</p>'
            elif self.path == '/login':
                body = b'''<!doctype html><title>Beside login fixture</title>
                  <form onsubmit="event.preventDefault()"><input name="username" autocomplete="username" aria-label="Username">
                  <input type="password" name="password" autocomplete="current-password" aria-label="Password"><button>Sign in</button></form>
                  <button onclick="document.getElementById('out').textContent='LOGIN:'+document.querySelector('[name=username]').value+':'+(document.querySelector('[name=password]').value==='AGENT_SECRET_MARKER')">Check login</button>
                  <p id="out"></p>'''
            elif self.path == '/popup':
                body = b'<!doctype html><title>Task popup</title><p>POPUP_VISIBLE_MARKER</p>'
            elif self.path == '/redirect':
                # One navigation through a redirect (browsing_scenarios: the request's own navigation).
                self.send_response(302)
                self.send_header('Location', '/browse?step=redirected')
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            elif self.path.startswith('/slow'):
                # A page that answers late, so another navigation can take the tab meanwhile.
                time.sleep(4)
                try:
                    body = b'<!doctype html><title>Beside slow fixture</title><p>SLOW_MARKER</p>'
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/html; charset=utf-8')
                    self.end_headers()
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # The navigation that asked was replaced: Firefox went away.
                return
            elif self.path.startswith('/cli-'):
                # The CLI's page reads (verify_cli page_scenarios): its own synthetic pages.
                body = cli_page(self.path, self.server.server_port)
            elif self.path.startswith('/browse'):
                # Pages the CLI opens and navigates to (browsing_scenarios).
                body = b'<!doctype html><title>Beside browse fixture</title><p>BROWSE_MARKER</p>'
            elif self.path == '/unload':
                # A page that asks before it is left (beforeunload), for a close through that dialog.
                body = (b'<!doctype html><title>Beside unload fixture</title><p>UNLOAD_MARKER</p>'
                        b'<script>addEventListener("beforeunload", event => { event.preventDefault(); event.returnValue = ""; });</script>')
            elif self.path in ('/mention', '/mention-next'):
                # A tab attached with @: visible text only, then a navigation that ends the pick.
                title = b'Beside mention fixture' if self.path == '/mention' else b'Beside next fixture'
                body = (b'<!doctype html><title>' + title + b'</title><p>MENTION_VISIBLE_MARKER</p>'
                        b'<p hidden>MENTION_HIDDEN_MARKER</p><input type="password" value="MENTION_PASSWORD_MARKER">')
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    page_server = ThreadingHTTPServer(('127.0.0.1', 0), PageFixture)
    page_server.connections_requests = []
    connections_evidence = {}
    page_server.compaction_log = []
    page_server.search_leaks = []
    page_server.history_log = []
    page_server.wait_gates = {}
    page_server.wait_ai_reads = []
    page_server.ai_write = AIWriteFixture()
    page_server.ai_task = AITaskFixture()
    page_server.ai_attach = AIAttachFixture()
    page_server.ai_flow = AIFlowFixture()
    page_server.exports = ExportFixture()
    page_server.accounts = AccountFixture()
    export_evidence = {}
    bookmark_evidence = {}
    batch1_settings_evidence, accounts_evidence, batch2_evidence = {}, {}, {}
    batch3_evidence = {"passwords":{},"settings":{},"options":{}}
    batch4_evidence = {}
    batch5_evidence = {}
    batch6_evidence = {}
    history_evidence = {}
    permissions_evidence = {}
    ai_flow_evidence = {}
    threading.Thread(target=page_server.serve_forever, daemon=True).start()
    checks, captures, ai_write_evidence, ai_task_evidence, ai_attach_evidence, defaults_evidence = {}, {}, {}, {}, {}, {}
    try:
        if headless:
            resources = app / 'Contents/Resources/beside'
            env = {'HOME': str(run / 'home'), 'TMPDIR': str(run / 'tmp'), 'PATH': '/usr/bin:/bin',
                   'LANG': 'en_US.UTF-8', 'MOZ_CRASHREPORTER_DISABLE': '1', 'MOZ_HEADLESS': '1',
                   'MOZ_HEADLESS_WIDTH': '1280', 'MOZ_HEADLESS_HEIGHT': '900'}
            seeded = subprocess.run([str(resources / 'runtime/node/bin/node'), str(b.ROOT / 'build/seed-panel-fixture.mjs'),
                            str(resources), str(profile / 'beside/sessions'),
                            f'http://127.0.0.1:{page_server.server_port}/compact/v1'], env=env, check=True,
                           capture_output=True)
            cli_read_seed = json.loads(seeded.stdout)['cliRead']
            info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
            command = [str(app / 'Contents/MacOS' / info['CFBundleExecutable']), '--headless', '--no-remote',
                       '--profile', str(profile), '--marionette', '--remote-allow-system-access', 'about:blank']
            with (run / 'browser.log').open('wb') as output:
                launched_process = subprocess.Popen(command, env=env, stdout=output, stderr=subprocess.STDOUT)
            tracked.update(descendants(processes(), [launched_process.pid]))
            checks['headlessLaunch'] = True
        else:
            subprocess.run(['/usr/bin/open', '-n', '-g', '-a', str(app),
                        '--stdout', str(run / 'browser.log'), '--stderr', str(run / 'browser-errors.log'),
                        '--env', f'HOME={run / "home"}', '--env', f'TMPDIR={run / "tmp"}',
                        '--env', 'MOZ_CRASHREPORTER_DISABLE=1', '--args', '--no-remote',
                        '--profile', str(profile), '--marionette', '--remote-allow-system-access', 'about:blank'], check=True)
            checks['launchServices'] = True
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if launched_process and launched_process.poll() is not None:
                raise RuntimeError('Headless app exited before its verification listener was ready')
            snapshot = processes()
            roots = [pid for pid, record in snapshot.items() if str(profile) in record['command']
                     and str(app) in record['command'] and '/Contents/MacOS/' in record['command']]
            tracked.update(descendants(snapshot, roots))
            if roots and listening(port):
                try:
                    client = MarionetteClient.connect(port, timeout=5)
                    client.socket.settimeout(60)
                    break
                except (ConnectionResetError, ConnectionRefusedError, TimeoutError):
                    # The listener can appear before its first protocol greeting
                    # is ready. Retry only that startup handshake, not commands.
                    pass
            time.sleep(.2)
        else:
            raise RuntimeError('Packaged Beside did not open its verification listener')
        client.request('WebDriver:NewSession', {})
        client.request('Marionette:SetContext', {'value': 'chrome'})
        client.request('WebDriver:SetTimeouts', {'script': 30000})
        result = client.execute("""
          const done = arguments[arguments.length - 1];
          const {Beside} = ChromeUtils.importESModule('resource:///modules/Beside.sys.mjs');
          if (!Beside.initialized || !Beside.startup) { done({ready:false}); }
          else Beside.startup.then(connection => done({ready:true, origin:connection.origin,
            browserPid:Services.appinfo.processID, servicePid:Beside.process.pid,
            profileId:Services.prefs.getStringPref('beside.control.profileId', '')})).catch(() => done({ready:false}));
        """, asynchronous=True)
        if not result.get('ready'):
            raise RuntimeError('Compiled-in browser integration did not start its conversation service')
        browser_pid, service_pid = result['browserPid'], result['servicePid']
        parsed = urlparse(result['origin'])
        if parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or not parsed.port:
            raise RuntimeError('Service did not use a loopback listener')
        service_port = parsed.port
        snapshot = processes()
        tracked.update(descendants(snapshot, [browser_pid, service_pid]))
        if not any(str(profile) in r['command'] for r in tracked.values()):
            raise RuntimeError('Verification attached to an unrelated browser')
        checks['serviceReady'] = listening(service_port)
        panel_script = (b.ROOT / 'browser/check-app-panel.js').read_text()
        if headless:
            # The seeder and app-entry opt in together, only in this owned profile.
            if json.loads((profile/'beside/sessions/verify-model.json').read_text()).get('auth') is not True:
                raise RuntimeError('Synthetic account fixture is not explicitly enabled')
            anchor = "keychainDisabled: doc.getElementById('auth-login')?.disabled === true"
            if panel_script.count(anchor) != 1: raise RuntimeError('Panel observation source changed')
            panel_script = panel_script.replace(anchor, anchor + ", loginEnabled: doc.getElementById('auth-login')?.disabled === false, authState: doc.getElementById('auth-status')?.dataset.state, authProfiles: doc.getElementById('auth-profile')?.options.length")
        panel = client.execute(panel_script, asynchronous=True)
        write_json(run/'panel-bootstrap.json',{'syntheticAuthentication':headless,'panel':panel})
        checks['panelReady'] = panel.get('ready') is True and panel.get('hasComposer') is True
        checks['tokenRemovedFromURL'] = panel.get('tokenRemovedFromURL') is True
        checks['unprivilegedPanel'] = panel.get('remote') is True and panel.get('content') is True
        if not all(checks.values()) or not panel_auth_matches(panel,headless):
            raise RuntimeError('Packaged panel bootstrap/authenticated WebSocket check failed')
        # The copied app's own CLI launcher against this instance (verify_cli.py).
        cli = Cli(app / 'Contents/Resources/beside/cli/beside', run / 'cli-home', run / 'tmp')
        build = json.loads((app / 'Contents/Resources/beside/build-info.json').read_text())['inputSha256'][:12]
        instance, found = bootstrap(cli, client, {'pid': service_pid, 'profileId': result.get('profileId')},
                                    b.RUNTIME['node']['version'], build)
        checks.update(found)
        if headless:
            # Before unrelated interaction/navigation stress on this origin:
            # Firefox's default history flooding prevention intentionally stops
            # storing bursts after user input. Keep that protection enabled;
            # prepare our ordinary visits before those other fixture actions.
            try:
                checks.update(places_history_scenarios(cli,instance,client,f'http://127.0.0.1:{page_server.server_port}',history_evidence))
            finally:
                write_json(run/'cli-history.json',history_evidence)
            try:
                checks.update(permissions_scenarios(cli,instance,client,f'http://127.0.0.1:{page_server.server_port}',permissions_evidence))
            finally:
                write_json(run/'cli-permissions.json',permissions_evidence)
            client.execute("ChromeUtils.importESModule('resource:///modules/Beside.sys.mjs').Beside.panels.get(Services.wm.getMostRecentWindow('navigator:browser')).setOpen(true, false);")
            ui_probe = (b.ROOT / 'browser/check-panel-ui.js').read_text()
            for action in ('short', 'long', 'menus', 'local', 'short'):
                observed = client.execute(ui_probe, [action, f'http://127.0.0.1:{page_server.server_port}/v1'], asynchronous=True)
                checks['ui' + action.title()] = observed.get('ok') is True
                if not observed.get('ok'):
                    raise RuntimeError('Packaged UI check failed: ' + action + ' ' + str(observed))
            shell = client.execute((b.ROOT / 'browser/check-shell-ui.js').read_text(), asynchronous=True)
            checks['shellControls'] = shell.get('ok') is True
            if not checks['shellControls']:
                raise RuntimeError('Packaged shell check failed: ' + str(shell))
            for theme, width in (('light', 420), ('dark', 420), ('dark', 300)):
                client.execute('''
                  const win = Services.wm.getMostRecentWindow('navigator:browser');
                  win.document.getElementById('beside-conversation-pane').style.width = arguments[1] + 'px';
                  win.document.getElementById('beside-conversation-browser').browsingContext.prefersColorSchemeOverride = arguments[0];
                ''', [theme, width])
                observed = client.execute(ui_probe, ['layout'], asynchronous=True)
                checks['ui' + theme.title() + str(width)] = observed.get('ok') is True and observed.get('dark') == (theme == 'dark')
                if not checks['ui' + theme.title() + str(width)]:
                    raise RuntimeError('Packaged UI layout failed: ' + str(observed))
                encoded = client.execute('''
                  const done = arguments[arguments.length - 1];
                  const win = Services.wm.getMostRecentWindow('navigator:browser');
                  const browser = win.document.getElementById('beside-conversation-browser');
                  const rect = browser.getBoundingClientRect();
                  browser.browsingContext.currentWindowGlobal.drawSnapshot(new DOMRect(0, 0, rect.width, rect.height), 1, 'white')
                    .then(snapshot => {
                      const canvas = win.document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
                      canvas.width = snapshot.width; canvas.height = snapshot.height;
                      canvas.getContext('2d').drawImage(snapshot, 0, 0); snapshot.close();
                      done(canvas.toDataURL('image/png').split(',')[1]);
                    }).catch(error => done({error:String(error)}));
                ''', asynchronous=True)
                if not isinstance(encoded, str):
                    raise RuntimeError('Panel snapshot failed: ' + str(encoded))
                path = run / (theme + '-' + str(width) + '.png')
                path.write_bytes(base64.b64decode(encoded, validate=True))
                captures[theme + '-' + str(width)] = {'path': str(path), 'sha256': sha(path), 'layout': observed}
            for theme, collapsed in (('light', False), ('dark', False), ('dark', True)):
                observed = client.execute('''
                  const done = arguments[arguments.length - 1];
                  const theme = arguments[0], collapsed = arguments[1];
                  const win = Services.wm.getMostRecentWindow('navigator:browser');
                  const {Beside} = ChromeUtils.importESModule('resource:///modules/Beside.sys.mjs');
                  const panel = Beside.panels.get(win);
                  Services.prefs.setIntPref('ui.systemUsesDarkTheme', theme === 'dark' ? 1 : 0);
                  win.browsingContext.prefersColorSchemeOverride = theme;
                  panel.browser.browsingContext.prefersColorSchemeOverride = theme;
                  panel.resize(420); panel.setOpen(!collapsed, false);
                  win.setTimeout(() => {
                    const doc = win.document, pane = doc.getElementById('beside-conversation-pane');
                    const nav = doc.getElementById('beside-navigation').getBoundingClientRect();
                    const tabs = doc.getElementById('tabbrowser-tabbox').getBoundingClientRect();
                    done({ok:nav.width>30 && tabs.width>250 && (collapsed || pane.getBoundingClientRect().width>300),
                      dark:win.matchMedia('(prefers-color-scheme: dark)').matches,
                      panelBackground:win.getComputedStyle(pane).backgroundColor,
                      windowBackground:win.getComputedStyle(doc.getElementById('browser')).backgroundColor,
                      navWidth:nav.width,pageWidth:tabs.width,collapsed});
                  }, 200);
                ''', [theme, collapsed], asynchronous=True)
                name = 'shell-collapsed' if collapsed else 'shell-' + theme
                checks['shellCollapsed' if collapsed else 'shell' + theme.title()] = observed.get('ok') is True and observed.get('dark') == (theme == 'dark')
                if not observed.get('ok') or observed.get('dark') != (theme == 'dark'):
                    raise RuntimeError('Whole-window shell layout failed: ' + str(observed))
                encoded = client.execute('''
                  const done = arguments[arguments.length - 1];
                  const win = Services.wm.getMostRecentWindow('navigator:browser');
                  win.browsingContext.currentWindowGlobal.drawSnapshot(new DOMRect(0, 0, win.innerWidth, win.innerHeight), 1,
                    // The window is native sidebar material; paint its opaque fallback behind it.
                    win.getComputedStyle(win.document.documentElement).getPropertyValue('--beside-window').trim() || 'white')
                    .then(snapshot => {
                      const canvas = win.document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
                      canvas.width = snapshot.width; canvas.height = snapshot.height;
                      canvas.getContext('2d').drawImage(snapshot, 0, 0); snapshot.close();
                      done(canvas.toDataURL('image/png').split(',')[1]);
                    }).catch(error => done({error:String(error)}));
                ''', asynchronous=True)
                if not isinstance(encoded, str):
                    raise RuntimeError('Whole-window snapshot failed: ' + str(encoded))
                path = run / (name + '.png')
                path.write_bytes(base64.b64decode(encoded, validate=True))
                captures[name] = {'path': str(path), 'sha256': sha(path), 'layout': observed}
            workspace_probe = (b.ROOT / 'browser/check-workspace-ui.js').read_text()
            # Capture the exact existing branch wait condition if it fails;
            # no change to its actions, deadlines or acceptance conditions.
            diagnostic = '''
  if(action === 'branch' || action === 'edit') {
    try { panelLayout = await content(browser, `return {view:doc.documentElement.dataset.view,
      title:doc.getElementById('chat-title')?.textContent,status:doc.getElementById('status')?.textContent,
      turns:doc.querySelectorAll('.user-turn').length,branches:doc.querySelectorAll('.message.assistant .branch-action').length,
      prompt:doc.getElementById('prompt')?.getBoundingClientRect().toJSON(),
      dialogs:[...doc.querySelectorAll('dialog[open]')].map(n=>n.id),
      cards:[...doc.querySelectorAll('.conversation-card')].map(n=>({id:n.dataset.sessionId,title:n.querySelector('strong')?.textContent})),
      connection:doc.documentElement.dataset.connectionState,run:doc.documentElement.dataset.run};`); }
    catch(failure) { panelLayout=String(failure); }
  }
'''
            anchor = '  done({consoleErrors,ok:false,action,phase,error:String(error),page,ownership,panelLayout});'
            if workspace_probe.count(anchor)!=1:raise RuntimeError('Workspace diagnostic source changed')
            workspace_probe=workspace_probe.replace(anchor,diagnostic+anchor)
            anchor='    const sourceId = await content(browser, `const card = ${cardsForTitle}[0];'
            if workspace_probe.count(anchor)!=1:raise RuntimeError('Branch preparation source changed')
            # history calls startNewChat(), which reconnects its WebSocket;
            # openSession() ignores clicks until connected and !opening.
            workspace_probe=workspace_probe.replace(anchor,
                '    await until(async () => await content(browser, \'return doc.documentElement.dataset.connectionState === "ready" && !doc.getElementById("new").disabled;\'));\n'+anchor)
            anchor='    await content(browser, \'[...doc.querySelectorAll(".conversation-card")].find(card => card.querySelector("strong").textContent === "UI 검사 · 표와 코드").click(); return true;\');'
            if workspace_probe.count(anchor)!=1:raise RuntimeError('Edit preparation source changed')
            # The edit fixture also clicks a card immediately after history's
            # reconnect. Await the existing openSession admission condition;
            # preserve the original click, result predicates and 10s deadline.
            workspace_probe=workspace_probe.replace(anchor,
                '    phase = "edit-ready";\n    await until(async () => await content(browser, \'return doc.documentElement.dataset.connectionState === "ready" && !doc.getElementById("new").disabled;\'));\n    phase = "edit-card-open";\n'+anchor)
            client.execute("Services.prefs.setIntPref('ui.systemUsesDarkTheme', 0); const win=Services.wm.getMostRecentWindow('navigator:browser'); win.browsingContext.prefersColorSchemeOverride='light'; win.document.getElementById('beside-conversation-browser').browsingContext.prefersColorSchemeOverride='light';")
            for action in ('newtab', 'full', 'hub', 'settings', 'passwords', 'mentions', 'files', 'edit', 'compact', 'branch', 'reasoning', 'followups', 'models', 'autocompact', 'search', 'searchtext'):
                observed = client.execute(workspace_probe, [action, f'http://127.0.0.1:{page_server.server_port}/'], asynchronous=True)
                checks['workspace' + action.title()] = observed.get('ok') is True
                if not observed.get('ok'):
                    raise RuntimeError('Workspace UI failed: ' + str(observed))
                if action == 'autocompact':
                    checks['autoCompactRequests'] = auto_compaction_requests(page_server.compaction_log)
                    if not checks['autoCompactRequests']:
                        raise RuntimeError('Automatic compaction requests differ: ' + str(page_server.compaction_log))
                if action in ('search', 'searchtext'):
                    checks['searchLocal'] = not page_server.search_leaks
                    if not checks['searchLocal']:
                        raise RuntimeError('Search text reached the fixture server: ' + str(page_server.search_leaks))
                name = 'workspace-' + action
                encoded = client.execute('''
                  const done = arguments[arguments.length - 1];
                  const win = Services.wm.getMostRecentWindow('navigator:browser');
                  win.browsingContext.currentWindowGlobal.drawSnapshot(new DOMRect(0, 0, win.innerWidth, win.innerHeight), 1,
                    // The window is native sidebar material; paint its opaque fallback behind it.
                    win.getComputedStyle(win.document.documentElement).getPropertyValue('--beside-window').trim() || 'white')
                    .then(snapshot => {
                      const canvas = win.document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
                      canvas.width = snapshot.width; canvas.height = snapshot.height;
                      canvas.getContext('2d').drawImage(snapshot, 0, 0); snapshot.close();
                      done(canvas.toDataURL('image/png').split(',')[1]);
                    }).catch(error => done({error:String(error)}));
                ''', asynchronous=True)
                if not isinstance(encoded, str):
                    raise RuntimeError('Whole-window snapshot failed: ' + str(encoded))
                path = run / (name + '.png')
                path.write_bytes(base64.b64decode(encoded, validate=True))
                captures[name] = {'path': str(path), 'sha256': sha(path), 'layout': observed}
            cleaned = client.execute(workspace_probe, ['cleanup'], asynchronous=True)
            if not cleaned.get('ok'):
                raise RuntimeError('Workspace verification cleanup failed: ' + str(cleaned))
            client.execute('''
              const win = Services.wm.getMostRecentWindow('navigator:browser');
              ChromeUtils.importESModule('resource:///modules/Beside.sys.mjs').Beside.panels.get(win).setOpen(true, false);
            ''')
        page = client.execute('''
          const url = arguments[0];
          const done = arguments[arguments.length - 1];
          const {BesidePages} = ChromeUtils.importESModule('resource:///modules/BesidePages.sys.mjs');
          const {setTimeout} = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
          (async () => {
            const [context, win] = [...BesidePages.windows][0];
            const tab = win.gBrowser.addTab(url, {triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
            win.gBrowser.selectedTab = tab;
            const deadline = Date.now() + 15000;
            while (tab.linkedBrowser.currentURI.spec !== url || tab.linkedBrowser.webProgress.isLoadingDocument) {
              if (Date.now() > deadline) throw new Error('Fixture navigation timed out');
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            const scope = await BesidePages.handle({op:'capture', scope:context});
            const page = await BesidePages.handle({op:'read', scope});
            await BesidePages.handle({op:'release', scope});
            const task = await BesidePages.handle({op:'task-create', scope:context});
            const call = async (op,args) => {
              try { return await BesidePages.handle({op,scope:task,args}); }
              catch (error) { throw new Error(op+': '+error); }
            };
            // Work from the wide conversation, which hides every page behind it.
            const panel = ChromeUtils.importESModule('resource:///modules/Beside.sys.mjs').Beside.panels.get(win);
            panel.setMode('full'); panel.setOpen(true, false);
            const opened = await call('open_task_tab',{url});
            const background = win.gBrowser.selectedTab === tab && panel.mode === 'full';
            const input = opened.elements.find(e => e.name === 'Task input');
            await call('fill_task_element',{tab:opened.tab,ref:input.ref,text:'NATIVE_TASK_MARKER'});
            let staleRejected = false;
            try { await call('fill_task_element',{tab:opened.tab,ref:input.ref,text:'WRONG'}); }
            catch { staleRejected = true; }
            const filled = await call('read_task_tab',{tab:opened.tab});
            const button = filled.elements.find(e => e.name === 'Apply test');
            await call('click_task_element',{tab:opened.tab,ref:button.ref});
            const clicked = await call('read_task_tab',{tab:opened.tab});
            const act = async (name,op,extra={}) => {
              const snapshot = await call('read_task_tab',{tab:opened.tab});
              const element = snapshot.elements.find(e => e.name === name);
              if (!element) throw new Error('Missing fixture element: '+name);
              try { return await call(op,{tab:opened.tab,ref:element.ref,...extra}); }
              catch (error) { throw new Error(name+': '+error); }
            };
            await act('Task choice','select_task_option',{value:'b'});
            await act('Shadow input','fill_task_element',{text:'SHADOW_TASK_MARKER'});
            await act('Apply shadow','click_task_element');
            const shadow = await call('read_task_tab',{tab:opened.tab});
            await act('Frame input','fill_task_element',{text:'FRAME_TASK_MARKER'});
            await act('Apply frame','click_task_element');
            const framed = await call('read_task_tab',{tab:opened.tab});
            await act('Cover frame','click_task_element');
            let frameCoverRejected = false;
            try { await act('Frame input','fill_task_element',{text:'WRONG'}); }
            catch { frameCoverRejected = true; }
            await act('Open task popup','click_task_element');
            let listed, popup;
            const popupDeadline = Date.now()+5000;
            do {
              listed = await call('list_task_tabs',{});
              popup = listed.tabs.find(item => item.url.endsWith('/popup'));
              if (!popup) await new Promise(resolve=>setTimeout(resolve,100));
            } while (!popup && Date.now()<popupDeadline);
            if (!popup) throw new Error('Popup was not tracked');
            // A task popup must neither take the user's tab nor leave the wide conversation.
            const keptView = panel.mode === 'full' && panel.open && win.gBrowser.selectedTab === tab;
            panel.setMode('side');
            const popupPage = await call('read_task_tab',{tab:popup.tab});
            const owner = BesidePages.tasks.get(task);
            const grouped = owner.group?.isConnected && [...owner.tabs.values()].every(item=>item.group===owner.group);
            let foreignRejected = false;
            const other = await BesidePages.handle({op:'task-create',scope:context});
            try { await BesidePages.handle({op:'read_task_tab',scope:other,args:{tab:opened.tab}}); }
            catch { foreignRejected = true; }
            await BesidePages.handle({op:'task-release',scope:other});
            await BesidePages.handle({op:'task-release',scope:task});
            page.task = {background:background && win.gBrowser.selectedTab === tab,staleRejected,foreignRejected,
              valuesExcluded:!JSON.stringify(opened).includes('TEXTAREA_MARKER') && !JSON.stringify(opened).includes('PASSWORD_MARKER'),
              clicked:clicked.text.includes('CLICKED:NATIVE_TASK_MARKER:true'),
              cleaned:!BesidePages.tasks.has(task) && tab.isConnected && win.gBrowser.tabs.length === 2};
            page.taskExpanded = {
              shadow:shadow.text.includes('SHADOW:SHADOW_TASK_MARKER'),
              select:shadow.text.includes('SELECTED:b'),
              frame:framed.frames.some(frame=>frame.text.includes('FRAME:FRAME_TASK_MARKER')),
              hiddenFrame:!JSON.stringify(framed).includes('HIDDEN_FRAME_MARKER'), frameCoverRejected,
              popup:popupPage.text.includes('POPUP_VISIBLE_MARKER') && listed.tabs.length===2,
              grouped:grouped===true, keptView,
            };
            // Saved logins: the assistant gets usernames and booleans, never the password.
            const loginOrigin = new URL(url).origin, autofill = Services.prefs.getBoolPref('signon.autofillForms');
            // Marionette disables login saving in its recommended preferences.
            // Exercise the actual feature in this disposable profile, then restore it.
            const remember = Services.prefs.getBoolPref('signon.rememberSignons');
            Services.prefs.setBoolPref('signon.rememberSignons', true);
            const loginInfo = Cc['@mozilla.org/login-manager/loginInfo;1'].createInstance(Ci.nsILoginInfo);
            loginInfo.init(loginOrigin, loginOrigin, null, 'beside-agent', 'AGENT_SECRET_MARKER', '', '');
            const savedLogin = await Services.logins.addLoginAsync(loginInfo);
            // Page-load autofill would hide whether the tool filled the form.
            Services.prefs.setBoolPref('signon.autofillForms', false);
            const signIn = await BesidePages.handle({op:'task-create', scope:context});
            page.login = {};
            try {
              const use = async (op,args) => {
                try { return await BesidePages.handle({op,scope:signIn,args}); }
                catch (error) { throw new Error(op+': '+error); }
              };
              const loginTab = await use('open_task_tab',{url:new URL('/login', url).href});
              const listedLogins = await use('list_task_logins',{tab:loginTab.tab});
              const entry = listedLogins.logins.find(item => item.username === 'beside-agent');
              const filledLogin = await use('fill_task_login',{tab:loginTab.tab,login:entry?.login || ''});
              const loginPage = await use('read_task_tab',{tab:loginTab.tab});
              await use('click_task_element',{tab:loginTab.tab,ref:loginPage.elements.find(e => e.name === 'Check login').ref});
              const checked = await use('read_task_tab',{tab:loginTab.tab});
              Services.prefs.setStringPref('beside.passwords.agentAccess','never');
              const denied = await use('list_task_logins',{tab:loginTab.tab});
              Services.prefs.clearUserPref('beside.passwords.agentAccess');
              Services.logins.setLoginSavingEnabled(loginOrigin, false);
              const excluded = await use('list_task_logins',{tab:loginTab.tab});
              Services.logins.setLoginSavingEnabled(loginOrigin, true);
              page.login = {
                listed:listedLogins.available === true && !!entry,
                filled:filledLogin.filled === true && filledLogin.fields?.username === true && filledLogin.fields?.password === true,
                usable:checked.text.includes('LOGIN:beside-agent:true'),
                secretHidden:!JSON.stringify([listedLogins, filledLogin, loginPage, checked, denied, excluded]).includes('AGENT_SECRET_MARKER'),
                denied:denied.available === false && denied.reason === 'assistant-access-off',
                excluded:excluded.available === false && excluded.reason === 'site-excluded',
              };
            } finally {
              Services.prefs.clearUserPref('beside.passwords.agentAccess');
              Services.logins.setLoginSavingEnabled(loginOrigin, true);
              Services.prefs.setBoolPref('signon.autofillForms', autofill);
              Services.prefs.setBoolPref('signon.rememberSignons', remember);
              await Services.logins.removeLoginAsync(savedLogin).catch(() => {});
              await BesidePages.handle({op:'task-release',scope:signIn});
            }
            done(page);
          })().catch(error => done({error:String(error)}));
        ''', args=[f'http://127.0.0.1:{page_server.server_port}/page'], asynchronous=True)
        text = page.get('text', '')
        checks['pageRead'] = 'VISIBLE_PAGE_MARKER' in text and page.get('title') == 'Beside page read fixture'
        checks['pageReadExclusions'] = not any(marker in text for marker in
            ('HIDDEN_MARKER', 'CSS_HIDDEN_MARKER', 'PASSWORD_MARKER', 'TEXTAREA_MARKER', 'EDITABLE_MARKER', 'SCRIPT_MARKER'))
        if not checks['pageRead'] or not checks['pageReadExclusions']:
            raise RuntimeError('Compiled page actor read/exclusion check failed: ' + str(page.get('error', 'content mismatch')))
        checks['taskTabs'] = all(page.get('task', {}).get(key) is True for key in
            ('background', 'staleRejected', 'foreignRejected', 'valuesExcluded', 'clicked', 'cleaned'))
        if not checks['taskTabs']:
            raise RuntimeError('Native task tab checks failed: ' + str(page.get('task')))
        for key in ('shadow', 'select', 'frame', 'hiddenFrame', 'frameCoverRejected', 'popup', 'grouped', 'keptView'):
            checks['task_' + key] = page.get('taskExpanded', {}).get(key) is True
        if not all(checks.values()):
            raise RuntimeError('Expanded task checks failed: ' + str(page.get('taskExpanded')))
        for key in ('listed', 'filled', 'usable', 'secretHidden', 'denied', 'excluded'):
            checks['login_' + key] = page.get('login', {}).get(key) is True
        if not all(checks.values()):
            raise RuntimeError('Saved login tool checks failed: ' + str(page.get('login')))
        if headless:
            # Windows and tabs through the CLI, against Firefox's own (the run's windows are closed again).
            try:
                checks.update(batch2_browser_scenarios(cli,instance,client,f'http://127.0.0.1:{page_server.server_port}',run,batch2_evidence))
            finally:
                write_json(run/'cli-batch2.json',batch2_evidence)
            try:
                checks.update(batch3_password_scenarios(cli,instance,client,f'http://127.0.0.1:{page_server.server_port}',run,batch3_evidence['passwords']))
                checks.update(batch3_search_network_scenarios(cli,instance,client,f'http://127.0.0.1:{page_server.server_port}',run,batch3_evidence['settings']))
                checks.update(batch3_options_scenarios(cli,instance,client,run,batch3_evidence['options']))
            finally:
                write_json(run/'cli-batch3.json',batch3_evidence)
            try:
                checks.update(batch4_scenarios(cli,instance,client,profile,f'http://127.0.0.1:{page_server.server_port}',run,batch4_evidence))
            finally:
                write_json(run/'cli-batch4.json',batch4_evidence)
            try:
                checks.update(batch5_scenarios(cli,instance,client,profile,f'http://127.0.0.1:{page_server.server_port}',run,batch5_evidence))
            finally:
                write_json(run/'cli-batch5.json',batch5_evidence)
            try:
                checks.update(batch6_password_scenarios(cli,instance,client,profile,batch6_evidence))
            finally:
                write_json(run/'cli-batch6.json',batch6_evidence)
            try:
                checks.update(bookmark_scenarios(cli,instance,client,f'http://127.0.0.1:{page_server.server_port}',bookmark_evidence))
            finally:
                write_json(run/'cli-bookmarks.json',bookmark_evidence)
            try:
                checks.update(export_scenarios(cli,instance,client,f'http://127.0.0.1:{page_server.server_port}',run,page_server.exports,export_evidence))
            finally:
                write_json(run/'cli-exports.json',export_evidence)
            checks.update(read_settings_scenarios(cli, instance, client, profile, cli_read_seed))
            try:
                checks.update(ai_write_scenarios(cli, instance, client, profile,
                    f'http://127.0.0.1:{page_server.server_port}/v1', page_server.ai_write, ai_write_evidence))
            finally:
                # Preserve partial outputs on failure without blessing a receipt.
                write_json(run / 'cli-ai-write.json', ai_write_evidence)
            try:
                checks.update(ai_task_scenarios(cli, instance, client, profile,
                    f'http://127.0.0.1:{page_server.server_port}/v1', page_server.ai_task, ai_task_evidence, ai_write_evidence))
            finally:
                write_json(run / 'cli-ai-task.json', ai_task_evidence)
            try:
                checks.update(ai_attach_scenarios(cli,instance,client,profile,
                    f'http://127.0.0.1:{page_server.server_port}',page_server.ai_attach,ai_attach_evidence,ai_write_evidence))
            finally:
                write_json(run / 'cli-ai-attach.json',ai_attach_evidence)
            try:
                checks.update(ai_flow_scenarios(cli,instance,client,profile,
                    f'http://127.0.0.1:{page_server.server_port}',page_server.ai_flow,ai_flow_evidence,ai_write_evidence))
            finally:
                write_json(run / 'cli-ai-flow.json',ai_flow_evidence)
            try:
                checks.update(defaults_scenarios(cli,instance,client,profile,
                    f'http://127.0.0.1:{page_server.server_port}',page_server.ai_flow,defaults_evidence,ai_write_evidence))
            finally:
                write_json(run/'cli-defaults.json',defaults_evidence)
            try:
                checks.update(connections_scenarios(cli,instance,client,profile,
                    f'http://127.0.0.1:{page_server.server_port}',page_server.connections_requests,connections_evidence,ai_write_evidence,
                    lambda: {name: {key: len(value) for key,value in fixture.snapshot().items() if key in ('requests','payloads','starts','rounds')}
                      for name,fixture in [('write',page_server.ai_write),('task',page_server.ai_task),('attach',page_server.ai_attach),('flow',page_server.ai_flow)]}))
            finally:
                write_json(run/'cli-connections.json',connections_evidence)
            checks.update(browsing_scenarios(cli, instance, client, f'http://127.0.0.1:{page_server.server_port}'))
            # More profiles, a restart and a failed service: once, here, not in verify-app.
            try:
                checks.update(headless_scenarios(cli, instance, client, launch, quit, restart_owner,
                    f'http://127.0.0.1:{page_server.server_port}',batch3_evidence))
            finally:
                write_json(run/'cli-batch3.json',batch3_evidence)
            try:
                checks.update(batch1_settings_scenarios(cli,instance,client,
                    f'http://127.0.0.1:{page_server.server_port}',batch1_settings_evidence))
            finally:
                write_json(run/'cli-batch1-settings.json',batch1_settings_evidence)
            # Preserve all historical empty-account checks before synthetic account creation.
            try:
                checks.update(accounts_scenarios(cli,instance,client,f'http://127.0.0.1:{page_server.server_port}',
                    page_server.accounts,accounts_evidence,ai_write_evidence['outputs'][0]['result']['id'],
                    lambda: {name: {key: len(value) for key,value in fixture.snapshot().items() if key in ('requests','payloads','starts','rounds')}
                      for name,fixture in [('write',page_server.ai_write),('task',page_server.ai_task),('attach',page_server.ai_attach),('flow',page_server.ai_flow)]}))
            finally:
                write_json(run/'cli-accounts.json',accounts_evidence)
        else:
            # app start through LaunchServices, only with this copy and a profile folder of this run.
            started_profile = run / 'cli-started'
            started_profile.mkdir(mode=0o700)
            isolate_credentials(started_profile)
            (started_profile / 'user.js').write_text(user_js({key: value for key, value in prefs.items() if key != 'marionette.port'}))

            def track(row):
                tracked.update(descendants(processes(), [row['browserPid'], row['pid']]))
            executable = app / 'Contents/MacOS' / plistlib.loads((app / 'Contents/Info.plist').read_bytes())['CFBundleExecutable']
            launch_scope = {'executable': executable, 'profile': started_profile, 'since': time.time()}
            checks.update(start_scenarios(cli, instance, started_profile, track))
        tracked.update(descendants(processes(), [browser_pid, service_pid]))
        client.request('Marionette:Quit', {'flags': ['eAttemptQuit']})
        client.close()
        client = None
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and (still_running(tracked) or listening(port) or listening(service_port) or extra_listeners()):
            if launched_process:
                launched_process.poll()  # Reap our direct child before checking process cleanup.
            time.sleep(.2)
        checks['noRemainingProcesses'] = not still_running(tracked)
        checks['noRemainingListeners'] = not listening(port) and not listening(service_port) and not extra_listeners()
        checks['gracefulQuit'] = checks['noRemainingProcesses'] and checks['noRemainingListeners']
        if not checks['gracefulQuit']:
            raise RuntimeError('Beside left a process or listener after normal Quit')
        checks.update(after_quit(cli, instance))
        if (current_inputs() != inputs or not pipeline.check_app(True)[0]
                or not check_tree(app, expected_entries, True)):
            raise RuntimeError('App changed during verification')
        if headless:
            # A failed copy raises here, before the previous receipt is touched.
            captures = preserve_captures(pipeline, run.name, captures)
        result = {'inputs': inputs, 'checks': checks, 'profile': str(profile), 'run': run.name,
                  'launchedApp': str(app), 'identicalArtifactCopy': not headless,
                  'captures': captures,
                  'cli': {'instance': instance['id'], 'profile': instance['profileId'], 'directory': instance['directory'],
                          'calls': cli.summary(), **({'sessionWrite': ai_write_evidence, 'taskFlow': ai_task_evidence, 'taskAttachments': ai_attach_evidence, 'taskControl': ai_flow_evidence, 'exports':export_evidence, 'bookmarks':bookmark_evidence,'history':history_evidence,'permissions':permissions_evidence,'defaults':defaults_evidence,'connections':connections_evidence,'batch1Settings':batch1_settings_evidence,'accounts':accounts_evidence,'batch2':batch2_evidence,'batch3':batch3_evidence,'batch4':batch4_evidence,'batch5':batch5_evidence,'batch6':batch6_evidence} if headless else {})},
                  'scope': ('Headless re-signed test copy with fixture entry + fixture UI captures + page actor + packaged CLI (windows, event stream, 3 profiles, restart, failed service, app quit past the quit warning, operations) + lifecycle; no LaunchServices/real accounts/inference/focus' if headless else
                            'LaunchServices + compiled panel + page actor + packaged CLI (app start of this copy, app quit) + lifecycle; no real accounts/inference or visual UX'),
                  'hostTrustCheck': 'unsandboxed-macOS'}
        checks['cliCredentialHidden'] = cli.credentials_hidden(json.dumps(result))
        if not checks['cliCredentialHidden']:
            raise RuntimeError('A control record credential reached CLI output or the receipt')
        write_json(run / 'result.json', result)
        receipt = pipeline.work / ('verify-headless.json' if headless else 'verify-app.json')
        preserve(receipt)
        write_json(receipt, result)
    finally:
        if cli:
            cli.reap()  # Event subscribers this run started and did not end.
        page_server.ai_attach.release.set()
        page_server.exports.release_all()
        page_server.ai_flow.release_all()
        page_server.ai_write.release.set()
        for gate in page_server.ai_task.gates.values(): gate['release'].set()
        page_server.shutdown()
        page_server.server_close()
        if client:
            client.close()
        for handle in extras:
            if handle['client']:
                handle['client'].close()
        if launch_scope:
            # app start launches through LaunchServices, so its processes are no
            # children of this run: also those no caller reported (no handshake),
            # proven by this run's copy, its started profile and start time.
            tracked.update(launched_by_run(processes(), **launch_scope))
        # Only this launch's PID + start time + command identities. Never kill a personal browser.
        remaining = still_running(tracked)
        for sig in (signal.SIGTERM, signal.SIGKILL):
            for pid in remaining:
                try:
                    os.kill(pid, sig)
                except ProcessLookupError:
                    pass
            if remaining:
                time.sleep(.5)
            remaining = still_running(tracked)
        if launched_process:
            launched_process.wait(timeout=5)
        for handle in extras:
            try:
                handle['process'].wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        if not all(checks.get(k) is True for k in ('gracefulQuit', 'noRemainingProcesses', 'noRemainingListeners')):
            write_json(run / 'failure.json', {'checks': checks, 'remainingPids': sorted(remaining)})
            print('Verification diagnostics: ' + str(run), file=sys.stderr)


if __name__ == '__main__':
    import beside
    from product_pipeline import ProductPipeline
    if sys.argv[1:] != ['--headless']:
        raise SystemExit('Use beside.py run verify-headless')
    verify(ProductPipeline(beside), headless=True)
